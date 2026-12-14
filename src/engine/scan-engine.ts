import { getBrowserAdapter, type BrowserAdapter } from '../adapters/browser-adapter';
import type { ContentExtractRequest, ContentExtractResponse } from '../entrypoints/etsy.content';
import {
  extractAdsFromDocument,
  type ExtractionContext,
  type PageExtractionResult,
} from '../extractor/page-extractor';
import { ingestObservationsBatch } from '../pipeline/deduplicator';
import {
  appendLog,
  cancelPendingTasksForStop,
  claimNextPendingTask,
  enqueueScanTasks,
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getRunsForDate,
  getRuntimeState,
  getScanRun,
  getScanTasks,
  getSettings,
  recoverOrphanedRunningTasks,
  saveRuntimeState,
  saveScanRun,
  updateScanTask,
  upsertScanTarget,
} from '../storage/repositories';
import type { CollectorSettings, ScanTask } from '../types/schemas';
import {
  getTodayReportDate,
  isWithinOperatingHours,
  nowUtcIso,
} from '../utils/time';
import { applyAdaptiveTargetUpdate } from './adaptive-discovery';
import { buildRoundRunAndTasks } from './scheduler';

export const ALARM_SCHEDULER_TICK = 'etsy_ads_scheduler_tick';
export const ALARM_SYNC_AND_MAINTENANCE = 'etsy_ads_sync_maintenance';

export type SimulationPageProvider = (
  url: string,
  task: ScanTask
) => Promise<string> | string;

/**
 * Persistent Cross-Browser Scan Engine.
 *
 * Key reliability guarantees (Section 8, 19, 20):
 * - Persists queue & checkpoints in IndexedDB before and after every task transition.
 * - Survives Chrome MV3 service worker suspension & browser restarts via `initializeAndRecover()`.
 * - Reuses or cleans up scanner tab strictly in `finally` blocks so tab count never leaks.
 * - Immediately pauses on CAPTCHA / HTTP 429 / 403 (`paused_safety`) and requires operator confirmation.
 * - Enforces daily unique target, daily page budget, and allowed operating hours.
 */
export class ScanEngine {
  private activeLoopPromise: Promise<void> | null = null;
  private simulationProvider: SimulationPageProvider | null = null;
  private onRunCompletedHook?: (runId: string) => Promise<void>;

  constructor(private readonly adapter: BrowserAdapter = getBrowserAdapter()) {}

  setSimulationPageProvider(provider: SimulationPageProvider | null): void {
    this.simulationProvider = provider;
  }

  setOnRunCompletedHook(hook: (runId: string) => Promise<void>): void {
    this.onRunCompletedHook = hook;
  }

  async initializeAndRecover(): Promise<void> {
    await ensureSeedScanTargets();
    const settings = await getSettings();

    // Register cross-browser periodic alarms (no reliance on setInterval)
    await this.adapter.createAlarm(ALARM_SCHEDULER_TICK, { periodInMinutes: 1 });
    await this.adapter.createAlarm(ALARM_SYNC_AND_MAINTENANCE, {
      periodInMinutes: Math.max(1, settings.heartbeat_interval_minutes),
    });

    const state = await getRuntimeState();
    const recovered = await recoverOrphanedRunningTasks(0);

    if (recovered.requeued > 0 || recovered.failed > 0) {
      await appendLog(
        'warn',
        'engine',
        'CRASH_RECOVERY',
        `Recovered orphaned tasks after restart (requeued=${recovered.requeued}, failed=${recovered.failed})`
      );
    }

    if (state.status === 'running') {
      await appendLog(
        'info',
        'engine',
        'AUTO_RESUME',
        'Resuming active scan queue after worker wakeup/restart'
      );
      void this.processQueueLoop();
    }
  }

