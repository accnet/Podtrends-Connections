import {
  broadcastSessionUpdate,
  requestTabContent,
} from './messaging';
import {
  registerSessionCompletionHook,
  startNewCollection,
} from './session-manager';
import {
  downloadSessionCsv,
  downloadSessionZip,
} from '../exporters/download';
import {
  appendLog,
  applySnapshotRetention,
  deleteSchedule,
  findAnyRunningSession,
  getSchedule,
  listSchedules,
  saveSchedule,
} from '../storage/repositories';
import { getDB } from '../storage/db';
import type {
  BlockReason,
  CollectionSession,
  PageValidationResult,
  ScheduleJobConfig,
} from '../types/models';

export const SCHEDULE_ALARM_PREFIX = 'mc_schedule_';
export const WATCHDOG_ALARM_NAME = 'mc_scheduler_watchdog';
export const BATCH_COOLDOWN_ALARM_NAME = 'mc_batch_cooldown';
const BATCH_STATE_META_KEY = 'batch_cloudflare_test_state';

export interface BatchSessionRunSummary {
  runIndex: number;
  snapshotId: string | null;
  status: 'completed' | 'blocked' | 'failed';
  blockReason: BlockReason;
  completedPages: number;
  totalRecords: number;
  finishedAt: string;
}

export interface BatchTestState {
  active: boolean;
  targetUrl: string;
  totalSessions: number;
  currentRunIndex: number;
  pagesPerSession: number;
  cooldownSeconds: number;
  startedAt: string;
  finishedAt: string | null;
  haltedByChallenge: boolean;
  haltReason: string | null;
  runs: BatchSessionRunSummary[];
}

let batchCooldownTimer: ReturnType<typeof setTimeout> | null = null;
let batchLaunchMutex = false;

export async function getBatchTestState(): Promise<BatchTestState | null> {
  const db = await getDB();
  const rec = await db.get('meta', BATCH_STATE_META_KEY);
  return (rec?.value as BatchTestState | undefined) ?? null;
}

async function saveBatchTestState(state: BatchTestState | null): Promise<void> {
  const db = await getDB();
  await db.put('meta', { key: BATCH_STATE_META_KEY, value: state });
}

let schedulerExecutionLock = false;

/**
 * Computes the next trigger timestamp (epoch ms) for a schedule config.
 */
export function computeNextScheduleRunMs(
  job: ScheduleJobConfig,
  nowMs = Date.now(),
): number {
  if (job.interval_type === 'daily_time') {
    const [hhStr, mmStr] = (job.daily_time_utc || '02:00').split(':');
    const hh = Math.min(23, Math.max(0, Number.parseInt(hhStr || '2', 10) || 0));
    const mm = Math.min(59, Math.max(0, Number.parseInt(mmStr || '0', 10) || 0));

    const candidate = new Date(nowMs);
    candidate.setUTCHours(hh, mm, 0, 0);
    if (candidate.getTime() <= nowMs + 5000) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
    return candidate.getTime();
  }

  const intervalMinutes = Math.max(5, job.interval_minutes || 60);
  if (job.last_run_at) {
    const lastMs = new Date(job.last_run_at).getTime();
    if (Number.isFinite(lastMs)) {
      const nextFromLast = lastMs + intervalMinutes * 60_000;
      if (nextFromLast > nowMs + 5000) {
        return nextFromLast;
      }
    }
  }

  return nowMs + intervalMinutes * 60_000;
}

/**
 * Restores and reconciles `chrome.alarms` for all enabled schedules on Ubuntu 24/7 Chrome startup or schedule edits.
 */
