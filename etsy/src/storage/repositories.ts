import {
  CollectorSettingsSchema,
  ScanTargetSchema,
  type CollectorLogEntry,
  type CollectorSettings,
  type DailyStatsSummary,
  type EngineRuntimeState,
  type LogLevel,
  type MasterListing,
  type PageScanRecord,
  type ScanJob,
  type ScanRun,
  type ScanTarget,
  type ScanTargetInput,
  type ScanTask,
  type SkipReason,
  type TaskStatus,
} from '../types/schemas';
import { CORE_POD_SETTINGS, buildCorePodTargets } from '../categories/core-pod-preset';
import { buildDefaultScanTargets, defaultSortStrategies } from '../categories/default-targets';
import { generateId, nowUtcIso } from '../utils/time';
import { createEmptyDailyRollup, getDb } from './db';

const SETTINGS_KV_KEY = 'collector_settings';
const RUNTIME_STATE_KV_KEY = 'engine_runtime_state';
const KEYWORD_SORT_KV_KEY = 'keyword_targets_newest_first';

export function createDefaultSettings(): CollectorSettings {
  return CollectorSettingsSchema.parse({
    collector_id: generateId('col'),
  });
}

export function createDefaultRuntimeState(): EngineRuntimeState {
  return {
    status: 'idle',
    active_run_id: null,
    active_runner_token: null,
    current_round: 0,
    current_job_id: null,
    current_task_id: null,
    current_target_id: null,
    current_category_name: null,
    current_page: 0,
    current_target_max_pages: 0,
    scanner_tab_id: null,
    consecutive_errors: 0,
    safety_lock_active: false,
    safety_lock_code: null,
    safety_block_reason: null,
    safety_locked_at: null,
    last_heartbeat_at: null,
    last_sync_at: null,
    last_export_at: null,
    last_reset_at: null,
    last_error: null,
    last_warning: null,
    updated_at: nowUtcIso(),
  };
}

// ==========================================
// Settings & Runtime Checkpoint Repository
// ==========================================

export async function getSettings(): Promise<CollectorSettings> {
  const db = await getDb();
  const rec = await db.get('kv_state', SETTINGS_KV_KEY);
  if (!rec) {
    const defaults = createDefaultSettings();
    await saveSettings(defaults);
    return defaults;
  }
  return readStoredSettings(rec.value);
}

/**
 * One unreadable value must not cost the rest: only the wrong fields go back to their defaults. The collector_id is what
 * ties this installation to its connection in Merch Research, so it is never replaced while one is stored.
 */
function readStoredSettings(value: unknown): CollectorSettings {
  const parsed = CollectorSettingsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const stored = { ...(typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}) };
  for (const issue of parsed.error.issues) delete stored[String(issue.path[0])];
  return CollectorSettingsSchema.parse({ collector_id: generateId('col'), ...stored });
}

export async function saveSettings(
  partial: Partial<CollectorSettings>
): Promise<CollectorSettings> {
  const db = await getDb();
  const existingRec = await db.get('kv_state', SETTINGS_KV_KEY);
  const current = existingRec ? readStoredSettings(existingRec.value) : createDefaultSettings();

  const wasBackendEnabled = current.backend_enabled;
  const merged = CollectorSettingsSchema.parse({
    ...current,
    ...partial,
  });

  await db.put('kv_state', {
    key: SETTINGS_KV_KEY,
    value: merged,
    updated_at: nowUtcIso(),
  });

  // If operator just turned ON Backend Sync, promote `local_only` / legacy `pending` records to `ready_to_sync`
  if (!wasBackendEnabled && merged.backend_enabled) {
    await promoteLocalOnlyToReadyForSync();
  }

  return merged;
}

export async function promoteLocalOnlyToReadyForSync(): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(['ad_observations', 'master_listings'], 'readwrite');
  const obsStore = tx.objectStore('ad_observations');
  const obsIdx = obsStore.index('by_sync_status');

  let promoted = 0;
  for (const st of ['local_only', 'pending'] as const) {
    const matchingObs = await obsIdx.getAll(st);
    for (const obs of matchingObs) {
      await obsStore.put({ ...obs, sync_status: 'ready_to_sync' });
      promoted++;
    }
  }

  const mStore = tx.objectStore('master_listings');
  const mIdx = mStore.index('by_sync_status');
  for (const st of ['local_only', 'pending'] as const) {
    const matchingMasters = await mIdx.getAll(st);
    for (const m of matchingMasters) {
      await mStore.put({ ...m, sync_status: 'ready_to_sync' });
    }
  }

  await tx.done;
  return promoted;
}

function normalizeRawRuntimeState(raw?: Partial<EngineRuntimeState> | null): EngineRuntimeState {
  const defaults = createDefaultRuntimeState();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }
  const isLegacySafety = raw.status === 'paused_safety' || raw.status === 'safety_paused';
  return {
    ...defaults,
    ...raw,
    status: raw.status === 'paused_safety' ? 'safety_paused' : (raw.status ?? 'idle'),
    safety_lock_active: raw.safety_lock_active ?? isLegacySafety,
  };
}

