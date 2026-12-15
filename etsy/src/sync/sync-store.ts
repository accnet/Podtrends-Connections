/** Sync state in IndexedDB: sessions, the outbox of batches, and the current job. No network. */
import { getDb } from '../storage/db';
import type {
  AdObservation,
  MasterListing,
  ScanRun,
  SyncBatch,
  SyncConnection,
  SyncJob,
  SyncSession,
  SyncSessionStatus,
} from '../types/schemas';
import { nowUtcIso } from '../utils/time';
import type { PagePayload } from './contract';
import { toPage, toPageWithoutRecord } from './mapping';
import type { PlannedBatch } from './planner';

const JOB_KEY = 'sync_job';
const CONNECTION_KEY = 'sync_connection';
/** Observations relabelled in one transaction; a large session must not block a running scan. */
const LABEL_CHUNK = 500;

// ------------------------------------------------------------------ job and connection

async function getValue<T>(key: string): Promise<T | null> {
  const record = await (await getDb()).get('kv_state', key);
  return (record?.value as T | undefined) ?? null;
}

async function putValue(key: string, value: unknown): Promise<void> {
  await (await getDb()).put('kv_state', { key, value, updated_at: nowUtcIso() });
}

export const getSyncJob = (): Promise<SyncJob | null> => getValue<SyncJob>(JOB_KEY);
export const saveSyncJob = (job: SyncJob): Promise<void> => putValue(JOB_KEY, job);
export const getSyncConnection = (): Promise<SyncConnection | null> => getValue<SyncConnection>(CONNECTION_KEY);
export const saveSyncConnection = (connection: SyncConnection): Promise<void> => putValue(CONNECTION_KEY, connection);

// ------------------------------------------------------------------ sessions

export function newSyncSession(sessionId: string): SyncSession {
  return {
    session_id: sessionId,
    status: 'pending',
    trigger: 'manual',
    pages: 0,
    observations: 0,
    batches: 0,
    batches_confirmed: 0,
    foreign_seqs: [],
    problem: null,
    labels_pending: false,
    connection_id: null,
    updated_at: nowUtcIso(),
    synced_at: null,
  };
}

export async function getSyncSession(sessionId: string): Promise<SyncSession> {
  return (await (await getDb()).get('sync_sessions', sessionId)) ?? newSyncSession(sessionId);
}

export async function updateSyncSession(sessionId: string, patch: Partial<SyncSession>): Promise<SyncSession> {
  const tx = (await getDb()).transaction('sync_sessions', 'readwrite');
  const current = (await tx.store.get(sessionId)) ?? newSyncSession(sessionId);
  const next = { ...current, ...patch, updated_at: nowUtcIso() };
  await tx.store.put(next);
  await tx.done;
  return next;
}

/** Every scan session with its sync state, newest first. Sessions that never synced have no stored state yet. */
export async function listSyncSessions(): Promise<Array<{ run: ScanRun; sync: SyncSession }>> {
  const db = await getDb();
  const [runs, states] = await Promise.all([db.getAll('scan_runs'), db.getAll('sync_sessions')]);
  const byId = new Map(states.map((state) => [state.session_id, state]));
  return runs
    .sort((a, b) => b.started_at.localeCompare(a.started_at))
    .map((run) => ({ run, sync: byId.get(run.run_id) ?? newSyncSession(run.run_id) }));
}

const OPEN_STATES: SyncSessionStatus[] = ['pending', 'sending', 'waiting'];

/** Ended sessions that still have to be sent, oldest first. A blocked one waits for "Retry". */
export async function sessionsToSync(only: string[] | null): Promise<ScanRun[]> {
  const wanted = only ? new Set(only) : null;
  return (await listSyncSessions())
    .filter(({ run, sync }) => run.ended_at && OPEN_STATES.includes(sync.status) && (!wanted || wanted.has(run.run_id)))
    .map(({ run }) => run)
    .reverse();
}

/** Give blocked sessions another try. `ids` null: all of them. */
export async function unblockSessions(ids: string[] | null): Promise<number> {
  const tx = (await getDb()).transaction('sync_sessions', 'readwrite');
  const blocked = await tx.store.index('by_status').getAll('blocked');
  const chosen = ids ? blocked.filter((session) => ids.includes(session.session_id)) : blocked;
  for (const session of chosen) {
    await tx.store.put({ ...session, status: 'pending', problem: null, updated_at: nowUtcIso() });
  }
  await tx.done;
  return chosen.length;
}

// ------------------------------------------------------------------ outbox

export async function getSessionBatches(sessionId: string): Promise<SyncBatch[]> {
  const batches = await (await getDb()).getAllFromIndex('sync_queue', 'by_session_id', sessionId);
  return batches.sort((a, b) => a.seq - b.seq);
}

export async function saveBatch(batch: SyncBatch): Promise<void> {
  await (await getDb()).put('sync_queue', batch);
}

export async function addBatch(sessionId: string, seq: number, planned: PlannedBatch, sha256: string): Promise<void> {
  // `add`, not `put`: a used sequence number must never get other bytes.
  await (await getDb()).add('sync_queue', {
    batch_id: `${sessionId}#${seq}`,
    session_id: sessionId,
    seq,
    body: planned.body,
    sha256,
    bytes: planned.bytes,
    page_scan_ids: planned.pageScanIds,
    observations: planned.observations,
    outcomes: planned.outcomes,
    status: 'stored',
    abandoned_reason: null,
    attempts: 0,
    created_at: nowUtcIso(),
    confirmed_at: null,
  });
}

