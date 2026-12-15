import { getDB } from './db';
import {
  evaluateSnapshotQualityAndRanks,
  type PageMetaHint,
} from '../core/quality-validator';
import {
  DEFAULT_SETTINGS,
  EXTRACTOR_VERSION,
  SCHEMA_VERSION,
  type ActivityLogCategory,
  type ActivityLogEntry,
  type ActivityLogLevel,
  type BlockReason,
  type CaptureMode,
  type CollectionSession,
  type CollectorSettings,
  type PageCheckpointState,
  type PageContext,
  type RankingObservation,
  type RawObservation,
  type ScheduleJobConfig,
  type SessionStatus,
  type SyncState,
} from '../types/models';

const ACTIVE_SESSION_KEY = 'active_snapshot_id';
const SETTINGS_KEY = 'collector_settings';

export function generateSnapshotId(prefix = 'rb'): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  const timePart = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const randPart = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${datePart}_${timePart}_${randPart}`;
}

export interface CreateSessionInput {
  context: PageContext;
  captureMode: CaptureMode;
  targetPages: number;
  tabId: number | null;
  snapshotId?: string;
  scheduleId?: string | null;
}

export async function createSession(
  input: CreateSessionInput,
): Promise<CollectionSession> {
  const db = await getDB();
  const now = new Date().toISOString();
  const snapshotId = input.snapshotId ?? generateSnapshotId('rb');
  const startPage = Math.max(1, input.context.page || 1);
  const targetPages =
    input.captureMode === 'current_page' ? 1 : Math.max(1, input.targetPages);

  const pages: Record<number, PageCheckpointState> = {};
  for (let i = 0; i < targetPages; i++) {
    const pageNum = startPage + i;
    pages[pageNum] = {
      page: pageNum,
      status: 'pending',
      record_count: 0,
      captured_at: null,
    };
  }

  const session: CollectionSession = {
    snapshot_id: snapshotId,
    source: input.context.source,
    country: input.context.country || 'unknown',
    category: input.context.category || 'all',
    query: input.context.query || '',
    sort_type: input.context.sort_type || 'trending',
    include_mature_content: Boolean(input.context.include_mature_content),
    capture_mode: input.captureMode,
    schedule_id: input.scheduleId ?? null,
    status: 'running',
    block_reason: null,
    started_at: now,
    updated_at: now,
    finished_at: null,
    start_page: startPage,
    target_pages: targetPages,
    current_page: startPage,
    last_url: input.context.url,
    tab_id: input.tabId,
    total_records: 0,
    unique_works: 0,
    duplicate_count: 0,
    duplicate_rate: 0,
    inferred_page_size: null,
    extractor_version: EXTRACTOR_VERSION,
    pages,
  };

  const tx = db.transaction(['sessions', 'meta', 'logs'], 'readwrite');
  await tx.objectStore('sessions').put(session);
  await tx.objectStore('meta').put({ key: ACTIVE_SESSION_KEY, value: snapshotId });
  await tx.objectStore('logs').add({
    snapshot_id: snapshotId,
    page: startPage,
    category: 'session',
    timestamp: now,
    level: 'info',
    message: `Started session (${input.captureMode}) for ${session.country} · ${session.category} [${session.sort_type}], target ${targetPages} page(s).`,
  });
  await tx.done;

  return session;
}

export async function getSession(
  snapshotId: string,
): Promise<CollectionSession | undefined> {
  const db = await getDB();
  return db.get('sessions', snapshotId);
}

export async function listSessions(): Promise<CollectionSession[]> {
  const db = await getDB();
  const all = await db.getAll('sessions');
  return all.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export async function getActiveSnapshotId(): Promise<string | null> {
  const db = await getDB();
  const rec = await db.get('meta', ACTIVE_SESSION_KEY);
  return typeof rec?.value === 'string' ? rec.value : null;
}

export async function setActiveSnapshotId(
  snapshotId: string | null,
): Promise<void> {
  const db = await getDB();
  await db.put('meta', { key: ACTIVE_SESSION_KEY, value: snapshotId });
}

export async function getActiveSession(): Promise<CollectionSession | null> {
  const id = await getActiveSnapshotId();
  if (!id) return null;
  const session = await getSession(id);
  return session ?? null;
}

/**
 * Returns any currently running session across the entire DB (prevents overlapping sessions).
 */
export async function findAnyRunningSession(): Promise<CollectionSession | null> {
  const db = await getDB();
  const running = await db.getAllFromIndex(
    'sessions',
    'by_status',
    IDBKeyRange.only('running'),
  );
  return running[0] ?? null;
}

/**
 * Atomically saves or replaces a page's observations within a session,
 * runs the Page Quality Validator & Evidence-based Ranking Engine across the snapshot,
 * and updates page + snapshot quality summaries inside a single IndexedDB transaction.
 */
export async function savePageCheckpoint(params: {
  snapshotId: string;
  page: number;
  url: string;
  country?: string;
  category?: string;
  sortType?: string;
  hasNextPage?: boolean;
  domDeclaredPageSize?: number | null;
  rawObservations: RawObservation[];
  capturedAt?: string;
}): Promise<CollectionSession> {
  const db = await getDB();
  const capturedAt = params.capturedAt ?? new Date().toISOString();

  const tx = db.transaction(['sessions', 'observations', 'logs', 'sync_sessions'], 'readwrite');
  // In the same transaction, so a page cannot slip in while the sync builds its batches.
  if (isSealedBySync(await tx.objectStore('sync_sessions').get(params.snapshotId))) {
    throw new Error(SEALED_MESSAGE);
  }
  const sessionStore = tx.objectStore('sessions');
  const obsStore = tx.objectStore('observations');
  const logStore = tx.objectStore('logs');

  const session = await sessionStore.get(params.snapshotId);
  if (!session) {
    throw new Error(`Session not found: ${params.snapshotId}`);
  }

  // 1. Delete existing observations for (snapshot_id, page) if re-capturing
  const pageIndex = obsStore.index('by_snapshot_page');
  let cursor = await pageIndex.openCursor(
    IDBKeyRange.only([params.snapshotId, params.page]),
  );
  let replacedCount = 0;
  while (cursor) {
    replacedCount++;
    await cursor.delete();
    cursor = await cursor.continue();
  }

  const effectiveCountry = params.country || session.country;
  const effectiveCategory = params.category || session.category;
  const effectiveSort = params.sortType || session.sort_type;

  // 2. Insert raw observations for this page
  for (const raw of params.rawObservations) {
    const record: RankingObservation = {
      schema_version: SCHEMA_VERSION,
      snapshot_id: params.snapshotId,
      captured_at: capturedAt,
      country: effectiveCountry,
      category: effectiveCategory,
      sort_type: effectiveSort,
      page: params.page,
      position: raw.position,
      rank: null,
      page_size: null,
      rank_method: '',
      work_id: raw.work_id,
      title: raw.title,
      raw_title: raw.raw_title ?? raw.title,
      artist: raw.artist,
      artist_url: raw.artist_url,
      product_type: raw.product_type,
      product_variant: raw.product_variant ?? '',
      product_url: raw.product_url,
      image_url: raw.image_url,
      price: raw.price,
      currency: raw.currency,
    };
    await obsStore.put(record);
  }

  // 3. Mark page completed initially so quality evaluator includes it
  session.pages[params.page] = {
    page: params.page,
    status: 'completed',
    record_count: params.rawObservations.length,
    captured_at: capturedAt,
    url: params.url,
  };
  session.current_page = params.page;
  session.last_url = params.url;
  session.updated_at = capturedAt;

  // 4. Read all snapshot observations and run full Page Quality Validator & Ranking Engine
  const allObs = await obsStore
    .index('by_snapshot')
    .getAll(IDBKeyRange.only(params.snapshotId));

  const pageHints: Record<number, PageMetaHint> = {};
  for (const [pKey, pState] of Object.entries(session.pages)) {
    const pNum = Number(pKey);
    pageHints[pNum] = {
      page: pNum,
      hasNextPage:
        pNum === params.page
          ? params.hasNextPage
          : pNum < params.page
            ? true
            : undefined,
      domDeclaredPageSize:
        pNum === params.page
          ? params.domDeclaredPageSize
          : pState.inferred_page_size ?? null,
    };
  }

  const evaluation = evaluateSnapshotQualityAndRanks({
    observations: allObs,
    pagesMap: session.pages,
    startPage: session.start_page,
    targetPages: session.target_pages,
    pageHints,
  });

  // Persist updated rank, page_size, and rank_method on observations where changed
  const prevByKey = new Map<string, RankingObservation>();
  for (const orig of allObs) {
    prevByKey.set(`${orig.page}:${orig.position}`, orig);
  }

  for (const updatedObs of evaluation.updatedObservations) {
    const orig = prevByKey.get(`${updatedObs.page}:${updatedObs.position}`);
    if (
      !orig ||
      orig.rank !== updatedObs.rank ||
      orig.page_size !== updatedObs.page_size ||
      orig.rank_method !== updatedObs.rank_method
    ) {
      await obsStore.put(updatedObs);
    }
  }

  // Update per-page quality telemetry on session.pages
  for (const [pStr, report] of Object.entries(evaluation.pageReports)) {
    const pNum = Number(pStr);
    const existing = session.pages[pNum];
    if (existing) {
      existing.unique_work_count = report.unique_work_ids;
      existing.page_fingerprint = report.page_fingerprint;
      existing.inferred_page_size = report.inferred_page_size;
      existing.max_overlap_ratio = report.max_overlap_ratio;
      existing.max_overlap_page = report.max_overlap_page;
      existing.is_duplicate_page = report.is_duplicate_page;
      existing.quality_grade = report.quality_grade;
      existing.warnings = report.warnings;
      existing.quality = report;
    }
  }

  session.total_records = evaluation.snapshotSummary.total_records;
  session.unique_works = evaluation.snapshotSummary.unique_works;
  session.duplicate_count = evaluation.snapshotSummary.duplicate_records;
  session.duplicate_rate = evaluation.snapshotSummary.duplicate_rate;
  session.inferred_page_size = evaluation.inferredPageSize;
  session.quality_summary = evaluation.snapshotSummary;

  const completedCount = Object.values(session.pages).filter(
    (p) => p.status === 'completed',
  ).length;

  if (
    session.capture_mode === 'current_page' ||
    completedCount >= session.target_pages
  ) {
    session.status = 'completed';
    session.finished_at = capturedAt;
  }

  await sessionStore.put(session);

  const thisPageReport = evaluation.pageReports[params.page];
  const actionVerb =
    replacedCount > 0 ? `Re-captured (replaced ${replacedCount})` : 'Captured';

  await logStore.add({
    snapshot_id: params.snapshotId,
    page: params.page,
    category: 'extraction',
    timestamp: capturedAt,
    level: 'success',
    message: `${actionVerb} page ${params.page}: ${params.rawObservations.length} cards (${thisPageReport?.unique_work_ids ?? 0} unique, grade: ${thisPageReport?.quality_grade ?? 'verified'}, rank: ${thisPageReport?.rank_method ?? 'n/a'}).`,
    details: thisPageReport ? JSON.stringify(thisPageReport) : undefined,
  });

  if (thisPageReport && thisPageReport.warnings.length > 0) {
    await logStore.add({
      snapshot_id: params.snapshotId,
      page: params.page,
      category: 'quality',
      timestamp: capturedAt,
      level: thisPageReport.is_duplicate_page ? 'error' : 'warn',
      message: `Page ${params.page} quality warning: ${thisPageReport.warnings.join(' | ')}`,
      details: JSON.stringify({
        fingerprint: thisPageReport.page_fingerprint,
        max_overlap_page: thisPageReport.max_overlap_page,
        max_overlap_ratio: thisPageReport.max_overlap_ratio,
        missing_fields: thisPageReport.missing_fields,
      }),
    });
  }

  await tx.done;
  return session;
}

export async function markPageFailedOrBlocked(params: {
  snapshotId: string;
  page: number;
  status: 'failed' | 'blocked';
  blockReason?: BlockReason;
  errorMessage: string;
  url?: string;
}): Promise<CollectionSession | null> {
  const db = await getDB();
  const now = new Date().toISOString();
  const tx = db.transaction(['sessions', 'logs'], 'readwrite');
  const sessionStore = tx.objectStore('sessions');
  const session = await sessionStore.get(params.snapshotId);
  if (!session) {
    await tx.done;
    return null;
  }

  const prev = session.pages[params.page];
  session.pages[params.page] = {
    ...prev,
    page: params.page,
    status: params.status === 'blocked' ? 'blocked' : 'failed',
    record_count: prev?.record_count ?? 0,
    captured_at: prev?.captured_at ?? null,
    url: params.url ?? prev?.url,
    error: params.errorMessage,
  };

  if (params.status === 'blocked') {
    session.status = 'paused_blocked';
    session.block_reason = params.blockReason ?? null;
  }
  session.updated_at = now;

  await sessionStore.put(session);
  await tx.objectStore('logs').add({
    snapshot_id: params.snapshotId,
    page: params.page,
    category: 'validation',
    timestamp: now,
    level: params.status === 'blocked' ? 'warn' : 'error',
    message: `Page ${params.page} ${params.status}: ${params.errorMessage}`,
  });

  await tx.done;
  return session;
}

export async function updateSessionStatus(params: {
  snapshotId: string;
  status: SessionStatus;
  blockReason?: BlockReason;
  tabId?: number | null;
  logMessage?: string;
  logCategory?: ActivityLogCategory;
}): Promise<CollectionSession | null> {
  const db = await getDB();
  const now = new Date().toISOString();
  const tx = db.transaction(['sessions', 'meta', 'logs'], 'readwrite');
  const sessionStore = tx.objectStore('sessions');
  const session = await sessionStore.get(params.snapshotId);
  if (!session) {
    await tx.done;
    return null;
  }

  session.status = params.status;
  if (params.blockReason !== undefined) {
    session.block_reason = params.blockReason;
  }
  if (params.tabId !== undefined) {
    session.tab_id = params.tabId;
  }
  if (params.status === 'completed' || params.status === 'failed') {
    session.finished_at = session.finished_at ?? now;
  } else if (params.status === 'running') {
    session.finished_at = null;
    session.block_reason = null;
    await tx.objectStore('meta').put({
      key: ACTIVE_SESSION_KEY,
      value: params.snapshotId,
    });
  }
  session.updated_at = now;

  await sessionStore.put(session);

  if (params.logMessage) {
    await tx.objectStore('logs').add({
      snapshot_id: params.snapshotId,
      category: params.logCategory ?? 'session',
      timestamp: now,
      level:
        params.status === 'failed'
          ? 'error'
          : params.status === 'paused_blocked'
            ? 'warn'
            : 'info',
      message: params.logMessage,
    });
  }

  await tx.done;
  return session;
}

export async function getSessionObservations(
  snapshotId: string,
): Promise<RankingObservation[]> {
  const db = await getDB();
  const records = await db.getAllFromIndex(
    'observations',
    'by_snapshot',
    IDBKeyRange.only(snapshotId),
  );
  return records.sort((a, b) =>
    a.page !== b.page ? a.page - b.page : a.position - b.position,
  );
}

/** True while Merch Research is being sent this snapshot, or it waits for that. Such a snapshot must stay. */
function isInOutbox(state: SyncState | undefined): boolean {
  return state !== undefined && ['pending', 'sending', 'waiting'].includes(state.status);
}

/** True when Merch Research already has, or is getting, pages of this snapshot: no page may change or be added. */
export function isSealedBySync(state: SyncState | undefined): boolean {
  return state !== undefined && (state.batches > 0 || state.status === 'sending' || state.status === 'synced');
}

export const SEALED_MESSAGE =
  'This snapshot was already sent to Merch Research. Start a new collection instead.';

export async function assertNotSealed(snapshotId: string): Promise<void> {
  const db = await getDB();
  if (isSealedBySync(await db.get('sync_sessions', snapshotId))) throw new Error(SEALED_MESSAGE);
}

export async function deleteSession(snapshotId: string): Promise<void> {
  const db = await getDB();
  const tx = db.transaction(
    ['sessions', 'observations', 'logs', 'meta', 'sync_sessions', 'sync_queue'],
    'readwrite',
  );

  if ((await tx.objectStore('sync_sessions').get(snapshotId))?.status === 'sending') {
    throw new Error('This snapshot is being sent to Merch Research. Try again when the sync has ended.');
  }
  await tx.objectStore('sync_sessions').delete(snapshotId);
  for (const key of await tx.objectStore('sync_queue').index('by_snapshot').getAllKeys(snapshotId)) {
    await tx.objectStore('sync_queue').delete(key);
  }

  await tx.objectStore('sessions').delete(snapshotId);

  let obsCursor = await tx
    .objectStore('observations')
    .index('by_snapshot')
    .openCursor(IDBKeyRange.only(snapshotId));
  while (obsCursor) {
    await obsCursor.delete();
    obsCursor = await obsCursor.continue();
  }

  let logCursor = await tx
    .objectStore('logs')
    .index('by_snapshot')
    .openCursor(IDBKeyRange.only(snapshotId));
  while (logCursor) {
    await logCursor.delete();
    logCursor = await logCursor.continue();
  }

  const activeRec = await tx.objectStore('meta').get(ACTIVE_SESSION_KEY);
  if (activeRec?.value === snapshotId) {
    await tx.objectStore('meta').put({ key: ACTIVE_SESSION_KEY, value: null });
  }

  await tx.done;
}

/**
 * Enforces retention limit by deleting oldest terminal (completed/failed) snapshots
 * exceeding `maxSnapshots`. Never deletes running or paused sessions, nor one that still has to reach Merch Research.
 */
export async function applySnapshotRetention(maxSnapshots: number): Promise<number> {
  if (!Number.isFinite(maxSnapshots) || maxSnapshots < 1) return 0;
  const all = await listSessions(); // Sorted newest first
  const terminal = all.filter(
    (s) => s.status === 'completed' || s.status === 'failed',
  );
  if (terminal.length <= maxSnapshots) return 0;

  const db = await getDB();
  const states = new Map((await db.getAll('sync_sessions')).map((s) => [s.snapshot_id, s]));
  const toDelete = terminal.slice(maxSnapshots).filter((s) => !isInOutbox(states.get(s.snapshot_id)));
  for (const s of toDelete) {
    await deleteSession(s.snapshot_id);
  }
  return toDelete.length;
}

export async function appendLog(
  snapshotId: string | null,
  level: ActivityLogLevel,
  message: string,
  details?: string,
  category: ActivityLogCategory = 'session',
  page?: number | null,
): Promise<void> {
  const db = await getDB();
  await db.add('logs', {
    snapshot_id: snapshotId,
    page: page ?? null,
    category,
    timestamp: new Date().toISOString(),
    level,
    message,
    details,
  });
}

export async function getSessionLogs(
  snapshotId: string | null,
  limit = 150,
): Promise<ActivityLogEntry[]> {
  const db = await getDB();
  let entries: ActivityLogEntry[];
  if (snapshotId) {
    entries = await db.getAllFromIndex(
      'logs',
      'by_snapshot',
      IDBKeyRange.only(snapshotId),
    );
  } else {
    entries = await db.getAll('logs');
  }
  entries.sort((a, b) => {
    const cmp = b.timestamp.localeCompare(a.timestamp);
    return cmp !== 0 ? cmp : (b.id ?? 0) - (a.id ?? 0);
  });
  return entries.slice(0, limit);
}

export async function getSettings(): Promise<CollectorSettings> {
  const db = await getDB();
  const rec = await db.get('meta', SETTINGS_KEY);
  if (!rec || typeof rec.value !== 'object' || rec.value === null) {
    return { ...DEFAULT_SETTINGS };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...(rec.value as Partial<CollectorSettings>),
  };
}

export async function saveSettings(
  partial: Partial<CollectorSettings>,
): Promise<CollectorSettings> {
  const current = await getSettings();
  const updated: CollectorSettings = {
    ...current,
    ...partial,
    default_page_limit: Math.min(
      200,
      Math.max(
        1,
        Number(partial.default_page_limit ?? current.default_page_limit) || 20,
      ),
    ),
    auto_nav_delay_ms: Math.max(
      50,
      Number(partial.auto_nav_delay_ms ?? current.auto_nav_delay_ms) || 3200,
    ),
  };
  const db = await getDB();
  await db.put('meta', { key: SETTINGS_KEY, value: updated });
  return updated;
}

// --- Schedule Job CRUD ---
export async function listSchedules(): Promise<ScheduleJobConfig[]> {
  const db = await getDB();
  const list = await db.getAll('schedules');
  return list.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function getSchedule(
  id: string,
): Promise<ScheduleJobConfig | undefined> {
  const db = await getDB();
  return db.get('schedules', id);
}

export async function saveSchedule(
  schedule: ScheduleJobConfig,
): Promise<ScheduleJobConfig> {
  const db = await getDB();
  await db.put('schedules', schedule);
  return schedule;
}

export async function deleteSchedule(id: string): Promise<void> {
  const db = await getDB();
  await db.delete('schedules', id);
}

export interface StorageDiagnostics {
  sessionCount: number;
  observationCount: number;
  logCount: number;
  scheduleCount: number;
  activeSnapshotId: string | null;
  usageBytes: number | null;
  quotaBytes: number | null;
}

export async function getStorageDiagnostics(): Promise<StorageDiagnostics> {
  const db = await getDB();
  const [
    sessionCount,
    observationCount,
    logCount,
    scheduleCount,
    activeSnapshotId,
  ] = await Promise.all([
    db.count('sessions'),
    db.count('observations'),
    db.count('logs'),
    db.count('schedules'),
    getActiveSnapshotId(),
  ]);

  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;
  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      usageBytes = est.usage ?? null;
      quotaBytes = est.quota ?? null;
    } catch {
      // Ignore estimate errors in restricted contexts
    }
  }

  return {
    sessionCount,
    observationCount,
    logCount,
    scheduleCount,
    activeSnapshotId,
    usageBytes,
    quotaBytes,
  };
}

export async function recoverInterruptedSessions(): Promise<number> {
  const db = await getDB();
  const runningSessions = await db.getAllFromIndex(
    'sessions',
    'by_status',
    IDBKeyRange.only('running'),
  );
  if (runningSessions.length === 0) return 0;

  const now = new Date().toISOString();
  const tx = db.transaction(['sessions', 'logs'], 'readwrite');
  for (const s of runningSessions) {
    s.status = 'paused';
    s.updated_at = now;
    await tx.objectStore('sessions').put(s);
    await tx.objectStore('logs').add({
      snapshot_id: s.snapshot_id,
      category: 'session',
      timestamp: now,
      level: 'warn',
      message:
        'Extension/browser restarted: interrupted session safely preserved and paused at last checkpoint.',
    });
  }
  await tx.done;
  return runningSessions.length;
}
