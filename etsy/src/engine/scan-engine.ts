import { foreignPrice } from '../extractor/currency';
import {
  TabClosedError,
  getBrowserAdapter,
  type BrowserAdapter,
} from '../adapters/browser-adapter';
import type {
  ContentExtractRequest,
  ContentExtractResponse,
} from '../entrypoints/etsy.content';
import {
  extractAdsFromDocument,
  type ExtractionContext,
  type PageExtractionResult,
} from '../extractor/page-extractor';
import {
  ingestObservationsBatch,
  recordPageOutcomeInDailyRollup,
} from '../pipeline/deduplicator';
import { parseEtsyUrl } from '../categories/url-builder';
import { recoverInterruptedResetIfNeeded } from '../storage/reset-manager';
import {
  appendLog,
  cancelPendingWorkWithReason,
  claimNextPendingTask,
  enqueueScanTasks,
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getJobsForRun,
  getRunsForDate,
  getRuntimeState,
  getScanJob,
  getScanRun,
  getScanTasks,
  getSettings,
  recoverOrphanedRunningTasks,
  savePageScanRecord,
  saveRuntimeState,
  saveScanJobs,
  saveScanRun,
  updateScanJob,
  updateScanTask,
  upsertScanTarget,
} from '../storage/repositories';
import {
  EXTRACTOR_VERSION,
  PageScanRecordSchema,
  type CollectorSettings,
  type CompletionReason,
  type RunStatus,
  type ScanMode,
  type ScanTask,
  type TargetRunStatus,
} from '../types/schemas';
import {
  generateId,
  getTodayReportDate,
  isWithinOperatingHours,
  nowUtcIso,
} from '../utils/time';
import { applyAdaptiveTargetUpdate } from './adaptive-discovery';
import { buildRoundRunAndTasks, createPageTaskFromJob, withBudgetShare } from './scheduler';

export const ALARM_SCHEDULER_TICK = 'etsy_ads_scheduler_tick';
export const ALARM_SYNC_AND_MAINTENANCE = 'etsy_ads_sync_maintenance';

/** `completed`: the queue ran out or a limit was reached. `stopped`: a person or a safety lock ended the session. */
export type SessionEndHook = (runId: string, how: 'completed' | 'stopped') => Promise<void>;

export type SimulationPageProvider = (
  url: string,
  task: ScanTask
) => Promise<string | { html: string; actualUrl?: string }> | string | { html: string; actualUrl?: string };

/**
 * Persistent Cross-Browser Scan Engine (V1.1).
 *
 * Architectural & Reliability upgrades over V1.0:
 * 1. Lazy Two-Tier Queue (`ScanJob` -> `ScanTask`): eliminates eager 600-task explosions and generic skips.
 * 2. Strict `safety_lock_active` state machine: CAPTCHA / HTTP 403 / 429 cancels pending navigations,
 *    locks out scheduled alarms & manual starts even if operator clicks `Stop`, and requires explicit
 *    operator access confirmation (`acknowledgeSafety = true`).
 * 3. Race-free Tab Navigation & `STOPPING` state: `BrowserAdapter.navigateTabAndWait` prevents reading
 *    stale Page-1 DOM on Page-2 navigation, and intentional tab cleanup never logs false errors.
 * 4. Accurate Run Lifecycle & Unified Statistics: tracks `round_unique_ads` vs `daily_new_additions`
 *    separately and distinguishes `COMPLETED`, `PARTIALLY_COMPLETED`, `STOPPED`, and `FAILED`.
 */
export class ScanEngine {
  private activeLoopPromise: Promise<void> | null = null;
  private localRunnerToken: string | null = null;
  private isMaintenanceLocked = false;
  private simulationProvider: SimulationPageProvider | null = null;
  private workingRunId: string | null = null;
  private sessionEndHook?: SessionEndHook;

  constructor(private readonly adapter: BrowserAdapter = getBrowserAdapter()) {}

  setSimulationPageProvider(provider: SimulationPageProvider | null): void {
    this.simulationProvider = provider;
  }

  setOnSessionEndHook(hook: SessionEndHook): void {
    this.sessionEndHook = hook;
  }

  async pauseForMaintenance(): Promise<void> {
    this.isMaintenanceLocked = true;
    const state = await getRuntimeState();
    if (state.status === 'running') {
      await this.pauseScan('Paused for Reset & Maintenance');
    }
    if (this.activeLoopPromise) {
      await this.activeLoopPromise.catch(() => undefined);
    }
  }

  async quiesceForReset(): Promise<void> {
    this.isMaintenanceLocked = true;
    const state = await getRuntimeState();
    if (state.active_run_id || state.status === 'running' || state.status === 'paused') {
      await this.stopScan('Stopped for Reset & Maintenance');
    } else {
      await this.releaseScannerTab(true);
    }
    if (this.activeLoopPromise) {
      await this.activeLoopPromise.catch(() => undefined);
    }
  }

  resumeAfterMaintenance(): void {
    this.isMaintenanceLocked = false;
  }

  /** True while a page of this session is still being written. */
  isWorkingOn(runId: string): boolean {
    return this.workingRunId === runId;
  }

  /** Reports the end of a session. The caller does not wait: a sync can take minutes. */
  private announceSessionEnd(runId: string, how: 'completed' | 'stopped'): void {
    void this.sessionEndHook?.(runId, how).catch((err: unknown) =>
      appendLog('error', 'engine', 'SESSION_END_HOOK_FAILED', err instanceof Error ? err.message : String(err), {
        run_id: runId,
      })
    );
  }

  async ensureMaintenanceAlarmsOnly(): Promise<void> {
    const settings = await getSettings();
    if (settings.backend_enabled && settings.auto_sync_enabled) {
      await this.adapter.createAlarm(ALARM_SYNC_AND_MAINTENANCE, {
        periodInMinutes: Math.max(1, settings.heartbeat_interval_minutes),
      });
    } else {
      await this.adapter.clearAlarm(ALARM_SYNC_AND_MAINTENANCE);
    }
    if (settings.schedule_mode !== 'manual') {
      await this.adapter.createAlarm(ALARM_SCHEDULER_TICK, { periodInMinutes: 1 });
    } else {
      await this.adapter.clearAlarm(ALARM_SCHEDULER_TICK);
    }
  }

  async initializeAndRecover(): Promise<void> {
    // 1. Recover cleanly if browser closed mid-reset (Section 18 & 20)
    const recoveredReset = await recoverInterruptedResetIfNeeded(this.adapter);
    await ensureSeedScanTargets();
    const settings = await getSettings();

    if (settings.schedule_mode !== 'manual') {
      await this.adapter.createAlarm(ALARM_SCHEDULER_TICK, { periodInMinutes: 1 });
    } else {
      await this.adapter.clearAlarm(ALARM_SCHEDULER_TICK);
    }

    if (settings.backend_enabled && settings.auto_sync_enabled) {
      await this.adapter.createAlarm(ALARM_SYNC_AND_MAINTENANCE, {
        periodInMinutes: Math.max(1, settings.heartbeat_interval_minutes),
      });
    }

    if (recoveredReset) {
      // Never auto-start collection after recovering an interrupted reset
      return;
    }

    const state = await getRuntimeState();

    // CRITICAL SAFETY RULE: Never auto-recover or auto-resume if safety lock is active!
    if (
      state.safety_lock_active ||
      state.status === 'safety_paused' ||
      state.status === 'paused_safety'
    ) {
      await saveRuntimeState({
        status: 'safety_paused',
        safety_lock_active: true,
        active_runner_token: null,
      });
      return;
    }

    const recovered = await recoverOrphanedRunningTasks(0);

    if (recovered.requeued > 0 || recovered.failed > 0) {
      await appendLog(
        'warn',
        'engine',
        'CRASH_RECOVERY',
        `Recovered orphaned tasks after restart (requeued=${recovered.requeued}, failed=${recovered.failed})`,
        { run_id: state.active_run_id, round_number: state.current_round }
      );
    }

    if (state.status === 'stopping') {
      await this.stopScan('Completed interrupted stop sequence after restart');
      return;
    }

    if (state.status === 'running') {
      await appendLog(
        'info',
        'engine',
        'AUTO_RESUME',
        'Resuming active scan queue after worker wakeup/restart',
        { run_id: state.active_run_id, round_number: state.current_round }
      );
      void this.processQueueLoop();
    }
  }