export async function syncAllScheduleAlarms(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms) return;

  const jobs = await listSchedules();
  const existingAlarms = await chrome.alarms.getAll();

  const activeAlarmNames = new Set<string>([WATCHDOG_ALARM_NAME]);
  for (const job of jobs) {
    const alarmName = `${SCHEDULE_ALARM_PREFIX}${job.id}`;
    if (!job.enabled) {
      await chrome.alarms.clear(alarmName);
      if (job.next_run_at !== null) {
        job.next_run_at = null;
        await saveSchedule(job);
      }
      continue;
    }

    activeAlarmNames.add(alarmName);
    const nextMs = computeNextScheduleRunMs(job);
    job.next_run_at = new Date(nextMs).toISOString();
    await saveSchedule(job);

    if (job.interval_type === 'interval_minutes') {
      chrome.alarms.create(alarmName, {
        when: nextMs,
        periodInMinutes: Math.max(5, job.interval_minutes || 60),
      });
    } else {
      chrome.alarms.create(alarmName, {
        when: nextMs,
        periodInMinutes: 24 * 60,
      });
    }
  }

  // Clear orphaned schedule alarms
  for (const al of existingAlarms) {
    if (
      al.name.startsWith(SCHEDULE_ALARM_PREFIX) &&
      !activeAlarmNames.has(al.name)
    ) {
      await chrome.alarms.clear(al.name);
    }
  }

  // Ensure lightweight 15-minute watchdog alarm stays active on 24/7 browser
  chrome.alarms.create(WATCHDOG_ALARM_NAME, { periodInMinutes: 15 });
}

function tabUrlMatchesExpectedPage(
  actualUrlRaw: string | undefined,
  expectedUrlRaw: string,
): boolean {
  if (!actualUrlRaw) return false;
  try {
    const actual = new URL(actualUrlRaw);
    const expected = new URL(expectedUrlRaw);
    const actualPage = actual.searchParams.get('page') || '1';
    const expectedPage = expected.searchParams.get('page') || '1';
    return actual.origin === expected.origin && actualPage === expectedPage;
  } catch {
    return false;
  }
}