  async startScan(options?: {
    trigger?: 'manual' | 'scheduled' | 'continuous';
    modeFilter?: 'all' | 'discovery' | 'tracking';
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    const settings = await getSettings();
    const state = await getRuntimeState();

    if (state.status === 'paused_safety') {
      return {
        ok: false,
        message: `Safety block active (${state.safety_block_reason ?? 'Access restricted'}). Acknowledge & clear safety block before starting.`,
      };
    }

    if (state.status === 'running' && this.activeLoopPromise) {
      return { ok: true, message: 'Scan is already running', runId: state.active_run_id ?? undefined };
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
      settings.daily_page_budget - dailyStats.pages_scanned
    );
    if (remainingPageBudget <= 0) {
      return {
        ok: false,
        message: `Daily page budget (${settings.daily_page_budget}) exhausted for ${reportDate}.`,
      };
    }

    const runsToday = await getRunsForDate(reportDate);
    const roundNumber = runsToday.length + 1;
    const targets = await getAllScanTargets();

    const { run, tasks } = buildRoundRunAndTasks({
      targets,
      settings,
      roundNumber,
      reportDate,
      trigger: options?.trigger ?? 'manual',
      modeFilter: options?.modeFilter ?? 'all',
      remainingPageBudget,
    });

    if (tasks.length === 0) {
      return {
        ok: false,
        message: 'No enabled scan targets eligible for scanning right now.',
      };
    }

    await saveScanRun(run);
    await enqueueScanTasks(tasks);

    await saveRuntimeState({
      status: 'running',
      active_run_id: run.run_id,
      current_round: roundNumber,
      consecutive_errors: 0,
      safety_block_reason: null,
      last_error: null,
    });

    await appendLog(
      'info',
      'engine',
      'RUN_STARTED',
      `Started Round #${roundNumber} (${run.run_id}) with ${tasks.length} page tasks`
    );

    void this.processQueueLoop();
    return { ok: true, message: `Started Round #${roundNumber}`, runId: run.run_id };
  }

  async pauseScan(reason = 'Paused by operator', isSafetyBlock = false): Promise<void> {
    const state = await getRuntimeState();
    const nextStatus = isSafetyBlock ? 'paused_safety' : 'paused';

    await saveRuntimeState({
      status: nextStatus,
      safety_block_reason: isSafetyBlock ? reason : state.safety_block_reason,
      last_error: isSafetyBlock ? reason : state.last_error,
    });

    if (state.active_run_id) {
      const run = await getScanRun(state.active_run_id);
      if (run && run.status === 'running') {
        await saveScanRun({
          ...run,
          status: isSafetyBlock ? 'paused_safety' : 'paused',
          stop_reason: reason,
        });
      }
    }

    await this.releaseScannerTab();
    await appendLog(
      isSafetyBlock ? 'safety' : 'info',
      'engine',
      isSafetyBlock ? 'SAFETY_PAUSE' : 'PAUSED',
      reason
    );
  }

  async resumeScan(acknowledgeSafety = false): Promise<{ ok: boolean; message: string }> {
    const state = await getRuntimeState();
    if (state.status === 'paused_safety' && !acknowledgeSafety) {
      return {
        ok: false,
        message: 'Operator must explicitly confirm access permission before resuming after a safety pause.',
      };
    }

    await recoverOrphanedRunningTasks(0);

    if (state.active_run_id) {
      const run = await getScanRun(state.active_run_id);
      if (run && (run.status === 'paused' || run.status === 'paused_safety')) {
        await saveScanRun({ ...run, status: 'running', stop_reason: null });
      }
    }

    await saveRuntimeState({
      status: 'running',
      safety_block_reason: null,
      consecutive_errors: 0,
    });

    await appendLog('info', 'engine', 'RESUMED', 'Resumed scan queue');
    void this.processQueueLoop();
    return { ok: true, message: 'Scan resumed' };
  }

  async stopScan(reason = 'Stopped by operator'): Promise<void> {
    const state = await getRuntimeState();
    await cancelPendingTasksForStop(state.active_run_id);
    await recoverOrphanedRunningTasks(0);

    if (state.active_run_id) {
      const run = await getScanRun(state.active_run_id);
      if (run) {
        await saveScanRun({
          ...run,
          status: 'stopped',
          ended_at: nowUtcIso(),
          stop_reason: reason,
        });
      }
    }

    await this.releaseScannerTab();
    await saveRuntimeState({
      status: 'stopped',
      active_run_id: null,
      current_task_id: null,
      current_category_name: null,
    });

    await appendLog('info', 'engine', 'STOPPED', reason);
  }

  /**
   * Periodic alarm handler: checks watchdog for hung tasks and starts scheduled rounds.
   */
  async handleSchedulerTick(): Promise<void> {
    const settings = await getSettings();
    const state = await getRuntimeState();

    // 1. Watchdog for hung tasks
    if (state.status === 'running') {
      const recovered = await recoverOrphanedRunningTasks(settings.watchdog_stale_task_ms);
      if (recovered.requeued > 0 || recovered.failed > 0) {
        await appendLog(
          'warn',
          'watchdog',
          'STALE_TASK_RECOVERED',
          `Watchdog recovered hung tasks (requeued=${recovered.requeued}, failed=${recovered.failed})`
        );
      }
      if (!this.activeLoopPromise) {
        void this.processQueueLoop();
      }
      return;
    }

    // Never auto-start if paused by operator or safety block
    if (state.status === 'paused' || state.status === 'paused_safety') {
      return;
    }

    // 2. Scheduled or Continuous round trigger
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
      if (runsToday.length >= settings.rounds_per_day) return;
      const latestRun = runsToday.sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
      if (latestRun?.ended_at) {
        const elapsedMin = (Date.now() - new Date(latestRun.ended_at).getTime()) / 60_000;
        if (elapsedMin < settings.round_interval_minutes) {
          return;
        }
      }
      await this.startScan({ trigger: 'scheduled' });
    } else if (settings.schedule_mode === 'continuous') {
      await this.startScan({ trigger: 'continuous' });
    }
  }