/** Move the content of a batch to a new sequence number, in one step. */
export async function renumberBatch(batch: SyncBatch, seq: number, reason: string): Promise<void> {
  const tx = (await getDb()).transaction('sync_queue', 'readwrite');
  await tx.store.add({ ...batch, batch_id: `${batch.session_id}#${seq}`, seq, attempts: 0 });
  await tx.store.put({ ...batch, status: 'abandoned', abandoned_reason: reason, body: null });
  await tx.done;
}

/**
 * Pages of a session that are in no batch yet, in the order they were scanned.
 * One page is read at a time, so 250 pages need no more memory than one.
 */
export async function* unplannedPages(
  sessionId: string,
  planned: Set<string>
): AsyncGenerator<PagePayload> {
  const db = await getDb();
  const records = (await db.getAllFromIndex('page_scans', 'by_session_id', sessionId)).sort(
    (a, b) => a.scanned_at.localeCompare(b.scanned_at) || a.page_scan_id.localeCompare(b.page_scan_id)
  );
  const known = new Set(records.map((record) => record.page_scan_id));
  let covered = 0;
  for (const record of records) {
    if (planned.has(record.page_scan_id)) {
      covered += await db.countFromIndex('ad_observations', 'by_page_scan_id', record.page_scan_id);
      continue;
    }
    const observations = await db.getAllFromIndex('ad_observations', 'by_page_scan_id', record.page_scan_id);
    covered += observations.length;
    yield toPage(record, observations, await listingsOf(observations));
  }

  // Versions up to 1.1 wrote no page records.
  if ((await db.countFromIndex('ad_observations', 'by_run_id', sessionId)) === covered) return;
  const orphans = new Map<string, AdObservation[]>();
  for (const observation of await db.getAllFromIndex('ad_observations', 'by_run_id', sessionId)) {
    const pageId = observation.page_scan_id;
    if (known.has(pageId) || planned.has(pageId)) continue;
    orphans.set(pageId, [...(orphans.get(pageId) ?? []), observation]);
  }
  for (const observations of orphans.values()) {
    yield toPageWithoutRecord(observations, await listingsOf(observations));
  }
}

async function listingsOf(observations: AdObservation[]): Promise<Map<string, MasterListing>> {
  const store = (await getDb()).transaction('master_listings').store;
  const found = await Promise.all(observations.map((observation) => store.get(observation.listing_id)));
  return new Map(found.filter((listing) => listing !== undefined).map((listing) => [listing.listing_id, listing]));
}

// ------------------------------------------------------------------ confirmed sessions

/** The server has the whole session. This row is the truth; the labels on single records follow and can be finished later. */
export async function markSessionSynced(sessionId: string, connectionId: string | null): Promise<void> {
  const tx = (await getDb()).transaction(['sync_sessions', 'sync_queue', 'scan_runs'], 'readwrite');
  const sessions = tx.objectStore('sync_sessions');
  const current = (await sessions.get(sessionId)) ?? newSyncSession(sessionId);
  const now = nowUtcIso();
  await sessions.put({
    ...current, status: 'synced', problem: null, labels_pending: true, connection_id: connectionId, updated_at: now, synced_at: now,
  });
  for (const batch of await tx.objectStore('sync_queue').index('by_session_id').getAll(sessionId)) {
    await tx.objectStore('sync_queue').put({ ...batch, body: null });
  }
  const run = await tx.objectStore('scan_runs').get(sessionId);
  if (run) await tx.objectStore('scan_runs').put({ ...run, sync_status: 'synced' });
  await tx.done;
  await labelSynced(sessionId);
}

/** Put the `synced` label on the records of confirmed sessions. Safe to repeat. */
export async function labelSynced(sessionId: string): Promise<void> {
  const db = await getDb();
  const keys = await db.getAllKeysFromIndex('ad_observations', 'by_run_id', sessionId);
  for (let start = 0; start < keys.length; start += LABEL_CHUNK) {
    const tx = db.transaction(['ad_observations', 'master_listings'], 'readwrite');
    const observations = tx.objectStore('ad_observations');
    const listings = tx.objectStore('master_listings');
    await Promise.all(keys.slice(start, start + LABEL_CHUNK).map(async (key) => {
      const observation = await observations.get(key);
      if (!observation || observation.sync_status === 'synced') return;
      await observations.put({ ...observation, sync_status: 'synced' });
      const listing = await listings.get(observation.listing_id);
      // A listing counts as synced while its newest sighting is.
      if (listing && listing.last_session_id === sessionId && listing.sync_status !== 'synced') {
        await listings.put({ ...listing, sync_status: 'synced' });
      }
    }));
    await tx.done;
  }
  await updateSyncSession(sessionId, { labels_pending: false });
}

export async function finishLabels(): Promise<void> {
  const synced = await (await getDb()).getAllFromIndex('sync_sessions', 'by_status', 'synced');
  for (const session of synced.filter((s) => s.labels_pending)) await labelSynced(session.session_id);
}
