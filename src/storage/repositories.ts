import {
  CollectorSettingsSchema,
  ScanTargetSchema,
  type CollectorLogEntry,
  type CollectorSettings,
  type DailyStatsSummary,
  type EngineRuntimeState,
  type LogLevel,
  type MasterListing,
  type ScanRun,
  type ScanTarget,
  type ScanTask,
  type SyncBatch,
  type TaskStatus,
} from '../types/schemas';
import { buildDefaultScanTargets } from '../categories/default-targets';
import { generateId, nowUtcIso } from '../utils/time';
import { getDb } from './db';

const SETTINGS_KV_KEY = 'collector_settings';
const RUNTIME_STATE_KV_KEY = 'engine_runtime_state';

export function createDefaultSettings(): CollectorSettings {
  return CollectorSettingsSchema.parse({
    collector_id: generateId('col'),
  });
}

export function createDefaultRuntimeState(): EngineRuntimeState {
  return {
    status: 'idle',
    active_run_id: null,
    current_round: 0,
    current_task_id: null,
    current_category_name: null,
    scanner_tab_id: null,
    consecutive_errors: 0,
    safety_block_reason: null,
    last_heartbeat_at: null,
    last_sync_at: null,
    last_export_at: null,
    last_error: null,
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
  const parsed = CollectorSettingsSchema.safeParse(rec.value);
  if (parsed.success) return parsed.data;
  const fallback = createDefaultSettings();
  await saveSettings(fallback);
  return fallback;
}

export async function saveSettings(
  partial: Partial<CollectorSettings>
): Promise<CollectorSettings> {
  const db = await getDb();
  const existingRec = await db.get('kv_state', SETTINGS_KV_KEY);
  const current = existingRec
    ? CollectorSettingsSchema.safeParse(existingRec.value).data ?? createDefaultSettings()
    : createDefaultSettings();

  const merged = CollectorSettingsSchema.parse({
    ...current,
    ...partial,
  });

  await db.put('kv_state', {
    key: SETTINGS_KV_KEY,
    value: merged,
    updated_at: nowUtcIso(),
  });
  return merged;
}

export async function getRuntimeState(): Promise<EngineRuntimeState> {
  const db = await getDb();
  const rec = await db.get('kv_state', RUNTIME_STATE_KV_KEY);
  if (!rec || typeof rec.value !== 'object' || rec.value === null) {
    const initial = createDefaultRuntimeState();
    await saveRuntimeState(initial);
    return initial;
  }
  return {
    ...createDefaultRuntimeState(),
    ...(rec.value as Partial<EngineRuntimeState>),
  };
}

export async function saveRuntimeState(
  partial: Partial<EngineRuntimeState>
): Promise<EngineRuntimeState> {
  const db = await getDb();
  const existing = await db.get('kv_state', RUNTIME_STATE_KV_KEY);
  const base =
    existing && typeof existing.value === 'object' && existing.value !== null
      ? { ...createDefaultRuntimeState(), ...(existing.value as Partial<EngineRuntimeState>) }
      : createDefaultRuntimeState();

  const updated: EngineRuntimeState = {
    ...base,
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
    return getAllScanTargets();
  }
  const seeds = buildDefaultScanTargets();
  const tx = db.transaction('scan_targets', 'readwrite');
  for (const target of seeds) {
    await tx.store.put(target);
  }
  await tx.done;
  return seeds;
}

export async function getAllScanTargets(): Promise<ScanTarget[]> {
  const db = await getDb();
  const list = await db.getAll('scan_targets');
  return list.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
}

export async function upsertScanTarget(target: ScanTarget): Promise<ScanTarget> {
  const validated = ScanTargetSchema.parse(target);
  const db = await getDb();
  await db.put('scan_targets', validated);
  return validated;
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
// Persistent Task Queue Repository
// ==========================================

export async function enqueueScanTasks(tasks: ScanTask[]): Promise<number> {
  if (tasks.length === 0) return 0;
  const db = await getDb();
  const tx = db.transaction('scan_tasks', 'readwrite');
  const sigIndex = tx.store.index('by_dedupe_signature');
  let added = 0;

  for (const task of tasks) {
    const existing = await sigIndex.getAll(task.dedupe_signature);
    const hasActiveDuplicate = existing.some(
      (e) => e.run_id === task.run_id && (e.status === 'pending' || e.status === 'running')
    );
    if (!hasActiveDuplicate) {
      await tx.store.put(task);
      added++;
    }
  }

  await tx.done;
  return added;
}

/**
 * Fetches only the highest-priority pending task using IndexedDB cursor/index
 * without holding the entire queue in memory.
 */
export async function claimNextPendingTask(): Promise<ScanTask | null> {
  const db = await getDb();
  const tx = db.transaction('scan_tasks', 'readwrite');
  const statusIdx = tx.store.index('by_status');
  let cursor = await statusIdx.openCursor('pending');

  let bestTask: ScanTask | null = null;
  while (cursor) {
    const candidate = cursor.value;
    if (
      !bestTask ||
      candidate.priority > bestTask.priority ||
      (candidate.priority === bestTask.priority && candidate.page_number < bestTask.page_number)
    ) {
      bestTask = candidate;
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

export async function getScanTasks(options?: {
  status?: TaskStatus;
  runId?: string;
  limit?: number;
}): Promise<ScanTask[]> {
  const db = await getDb();
  let results: ScanTask[];

  if (options?.status) {
    results = await db.getAllFromIndex('scan_tasks', 'by_status', options.status);
  } else if (options?.runId) {
    results = await db.getAllFromIndex('scan_tasks', 'by_run_id', options.runId);
  } else {
    results = await db.getAll('scan_tasks');
  }

  results.sort((a, b) => {
    if (a.status === 'running' && b.status !== 'running') return -1;
    if (b.status === 'running' && a.status !== 'running') return 1;
    return b.priority - a.priority || a.page_number - b.page_number;
  });

  if (options?.limit && results.length > options.limit) {
    return results.slice(0, options.limit);
  }
  return results;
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
    'skipped',
  ];
  const counts = {} as Record<TaskStatus, number>;
  for (const s of statuses) {
    counts[s] = await idx.count(s);
  }
  await tx.done;
  return counts;
}

/**
 * Crash & Restart Recovery: moves any orphaned `running` tasks back to `pending` (if retries remain)
 * or `failed` (if max attempts exceeded).
 */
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

export async function cancelPendingTasksForStop(runId?: string | null): Promise<number> {
  const db = await getDb();
  const tx = db.transaction('scan_tasks', 'readwrite');
  const pending = await tx.store.index('by_status').getAll('pending');
  let skipped = 0;
  for (const task of pending) {
    if (!runId || task.run_id === runId) {
      await tx.store.put({
        ...task,
        status: 'skipped',
        completed_at: nowUtcIso(),
        error_code: 'STOPPED_BY_OPERATOR',
      });
      skipped++;
    }
  }
  await tx.done;
  return skipped;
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
// Daily Statistics & Listings Query Repository
// ==========================================

export async function getDailyStatsSummary(reportDate: string): Promise<DailyStatsSummary> {
  const db = await getDb();
  const tx = db.transaction(['ad_observations', 'daily_unique_listings', 'scan_runs'], 'readonly');

  const observations = await tx
    .objectStore('ad_observations')
    .index('by_report_date')
    .getAll(reportDate);
  const dailyUniques = await tx
    .objectStore('daily_unique_listings')
    .index('by_report_date')
    .getAll(reportDate);
  const runsToday = await tx
    .objectStore('scan_runs')
    .index('by_report_date')
    .getAll(reportDate);

  await tx.done;

  const rawAds = observations.length;
  const dailyUniqueAds = dailyUniques.length;
  const newListings = dailyUniques.filter((u) => u.is_new_to_system).length;
  const existingListings = dailyUniqueAds - newListings;
  const duplicateAds = Math.max(0, rawAds - dailyUniqueAds);
  const duplicateRate = rawAds > 0 ? duplicateAds / rawAds : 0;

  const pagesScanned = runsToday.reduce((sum, r) => sum + r.pages_scanned, 0);
  const adsPerPage = pagesScanned > 0 ? rawAds / pagesScanned : 0;

  const hourlyObservations = new Array<number>(24).fill(0);
  const seenPerHour = Array.from({ length: 24 }, () => new Set<string>());

  for (const obs of observations) {
    const h = obs.report_hour >= 0 && obs.report_hour < 24 ? obs.report_hour : 0;
    hourlyObservations[h] = (hourlyObservations[h] ?? 0) + 1;
    seenPerHour[h]?.add(obs.listing_id);
  }

  const hourlyUniqueAds = seenPerHour.map((set) => set.size);

  return {
    report_date: reportDate,
    raw_ads: rawAds,
    daily_unique_ads: dailyUniqueAds,
    new_listings: newListings,
    existing_listings: existingListings,
    duplicate_ads: duplicateAds,
    duplicate_rate: duplicateRate,
    pages_scanned: pagesScanned,
    ads_per_page: adsPerPage,
    hourly_observations: hourlyObservations,
    hourly_unique_ads: hourlyUniqueAds,
  };
}

export async function queryMasterListings(params?: {
  search?: string;
  categoryId?: string;
  sortMode?: string;
  syncStatus?: string;
  offset?: number;
  limit?: number;
}): Promise<{ items: MasterListing[]; total: number }> {
  const db = await getDb();
  let all = await db.getAll('master_listings');

  if (params?.categoryId) {
    all = all.filter((item) => item.categories.includes(params.categoryId!));
  }
  if (params?.sortMode) {
    all = all.filter((item) => item.sort_modes.includes(params.sortMode as never));
  }
  if (params?.syncStatus) {
    all = all.filter((item) => item.sync_status === params.syncStatus);
  }
  if (params?.search) {
    const q = params.search.trim().toLowerCase();
    all = all.filter(
      (item) =>
        item.listing_id.includes(q) ||
        (item.title?.toLowerCase().includes(q) ?? false) ||
        (item.shop_name?.toLowerCase().includes(q) ?? false)
    );
  }

  all.sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
  const total = all.length;
  const offset = params?.offset ?? 0;
  const limit = params?.limit ?? 50;

  return {
    items: all.slice(offset, offset + limit),
    total,
  };
}

// ==========================================
// Sync Queue & Operational Logs Repository
// ==========================================

export async function getPendingSyncCount(): Promise<number> {
  const db = await getDb();
  return db.countFromIndex('ad_observations', 'by_sync_status', 'pending');
}

export async function getSyncBatches(status?: SyncBatch['status']): Promise<SyncBatch[]> {
  const db = await getDb();
  if (status) {
    return db.getAllFromIndex('sync_queue', 'by_status', status);
  }
  return db.getAll('sync_queue');
}

export async function appendLog(
  level: LogLevel,
  scope: string,
  code: string,
  message: string,
  details?: Record<string, unknown>
): Promise<void> {
  const db = await getDb();
  const entry: CollectorLogEntry = {
    timestamp: nowUtcIso(),
    level,
    scope,
    code,
    message,
    details,
  };
  await db.add('error_logs', entry);
}

export async function getRecentLogs(options?: {
  level?: LogLevel;
  limit?: number;
}): Promise<CollectorLogEntry[]> {
  const db = await getDb();
  const list = options?.level
    ? await db.getAllFromIndex('error_logs', 'by_level', options.level)
    : await db.getAll('error_logs');

  list.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return list.slice(0, options?.limit ?? 200);
}

export async function clearLogs(): Promise<void> {
  const db = await getDb();
  await db.clear('error_logs');
}

// ==========================================
// Storage Monitoring & Safe Retention Cleanup
// ==========================================

export interface StorageDiagnostics {
  counts: {
    scan_targets: number;
    scan_tasks: number;
    scan_runs: number;
    ad_observations: number;
    master_listings: number;
    daily_unique_listings: number;
    sync_queue: number;
    error_logs: number;
    pending_sync_observations: number;
  };
  estimatedUsageBytes: number | null;
  estimatedQuotaBytes: number | null;
}

export async function getStorageDiagnostics(): Promise<StorageDiagnostics> {
  const db = await getDb();
  const [
    scan_targets,
    scan_tasks,
    scan_runs,
    ad_observations,
    master_listings,
    daily_unique_listings,
    sync_queue,
    error_logs,
    pending_sync_observations,
  ] = await Promise.all([
    db.count('scan_targets'),
    db.count('scan_tasks'),
    db.count('scan_runs'),
    db.count('ad_observations'),
    db.count('master_listings'),
    db.count('daily_unique_listings'),
    db.count('sync_queue'),
    db.count('error_logs'),
    db.countFromIndex('ad_observations', 'by_sync_status', 'pending'),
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

  return {
    counts: {
      scan_targets,
      scan_tasks,
      scan_runs,
      ad_observations,
      master_listings,
      daily_unique_listings,
      sync_queue,
      error_logs,
      pending_sync_observations,
    },
    estimatedUsageBytes,
    estimatedQuotaBytes,
  };
}

/**
 * Prunes historical records older than `retentionDays` while strictly preserving unsynced observations
 * whenever `protectUnsynced` is true (Section 14 requirement: "Không xóa dữ liệu chưa đồng bộ thành công").
 */
export async function pruneRetentionData(
  retentionDays: number,
  maxLogEntries: number,
  protectUnsynced = true
): Promise<{ deletedObservations: number; deletedTasks: number; deletedLogs: number }> {
  const db = await getDb();
  const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();

  let deletedObservations = 0;
  let deletedTasks = 0;
  let deletedLogs = 0;

  // 1. Prune old observations (only if synced or protection explicitly disabled)
  const obsTx = db.transaction('ad_observations', 'readwrite');
  let obsCursor = await obsTx.store.openCursor();
  while (obsCursor) {
    const val = obsCursor.value;
    if (val.observed_at < cutoffIso) {
      if (!protectUnsynced || val.sync_status === 'synced') {
        await obsCursor.delete();
        deletedObservations++;
      }
    }
    obsCursor = await obsCursor.continue();
  }
  await obsTx.done;

  // 2. Prune terminal scan tasks older than cutoff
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