  /**
   * Drains the persistent IndexedDB queue sequentially (or bounded by concurrency),
   * persisting checkpoints after each page and stopping cleanly if paused/stopped/target met.
   */
  async processQueueLoop(): Promise<void> {
    if (this.activeLoopPromise) {
      return this.activeLoopPromise;
    }

    this.activeLoopPromise = this.runQueueLoopInternal().finally(() => {
      this.activeLoopPromise = null;
    });

    return this.activeLoopPromise;
  }

  private async runQueueLoopInternal(): Promise<void> {
    try {
      while (true) {
        const state = await getRuntimeState();
        if (state.status !== 'running') {
          break;
        }

        const settings = await getSettings();

        // Check operating window
        if (
          !isWithinOperatingHours(
            settings.allowed_start_hour,
            settings.allowed_end_hour,
            settings.reporting_timezone
          )
        ) {
          await this.pauseScan('Outside allowed operating hours', false);
          break;
        }

        // Check daily target & page budget before claiming next task
        const reportDate = getTodayReportDate(settings.reporting_timezone);
        const dailyStats = await getDailyStatsSummary(reportDate);

        if (
          settings.stop_on_target_reached &&
          dailyStats.daily_unique_ads >= settings.daily_unique_ads_target
        ) {
          await this.completeActiveRun(
            state.active_run_id,
            `DAILY_TARGET_REACHED (${dailyStats.daily_unique_ads}/${settings.daily_unique_ads_target})`
          );
          break;
        }

        if (dailyStats.pages_scanned >= settings.daily_page_budget) {
          await this.completeActiveRun(
            state.active_run_id,
            `DAILY_PAGE_BUDGET_REACHED (${dailyStats.pages_scanned}/${settings.daily_page_budget})`
          );
          break;
        }

        const task = await claimNextPendingTask();
        if (!task) {
          await this.completeActiveRun(state.active_run_id, 'QUEUE_COMPLETED');
          break;
        }

        await saveRuntimeState({
          current_task_id: task.task_id,
          current_category_name: `${task.category_name} (p.${task.page_number}, ${task.sort_mode})`,
        });

        await this.executeSingleTask(task, settings);

        // Polite jittered delay between pages (skipped in deterministic simulation mode)
        const afterState = await getRuntimeState();
        if (afterState.status === 'running' && !this.simulationProvider) {
          const minD = settings.min_delay_between_pages_ms;
          const maxD = Math.max(minD, settings.max_delay_between_pages_ms);
          const jitter = minD + Math.floor(Math.random() * (maxD - minD + 1));
          await new Promise((r) => setTimeout(r, jitter));
        }
      }
    } finally {
      const finalState = await getRuntimeState();
      if (finalState.status !== 'running') {
        await this.releaseScannerTab();
      }
    }
  }