export async function getRuntimeState(): Promise<EngineRuntimeState> {
  const db = await getDb();
  const rec = await db.get('kv_state', RUNTIME_STATE_KV_KEY);
  if (!rec || typeof rec.value !== 'object' || rec.value === null) {
    const initial = createDefaultRuntimeState();
    await db.put('kv_state', {
      key: RUNTIME_STATE_KV_KEY,
      value: initial,
      updated_at: initial.updated_at,
    });
    return initial;
  }
  return normalizeRawRuntimeState(rec.value as Partial<EngineRuntimeState>);
}

export async function saveRuntimeState(
  partial: Partial<EngineRuntimeState>
): Promise<EngineRuntimeState> {
  const db = await getDb();
  const rec = await db.get('kv_state', RUNTIME_STATE_KV_KEY);
  const existing = normalizeRawRuntimeState(
    rec && typeof rec.value === 'object' ? (rec.value as Partial<EngineRuntimeState>) : null
  );
  const updated: EngineRuntimeState = {
    ...existing,
    ...partial,
    updated_at: nowUtcIso(),
  };
  await db.put('kv_state', {
    key: RUNTIME_STATE_KV_KEY,
    value: updated,
    updated_at: updated.updated_at,
  });
  return updated;
}

// ==========================================
// Scan Targets Repository (Category Manager)
// ==========================================

export async function ensureSeedScanTargets(): Promise<ScanTarget[]> {
  const db = await getDb();
  const count = await db.count('scan_targets');
  if (count > 0) {
    await switchKeywordTargetsToNewestOnce();
    return getAllScanTargets();
  }
  const seeds = buildDefaultScanTargets();
  const tx = db.transaction(['scan_targets', 'kv_state'], 'readwrite');
  for (const target of seeds) {
    await tx.objectStore('scan_targets').put(target);
  }
  await tx.objectStore('kv_state').put({ key: KEYWORD_SORT_KV_KEY, value: true, updated_at: nowUtcIso() });
  await tx.done;
  return seeds;
}

function usesOnlyRelevancy(target: ScanTarget): boolean {
  const active = target.sort_strategies.filter((s) => s.enabled && s.weight > 0);
  return active.length === 1 && active[0]!.mode === 'relevancy';
}

/**
 * Keyword targets stored before 1.6.0 carry the old default, relevancy alone. They change once, so a person who later picks
 * relevancy keeps it. A round in progress finishes with the sort it started with.
 */
async function switchKeywordTargetsToNewestOnce(): Promise<void> {
  const db = await getDb();
  if (await db.get('kv_state', KEYWORD_SORT_KV_KEY)) return;
  if ((await getRuntimeState()).active_run_id) return;

  const tx = db.transaction(['scan_targets', 'kv_state'], 'readwrite');
  const store = tx.objectStore('scan_targets');
  if (!(await tx.objectStore('kv_state').get(KEYWORD_SORT_KV_KEY))) {
    for (const stored of await store.getAll()) {
      const target = ScanTargetSchema.parse(stored);
      if (target.source_type !== 'search' || !usesOnlyRelevancy(target)) continue;
      await store.put({ ...target, sort_strategies: defaultSortStrategies('search'), next_page: target.start_page });
    }
    await tx.objectStore('kv_state').put({ key: KEYWORD_SORT_KV_KEY, value: true, updated_at: nowUtcIso() });
  }
  await tx.done;
}

export async function getAllScanTargets(): Promise<ScanTarget[]> {
  const db = await getDb();
  const list = await db.getAll('scan_targets');
  return list
    .map((t) => ScanTargetSchema.parse(t))
    .sort(
      (a, b) =>
        (a.sort_order ?? 100) - (b.sort_order ?? 100) ||
        b.priority - a.priority ||
        a.name.localeCompare(b.name)
    );
}

function scanSource(target: ScanTarget): string {
  const sorts = target.sort_strategies.filter((s) => s.enabled && s.weight > 0).map((s) => `${s.mode}:${s.weight}`);
  return [target.category_url, ...sorts.sort()].join(' ');
}

export async function upsertScanTarget(target: ScanTargetInput): Promise<ScanTarget> {
  const db = await getDb();
  const existing = await db.get('scan_targets', target.id);
  let resolvedPages: number;
  if (
    target.configured_max_pages !== undefined &&
    existing &&
    target.configured_max_pages === (existing.configured_max_pages ?? existing.max_pages) &&
    target.max_pages !== undefined &&
    target.max_pages !== existing.max_pages
  ) {
    resolvedPages = target.max_pages;
  } else {
    resolvedPages =
      target.configured_max_pages ??
      target.max_pages ??
      existing?.configured_max_pages ??
      existing?.max_pages ??
      250;
  }
  const sortOrder =
    target.sort_order ??
    existing?.sort_order ??
    (await db.count('scan_targets')) + 1;

  const normalizedInput: ScanTargetInput = {
    ...target,
    sort_order: sortOrder,
    configured_max_pages: resolvedPages,
    max_pages: resolvedPages,
  };
  const validated = ScanTargetSchema.parse(normalizedInput);
  // Page N of one sort or address says nothing about page N of another, so the checkpoint does not carry over.
  if (existing && scanSource(existing) !== scanSource(validated)) validated.next_page = validated.start_page;
  await db.put('scan_targets', validated);
  return validated;
}

export async function restoreDefaultScanTargets(): Promise<ScanTarget[]> {
  const db = await getDb();
  const seeds = buildDefaultScanTargets();
  const tx = db.transaction('scan_targets', 'readwrite');
  await tx.store.clear();
  for (const t of seeds) {
    await tx.store.put(t);
  }
  await tx.done;
  return seeds;
}