async function waitForTabComplete(
  tabId: number,
  expectedUrl?: string,
  timeoutMs = 35000,
): Promise<boolean> {
  const isTestEnv =
    typeof process !== 'undefined' && Boolean(process.env?.VITEST);
  const pollIntervalMs = isTestEnv ? 20 : 500;
  const settleMs = isTestEnv ? 20 : 700;
  const expectedPage = (() => {
    if (!expectedUrl) return 1;
    try {
      return Number(new URL(expectedUrl).searchParams.get('page') || '1') || 1;
    } catch {
      return 1;
    }
  })();

  // Brief initial pause so Chrome commits the navigation away from any prior page
  await new Promise((r) => setTimeout(r, isTestEnv ? 15 : 350));

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let current: chrome.tabs.Tab;
    try {
      current = await chrome.tabs.get(tabId);
    } catch {
      return false;
    }

    const urlMatches =
      !expectedUrl || tabUrlMatchesExpectedPage(current.url, expectedUrl);

    if (current.status === 'complete' && urlMatches) {
      await new Promise((r) => setTimeout(r, settleMs));
      return true;
    }

    // Third-party analytics/ad pixels on Redbubble often keep tab.status === 'loading' > 25s
    // long after DOM + product cards + content.js are ready. Probe content script directly!
    if (urlMatches && (isTestEnv || Date.now() - start >= 1500)) {
      const inspect = await requestTabContent<PageValidationResult>(tabId, {
        type: 'CS_INSPECT_PAGE',
      });
      if (
        inspect.ok &&
        inspect.data &&
        (inspect.data.blocked ||
          (inspect.data.valid &&
            (!inspect.data.context ||
              inspect.data.context.page === expectedPage)))
      ) {
        return true;
      }
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  // If subresources are still loading after timeoutMs, keep proceeding as long as the tab is alive
  // so startNewCollection runs CS_EXTRACT_PAGE and reports exact DOM state instead of a blind timeout.
  try {
    const alive = await chrome.tabs.get(tabId);
    return Boolean(alive && alive.id !== undefined);
  } catch {
    return false;
  }
}

async function openOrReuseScheduleTab(
  targetUrl: string,
  preferActiveFocus = false,
): Promise<number | null> {
  const existingRbTabs = await chrome.tabs.query({
    url: ['*://*.redbubble.com/*'],
  });
  const candidateTab =
    existingRbTabs.find((t) => t.active && !t.discarded && t.id !== undefined) ??
    existingRbTabs.find((t) => !t.discarded && t.id !== undefined) ??
    existingRbTabs.find((t) => t.id !== undefined);

  if (candidateTab?.id !== undefined) {
    const tabId = candidateTab.id;
    await chrome.tabs.update(
      tabId,
      preferActiveFocus ? { url: targetUrl, active: true } : { url: targetUrl },
    );
    const ok = await waitForTabComplete(tabId, targetUrl);
    return ok ? tabId : null;
  }

  const created = await chrome.tabs.create({
    url: targetUrl,
    active: preferActiveFocus,
  });
  if (created.id === undefined) return null;
  const ok = await waitForTabComplete(created.id, targetUrl);
  return ok ? created.id : null;
}

/**
 * Executes a scheduled collection job safely:
 * - Enforces source permission confirmation.
 * - Never overlaps with an already running session.
 * - Automatically stops on Cloudflare/CAPTCHA/403/429 via Session Manager.
 */
export async function executeScheduledJob(
  scheduleId: string,
  trigger: 'alarm' | 'manual_test' = 'alarm',
): Promise<{ ok: boolean; error?: string; snapshotId?: string }> {
  if (schedulerExecutionLock) {
    return {
      ok: false,
      error: 'Scheduler mutex locked: another scheduled job is starting.',
    };
  }

  const job = await getSchedule(scheduleId);
  if (!job) {
    return { ok: false, error: `Schedule ${scheduleId} not found.` };
  }

  if (!job.source_permission_confirmed) {
    job.last_status = 'blocked_permission_unconfirmed';
    job.updated_at = new Date().toISOString();
    await saveSchedule(job);
    await appendLog(
      null,
      'warn',
      `Schedule "${job.name}" skipped: source permission for automated collection is not confirmed.`,
      undefined,
      'scheduler',
    );
    return {
      ok: false,
      error:
        'Source permission confirmation is required before running automated scheduled collection.',
    };
  }

  const running = await findAnyRunningSession();
  if (running) {
    job.last_status = `skipped_overlap (${running.snapshot_id})`;
    job.updated_at = new Date().toISOString();
    await saveSchedule(job);
    await appendLog(
      running.snapshot_id,
      'warn',
      `Schedule "${job.name}" (${trigger}) skipped to prevent overlapping with running session ${running.snapshot_id}.`,
      undefined,
      'scheduler',
    );
    return {
      ok: false,
      error: `Session ${running.snapshot_id} is already running. Overlapping sessions are prevented.`,
    };
  }

  schedulerExecutionLock = true;
  try {
    const nowIso = new Date().toISOString();
    job.last_run_at = nowIso;
    job.last_status = 'starting';
    job.next_run_at = new Date(computeNextScheduleRunMs(job)).toISOString();
    job.updated_at = nowIso;
    await saveSchedule(job);

    await appendLog(
      null,
      'info',
      `Launching scheduled job "${job.name}" (${trigger}) -> ${job.target_url}`,
      undefined,
      'scheduler',
    );

    const tabId = await openOrReuseScheduleTab(job.target_url);
    if (tabId === null) {
      job.last_status = 'failed_tab_load';
      await saveSchedule(job);
      await appendLog(
        null,
        'error',
        `Schedule "${job.name}" failed: target tab timed out loading ${job.target_url}.`,
        undefined,
        'scheduler',
      );
      return { ok: false, error: 'Target tab failed or timed out loading.' };
    }

    const startRes = await startNewCollection({
      tabId,
      captureMode: 'scheduled_auto',
      targetPages: job.target_pages,
      scheduleId: job.id,
      bypassManualAutoFlagForVerifiedSchedule: job.source_permission_confirmed,
    });

    if (!startRes.ok || !startRes.data) {
      job.last_status = `failed: ${startRes.error || 'start error'}`;
      await saveSchedule(job);
      await appendLog(
        null,
        'error',
        `Schedule "${job.name}" halted: ${startRes.error || 'unknown error'}`,
        undefined,
        'scheduler',
      );
      broadcastSessionUpdate(null);
      return { ok: false, error: startRes.error };
    }

    job.last_snapshot_id = startRes.data.snapshot_id;
    job.last_status = `running (${startRes.data.snapshot_id})`;
    await saveSchedule(job);
    broadcastSessionUpdate(startRes.data.snapshot_id);
    return { ok: true, snapshotId: startRes.data.snapshot_id };
  } finally {
    schedulerExecutionLock = false;
  }
}

/**
 * Post-terminal lifecycle hook for scheduled runs AND consecutive N-session Cloudflare batch tests.
 */
export async function handleSessionCompletedForScheduler(
  session: CollectionSession,
): Promise<void> {
  if (session.schedule_id === '__batch_cf_test__') {
    await handleBatchSessionTerminal(session);
    return;
  }

  if (!session.schedule_id) return;
  const job = await getSchedule(session.schedule_id);
  if (!job) return;

  if (session.status === 'paused_blocked') {
    job.last_status = `blocked (${session.block_reason || 'challenge'})`;
    job.last_snapshot_id = session.snapshot_id;
    job.updated_at = new Date().toISOString();
    await saveSchedule(job);
    broadcastSessionUpdate(session.snapshot_id);
    return;
  }

  job.last_status = `completed (${session.total_records} records, ${session.quality_summary?.grade ?? 'ok'})`;
  job.last_snapshot_id = session.snapshot_id;
  job.updated_at = new Date().toISOString();
  await saveSchedule(job);

  if (job.auto_export_format === 'zip' && session.total_records > 0) {
    try {
      await downloadSessionZip(session.snapshot_id, {
        subfolder: 'merch-collector',
      });
    } catch (err) {
      await appendLog(
        session.snapshot_id,
        'error',
        `Scheduled auto-export ZIP failed: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        'scheduler',
      );
    }
  } else if (job.auto_export_format === 'csv' && session.total_records > 0) {
    try {
      await downloadSessionCsv(session.snapshot_id, {
        subfolder: 'merch-collector',
      });
    } catch (err) {
      await appendLog(
        session.snapshot_id,
        'error',
        `Scheduled auto-export CSV failed: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        'scheduler',
      );
    }
  }

  if (job.retention_max_snapshots > 0) {
    const pruned = await applySnapshotRetention(job.retention_max_snapshots);
    if (pruned > 0) {
      await appendLog(
        session.snapshot_id,
        'info',
        `Retention cleanup pruned ${pruned} old snapshot(s) (limit: ${job.retention_max_snapshots}).`,
        undefined,
        'storage',
      );
    }
  }

  broadcastSessionUpdate(session.snapshot_id);
}

async function launchNextBatchRun(state: BatchTestState): Promise<{
  ok: boolean;
  error?: string;
}> {
  const tabId = await openOrReuseScheduleTab(state.targetUrl, true);
  if (tabId === null) {
    state.active = false;
    state.finishedAt = new Date().toISOString();
    state.haltReason = 'Target tab failed or timed out loading.';
    await saveBatchTestState(state);
    await appendLog(
      null,
      'error',
      `[Batch Test ${state.currentRunIndex}/${state.totalSessions}] Aborted: failed to load target tab.`,
      undefined,
      'scheduler',
    );
    broadcastSessionUpdate(null);
    return { ok: false, error: state.haltReason };
  }

  const startRes = await startNewCollection({
    tabId,
    captureMode: 'scheduled_auto',
    targetPages: state.pagesPerSession,
    scheduleId: '__batch_cf_test__',
    bypassManualAutoFlagForVerifiedSchedule: true,
  });

  if (!startRes.ok || !startRes.data) {
    const errMsg = startRes.error || 'Collection rejected on page 1.';
    const hitCfOrChallenge = /cloudflare|captcha|rate limit|429|access denied|403/i.test(
      errMsg,
    );
    state.active = false;
    state.finishedAt = new Date().toISOString();
    state.haltedByChallenge = hitCfOrChallenge;
    state.haltReason = errMsg;
    state.runs.push({
      runIndex: state.currentRunIndex,
      snapshotId: null,
      status: hitCfOrChallenge ? 'blocked' : 'failed',
      blockReason: hitCfOrChallenge ? 'cloudflare_challenge' : 'invalid_page',
      completedPages: 0,
      totalRecords: 0,
      finishedAt: state.finishedAt,
    });
    await saveBatchTestState(state);
    await appendLog(
      null,
      hitCfOrChallenge ? 'warn' : 'error',
      `[Batch Test HALTED at Session ${state.currentRunIndex}/${state.totalSessions}] ${errMsg}`,
      JSON.stringify(state),
      'scheduler',
    );
    broadcastSessionUpdate(null);
    return { ok: false, error: errMsg };
  }

  broadcastSessionUpdate(startRes.data.snapshot_id);
  return { ok: true };
}

async function handleBatchSessionTerminal(
  session: CollectionSession,
): Promise<void> {
  const state = await getBatchTestState();
  if (!state || !state.active) return;

  const completedPages = Object.values(session.pages).filter(
    (p) => p.status === 'completed',
  ).length;
  const nowIso = new Date().toISOString();

  if (session.status === 'paused_blocked') {
    state.active = false;
    state.finishedAt = nowIso;
    state.haltedByChallenge = true;
    state.haltReason = `Blocked by ${session.block_reason || 'challenge'} on Session ${state.currentRunIndex}/${state.totalSessions} (page ${session.current_page}).`;
    state.runs.push({
      runIndex: state.currentRunIndex,
      snapshotId: session.snapshot_id,
      status: 'blocked',
      blockReason: session.block_reason,
      completedPages,
      totalRecords: session.total_records,
      finishedAt: nowIso,
    });
    await saveBatchTestState(state);
    await appendLog(
      session.snapshot_id,
      'warn',
      `[BATCH TEST HALTED] ${state.haltReason} Prior checkpoints preserved.`,
      JSON.stringify(state),
      'scheduler',
    );
    broadcastSessionUpdate(session.snapshot_id);
    return;
  }

  state.runs.push({
    runIndex: state.currentRunIndex,
    snapshotId: session.snapshot_id,
    status: session.status === 'completed' ? 'completed' : 'failed',
    blockReason: null,
    completedPages,
    totalRecords: session.total_records,
    finishedAt: nowIso,
  });

  if (state.currentRunIndex >= state.totalSessions) {
    state.active = false;
    state.finishedAt = nowIso;
    await saveBatchTestState(state);
    const totalPagesAll = state.runs.reduce((acc, r) => acc + r.completedPages, 0);
    const totalRecordsAll = state.runs.reduce((acc, r) => acc + r.totalRecords, 0);
    await appendLog(
      session.snapshot_id,
      'success',
      `[BATCH TEST PASSED] Completed ${state.totalSessions}/${state.totalSessions} consecutive sessions (${totalPagesAll} pages, ${totalRecordsAll} records, 0 Cloudflare challenges).`,
      JSON.stringify(state),
      'scheduler',
    );
    broadcastSessionUpdate(session.snapshot_id);
    return;
  }

  state.currentRunIndex += 1;
  await saveBatchTestState(state);
  const waitMs = Math.max(40, Math.round(state.cooldownSeconds * 1000));
  await appendLog(
    session.snapshot_id,
    'info',
    `[Batch Test] Session ${state.currentRunIndex - 1}/${state.totalSessions} clean. Cooling down ${(waitMs / 1000).toFixed(1)}s before Session ${state.currentRunIndex}/${state.totalSessions}...`,
    undefined,
    'scheduler',
  );
  broadcastSessionUpdate(session.snapshot_id);

  if (batchCooldownTimer) clearTimeout(batchCooldownTimer);
  if (typeof chrome !== 'undefined' && chrome.alarms?.create && waitMs >= 10000) {
    chrome.alarms.create(BATCH_COOLDOWN_ALARM_NAME, {
      when: Date.now() + waitMs,
    });
  }
  batchCooldownTimer = setTimeout(() => {
    void triggerNextBatchRunAfterCooldown();
  }, waitMs);
}

async function triggerNextBatchRunAfterCooldown(): Promise<void> {
  if (batchLaunchMutex) return;
  batchLaunchMutex = true;
  try {
    if (batchCooldownTimer) {
      clearTimeout(batchCooldownTimer);
      batchCooldownTimer = null;
    }
    if (typeof chrome !== 'undefined' && chrome.alarms?.clear) {
      await chrome.alarms.clear(BATCH_COOLDOWN_ALARM_NAME);
    }
    const latest = await getBatchTestState();
    if (!latest || !latest.active) return;
    const running = await findAnyRunningSession();
    if (running) return;
    await launchNextBatchRun(latest);
  } finally {
    batchLaunchMutex = false;
  }
}

export async function startBatchConsecutiveTest(params: {
  targetUrl: string;
  totalSessions?: number;
  pagesPerSession?: number;
  cooldownSeconds?: number;
}): Promise<{ ok: boolean; error?: string; state?: BatchTestState }> {
  const running = await findAnyRunningSession();
  if (running) {
    return {
      ok: false,
      error: `Cannot start batch test while session ${running.snapshot_id} is running.`,
    };
  }

  const totalSessions = Math.min(20, Math.max(1, params.totalSessions ?? 5));
  const pagesPerSession = Math.min(50, Math.max(1, params.pagesPerSession ?? 5));
  const cooldownSeconds = Math.min(300, Math.max(0.05, params.cooldownSeconds ?? 15));

  // Ensure start page=1 on targetUrl
  let normalizedUrl = params.targetUrl;
  try {
    const u = new URL(params.targetUrl);
    u.searchParams.set('page', '1');
    normalizedUrl = u.href;
  } catch {
    return { ok: false, error: 'Invalid target URL for batch test.' };
  }

  const state: BatchTestState = {
    active: true,
    targetUrl: normalizedUrl,
    totalSessions,
    currentRunIndex: 1,
    pagesPerSession,
    cooldownSeconds,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    haltedByChallenge: false,
    haltReason: null,
    runs: [],
  };
  await saveBatchTestState(state);
  await appendLog(
    null,
    'info',
    `[Batch Test Started] Running ${totalSessions} consecutive sessions (${pagesPerSession} page(s)/session, ${cooldownSeconds}s cooldown) on ${normalizedUrl}`,
    undefined,
    'scheduler',
  );

  const res = await launchNextBatchRun(state);
  const updatedState = (await getBatchTestState()) ?? state;
  return { ok: res.ok, error: res.error, state: updatedState };
}

export async function stopBatchConsecutiveTest(): Promise<BatchTestState | null> {
  if (batchCooldownTimer) {
    clearTimeout(batchCooldownTimer);
    batchCooldownTimer = null;
  }
  if (typeof chrome !== 'undefined' && chrome.alarms?.clear) {
    await chrome.alarms.clear(BATCH_COOLDOWN_ALARM_NAME);
  }
  const state = await getBatchTestState();
  if (!state) return null;
  state.active = false;
  state.finishedAt = new Date().toISOString();
  state.haltReason = 'Stopped manually by user.';
  await saveBatchTestState(state);
  await appendLog(
    null,
    'info',
    `[Batch Test Stopped] Stopped at Session ${state.currentRunIndex}/${state.totalSessions}.`,
    undefined,
    'scheduler',
  );
  broadcastSessionUpdate(null);
  return state;
}

export async function upsertAndSyncSchedule(
  job: ScheduleJobConfig,
): Promise<ScheduleJobConfig> {
  job.updated_at = new Date().toISOString();
  await saveSchedule(job);
  await syncAllScheduleAlarms();
  return (await getSchedule(job.id)) ?? job;
}

export async function removeAndSyncSchedule(scheduleId: string): Promise<void> {
  await deleteSchedule(scheduleId);
  if (typeof chrome !== 'undefined' && chrome.alarms) {
    await chrome.alarms.clear(`${SCHEDULE_ALARM_PREFIX}${scheduleId}`);
  }
  await syncAllScheduleAlarms();
}

export function initializeSchedulerListeners(): void {
  registerSessionCompletionHook(handleSessionCompletedForScheduler);

  if (typeof chrome !== 'undefined' && chrome.alarms?.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === WATCHDOG_ALARM_NAME) {
        void syncAllScheduleAlarms();
        return;
      }
      if (alarm.name === BATCH_COOLDOWN_ALARM_NAME) {
        void triggerNextBatchRunAfterCooldown();
        return;
      }
      if (alarm.name.startsWith(SCHEDULE_ALARM_PREFIX)) {
        const scheduleId = alarm.name.slice(SCHEDULE_ALARM_PREFIX.length);
        void executeScheduledJob(scheduleId, 'alarm');
      }
    });
  }
}