  private async executeSingleTask(task: ScanTask, settings: CollectorSettings): Promise<void> {
    const t0 = Date.now();
    try {
      const extraction = await this.fetchAndExtractTaskPage(task, settings);

      // 1. Immediate Compliance & Safety Halt (CAPTCHA, 429, 403)
      if (extraction.safety.blocked) {
        await updateScanTask({
          ...task,
          status: 'paused',
          completed_at: nowUtcIso(),
          duration_ms: Date.now() - t0,
          error_code: extraction.safety.code,
          error_message: extraction.safety.message,
        });

        if (settings.pause_on_captcha_or_rate_limit) {
          await this.pauseScan(
            `${extraction.safety.code}: ${extraction.safety.message}`,
            true
          );
        }
        return;
      }

      // 2. Persist observations & deduplicate across 3 levels
      const ingested = await ingestObservationsBatch(extraction.observations);
      const durationMs = Date.now() - t0;

      // 3. Mark task completed
      await updateScanTask({
        ...task,
        status: 'completed',
        completed_at: nowUtcIso(),
        duration_ms: durationMs,
        ads_found: ingested.insertedObservations,
        organic_found: extraction.organic_count,
        unknown_found: extraction.unknown_count,
        new_listings_found: ingested.newListingsToSystem,
        error_code: null,
        error_message: null,
      });

      // 4. If page had no next page or was empty, skip remaining higher page tasks for same category+sort in this run!
      if (!extraction.has_next_page || extraction.is_empty_results) {
        await this.skipRemainingPagesForTarget(task);
      }

      // 5. Update Run statistics
      const run = await getScanRun(task.run_id);
      if (run) {
        await saveScanRun({
          ...run,
          pages_scanned: run.pages_scanned + 1,
          tasks_completed: run.tasks_completed + 1,
          raw_ads_found: run.raw_ads_found + ingested.insertedObservations,
          unique_ads_found: run.unique_ads_found + ingested.newlyAddedToDailyUnique,
          new_listings_found: run.new_listings_found + ingested.newListingsToSystem,
          existing_listings_found: run.existing_listings_found + ingested.existingListings,
          duplicate_ads_found: run.duplicate_ads_found + ingested.duplicateObservationsToday,
        });
      }

      // 6. Update Category / Adaptive Discovery statistics
      const targets = await getAllScanTargets();
      const target = targets.find((t) => t.id === task.category_id);
      if (target) {
        const updatedTarget = applyAdaptiveTargetUpdate(
          target,
          {
            rawAds: ingested.insertedObservations,
            newlyAddedToDailyUnique: ingested.newlyAddedToDailyUnique,
            newListingsToSystem: ingested.newListingsToSystem,
            durationMs,
            hadError: false,
          },
          settings
        );
        await upsertScanTarget(updatedTarget);
      }

      await saveRuntimeState({ consecutive_errors: 0 });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - t0;
      const canRetry = task.attempt_count < task.max_attempts;

      await updateScanTask({
        ...task,
        status: canRetry ? 'pending' : 'failed',
        completed_at: canRetry ? null : nowUtcIso(),
        duration_ms: durationMs,
        error_code: canRetry ? 'RETRY_SCHEDULED' : 'TASK_FAILED',
        error_message: errMsg,
      });

      if (!canRetry) {
        const run = await getScanRun(task.run_id);
        if (run) {
          await saveScanRun({
            ...run,
            tasks_failed: run.tasks_failed + 1,
          });
        }
      }

      await appendLog('error', 'engine', 'TASK_ERROR', `Task ${task.task_id} failed: ${errMsg}`, {
        url: task.target_url,
        attempt: task.attempt_count,
      });

      const state = await getRuntimeState();
      const consecutive = state.consecutive_errors + 1;
      await saveRuntimeState({
        consecutive_errors: consecutive,
        last_error: errMsg,
      });

      if (consecutive >= settings.max_consecutive_errors) {
        await this.pauseScan(
          `Paused after ${consecutive} consecutive page errors (last: ${errMsg})`,
          false
        );
      }
    }
  }

  private async fetchAndExtractTaskPage(
    task: ScanTask,
    settings: CollectorSettings
  ): Promise<PageExtractionResult> {
    const context: ExtractionContext = {
      pageUrl: task.target_url,
      categoryId: task.category_id,
      categoryName: task.category_name,
      sourceType: task.source_type,
      sortMode: task.sort_mode,
      pageNumber: task.page_number,
      market: settings.market,
      runId: task.run_id,
      taskId: task.task_id,
      collectorId: settings.collector_id,
      reportingTimezone: settings.reporting_timezone,
    };

    // Fixture / Simulation mode for safe offline testing & soak benchmarks
    if (this.simulationProvider || settings.simulation_fixture_mode) {
      const html = this.simulationProvider
        ? await this.simulationProvider(task.target_url, task)
        : this.buildBuiltInFixtureHtml(task);
      const doc = new DOMParser().parseFromString(html, 'text/html');
      return extractAdsFromDocument(doc, context);
    }

    // Real Browser Tab Extraction via Content Script
    let tabId: number | null = null;
    const state = await getRuntimeState();

    if (settings.reuse_scanner_tab && state.scanner_tab_id !== null) {
      const existingTab = await this.adapter.getTab(state.scanner_tab_id);
      if (existingTab) {
        tabId = existingTab.id;
        await this.adapter.updateTab(tabId, task.target_url);
      }
    }

    if (tabId === null) {
      const created = await this.adapter.createTab(task.target_url, settings.scanner_tab_active);
      tabId = created.id;
      await saveRuntimeState({ scanner_tab_id: tabId });
    }

    try {
      await this.adapter.waitForTabComplete(tabId, settings.page_load_timeout_ms);
      const req: ContentExtractRequest = {
        type: 'ETSY_ADS_EXTRACT_PAGE',
        context,
        settleDelayMs: settings.render_settle_delay_ms,
        scrollForLazyCards: true,
      };
      const response = await this.adapter.sendTabMessage<
        ContentExtractRequest,
        ContentExtractResponse
      >(tabId, req, settings.page_load_timeout_ms);

      if (!response || !response.ok) {
        throw new Error(response?.error ?? 'Empty response from content script');
      }
      return response.result;
    } finally {
      if (!settings.reuse_scanner_tab && tabId !== null) {
        await this.adapter.closeTab(tabId);
        await saveRuntimeState({ scanner_tab_id: null });
      }
    }
  }