/** Turns the collector to the core POD groups: their targets on, every other target off (not deleted), and a smaller day. */
export async function applyCorePodPreset(): Promise<{ targets: ScanTarget[]; settings: CollectorSettings }> {
  const runtime = await getRuntimeState();
  if (runtime.active_run_id) {
    throw new Error('A scan is running or paused. Stop it or let it finish before changing the targets.');
  }
  const targets = buildCorePodTargets(await ensureSeedScanTargets());
  const db = await getDb();
  const tx = db.transaction('scan_targets', 'readwrite');
  for (const t of targets) {
    await tx.store.put(t);
  }
  await tx.done;
  return { targets, settings: await saveSettings(CORE_POD_SETTINGS) };
}

export async function reorderScanTarget(
  targetId: string,
  direction: 'up' | 'down'
): Promise<ScanTarget[]> {
  const all = await getAllScanTargets();
  const idx = all.findIndex((t) => t.id === targetId);
  if (idx < 0) return all;

  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= all.length) return all;

  // Normalize sequential sort_order 1..N first so swapping is always crisp
  const normalized = all.map((t, i) => ({ ...t, sort_order: i + 1 }));
  const currentOrder = normalized[idx]!.sort_order;
  normalized[idx]!.sort_order = normalized[swapIdx]!.sort_order;
  normalized[swapIdx]!.sort_order = currentOrder;

  const db = await getDb();
  const tx = db.transaction('scan_targets', 'readwrite');
  for (const t of normalized) {
    await tx.store.put(t);
  }
  await tx.done;

  return getAllScanTargets();
}

export async function bulkUpdateScanTargets(
  ids: string[],
  patch: Partial<Pick<ScanTarget, 'enabled' | 'configured_max_pages' | 'priority' | 'scan_mode'>>
): Promise<number> {
  if (ids.length === 0) return 0;
  const db = await getDb();
  const tx = db.transaction('scan_targets', 'readwrite');
  let updated = 0;

  for (const id of ids) {
    const existing = await tx.store.get(id);
    if (!existing) continue;
    const nextPages = patch.configured_max_pages ?? existing.configured_max_pages ?? existing.max_pages;
    const next = ScanTargetSchema.parse({
      ...existing,
      ...patch,
      max_pages: nextPages,
      configured_max_pages: nextPages,
    });
    await tx.store.put(next);
    updated++;
  }

  await tx.done;
  return updated;
}

export async function deleteScanTarget(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('scan_targets', id);
}

export async function importScanTargets(
  rawTargets: unknown[],
  replaceExisting = false
): Promise<{ imported: number; errors: string[] }> {
  const db = await getDb();
  const validTargets: ScanTarget[] = [];
  const errors: string[] = [];

  rawTargets.forEach((item, idx) => {
    const res = ScanTargetSchema.safeParse(item);
    if (res.success) {
      validTargets.push(res.data);
    } else {
      errors.push(`Row ${idx + 1}: ${res.error.issues[0]?.message ?? 'Invalid schema'}`);
    }
  });

  const tx = db.transaction('scan_targets', 'readwrite');
  if (replaceExisting) {
    await tx.store.clear();
  }
  for (const t of validTargets) {
    await tx.store.put(t);
  }
  await tx.done;

  return { imported: validTargets.length, errors };
}

// ==========================================
// Parent Scan Jobs & Lazy Task Queue Repository
// ==========================================