  async startScan(options?: {
    trigger?: 'manual' | 'scheduled' | 'continuous';
    modeFilter?: 'all' | ScanMode;
    targetIds?: string[];
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    if (this.isMaintenanceLocked) {
      return { ok: false, message: 'Reset & Maintenance operation is currently in progress.' };
    }
    const settings = await getSettings();
    const state = await getRuntimeState();

    // Enforce persistent safety lock across all triggers (manual, scheduled, continuous)
    if (
      state.safety_lock_active ||
      state.status === 'safety_paused' ||
      state.status === 'paused_safety'
    ) {
      return {
        ok: false,
        message: `Safety lock active (${state.safety_block_reason ?? 'Access restricted'}). Confirm access permission before starting a new round.`,
      };
    }

    if ((state.status === 'running' || state.status === 'stopping') && this.activeLoopPromise) {
      return {
        ok: true,
        message: 'Scan is already running',
        runId: state.active_run_id ?? undefined,
      };
    }

    // Prevent overlapping runs if an active run is paused
    if (state.status === 'paused' && state.active_run_id) {
      return {
        ok: false,
        message: 'A round is currently paused. Resume or Stop the paused round before starting a new one.',
      };
    }

    const reportDate = getTodayReportDate(settings.reporting_timezone);
    const dailyStats = await getDailyStatsSummary(reportDate);

    if (
      settings.stop_on_target_reached &&
      dailyStats.daily_unique_ads >= settings.daily_unique_ads_target
    ) {
      return {
        ok: false,
        message: `Daily unique ads target (${settings.daily_unique_ads_target}) already reached today (${dailyStats.daily_unique_ads}).`,
      };
    }

    const remainingPageBudget = Math.max(
      0,
      settings.daily_page_budget - dailyStats.valid_pages
    );
    if (remainingPageBudget <= 0) {
      return {
        ok: false,
        message: `Daily page budget (${settings.daily_page_budget}) exhausted for ${reportDate}.`,
      };
    }

    const runsToday = await getRunsForDate(reportDate);
    const roundNumber = runsToday.length + 1;
    const trigger = options?.trigger ?? 'manual';

    const scheduledRunsCount = runsToday.filter((r) =>
      settings.count_manual_runs_toward_schedule_limit
        ? true
        : r.trigger === 'scheduled'
    ).length;

    const scheduledRoundIndex =
      trigger === 'scheduled' ? scheduledRunsCount + 1 : null;

    const targets = await getAllScanTargets();

    const { run, jobs, tasks } = buildRoundRunAndTasks({
      targets,
      settings,
      roundNumber,
      scheduledRoundIndex,
      reportDate,
      trigger,
      modeFilter: options?.modeFilter ?? 'all',
      targetIds: options?.targetIds,
      remainingPageBudget,
    });

    if (tasks.length === 0) {
      return {
        ok: false,
        message: 'No enabled scan targets eligible for scanning right now.',
      };
    }

    await saveScanRun(run);
    await saveScanJobs(jobs);
    await enqueueScanTasks(tasks);

    const firstTask = tasks[0]!;
    const firstJob = jobs[0];

    if (settings.first_run_pending) {
      const { saveSettings: persistSettings } = await import('../storage/repositories');
      await persistSettings({ first_run_pending: false });
    }

    await saveRuntimeState({
      status: 'running',
      active_run_id: run.run_id,
      current_round: roundNumber,
      current_job_id: firstJob?.job_id ?? null,
      current_target_id: firstTask.category_id,
      current_page: firstTask.page_number,
      current_target_max_pages: firstJob?.effective_max_pages ?? 250,
      consecutive_errors: 0,
      last_error: null,
    });

    await appendLog(
      'info',
      'engine',
      'RUN_STARTED',
      `Started Round #${roundNumber} (${trigger}, ${jobs.length} target jobs, ${run.planned_pages} planned pages, ${tasks.length} initial page-1 tasks)`,
      { run_id: run.run_id, round_number: roundNumber }
    );

    void this.processQueueLoop();
    return { ok: true, message: `Started Round #${roundNumber}`, runId: run.run_id };
  }

  async pauseScan(
    reason = 'Paused by operator',
    safetyInfo?: { isSafety: boolean; code?: string | null }
  ): Promise<void> {
    const isSafety = Boolean(safetyInfo?.isSafety);
    const state = await getRuntimeState();

    if (isSafety) {
      // Cancel all unexecuted pending navigations immediately with ACCESS_RESTRICTED!
      const cancelled = await cancelPendingWorkWithReason(
        state.active_run_id,
        'ACCESS_RESTRICTED'
      );
      const reportDate = getTodayReportDate((await getSettings()).reporting_timezone);
      if (cancelled.skippedTasks > 0) {
        await recordPageOutcomeInDailyRollup(
          reportDate,
          'ACCESS_RESTRICTED',
          cancelled.skippedTasks
        );
      }

      await saveRuntimeState({
        status: 'safety_paused',
        safety_lock_active: true,
        safety_lock_code: safetyInfo?.code ?? 'ACCESS_RESTRICTED',
        safety_block_reason: reason,
        safety_locked_at: nowUtcIso(),
        active_runner_token: null,
        current_task_id: null,
        current_category_name: null,
      });

      if (state.active_run_id) {
        const run = await getScanRun(state.active_run_id);
        if (run) {
          await saveScanRun({
            ...run,
            status: 'safety_paused',
            completion_reason: 'STOPPED_ACCESS_RESTRICTED',
            skipped_pages: run.skipped_pages + cancelled.skippedTasks,
            stop_reason: reason,
            duration_ms: Math.max(
              0,
              Date.now() - new Date(run.started_at).getTime()
            ),
          });
        }
      }
    } else {
      await saveRuntimeState({
        status: 'paused',
        active_runner_token: null,
      });

      if (state.active_run_id) {
        const run = await getScanRun(state.active_run_id);
        if (run && run.status === 'running') {
          await saveScanRun({
            ...run,
            status: 'paused',
            stop_reason: reason,
          });
        }
      }
    }

    // After a CAPTCHA the tab stays open: a person has to answer it there.
    if (!isSafety) await this.releaseScannerTab(true);
    await appendLog(
      isSafety ? 'safety' : 'info',
      'engine',
      isSafety ? 'SAFETY_PAUSE' : 'PAUSED',
      reason,
      { run_id: state.active_run_id, round_number: state.current_round }
    );
  }

  /**
   * Clears the safety lock after a person confirmed the access to Etsy. With `resumeIfPossible` the halted round goes on
   * at the page that was blocked; a round that has already ended cannot, so a new one starts.
   */
  async acknowledgeSafetyLock(resumeIfPossible = false): Promise<{
    ok: boolean;
    message: string;
  }> {
    const state = await getRuntimeState();
    if (resumeIfPossible && this.isMaintenanceLocked) {
      return { ok: false, message: 'Reset or maintenance is running. Try again when it has finished.' };
    }

    await saveRuntimeState({
      safety_lock_active: false,
      safety_lock_code: null,
      safety_block_reason: null,
      safety_locked_at: null,
      consecutive_errors: 0,
      status: 'idle',
      active_run_id: resumeIfPossible ? state.active_run_id : null,
    });

    await appendLog(
      'info',
      'safety',
      'SAFETY_LOCK_CLEARED',
      'Operator confirmed access permissions and cleared safety lock',
      { run_id: state.active_run_id, round_number: state.current_round }
    );

    if (resumeIfPossible) {
      const page = state.active_run_id ? await this.reopenHaltedRun(state.active_run_id) : null;
      if (page !== null) {
        void this.processQueueLoop();
        return { ok: true, message: `Scan goes on at page ${page}` };
      }
      if (state.active_run_id) {
        const prevRun = await getScanRun(state.active_run_id);
        if (prevRun && (prevRun.status === 'safety_paused' || prevRun.status === 'paused_safety')) {
          await saveScanRun({
            ...prevRun,
            status: 'stopped',
            completion_reason: 'STOPPED_ACCESS_RESTRICTED',
            ended_at: prevRun.ended_at ?? nowUtcIso(),
          });
          this.announceSessionEnd(prevRun.run_id, 'stopped');
        }
      }
      await saveRuntimeState({ active_run_id: null });
      const started = await this.startScan({ trigger: 'manual' });
      return { ok: started.ok, message: started.message };
    }

    await this.releaseScannerTab(true);
    if (state.active_run_id) {
      const prevRun = await getScanRun(state.active_run_id);
      if (prevRun && !prevRun.ended_at) {
        await saveScanRun({
          ...prevRun,
          status: 'stopped',
          completion_reason: 'STOPPED_ACCESS_RESTRICTED',
          ended_at: nowUtcIso(),
        });
        this.announceSessionEnd(prevRun.run_id, 'stopped');
      }
    }

    return { ok: true, message: 'Safety lock cleared. Collector is idle.' };
  }

  /**
   * Puts a round that a CAPTCHA or a refusal halted back to work: its waiting targets wait again and the blocked page is
   * queued once more. Finished targets stay finished. Returns the page, or null when the round cannot go on.
   */
  private async reopenHaltedRun(runId: string): Promise<number | null> {
    const run = await getScanRun(runId);
    const blocked = await this.blockedTask(runId);
    const halted = (await getJobsForRun(runId)).filter((j) => j.status === 'safety_paused');
    const current = halted.find((j) => j.job_id === blocked?.job_id);
    if (!run || run.ended_at || !blocked || !current) return null;

    const settings = await getSettings();
    for (const job of halted) {
      await updateScanJob({
        ...job,
        status: job === current ? 'running' : 'pending',
        skip_reason: null,
        skipped_remaining_pages: 0,
      });
    }
    await enqueueScanTasks([createPageTaskFromJob(current, blocked.page_number, settings.max_task_retries)]);
    await saveScanRun({
      ...run, status: 'running', completion_reason: null, stop_reason: null, tasks_total: run.tasks_total + 1,
    });
    await saveRuntimeState({
      status: 'running',
      active_run_id: runId,
      current_job_id: current.job_id,
      current_target_id: current.category_id,
      current_page: blocked.page_number,
      current_target_max_pages: current.effective_max_pages,
    });
    await appendLog('info', 'engine', 'RESUMED_AFTER_BLOCK', `${current.category_name}: goes on at page ${blocked.page_number}`, {
      run_id: runId, round_number: run.round_number, target_id: current.category_id,
    });
    return blocked.page_number;
  }

  /** The page that halted the round, the newest one when it happened more than once. */
  private async blockedTask(runId: string): Promise<ScanTask | undefined> {
    return (await getScanTasks({ runId }))
      .filter((t) => t.status === 'safety_paused')
      .sort((a, b) => (b.completed_at ?? '').localeCompare(a.completed_at ?? ''))[0];
  }

  /** Shows the page that Etsy blocked, so that a person can answer the question there. The extension never answers it. */
  async showBlockedPage(): Promise<void> {
    const state = await getRuntimeState();
    if (state.scanner_tab_id !== null && (await this.adapter.showTab(state.scanner_tab_id))) return;
    const task = state.active_run_id ? await this.blockedTask(state.active_run_id) : undefined;
    const tab = await this.adapter.createTab(task?.target_url ?? 'https://www.etsy.com/', true);
    await saveRuntimeState({ scanner_tab_id: tab.id });
  }

  async resumeScan(acknowledgeSafety = false): Promise<{ ok: boolean; message: string }> {
    const state = await getRuntimeState();
    const isSafetyLocked =
      state.safety_lock_active ||
      state.status === 'safety_paused' ||
      state.status === 'paused_safety';

    if (isSafetyLocked) {
      if (!acknowledgeSafety) {
        return {
          ok: false,
          message:
            'Safety lock is active. Operator must explicitly confirm access permission before resuming.',
        };
      }
      return this.acknowledgeSafetyLock(true);
    }

    await recoverOrphanedRunningTasks(0);

    if (state.active_run_id) {
      const run = await getScanRun(state.active_run_id);
      if (run && run.status === 'paused') {
        await saveScanRun({ ...run, status: 'running', stop_reason: null });
      }
    }

    await saveRuntimeState({
      status: 'running',
      consecutive_errors: 0,
      last_error: null,
    });

    await appendLog('info', 'engine', 'RESUMED', 'Resumed paused scan queue', {
      run_id: state.active_run_id,
      round_number: state.current_round,
    });
    void this.processQueueLoop();
    return { ok: true, message: 'Scan resumed' };
  }

  async stopScan(reason = 'Stopped by operator'): Promise<void> {
    const beforeState = await getRuntimeState();
    const preserveSafetyLock =
      beforeState.safety_lock_active ||
      beforeState.status === 'safety_paused' ||
      beforeState.status === 'paused_safety';

    // Transition through `stopping` FIRST so any in-flight task sees `stopping` and does not re-queue!
    await saveRuntimeState({
      status: 'stopping',
      active_runner_token: null,
    });

    await this.releaseScannerTab(true);

    const cancelled = await cancelPendingWorkWithReason(
      beforeState.active_run_id,
      preserveSafetyLock ? 'ACCESS_RESTRICTED' : 'OPERATOR_STOPPED'
    );

    const settings = await getSettings();
    const reportDate = getTodayReportDate(settings.reporting_timezone);
    if (cancelled.skippedTasks > 0) {
      await recordPageOutcomeInDailyRollup(
        reportDate,
        'SUCCESS_ZERO_ADS',
        cancelled.skippedTasks
      );
    }

    if (beforeState.active_run_id) {
      const run = await getScanRun(beforeState.active_run_id);
      if (run) {
        await saveScanRun({
          ...run,
          status: 'stopped',
          completion_reason: preserveSafetyLock
            ? 'STOPPED_ACCESS_RESTRICTED'
            : 'STOPPED_BY_OPERATOR',
          skipped_pages: run.skipped_pages + cancelled.skippedTasks,
          ended_at: nowUtcIso(),
          duration_ms: Math.max(0, Date.now() - new Date(run.started_at).getTime()),
          stop_reason: reason,
        });
      }
    }

    if (beforeState.current_target_id && !preserveSafetyLock) {
      const allTargets = await getAllScanTargets();
      const interruptedTarget = allTargets.find((t) => t.id === beforeState.current_target_id);
      if (interruptedTarget && interruptedTarget.last_status === 'running') {
        await upsertScanTarget({
          ...interruptedTarget,
          last_status: 'operator_stopped',
          last_stop_reason: reason,
        });
      }
    }

    // CRITICAL P0-05 FIX: Stopping a run MUST NOT silently clear `safety_lock_active`!
    await saveRuntimeState({
      status: preserveSafetyLock ? 'safety_paused' : 'stopped',
      safety_lock_active: preserveSafetyLock,
      active_run_id: null,
      active_runner_token: null,
      current_job_id: null,
      current_task_id: null,
      current_target_id: null,
      current_category_name: null,
      current_page: 0,
      current_target_max_pages: 0,
    });

    await appendLog('info', 'engine', 'STOPPED', reason, {
      run_id: beforeState.active_run_id,
      round_number: beforeState.current_round,
    });
    if (beforeState.active_run_id && !this.isMaintenanceLocked) {
      this.announceSessionEnd(beforeState.active_run_id, 'stopped');
    }
  }

  /**
   * Periodic alarm handler: checks watchdog for hung tasks and starts scheduled rounds.
   * Strictly obeys `safety_lock_active`, `paused`, `rounds_per_day`, and `round_interval_minutes`.
   */
  async handleSchedulerTick(): Promise<void> {
    const settings = await getSettings();
    const state = await getRuntimeState();

    // 1. NEVER bypass safety lock or manual pause on scheduled alarm!
    if (
      state.safety_lock_active ||
      state.status === 'safety_paused' ||
      state.status === 'paused_safety' ||
      state.status === 'paused' ||
      state.status === 'stopping'
    ) {
      return;
    }

    // 2. Watchdog for hung tasks while running
    if (state.status === 'running') {
      const recovered = await recoverOrphanedRunningTasks(settings.watchdog_stale_task_ms);
      if (recovered.requeued > 0 || recovered.failed > 0) {
        await appendLog(
          'warn',
          'watchdog',
          'STALE_TASK_RECOVERED',
          `Watchdog recovered hung tasks (requeued=${recovered.requeued}, failed=${recovered.failed})`,
          { run_id: state.active_run_id, round_number: state.current_round }
        );
      }
      if (!this.activeLoopPromise) {
        void this.processQueueLoop();
      }
      return;
    }

    // 3. Scheduled or Continuous round trigger
    if (settings.schedule_mode === 'manual') {
      return;
    }

    if (
      !isWithinOperatingHours(
        settings.allowed_start_hour,
        settings.allowed_end_hour,
        settings.reporting_timezone
      )
    ) {
      return;
    }

    const reportDate = getTodayReportDate(settings.reporting_timezone);
    const runsToday = await getRunsForDate(reportDate);

    if (settings.schedule_mode === 'scheduled') {
      const countedRuns = runsToday.filter((r) =>
        settings.count_manual_runs_toward_schedule_limit
          ? true
          : r.trigger === 'scheduled'
      );
      if (countedRuns.length >= settings.rounds_per_day) {
        return;
      }

      const latestRun = [...runsToday].sort((a, b) =>
        b.started_at.localeCompare(a.started_at)
      )[0];

      if (latestRun) {
        // Use `ended_at ?? started_at` so an unfinished timestamp NEVER skips the interval check!
        const refIso = latestRun.ended_at ?? latestRun.started_at;
        const elapsedMin = (Date.now() - new Date(refIso).getTime()) / 60_000;
        if (elapsedMin < settings.round_interval_minutes) {
          return;
        }
      }

      await this.startScan({ trigger: 'scheduled' });
    } else if (settings.schedule_mode === 'continuous') {
      await this.startScan({ trigger: 'continuous' });
    }
  }

  async processQueueLoop(): Promise<void> {
    if (this.activeLoopPromise) {
      return this.activeLoopPromise;
    }

    const token = generateId('runner');
    this.localRunnerToken = token;

    this.activeLoopPromise = this.runQueueLoopInternal(token).finally(() => {
      if (this.localRunnerToken === token) {
        this.localRunnerToken = null;
      }
      this.activeLoopPromise = null;
    });

    return this.activeLoopPromise;
  }

  private async runQueueLoopInternal(runnerToken: string): Promise<void> {
    await saveRuntimeState({ active_runner_token: runnerToken });

    try {
      while (true) {
        const state = await getRuntimeState();
        if (
          state.status !== 'running' ||
          state.safety_lock_active ||
          (state.active_runner_token && state.active_runner_token !== runnerToken)
        ) {
          break;
        }

        const settings = await getSettings();

        if (
          !isWithinOperatingHours(
            settings.allowed_start_hour,
            settings.allowed_end_hour,
            settings.reporting_timezone
          )
        ) {
          await this.pauseScan('Outside allowed operating hours');
          break;
        }

        const reportDate = getTodayReportDate(settings.reporting_timezone);
        const dailyStats = await getDailyStatsSummary(reportDate);

        if (
          settings.stop_on_target_reached &&
          dailyStats.daily_unique_ads >= settings.daily_unique_ads_target
        ) {
          await this.markActiveTargetStopped(state.current_target_id, 'budget_reached', 'DAILY_TARGET_REACHED');
          const cancelled = await cancelPendingWorkWithReason(
            state.active_run_id,
            'DAILY_TARGET_REACHED'
          );
          if (cancelled.skippedTasks > 0) {
            await recordPageOutcomeInDailyRollup(
              reportDate,
              'SUCCESS_ZERO_ADS',
              cancelled.skippedTasks
            );
          }
          await this.completeActiveRun(
            state.active_run_id,
            'COMPLETED_DAILY_TARGET_REACHED',
            `Daily unique ads target reached (${dailyStats.daily_unique_ads}/${settings.daily_unique_ads_target})`
          );
          break;
        }

        if (dailyStats.valid_pages >= settings.daily_page_budget) {
          await this.markActiveTargetStopped(state.current_target_id, 'budget_reached', 'DAILY_PAGE_BUDGET_REACHED');
          const cancelled = await cancelPendingWorkWithReason(
            state.active_run_id,
            'DAILY_PAGE_BUDGET_REACHED'
          );
          if (cancelled.skippedTasks > 0) {
            await recordPageOutcomeInDailyRollup(
              reportDate,
              'SUCCESS_ZERO_ADS',
              cancelled.skippedTasks
            );
          }
          await this.completeActiveRun(
            state.active_run_id,
            'COMPLETED_PAGE_BUDGET_REACHED',
            `Daily page budget reached (${dailyStats.valid_pages}/${settings.daily_page_budget})`
          );
          break;
        }

        let task = await claimNextPendingTask(state.active_run_id, state.current_job_id);

        // Sequential Deep Scan Job Progression: when current target job finishes all pages, activate the next pending ScanJob!
        if (!task && state.active_run_id) {
          const runJobs = await getJobsForRun(state.active_run_id);
          const waitingJobs = runJobs
            .filter((j) => j.status === 'pending')
            .sort(
              (a, b) =>
                (a.sort_order ?? 100) - (b.sort_order ?? 100) ||
                b.priority - a.priority
            );
          // Shares are worked out again here, so pages the targets before did not use are not lost.
          const nextJob =
            settings.budget_allocation === 'fair_share'
              ? withBudgetShare(waitingJobs, settings.daily_page_budget - dailyStats.valid_pages)
              : waitingJobs[0];

          if (nextJob) {
            const startedJob = { ...nextJob, status: 'running' as const };
            await updateScanJob(startedJob);
            const firstPageTask = createPageTaskFromJob(
              startedJob,
              startedJob.start_page,
              settings.max_task_retries
            );
            const added = await enqueueScanTasks([firstPageTask]);
            if (added > 0) {
              const activeRun = await getScanRun(state.active_run_id);
              if (activeRun) {
                await saveScanRun({
                  ...activeRun,
                  tasks_total: activeRun.tasks_total + 1,
                });
              }
            }
            task = await claimNextPendingTask(state.active_run_id, startedJob.job_id);
          }
        }

        if (!task) {
          await this.completeActiveRun(
            state.active_run_id,
            null,
            null
          );
          break;
        }

        const taskJob = task.job_id ? await getScanJob(task.job_id) : undefined;
        await saveRuntimeState({
          current_job_id: task.job_id ?? null,
          current_task_id: task.task_id,
          current_target_id: task.category_id,
          current_category_name: `${task.category_name} (p.${task.page_number}, ${task.sort_mode})`,
          current_page: task.page_number,
          current_target_max_pages: taskJob?.effective_max_pages ?? 250,
        });

        this.workingRunId = task.run_id;
        try {
          await this.executeSingleTask(task, settings, reportDate);
        } finally {
          this.workingRunId = null;
        }

        const afterState = await getRuntimeState();
        if (
          afterState.status === 'running' &&
          !afterState.safety_lock_active &&
          !this.simulationProvider
        ) {
          const minD = settings.simulation_fixture_mode
            ? 150
            : settings.min_delay_between_pages_ms;
          const maxD = settings.simulation_fixture_mode
            ? 250
            : Math.max(minD, settings.max_delay_between_pages_ms);
          const jitter = minD + Math.floor(Math.random() * (maxD - minD + 1));
          await new Promise((r) => setTimeout(r, jitter));
        }
      }
    } finally {
      const finalState = await getRuntimeState();
      if (finalState.status !== 'running' && !finalState.safety_lock_active) {
        await this.releaseScannerTab(true);
      }
    }
  }

  private async executeSingleTask(
    task: ScanTask,
    settings: CollectorSettings,
    reportDate: string
  ): Promise<void> {
    const t0 = Date.now();
    const job = task.job_id ? await getScanJob(task.job_id) : undefined;

    // Check if target was disabled mid-run
    const allTargets = await getAllScanTargets();
    const target = allTargets.find((t) => t.id === task.category_id);
    if (target && !target.enabled) {
      await updateScanTask({
        ...task,
        status: 'skipped',
        skip_reason: 'TARGET_DISABLED',
        completed_at: nowUtcIso(),
        error_code: 'TARGET_DISABLED',
      });
      if (job) {
        await updateScanJob({
          ...job,
          status: 'skipped',
          skip_reason: 'TARGET_DISABLED',
        });
      }
      await recordPageOutcomeInDailyRollup(reportDate, 'SUCCESS_ZERO_ADS', 1);
      return;
    }

    try {
      const extraction = await this.fetchAndExtractTaskPage(
        task,
        settings,
        job?.last_page_signature ?? null
      );
      const durationMs = Date.now() - t0;

      // Re-check runtime state in case operator clicked Stop/Pause while tab was loading!
      const postFetchState = await getRuntimeState();
      if (postFetchState.status === 'stopping' || postFetchState.status === 'stopped') {
        await updateScanTask({
          ...task,
          status: 'skipped',
          skip_reason: 'OPERATOR_STOPPED',
          completed_at: nowUtcIso(),
          duration_ms: durationMs,
          error_code: 'OPERATOR_STOPPED',
        });
        return;
      }

      // 1. CAPTCHA or Access Restriction -> Immediate Global Safety Lock!
      if (
        extraction.outcome === 'CAPTCHA_DETECTED' ||
        extraction.outcome === 'ACCESS_RESTRICTED' ||
        extraction.safety.blocked
      ) {
        const outcome =
          extraction.outcome === 'CAPTCHA_DETECTED'
            ? 'CAPTCHA_DETECTED'
            : 'ACCESS_RESTRICTED';

        await updateScanTask({
          ...task,
          status: 'safety_paused',
          outcome,
          actual_url: extraction.diagnostics.actual_url,
          detected_page: extraction.diagnostics.detected_page,
          diagnostics: extraction.diagnostics,
          completed_at: nowUtcIso(),
          duration_ms: durationMs,
          error_code: extraction.safety.code ?? outcome,
          error_message: extraction.safety.message ?? extraction.diagnostics.error_reason,
        });

        await savePageScanRecord(extraction.page_scan);
        await recordPageOutcomeInDailyRollup(reportDate, outcome);

        const run = await getScanRun(task.run_id);
        if (run) {
          await saveScanRun({
            ...run,
            attempted_pages: run.attempted_pages + 1,
            restricted_pages: run.restricted_pages + 1,
          });
        }

        if (target) {
          await upsertScanTarget(
            applyAdaptiveTargetUpdate(
              target,
              {
                outcome,
                rawAds: 0,
                newlyAddedToDailyUnique: 0,
                newListingsToSystem: 0,
                uniqueShopsOnPage: 0,
                detectedMaxPages: null,
                durationMs,
                errorReason: extraction.safety.message,
              },
              settings
            )
          );
        }

        await this.pauseScan(
          `${extraction.safety.code ?? outcome}: ${extraction.safety.message ?? 'Access restricted'}`,
          { isSafety: true, code: extraction.safety.code ?? outcome }
        );
        return;
      }

      // 2. Invalid Page (Redirected to Page 1 / Repeated Content / Non-collection URL) or Incomplete Render
      if (
        extraction.outcome === 'INVALID_PAGE' ||
        extraction.outcome === 'INCOMPLETE_RENDER' ||
        extraction.outcome === 'EXTRACTOR_ERROR'
      ) {
        // Redirect to Page 1 or repeated content on Page > 1 means pagination actually ended on Etsy!
        const isPaginationBounce =
          task.page_number > 1 &&
          (extraction.diagnostics.redirected_to_page_one ||
            extraction.diagnostics.repeated_content_detected);

        if (isPaginationBounce) {
          await savePageScanRecord(extraction.page_scan);
          await updateScanTask({
            ...task,
            status: 'skipped',
            outcome: 'INVALID_PAGE',
            skip_reason: 'PAGINATION_END',
            actual_url: extraction.diagnostics.actual_url,
            detected_page: extraction.diagnostics.detected_page,
            diagnostics: extraction.diagnostics,
            completed_at: nowUtcIso(),
            duration_ms: durationMs,
            error_code: 'PAGINATION_BOUNCE_TO_PAGE_1',
            error_message: extraction.diagnostics.error_reason,
          });
          if (job) {
            await updateScanJob({
              ...job,
              status: 'completed',
              stop_reason: 'PAGINATION_END',
            });
          }
          await this.skipLegacyPreQueuedHigherPages(task, 'PAGINATION_END', reportDate);
          await recordPageOutcomeInDailyRollup(reportDate, 'SUCCESS_ZERO_ADS', 1);

          const run = await getScanRun(task.run_id);
          if (run) {
            await saveScanRun({
              ...run,
              skipped_pages: run.skipped_pages + 1,
              completed_targets: run.completed_targets + 1,
            });
          }
          if (target) {
            await upsertScanTarget({
              ...target,
              current_page: task.page_number,
              next_page: target.start_page ?? 1,
              last_status: 'pagination_ended',
              last_stop_reason: 'PAGINATION_END',
            });
          }
          return;
        }

        // Otherwise treat as technical page failure (retryable up to max_attempts, NEVER committed as 0-ads valid page!)
        const canRetry =
          extraction.outcome === 'INCOMPLETE_RENDER' &&
          task.attempt_count < task.max_attempts;

        await updateScanTask({
          ...task,
          status: canRetry ? 'pending' : 'failed',
          outcome: extraction.outcome,
          actual_url: extraction.diagnostics.actual_url,
          detected_page: extraction.diagnostics.detected_page,
          diagnostics: extraction.diagnostics,
          completed_at: canRetry ? null : nowUtcIso(),
          duration_ms: durationMs,
          error_code: extraction.outcome,
          error_message: extraction.diagnostics.error_reason,
        });

        if (!canRetry) {
          await savePageScanRecord(extraction.page_scan);
          await recordPageOutcomeInDailyRollup(reportDate, extraction.outcome);
          if (job) {
            await updateScanJob({
              ...job,
              attempted_pages: job.attempted_pages + 1,
              status: 'failed',
              stop_reason: extraction.diagnostics.error_reason,
            });
          }
          const run = await getScanRun(task.run_id);
          if (run) {
            await saveScanRun({
              ...run,
              attempted_pages: run.attempted_pages + 1,
              error_pages: run.error_pages + 1,
              tasks_failed: run.tasks_failed + 1,
            });
          }
          if (target) {
            await upsertScanTarget(
              applyAdaptiveTargetUpdate(
                target,
                {
                  outcome: extraction.outcome,
                  rawAds: 0,
                  newlyAddedToDailyUnique: 0,
                  newListingsToSystem: 0,
                  uniqueShopsOnPage: 0,
                  detectedMaxPages: null,
                  durationMs,
                  errorReason: extraction.diagnostics.error_reason,
                },
                settings
              )
            );
          }
        }
        return;
      }

      // A page for another region holds other ads. Nothing of it is kept, and the same page is read again after Resume.
      const foreign = foreignPrice(settings.market, extraction.cards.map((card) => card.price_text));
      if (foreign) {
        const message =
          `Etsy shows prices like ${foreign}, so these are not the ads of the US market. ` +
          'Set the region on Etsy to United States and the currency to USD, then press Resume.';
        await updateScanTask({ ...task, status: 'pending', attempt_count: 0, started_at: null });
        await this.pauseScan(message);
        await saveRuntimeState({ last_error: message });
        return;
      }

      // 3. Valid Page (`SUCCESS_WITH_ADS` or `SUCCESS_ZERO_ADS`) -> Commit Observations, Images, PageScan & Rollups!
      const defaultSync = settings.backend_enabled ? 'ready_to_sync' : 'local_only';
      const ingested = await ingestObservationsBatch(extraction.observations, {
        defaultSyncStatus: defaultSync,
        capturedCards: extraction.cards,
        pageScan: extraction.page_scan,
      });

      await recordPageOutcomeInDailyRollup(reportDate, extraction.outcome);

      await updateScanTask({
        ...task,
        status: 'completed',
        outcome: extraction.outcome,
        actual_url: extraction.diagnostics.actual_url,
        detected_page: extraction.diagnostics.detected_page,
        diagnostics: extraction.diagnostics,
        completed_at: nowUtcIso(),
        duration_ms: durationMs,
        ads_found: ingested.insertedObservations,
        organic_found: extraction.organic_count,
        unknown_found: extraction.unknown_count,
        new_listings_found: ingested.newListingsToSystem,
        error_code: null,
        error_message: null,
      });

      // 4. Lazy Next-Page Generation on Parent ScanJob
      let jobCompletedThisTurn = false;
      let spawnedNextTask = false;
      let targetNextStatus: TargetRunStatus = 'running';
      let targetStopReason: string | null = null;
      let resetTargetCheckpointToStart = false;

      if (job) {
        const nextPage = task.page_number + 1;
        const hasMorePages =
          extraction.has_next_page &&
          !extraction.is_empty_results &&
          nextPage <= job.effective_max_pages;
        const lowYieldPages =
          ingested.newlyAddedToDailyUnique < settings.early_stop_min_new_ads
            ? (job.consecutive_low_yield ?? 0) + 1
            : 0;
        const stopsEarly =
          hasMorePages &&
          settings.early_stop_enabled &&
          job.scan_mode !== 'tracking' &&
          job.valid_pages + 1 >= settings.early_stop_min_pages &&
          lowYieldPages >= settings.early_stop_low_pages;
        const canContinueJob = hasMorePages && !stopsEarly;

        if (canContinueJob) {
          const updatedJob = {
            ...job,
            status: 'running' as const,
            attempted_pages: job.attempted_pages + 1,
            valid_pages: job.valid_pages + 1,
            consecutive_low_yield: lowYieldPages,
            ads_found: job.ads_found + ingested.insertedObservations,
            next_page_to_scan: nextPage + 1,
            last_page_signature: extraction.diagnostics.page_signature,
          };
          await updateScanJob(updatedJob);

          const nextTask = createPageTaskFromJob(
            updatedJob,
            nextPage,
            settings.max_task_retries
          );
          const added = await enqueueScanTasks([nextTask]);
          spawnedNextTask = added > 0;
        } else {
          jobCompletedThisTurn = true;
          const configuredMax = target?.configured_max_pages ?? job.configured_max_pages;
          const reachedConfiguredRange =
            task.page_number >= configuredMax && !extraction.is_empty_results;
          const hitPaginationEnd =
            !reachedConfiguredRange &&
            (!extraction.has_next_page || extraction.is_empty_results);
          const endReason = stopsEarly
            ? 'LOW_YIELD_STOP'
            : hitPaginationEnd
              ? 'PAGINATION_END'
              : 'COMPLETED_EFFECTIVE_PAGES';

          if (stopsEarly) {
            targetNextStatus = 'completed';
            targetStopReason = 'LOW_YIELD_STOP';
            resetTargetCheckpointToStart = true;
            await appendLog(
              'info',
              'engine',
              'LOW_YIELD_STOP',
              `${job.category_name}: stopped after page ${task.page_number}, ${lowYieldPages} pages in a row had fewer than ${settings.early_stop_min_new_ads} new ads`,
              { run_id: task.run_id, target_id: task.category_id }
            );
          } else if (reachedConfiguredRange) {
            targetNextStatus = 'completed';
            targetStopReason = 'COMPLETED_PAGE_RANGE';
            resetTargetCheckpointToStart = true;
          } else if (hitPaginationEnd) {
            targetNextStatus = 'pagination_ended';
            targetStopReason = 'PAGINATION_END';
            resetTargetCheckpointToStart = true;
          } else {
            targetNextStatus = 'budget_reached';
            targetStopReason =
              (job.requested_max_pages ?? 0) > job.effective_max_pages
                ? 'BUDGET_SHARE_REACHED'
                : 'DAILY_PAGE_BUDGET_REACHED';
          }

          await updateScanJob({
            ...job,
            status: 'completed',
            attempted_pages: job.attempted_pages + 1,
            valid_pages: job.valid_pages + 1,
            consecutive_low_yield: lowYieldPages,
            skipped_remaining_pages: stopsEarly ? job.effective_max_pages - task.page_number : 0,
            ads_found: job.ads_found + ingested.insertedObservations,
            last_page_signature: extraction.diagnostics.page_signature,
            stop_reason: endReason,
          });
        }
      } else if (!extraction.has_next_page || extraction.is_empty_results) {
        targetNextStatus = 'pagination_ended';
        targetStopReason = 'PAGINATION_END';
        resetTargetCheckpointToStart = true;
        await this.skipLegacyPreQueuedHigherPages(task, 'PAGINATION_END', reportDate);
      }

      // 5. Update Run Summary (`round_unique_ads` vs `daily_new_additions` + `images_captured_count`)
      const run = await getScanRun(task.run_id);
      if (run) {
        const nextRoundUnique = run.round_unique_ads + ingested.newlyAddedToRoundUnique;
        const nextDailyAdditions =
          run.daily_new_additions + ingested.newlyAddedToDailyUnique;

        await saveScanRun({
          ...run,
          attempted_pages: run.attempted_pages + 1,
          valid_pages: run.valid_pages + 1,
          pages_scanned: run.pages_scanned + 1,
          pages_with_ads:
            run.pages_with_ads +
            (extraction.outcome === 'SUCCESS_WITH_ADS' ? 1 : 0),
          zero_ads_pages:
            run.zero_ads_pages +
            (extraction.outcome === 'SUCCESS_ZERO_ADS' ? 1 : 0),
          tasks_total: run.tasks_total + (spawnedNextTask ? 1 : 0),
          tasks_completed: run.tasks_completed + 1,
          completed_targets:
            run.completed_targets + (jobCompletedThisTurn ? 1 : 0),
          raw_ads_found: run.raw_ads_found + ingested.insertedObservations,
          round_unique_ads: nextRoundUnique,
          daily_new_additions: nextDailyAdditions,
          unique_ads_found: nextRoundUnique,
          new_listings_found: run.new_listings_found + ingested.newListingsToSystem,
          existing_listings_found:
            run.existing_listings_found + ingested.existingListings,
          duplicate_ads_found:
            run.duplicate_ads_found + ingested.duplicateObservationsToday,
          images_captured_count:
            (run.images_captured_count ?? 0) + ingested.imagesCapturedInBatch,
          duration_ms: Math.max(0, Date.now() - new Date(run.started_at).getTime()),
        });
      }

      // 6. Update Target Health, Image Coverage, Checkpoint & Discovery Score
      if (target) {
        const updatedTarget = applyAdaptiveTargetUpdate(
          target,
          {
            outcome: extraction.outcome,
            pageNumber: task.page_number,
            rawAds: ingested.insertedObservations,
            newlyAddedToDailyUnique: ingested.newlyAddedToDailyUnique,
            newListingsToSystem: ingested.newListingsToSystem,
            newUniqueWithImage: ingested.newUniqueWithImage,
            uniqueShopsOnPage: ingested.uniqueShopsInBatch,
            detectedMaxPages: extraction.diagnostics.max_detected_page,
            durationMs,
            errorReason: null,
            targetStatus: targetNextStatus,
            stopReason: targetStopReason,
          },
          settings
        );
        await upsertScanTarget({
          ...updatedTarget,
          next_page: resetTargetCheckpointToStart
            ? (target.start_page ?? 1)
            : updatedTarget.next_page,
        });
      }

      await saveRuntimeState({ consecutive_errors: 0 });
    } catch (err: unknown) {
      const durationMs = Date.now() - t0;

      // Distinguish intentional Stop/Pause tab cleanup from genuine failures!
      if (err instanceof TabClosedError && err.intentional) {
        await updateScanTask({
          ...task,
          status: 'skipped',
          skip_reason: 'OPERATOR_STOPPED',
          completed_at: nowUtcIso(),
          duration_ms: durationMs,
          error_code: 'TAB_CLEANUP_ON_STOP',
        });
        return;
      }

      const currentState = await getRuntimeState();
      if (currentState.status === 'stopping' || currentState.status === 'stopped') {
        await updateScanTask({
          ...task,
          status: 'skipped',
          skip_reason: 'OPERATOR_STOPPED',
          completed_at: nowUtcIso(),
          duration_ms: durationMs,
        });
        return;
      }

      const isExternalTabClose = err instanceof TabClosedError && !err.intentional;
      const errMsg = err instanceof Error ? err.message : String(err);
      const errCode = isExternalTabClose ? 'SCAN_TAB_CLOSED_EXTERNALLY' : 'NETWORK_OR_TAB_ERROR';

      // Clear stale scanner_tab_id if tab was closed externally so next retry creates a fresh tab
      if (isExternalTabClose) {
        await saveRuntimeState({ scanner_tab_id: null });
      }

      const canRetry = task.attempt_count < task.max_attempts;

      await updateScanTask({
        ...task,
        status: canRetry ? 'pending' : 'failed',
        outcome: 'NETWORK_ERROR',
        completed_at: canRetry ? null : nowUtcIso(),
        duration_ms: durationMs,
        error_code: canRetry ? 'RETRY_SCHEDULED' : errCode,
        error_message: errMsg,
      });

      if (!canRetry) {
        await savePageScanRecord(
          PageScanRecordSchema.parse({
            page_scan_id: `${task.run_id}:${task.task_id}`,
            session_id: task.run_id,
            task_id: task.task_id,
            target_id: task.category_id,
            category: task.category_name,
            source_type: task.source_type,
            keyword: task.source_type === 'search' ? parseEtsyUrl(task.target_url).slugOrQuery : null,
            sort_mode: task.sort_mode,
            market: settings.market,
            page_number: task.page_number,
            detected_page: null,
            expected_url: task.target_url,
            actual_url: task.target_url,
            scanned_at: nowUtcIso(),
            report_date: reportDate,
            result: 'network_error',
            outcome: 'NETWORK_ERROR',
            ads_count: 0,
            organic_count: 0,
            unknown_count: 0,
            has_next_page: false,
            duration_ms: durationMs,
            extractor_version: EXTRACTOR_VERSION,
            error_reason: errMsg,
          })
        );
        await recordPageOutcomeInDailyRollup(reportDate, 'NETWORK_ERROR');
        if (job) {
          await updateScanJob({
            ...job,
            attempted_pages: job.attempted_pages + 1,
            status: 'failed',
            stop_reason: errMsg,
          });
        }
        const run = await getScanRun(task.run_id);
        if (run) {
          await saveScanRun({
            ...run,
            attempted_pages: run.attempted_pages + 1,
            error_pages: run.error_pages + 1,
            tasks_failed: run.tasks_failed + 1,
          });
        }
      }

      await appendLog(
        isExternalTabClose && canRetry ? 'warn' : 'error',
        'engine',
        errCode,
        `Task ${task.task_id} (${task.category_name} p.${task.page_number}): ${errMsg}`,
        {
          url: task.target_url,
          attempt: task.attempt_count,
          run_id: task.run_id,
          round_number: task.round_number,
          target_id: task.category_id,
        }
      );

      const consecutive = currentState.consecutive_errors + 1;
      await saveRuntimeState({
        consecutive_errors: consecutive,
        last_error: errMsg,
      });

      if (consecutive >= settings.max_consecutive_errors) {
        await this.pauseScan(
          `Paused after ${consecutive} consecutive page errors (last: ${errMsg})`
        );
      }
    }
  }

  private async fetchAndExtractTaskPage(
    task: ScanTask,
    settings: CollectorSettings,
    previousPageSignature: string | null
  ): Promise<PageExtractionResult> {
    const defaultSync = settings.backend_enabled ? 'ready_to_sync' : 'local_only';
    const baseContext: ExtractionContext = {
      pageUrl: task.target_url,
      categoryId: task.category_id,
      categoryName: task.category_name,
      sourceType: task.source_type,
      sortMode: task.sort_mode,
      pageNumber: task.page_number,
      previousPageSignature,
      defaultSyncStatus: defaultSync,
      market: settings.market,
      runId: task.run_id,
      taskId: task.task_id,
      collectorId: settings.collector_id,
      reportingTimezone: settings.reporting_timezone,
    };

    if (this.simulationProvider || settings.simulation_fixture_mode) {
      const provided = this.simulationProvider
        ? await this.simulationProvider(task.target_url, task)
        : this.buildBuiltInFixtureHtml(task);
      const html = typeof provided === 'string' ? provided : provided.html;
      const actualUrl =
        typeof provided === 'string'
          ? task.target_url
          : (provided.actualUrl ?? task.target_url);
      const doc = new DOMParser().parseFromString(html, 'text/html');
      return extractAdsFromDocument(doc, { ...baseContext, actualUrl });
    }

    const state = await getRuntimeState();
    const candidateTabId = settings.reuse_scanner_tab ? state.scanner_tab_id : null;

    const loadedTab = await this.adapter.navigateTabAndWait(
      candidateTabId,
      task.target_url,
      {
        active: settings.scanner_tab_active,
        timeoutMs: settings.page_load_timeout_ms,
      }
    );

    await saveRuntimeState({ scanner_tab_id: loadedTab.id });

    try {
      const req: ContentExtractRequest = {
        type: 'ETSY_ADS_EXTRACT_PAGE',
        context: {
          ...baseContext,
          actualUrl: loadedTab.url ?? task.target_url,
        },
        settleDelayMs: settings.render_settle_delay_ms,
        scrollForLazyCards: true,
      };
      const response = await this.adapter.sendTabMessage<
        ContentExtractRequest,
        ContentExtractResponse
      >(loadedTab.id, req, settings.page_load_timeout_ms);

      if (!response || !response.ok) {
        throw new Error(response?.error ?? `Empty response from content script (${EXTRACTOR_VERSION})`);
      }
      return response.result;
    } finally {
      if (!settings.reuse_scanner_tab) {
        await this.adapter.closeTab(loadedTab.id, true);
        await saveRuntimeState({ scanner_tab_id: null });
      }
    }
  }

  private buildBuiltInFixtureHtml(task: ScanTask): string {
    const cards: string[] = [];
    let hash = 0;
    for (let i = 0; i < task.category_id.length; i++) {
      hash = (hash * 31 + task.category_id.charCodeAt(i)) % 900000;
    }
    const sortOffset = task.sort_mode === 'most_recent' ? 500 : 0;
    const isSearch = task.source_type === 'search';

    for (let adIdx = 1; adIdx <= 16; adIdx++) {
      // Ids no real listing has, so a simulated session can be synced to a connection for synthetic data.
      const idNum =
        9_900_000_000_000 + hash * 100 + sortOffset + ((task.page_number - 1) * 10 + adIdx);
      const badgeHtml = isSearch
        ? `<p class="wt-text-caption"><span class="wt-screen-reader-only">Ad from shop PodStudio${(adIdx % 12) + 1}</span><span aria-hidden="true">Ad by Etsy seller</span></p>`
        : `<span>Ad by Etsy seller</span>`;
      cards.push(`
        <div class="v2-listing-card" data-listing-id="${idNum}" data-shop-id="${8000 + (adIdx % 12)}">
          <a class="listing-link" href="https://www.etsy.com/listing/${idNum}/${task.category_id}-item-${adIdx}">
            <img src="https://i.etsystatic.com/mock/il_340x270.${idNum}.jpg" srcset="https://i.etsystatic.com/mock/il_340x270.${idNum}.jpg 340w, https://i.etsystatic.com/mock/il_570xN.${idNum}.jpg 570w" alt="" />
            <h3 class="v2-listing-card__title">${task.category_name} Sponsored Design #${adIdx}</h3>
            ${badgeHtml}
            <p class="shop-name" data-shop-name="PodStudio${(adIdx % 12) + 1}">PodStudio${(adIdx % 12) + 1}</p>
            <p><span class="currency-symbol">$</span><span class="currency-value">${(18.99 + (adIdx % 9)).toFixed(2)}</span></p>
          </a>
        </div>`);
    }
    return `<!doctype html><html><body>
      <div class="wt-action-group"><button>Filter</button></div>
      ${cards.join('')}
      <nav data-clg-id="WtPagination" aria-label="Pagination">
        <a aria-current="page" data-page="${task.page_number}" href="${task.target_url}">${task.page_number}</a>
        <a data-page="${task.page_number + 1}" href="?page=${task.page_number + 1}">Next</a>
      </nav>
    </body></html>`;
  }

  private async skipLegacyPreQueuedHigherPages(
    completedTask: ScanTask,
    reason: 'PAGINATION_END',
    reportDate: string
  ): Promise<void> {
    const pendingInRun = await getScanTasks({ runId: completedTask.run_id });
    let skipped = 0;
    for (const candidate of pendingInRun) {
      if (
        candidate.status === 'pending' &&
        candidate.category_id === completedTask.category_id &&
        candidate.sort_mode === completedTask.sort_mode &&
        candidate.page_number > completedTask.page_number
      ) {
        await updateScanTask({
          ...candidate,
          status: 'skipped',
          skip_reason: reason,
          completed_at: nowUtcIso(),
          error_code: reason,
        });
        skipped++;
      }
    }
    if (skipped > 0) {
      await recordPageOutcomeInDailyRollup(reportDate, 'SUCCESS_ZERO_ADS', skipped);
    }
  }

  /**
   * Section 7: Evaluates accurate terminal RunStatus & CompletionReason (never false COMPLETED!).
   */
  private async completeActiveRun(
    runId: string | null,
    explicitReason: CompletionReason | null,
    explicitMessage: string | null
  ): Promise<void> {
    if (runId) {
      const run = await getScanRun(runId);
      const jobs = await getJobsForRun(runId);

      if (run) {
        let finalStatus: RunStatus = 'completed';
        let finalReason: CompletionReason = explicitReason ?? 'COMPLETED_AS_PLANNED';
        let stopMessage = explicitMessage;

        const hasFailedJobsOrTasks =
          run.error_pages > 0 ||
          run.tasks_failed > 0 ||
          jobs.some((j) => j.status === 'failed');
        const allEndedByPagination =
          jobs.length > 0 &&
          jobs.every((j) => j.stop_reason === 'PAGINATION_END');

        if (run.attempted_pages > 0 && run.valid_pages === 0) {
          finalStatus = 'failed';
          finalReason = 'FAILED';
          stopMessage =
            stopMessage ??
            `All ${run.attempted_pages} attempted page(s) failed validation or extraction.`;
        } else if (hasFailedJobsOrTasks && !explicitReason) {
          finalStatus = 'partially_completed';
          finalReason = 'PARTIALLY_COMPLETED';
          stopMessage =
            stopMessage ??
            `Partially completed: ${run.valid_pages} valid pages, ${run.error_pages} error pages.`;
        } else if (!explicitReason && allEndedByPagination) {
          finalStatus = 'completed';
          finalReason = 'COMPLETED_PAGINATION_END';
          stopMessage = 'Completed all available pages across targets (pagination end).';
        } else if (!explicitReason) {
          finalStatus = 'completed';
          finalReason = 'COMPLETED_AS_PLANNED';
          stopMessage = `Completed planned scan (${run.valid_pages} valid pages).`;
        }

        const completedTargetsCount = new Set(
          jobs.filter((j) => j.status === 'completed').map((j) => j.category_id)
        ).size;

        await saveScanRun({
          ...run,
          status: finalStatus,
          completion_reason: finalReason,
          completed_targets: Math.max(run.completed_targets, completedTargetsCount),
          ended_at: nowUtcIso(),
          duration_ms: Math.max(0, Date.now() - new Date(run.started_at).getTime()),
          stop_reason: stopMessage ?? finalReason,
        });
      }
    }

    await this.releaseScannerTab(true);
    const currentState = await getRuntimeState();

    await saveRuntimeState({
      status: currentState.safety_lock_active ? 'safety_paused' : 'idle',
      active_run_id: null,
      active_runner_token: null,
      current_job_id: null,
      current_task_id: null,
      current_target_id: null,
      current_category_name: null,
      current_page: 0,
      current_target_max_pages: 0,
    });

    await appendLog(
      'info',
      'engine',
      'RUN_FINALIZED',
      `Run finalized (${explicitReason ?? 'QUEUE_DRAINED'}): ${explicitMessage ?? 'Done'}`,
      { run_id: runId }
    );

    if (runId) this.announceSessionEnd(runId, 'completed');
  }

  private async markActiveTargetStopped(
    targetId: string | null,
    status: TargetRunStatus,
    reason: string
  ): Promise<void> {
    if (!targetId) return;
    const all = await getAllScanTargets();
    const found = all.find((t) => t.id === targetId);
    if (found) {
      await upsertScanTarget({
        ...found,
        last_status: status,
        last_stop_reason: reason,
      });
    }
  }

  private async releaseScannerTab(intentional = true): Promise<void> {
    const state = await getRuntimeState();
    if (state.scanner_tab_id !== null) {
      const id = state.scanner_tab_id;
      await saveRuntimeState({ scanner_tab_id: null });
      await this.adapter.closeTab(id, intentional);
    }
  }
}