  private buildBuiltInFixtureHtml(task: ScanTask): string {
    // Deterministic built-in fixture generator when operator runs safe UI dry-run mode
    const cards: string[] = [];
    let hash = 0;
    for (let i = 0; i < task.category_id.length; i++) {
      hash = (hash * 31 + task.category_id.charCodeAt(i)) % 900000;
    }
    const sortOffset = task.sort_mode === 'most_recent' ? 500 : 0;
    for (let adIdx = 1; adIdx <= 16; adIdx++) {
      // Simulate realistic overlap (~35% overlap across pages/rounds)
      const idNum = 1500000000 + hash * 100 + sortOffset + ((task.page_number - 1) * 10 + adIdx);
      cards.push(`
        <div class="v2-listing-card" data-listing-id="${idNum}" data-shop-id="${8000 + (adIdx % 12)}">
          <a class="listing-link" href="https://www.etsy.com/listing/${idNum}/${task.category_id}-item-${adIdx}">
            <h3 class="v2-listing-card__title">${task.category_name} Sponsored Design #${adIdx}</h3>
            <span>Ad by Etsy seller</span>
            <p class="shop-name" data-shop-name="PodStudio${(adIdx % 12) + 1}">PodStudio${(adIdx % 12) + 1}</p>
            <p><span class="currency-symbol">$</span><span class="currency-value">${(18.99 + (adIdx % 9)).toFixed(2)}</span></p>
          </a>
        </div>`);
    }
    return `<!doctype html><html><body>${cards.join('')}<nav data-clg-id="WtPagination"><a href="?page=${task.page_number + 1}">Next</a></nav></body></html>`;
  }

  private async skipRemainingPagesForTarget(completedTask: ScanTask): Promise<void> {
    const pendingInRun = await getScanTasks({ status: 'pending' });
    for (const candidate of pendingInRun) {
      if (
        candidate.run_id === completedTask.run_id &&
        candidate.category_id === completedTask.category_id &&
        candidate.sort_mode === completedTask.sort_mode &&
        candidate.page_number > completedTask.page_number
      ) {
        await updateScanTask({
          ...candidate,
          status: 'skipped',
          completed_at: nowUtcIso(),
          error_code: 'NO_MORE_PAGES',
        });
      }
    }
  }

  private async completeActiveRun(runId: string | null, reason: string): Promise<void> {
    await cancelPendingTasksForStop(runId);

    if (runId) {
      const run = await getScanRun(runId);
      if (run) {
        await saveScanRun({
          ...run,
          status: 'completed',
          ended_at: nowUtcIso(),
          stop_reason: reason,
        });
      }
    }

    await this.releaseScannerTab();
    await saveRuntimeState({
      status: 'idle',
      active_run_id: null,
      current_task_id: null,
      current_category_name: null,
    });

    await appendLog('info', 'engine', 'RUN_COMPLETED', `Scan run completed: ${reason}`);

    if (runId && this.onRunCompletedHook) {
      await this.onRunCompletedHook(runId);
    }
  }

  private async releaseScannerTab(): Promise<void> {
    const state = await getRuntimeState();
    if (state.scanner_tab_id !== null) {
      await this.adapter.closeTab(state.scanner_tab_id);
      await saveRuntimeState({ scanner_tab_id: null });
    }
  }
}