export async function saveScanJobs(jobs: ScanJob[]): Promise<void> {
  if (jobs.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('scan_jobs', 'readwrite');
  for (const job of jobs) {
    await tx.store.put(job);
  }
  await tx.done;
}

export async function updateScanJob(job: ScanJob): Promise<void> {
  const db = await getDb();
  await db.put('scan_jobs', { ...job, updated_at: nowUtcIso() });
}

export async function getScanJob(jobId: string): Promise<ScanJob | undefined> {
  const db = await getDb();
  return db.get('scan_jobs', jobId);
}

export async function getJobsForRun(runId: string): Promise<ScanJob[]> {
  const db = await getDb();
  return db.getAllFromIndex('scan_jobs', 'by_run_id', runId);
}

export async function enqueueScanTasks(tasks: ScanTask[]): Promise<number> {
  if (tasks.length === 0) return 0;
  const db = await getDb();
  const tx = db.transaction('scan_tasks', 'readwrite');
  const sigIndex = tx.store.index('by_dedupe_signature');
  let added = 0;

  for (const task of tasks) {
    const existing = await sigIndex.getAll(task.dedupe_signature);
    const hasActiveDuplicate = existing.some(
      (e) =>
        e.run_id === task.run_id &&
        (e.status === 'pending' || e.status === 'running' || e.status === 'completed')
    );
    if (!hasActiveDuplicate) {
      await tx.store.put(task);
      added++;
    }
  }

  await tx.done;
  return added;
}

export async function claimNextPendingTask(
  runId?: string | null,
  preferredJobId?: string | null
): Promise<ScanTask | null> {
  const db = await getDb();
  const tx = db.transaction('scan_tasks', 'readwrite');
  const statusIdx = tx.store.index('by_status');
  let cursor = await statusIdx.openCursor('pending');

  let bestTask: ScanTask | null = null;
  const isBetterCandidate = (cand: ScanTask, cur: ScanTask): boolean => {
    const candPref = Boolean(preferredJobId && cand.job_id === preferredJobId);
    const curPref = Boolean(preferredJobId && cur.job_id === preferredJobId);
    if (candPref !== curPref) return candPref;

    const candOrder = cand.sort_order ?? 100;
    const curOrder = cur.sort_order ?? 100;
    if (candOrder !== curOrder) return candOrder < curOrder;

    if (cand.priority !== cur.priority) return cand.priority > cur.priority;
    return cand.page_number < cur.page_number;
  };

  while (cursor) {
    const candidate = cursor.value;
    if (!runId || candidate.run_id === runId) {
      if (!bestTask || isBetterCandidate(candidate, bestTask)) {
        bestTask = candidate;
      }
    }
    cursor = await cursor.continue();
  }

  if (!bestTask) {
    await tx.done;
    return null;
  }

  const claimed: ScanTask = {
    ...bestTask,
    status: 'running',
    attempt_count: bestTask.attempt_count + 1,
    started_at: nowUtcIso(),
  };
  await tx.store.put(claimed);
  await tx.done;
  return claimed;
}

export async function updateScanTask(task: ScanTask): Promise<void> {
  const db = await getDb();
  await db.put('scan_tasks', task);
}

/**
 * Queries scan tasks with smart default filtering (hides bulk skipped/completed clutter when `activeFocusOnly` is true)
 * and cursor pagination.
 */
export async function getScanTasks(options?: {
  status?: TaskStatus;
  runId?: string;
  activeFocusOnly?: boolean;
  offset?: number;
  limit?: number;
}): Promise<ScanTask[]> {
  const db = await getDb();
  let results: ScanTask[];

  if (options?.status) {
    results = await db.getAllFromIndex('scan_tasks', 'by_status', options.status);
  } else if (options?.runId) {
    results = await db.getAllFromIndex('scan_tasks', 'by_run_id', options.runId);
  } else if (options?.activeFocusOnly) {
    const [running, pending, failed, safetyPaused, paused] = await Promise.all([
      db.getAllFromIndex('scan_tasks', 'by_status', 'running'),
      db.getAllFromIndex('scan_tasks', 'by_status', 'pending'),
      db.getAllFromIndex('scan_tasks', 'by_status', 'failed'),
      db.getAllFromIndex('scan_tasks', 'by_status', 'safety_paused'),
      db.getAllFromIndex('scan_tasks', 'by_status', 'paused'),
    ]);
    results = [...running, ...pending, ...failed, ...safetyPaused, ...paused];
  } else {
    results = await db.getAll('scan_tasks');
  }

  const statusOrder: Record<string, number> = {
    running: 0,
    safety_paused: 1,
    failed: 2,
    pending: 3,
    paused: 4,
    completed: 5,
    skipped: 6,
  };

  results.sort((a, b) => {
    const oa = statusOrder[a.status] ?? 9;
    const ob = statusOrder[b.status] ?? 9;
    if (oa !== ob) return oa - ob;
    return (
      b.round_number - a.round_number ||
      b.priority - a.priority ||
      a.page_number - b.page_number
    );
  });

  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 200;
  return results.slice(offset, offset + limit);
}

export async function getTaskQueueCounts(): Promise<Record<TaskStatus, number>> {
  const db = await getDb();
  const tx = db.transaction('scan_tasks', 'readonly');
  const idx = tx.store.index('by_status');
  const statuses: TaskStatus[] = [
    'pending',
    'running',
    'completed',
    'failed',
    'paused',
    'safety_paused',
    'skipped',
  ];
  const counts = {} as Record<TaskStatus, number>;
  for (const s of statuses) {
    counts[s] = await idx.count(s);
  }
  await tx.done;
  return counts;
}

export async function recoverOrphanedRunningTasks(
  staleThresholdMs = 0
): Promise<{ requeued: number; failed: number }> {
  const db = await getDb();
  const tx = db.transaction('scan_tasks', 'readwrite');
  const runningTasks = await tx.store.index('by_status').getAll('running');
  const now = Date.now();

  let requeued = 0;
  let failed = 0;

  for (const task of runningTasks) {
    // Never auto-retry a task that already detected CAPTCHA or Access Restriction!
    if (
      task.outcome === 'CAPTCHA_DETECTED' ||
      task.outcome === 'ACCESS_RESTRICTED'
    ) {
      await tx.store.put({
        ...task,
        status: 'safety_paused',
        completed_at: nowUtcIso(),
      });
      continue;
    }

    const startedMs = task.started_at ? new Date(task.started_at).getTime() : 0;
    if (staleThresholdMs > 0 && now - startedMs < staleThresholdMs) {
      continue;
    }

    if (task.attempt_count < task.max_attempts) {
      await tx.store.put({
        ...task,
        status: 'pending',
        error_code: 'RECOVERED_AFTER_RESTART',
        error_message: 'Task recovered after worker restart or timeout',
      });
      requeued++;
    } else {
      await tx.store.put({
        ...task,
        status: 'failed',
        completed_at: nowUtcIso(),
        error_code: 'MAX_RETRIES_EXCEEDED',
        error_message: task.error_message ?? 'Task timed out and exceeded retry limit',
      });
      failed++;
    }
  }

  await tx.done;
  return { requeued, failed };
}

/**
 * Cancels unexecuted pending tasks & jobs with an explicit `SkipReason` (never generic SKIPPED).
 */
export async function cancelPendingWorkWithReason(
  runId: string | null | undefined,
  skipReason: SkipReason
): Promise<{ skippedTasks: number; skippedJobs: number }> {
  const db = await getDb();
  const now = nowUtcIso();
  const tx = db.transaction(['scan_tasks', 'scan_jobs'], 'readwrite');

  const pendingTasks = await tx.objectStore('scan_tasks').index('by_status').getAll('pending');
  let skippedTasks = 0;
  for (const task of pendingTasks) {
    if (!runId || task.run_id === runId) {
      await tx.objectStore('scan_tasks').put({
        ...task,
        status: 'skipped',
        skip_reason: skipReason,
        completed_at: now,
        error_code: skipReason,
      });
      skippedTasks++;
    }
  }

  let skippedJobs = 0;
  if (runId) {
    const jobs = await tx.objectStore('scan_jobs').index('by_run_id').getAll(runId);
    for (const job of jobs) {
      if (job.status === 'pending' || job.status === 'running') {
        const remaining = Math.max(0, job.effective_max_pages - job.attempted_pages);
        await tx.objectStore('scan_jobs').put({
          ...job,
          status: skipReason === 'ACCESS_RESTRICTED' ? 'safety_paused' : 'skipped',
          skip_reason: skipReason,
          skipped_remaining_pages: remaining,
          updated_at: now,
        });
        skippedJobs++;
      }
    }
  }

  await tx.done;
  return { skippedTasks, skippedJobs };
}

// Legacy alias kept for compatibility
export async function cancelPendingTasksForStop(
  runId?: string | null,
  reason: SkipReason = 'OPERATOR_STOPPED'
): Promise<number> {
  const res = await cancelPendingWorkWithReason(runId, reason);
  return res.skippedTasks;
}

// ==========================================
// Scan Runs Repository
// ==========================================

export async function saveScanRun(run: ScanRun): Promise<void> {
  const db = await getDb();
  await db.put('scan_runs', run);
}

export async function getScanRun(runId: string): Promise<ScanRun | undefined> {
  const db = await getDb();
  return db.get('scan_runs', runId);
}

export async function getRecentScanRuns(limit = 50): Promise<ScanRun[]> {
  const db = await getDb();
  const all = await db.getAll('scan_runs');
  all.sort((a, b) => b.started_at.localeCompare(a.started_at));
  return all.slice(0, limit);
}

export async function getRunsForDate(reportDate: string): Promise<ScanRun[]> {
  const db = await getDb();
  return db.getAllFromIndex('scan_runs', 'by_report_date', reportDate);
}

// ==========================================
// Page Scans Repository (`page_scans`)
// ==========================================

export async function savePageScanRecord(record: PageScanRecord): Promise<void> {
  const db = await getDb();
  await db.put('page_scans', record);
}

export async function getPageScans(options?: {
  sessionId?: string;
  targetId?: string;
  reportDate?: string;
  limit?: number;
}): Promise<PageScanRecord[]> {
  const db = await getDb();
  let list: PageScanRecord[];

  if (options?.sessionId) {
    list = await db.getAllFromIndex('page_scans', 'by_session_id', options.sessionId);
  } else if (options?.targetId) {
    list = await db.getAllFromIndex('page_scans', 'by_target_id', options.targetId);
  } else if (options?.reportDate) {
    list = await db.getAllFromIndex('page_scans', 'by_report_date', options.reportDate);
  } else {
    list = await db.getAll('page_scans');
  }

  list.sort((a, b) => b.scanned_at.localeCompare(a.scanned_at));
  return options?.limit ? list.slice(0, options.limit) : list;
}

// ==========================================
// O(1) Daily Statistics & High-Scale Cursor Queries
// ==========================================

export async function getDailyStatsSummary(reportDate: string): Promise<DailyStatsSummary> {
  const db = await getDb();
  const rollup =
    (await db.get('daily_rollups', reportDate)) ?? createEmptyDailyRollup(reportDate);

  const rawObs = rollup.raw_observations;
  const dailyUnique = rollup.daily_unique_ads;
  const dailyUniqueWithImage = Math.min(dailyUnique, rollup.daily_unique_with_image ?? 0);
  const imageCoverage = dailyUnique > 0 ? dailyUniqueWithImage / dailyUnique : 0;
  const newMaster = rollup.new_master_listings;
  const existingMaster = rollup.existing_master_listings;
  const duplicateObs = Math.max(0, rawObs - dailyUnique);
  const duplicateRate = rawObs > 0 ? duplicateObs / rawObs : 0;

  const validPages = rollup.valid_pages;
  const attemptedPages = Math.max(rollup.attempted_pages, validPages);
  const adsPerValidPage = validPages > 0 ? rawObs / validPages : 0;
  const uniqueAdsPerValidPage = validPages > 0 ? dailyUnique / validPages : 0;
  const uniqueYieldPerAttempt = attemptedPages > 0 ? dailyUnique / attemptedPages : 0;

  return {
    report_date: reportDate,
    raw_ads: rawObs,
    raw_observations: rawObs,
    daily_unique_ads: dailyUnique,
    daily_unique_with_image: dailyUniqueWithImage,
    image_coverage: imageCoverage,
    new_listings: newMaster,
    new_master_listings: newMaster,
    existing_listings: existingMaster,
    existing_master_listings: existingMaster,
    duplicate_ads: duplicateObs,
    duplicate_observations: duplicateObs,
    duplicate_rate: duplicateRate,
    attempted_pages: attemptedPages,
    valid_pages: validPages,
    pages_scanned: validPages,
    pages_with_ads: rollup.pages_with_ads,
    zero_ads_pages: rollup.zero_ads_pages,
    extraction_errors: rollup.extraction_errors,
    restricted_pages: rollup.restricted_pages,
    skipped_tasks: rollup.skipped_tasks,
    ads_per_page: adsPerValidPage,
    ads_per_valid_page: adsPerValidPage,
    unique_ads_per_valid_page: uniqueAdsPerValidPage,
    unique_yield_per_attempt: uniqueYieldPerAttempt,
    hourly_observations: rollup.hourly_observations,
    hourly_unique_ads: rollup.hourly_unique_ads,
  };
}

/**
 * High-performance Master Listings query supporting 40,000 - 100,000+ records
 * with Category, Session, Date, Missing Images, Newly Discovered, and Sync filters.
 */
export async function queryMasterListings(params?: {
  search?: string;
  categoryId?: string;
  sessionId?: string;
  reportDate?: string;
  missingImagesOnly?: boolean;
  sortMode?: string;
  syncStatus?: string;
  listingState?: 'all' | 'new_today' | 'multi_day' | 'newly_discovered';
  todayReportDate?: string;
  offset?: number;
  limit?: number;
}): Promise<{ items: MasterListing[]; total: number }> {
  const db = await getDb();
  const offset = params?.offset ?? 0;
  const limit = params?.limit ?? 50;
  const q = params?.search?.trim().toLowerCase() ?? '';
  const hasFilters = Boolean(
    q ||
      params?.categoryId ||
      params?.sessionId ||
      params?.reportDate ||
      params?.missingImagesOnly ||
      params?.sortMode ||
      params?.syncStatus ||
      (params?.listingState && params.listingState !== 'all')
  );

  // Fast path: Direct numeric Listing ID lookup is O(1)
  if (
    q &&
    /^\d{6,15}$/.test(q) &&
    !params?.categoryId &&
    !params?.sessionId &&
    !params?.reportDate &&
    !params?.missingImagesOnly &&
    !params?.sortMode &&
    !params?.syncStatus
  ) {
    const exact = await db.get('master_listings', q);
    if (exact) {
      return { items: offset === 0 ? [exact] : [], total: 1 };
    }
  }

  if (!hasFilters) {
    const total = await db.count('master_listings');
    const items: MasterListing[] = [];
    const tx = db.transaction('master_listings', 'readonly');
    let cursor = await tx.store.index('by_last_seen_at').openCursor(null, 'prev');
    let skipped = 0;

    while (cursor && items.length < limit) {
      if (skipped < offset) {
        skipped++;
      } else {
        items.push(cursor.value);
      }
      cursor = await cursor.continue();
    }
    await tx.done;
    return { items, total };
  }

  // If filtering by sessionId, gather distinct listing_ids observed in that session via `by_run_id` index
  let sessionListingIds: Set<string> | null = null;
  if (params?.sessionId) {
    const sessionEntries = await db.getAllFromIndex(
      'run_unique_index',
      'by_run_id',
      params.sessionId
    );
    if (sessionEntries.length > 0) {
      sessionListingIds = new Set(sessionEntries.map((e) => e.listing_id));
    } else {
      const obsInSession = await db.getAllFromIndex(
        'ad_observations',
        'by_run_id',
        params.sessionId
      );
      sessionListingIds = new Set(obsInSession.map((o) => o.listing_id));
    }
  }

  const matchesFilter = (item: MasterListing): boolean => {
    if (sessionListingIds && !sessionListingIds.has(item.listing_id)) {
      return false;
    }
    if (params?.categoryId && !item.categories.includes(params.categoryId)) {
      return false;
    }
    if (params?.reportDate) {
      if (
        item.first_report_date !== params.reportDate &&
        item.last_report_date !== params.reportDate
      ) {
        return false;
      }
    }
    if (params?.missingImagesOnly && Boolean(item.primary_image_url)) {
      return false;
    }
    if (params?.sortMode && !item.sort_modes.includes(params.sortMode as never)) {
      return false;
    }
    if (params?.syncStatus && item.sync_status !== params.syncStatus) {
      return false;
    }
    if (
      (params?.listingState === 'new_today' ||
        params?.listingState === 'newly_discovered') &&
      params.todayReportDate
    ) {
      if (item.first_report_date !== params.todayReportDate) return false;
    }
    if (params?.listingState === 'multi_day') {
      if ((item.observed_days_count ?? 1) < 2) return false;
    }
    if (q) {
      return (
        item.listing_id.includes(q) ||
        (item.title?.toLowerCase().includes(q) ?? false) ||
        (item.shop_name?.toLowerCase().includes(q) ?? false)
      );
    }
    return true;
  };

  let matchedItems: MasterListing[] = [];

  if (params?.categoryId) {
    const slice = await db.getAllFromIndex(
      'master_listings',
      'by_category',
      params.categoryId
    );
    matchedItems = slice.filter(matchesFilter);
  } else if (params?.listingState === 'new_today' && params.todayReportDate) {
    const slice = await db.getAllFromIndex(
      'master_listings',
      'by_first_report_date',
      params.todayReportDate
    );
    matchedItems = slice.filter(matchesFilter);
  } else if (params?.syncStatus) {
    const slice = await db.getAllFromIndex(
      'master_listings',
      'by_sync_status',
      params.syncStatus
    );
    matchedItems = slice.filter(matchesFilter);
  } else {
    // Bounded 5,000-record key-range chunks: 20 bulk reads at 100K listings instead of 100,000 cursor steps!
    const CHUNK_SIZE = 5000;
    let lowerKey: string | null = null;
    while (true) {
      const range: IDBKeyRange | undefined =
        lowerKey !== null ? IDBKeyRange.lowerBound(lowerKey, true) : undefined;
      const chunk: MasterListing[] = await db.getAll('master_listings', range, CHUNK_SIZE);
      if (chunk.length === 0) break;
      for (const item of chunk) {
        if (matchesFilter(item)) {
          matchedItems.push(item);
        }
      }
      if (chunk.length < CHUNK_SIZE) break;
      lowerKey = chunk[chunk.length - 1]!.listing_id;
    }
  }

  matchedItems.sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
  const total = matchedItems.length;
  const items = matchedItems.slice(offset, offset + limit);
  return { items, total };
}

// ==========================================
// Sync Queue & Sanitized Operational Logs
// ==========================================

export interface SyncBacklogBreakdown {
  local_only: number;
  ready_to_sync: number;
  queued: number;
  uploading: number;
  synced: number;
  failed: number;
  retry_scheduled: number;
}

export async function getSyncBacklogBreakdown(): Promise<SyncBacklogBreakdown> {
  const db = await getDb();
  const tx = db.transaction('ad_observations', 'readonly');
  const idx = tx.store.index('by_sync_status');

  const [
    localOnly,
    legacyPending,
    readyToSync,
    queued,
    uploading,
    synced,
    failed,
    retryScheduled,
  ] = await Promise.all([
    idx.count('local_only'),
    idx.count('pending'),
    idx.count('ready_to_sync'),
    idx.count('queued'),
    idx.count('uploading'),
    idx.count('synced'),
    idx.count('failed'),
    idx.count('retry_scheduled'),
  ]);
  await tx.done;

  return {
    local_only: localOnly,
    ready_to_sync: readyToSync + legacyPending,
    queued,
    uploading,
    synced,
    failed,
    retry_scheduled: retryScheduled,
  };
}

/**
 * Returns actual sync backlog ONLY when Backend Sync is enabled (or counts ready/queued/failed records).
 * Never reports `local_only` records as pending sync errors!
 */
export async function getPendingSyncCount(): Promise<number> {
  const settings = await getSettings();
  if (!settings.backend_enabled) {
    return 0;
  }
  const breakdown = await getSyncBacklogBreakdown();
  return (
    breakdown.ready_to_sync +
    breakdown.queued +
    breakdown.uploading +
    breakdown.failed +
    breakdown.retry_scheduled
  );
}

function sanitizeLogDetails(
  details?: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (/token|secret|password|authorization|api_key/i.test(k)) {
      cleaned[k] = '[REDACTED]';
    } else {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

export async function appendLog(
  level: LogLevel,
  scope: string,
  code: string,
  message: string,
  details?: Record<string, unknown>
): Promise<void> {
  const db = await getDb();
  const safeMsg = message.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  const entry: CollectorLogEntry = {
    timestamp: nowUtcIso(),
    level,
    scope,
    code,
    message: safeMsg,
    run_id: typeof details?.run_id === 'string' ? details.run_id : null,
    round_number: typeof details?.round_number === 'number' ? details.round_number : null,
    target_id: typeof details?.target_id === 'string' ? details.target_id : null,
    details: sanitizeLogDetails(details),
  };
  await db.add('error_logs', entry);
}

export async function getRecentLogs(options?: {
  level?: LogLevel;
  search?: string;
  roundNumber?: number;
  targetId?: string;
  code?: string;
  limit?: number;
}): Promise<CollectorLogEntry[]> {
  const db = await getDb();
  let list = options?.level
    ? await db.getAllFromIndex('error_logs', 'by_level', options.level)
    : options?.code
      ? await db.getAllFromIndex('error_logs', 'by_code', options.code)
      : await db.getAll('error_logs');

  if (options?.roundNumber) {
    list = list.filter((l) => l.round_number === options.roundNumber);
  }
  if (options?.targetId) {
    list = list.filter((l) => l.target_id === options.targetId);
  }
  if (options?.code && options?.level) {
    list = list.filter((l) => l.code === options.code);
  }
  if (options?.search) {
    const q = options.search.trim().toLowerCase();
    list = list.filter(
      (l) =>
        l.message.toLowerCase().includes(q) ||
        l.code.toLowerCase().includes(q) ||
        l.scope.toLowerCase().includes(q)
    );
  }

  list.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return list.slice(0, options?.limit ?? 200);
}

export async function clearLogs(): Promise<void> {
  const db = await getDb();
  await db.clear('error_logs');
}

// ==========================================
// Storage Diagnostics & Retention Cleanup
// ==========================================

export interface StorageDiagnostics {
  counts: {
    scan_targets: number;
    scan_jobs: number;
    scan_tasks: number;
    scan_runs: number;
    page_scans: number;
    ad_observations: number;
    master_listings: number;
    daily_unique_listings: number;
    sync_queue: number;
    error_logs: number;
    pending_sync_observations: number;
    local_only_observations: number;
    unsynced_observations: number;
  };
  estimatedUsageBytes: number | null;
  estimatedQuotaBytes: number | null;
}

export async function getStorageDiagnostics(): Promise<StorageDiagnostics> {
  const db = await getDb();
  const [
    scan_targets,
    scan_jobs,
    scan_tasks,
    scan_runs,
    page_scans,
    ad_observations,
    master_listings,
    daily_unique_listings,
    sync_queue,
    error_logs,
    backlog,
    pending_sync_observations,
  ] = await Promise.all([
    db.count('scan_targets'),
    db.count('scan_jobs'),
    db.count('scan_tasks'),
    db.count('scan_runs'),
    db.count('page_scans'),
    db.count('ad_observations'),
    db.count('master_listings'),
    db.count('daily_unique_listings'),
    db.count('sync_queue'),
    db.count('error_logs'),
    getSyncBacklogBreakdown(),
    getPendingSyncCount(),
  ]);

  let estimatedUsageBytes: number | null = null;
  let estimatedQuotaBytes: number | null = null;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      estimatedUsageBytes = est.usage ?? null;
      estimatedQuotaBytes = est.quota ?? null;
    } catch {
      // Ignore in restricted environments
    }
  }

  const unsyncedObservations =
    backlog.local_only +
    backlog.ready_to_sync +
    backlog.queued +
    backlog.uploading +
    backlog.failed +
    backlog.retry_scheduled;

  return {
    counts: {
      scan_targets,
      scan_jobs,
      scan_tasks,
      scan_runs,
      page_scans,
      ad_observations,
      master_listings,
      daily_unique_listings,
      sync_queue,
      error_logs,
      pending_sync_observations,
      local_only_observations: backlog.local_only,
      unsynced_observations: unsyncedObservations,
    },
    estimatedUsageBytes,
    estimatedQuotaBytes,
  };
}

export async function pruneRetentionData(
  retentionDays: number,
  maxLogEntries: number,
  protectUnsynced = true
): Promise<{ deletedObservations: number; deletedTasks: number; deletedLogs: number }> {
  const db = await getDb();
  const settings = await getSettings();
  const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();

  let deletedObservations = 0;
  let deletedTasks = 0;
  let deletedLogs = 0;

  // 1. Prune old observations:
  //    Never delete records waiting for backend sync (`ready_to_sync`, `queued`, `failed`, `retry_scheduled`, `pending`),
  //    and in local-only mode if `protectUnsynced` is true, only delete if `synced` or `protectUnsynced` is false.
  const deletedByDate = new Map<string, number>();
  const obsTx = db.transaction('ad_observations', 'readwrite');
  let obsCursor = await obsTx.store.openCursor();
  while (obsCursor) {
    const val = obsCursor.value;
    if (val.observed_at < cutoffIso) {
      const isSafelySynced = val.sync_status === 'synced';
      const isLocalArchived =
        !settings.backend_enabled && !protectUnsynced && val.sync_status === 'local_only';
      if (!protectUnsynced || isSafelySynced || isLocalArchived) {
        await obsCursor.delete();
        deletedObservations++;
        deletedByDate.set(val.report_date, (deletedByDate.get(val.report_date) ?? 0) + 1);
      }
    }
    obsCursor = await obsCursor.continue();
  }
  await obsTx.done;

  if (deletedByDate.size > 0) {
    const rollTx = db.transaction('daily_rollups', 'readwrite');
    for (const [reportDate, count] of deletedByDate.entries()) {
      const rollup = await rollTx.store.get(reportDate);
      if (rollup) {
        rollup.raw_observations = Math.max(0, rollup.raw_observations - count);
        rollup.duplicate_observations = Math.max(
          0,
          rollup.raw_observations - rollup.daily_unique_ads
        );
        await rollTx.store.put(rollup);
      }
    }
    await rollTx.done;
  }

  // 2. Prune terminal scan tasks & jobs older than cutoff
  const taskTx = db.transaction('scan_tasks', 'readwrite');
  let taskCursor = await taskTx.store.openCursor();
  while (taskCursor) {
    const t = taskCursor.value;
    const isTerminal =
      t.status === 'completed' || t.status === 'failed' || t.status === 'skipped';
    if (isTerminal && t.created_at < cutoffIso) {
      await taskCursor.delete();
      deletedTasks++;
    }
    taskCursor = await taskCursor.continue();
  }
  await taskTx.done;

  // 3. Cap log entries
  const logCount = await db.count('error_logs');
  if (logCount > maxLogEntries) {
    const toRemove = logCount - maxLogEntries;
    const logTx = db.transaction('error_logs', 'readwrite');
    let logCursor = await logTx.store.openCursor();
    while (logCursor && deletedLogs < toRemove) {
      await logCursor.delete();
      deletedLogs++;
      logCursor = await logCursor.continue();
    }
    await logTx.done;
  }

  return { deletedObservations, deletedTasks, deletedLogs };
}
