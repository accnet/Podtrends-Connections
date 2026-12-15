/** Sync state in IndexedDB: settings, the last hello, the current job, one row per snapshot and the outbox. No network. */
import { getDB } from '../storage/db';
import { getSessionObservations, listSessions } from '../storage/repositories';
import type {
  CollectionSession, SyncBatch, SyncConnection, SyncJob, SyncProblem, SyncSettings, SyncState,
} from '../types/models';
import type { DataClass, PagePayload, SnapshotResult } from './contract';
import { toPages } from './mapping';
import type { PlannedBatch } from './planner';

const SETTINGS_KEY = 'sync_settings';
const CONNECTION_KEY = 'sync_connection';
const JOB_KEY = 'sync_job';
/** Scans of the Cloudflare batch test; they are no market data. */
const BATCH_TEST = '__batch_cf_test__';

const nowIso = (): string => new Date().toISOString();

async function getValue<T>(key: string): Promise<T | null> {
  return ((await (await getDB()).get('meta', key))?.value as T | undefined) ?? null;
}
async function putValue(key: string, value: unknown): Promise<void> {
  await (await getDB()).put('meta', { key, value });
}

export const getSyncJob = (): Promise<SyncJob | null> => getValue<SyncJob>(JOB_KEY);
export const saveSyncJob = (job: SyncJob): Promise<void> => putValue(JOB_KEY, job);
export const getSyncConnection = (): Promise<SyncConnection | null> => getValue<SyncConnection>(CONNECTION_KEY);
export const saveSyncConnection = (connection: SyncConnection | null): Promise<void> => putValue(CONNECTION_KEY, connection);

export async function getSyncSettings(): Promise<SyncSettings> {
  const tx = (await getDB()).transaction('meta', 'readwrite');
  const stored = ((await tx.store.get(SETTINGS_KEY))?.value ?? {}) as Partial<SyncSettings>;
  const settings: SyncSettings = {
    base_url: stored.base_url ?? '',
    token: stored.token ?? '',
    automatic: stored.automatic ?? false,
    collector_id: stored.collector_id ?? `col_rb_${crypto.randomUUID()}`,
  };
  if (!stored.collector_id) await tx.store.put({ key: SETTINGS_KEY, value: settings });
  await tx.done;
  return settings;
}

export async function saveSyncSettings(patch: Partial<Omit<SyncSettings, 'collector_id'>>): Promise<SyncSettings> {
  const next = { ...(await getSyncSettings()), ...patch };
  await putValue(SETTINGS_KEY, next);
  return next;
}

// ------------------------------------------------------------------ snapshots

function newState(snapshotId: string): SyncState {
  return {
    snapshot_id: snapshotId, status: 'pending', pages: 0, observations: 0, batches: 0, batches_confirmed: 0, foreign_seqs: [],
    result: null, problem: null, updated_at: nowIso(), synced_at: null,
  };
}

export async function getSyncState(snapshotId: string): Promise<SyncState> {
  return (await (await getDB()).get('sync_sessions', snapshotId)) ?? newState(snapshotId);
}

export async function updateSyncState(snapshotId: string, patch: Partial<SyncState>): Promise<SyncState> {
  const tx = (await getDB()).transaction('sync_sessions', 'readwrite');
  const next = { ...((await tx.store.get(snapshotId)) ?? newState(snapshotId)), ...patch, updated_at: nowIso() };
  await tx.store.put(next);
  await tx.done;
  return next;
}

/** Category pages whose address uses another word than the category has here. */
const CATEGORY_SLUGS: Record<string, string> = { sweatshirts: 'hoodies-sweatshirts' };

/** `/shop/t-shirts?iaCode=u-tees` is the category t-shirts, but the collector keeps the word of the address in `query`. */
function isSearch({ query, category }: CollectionSession): boolean {
  const words = query.trim().toLowerCase().replace(/\s+/g, '-');
  return words !== '' && words !== category && CATEGORY_SLUGS[words] !== category;
}

/** Why a snapshot is never offered for sync, or null. */
export function notSyncable(session: CollectionSession): string | null {
  if (session.status !== 'completed' && session.status !== 'failed') return 'not ended';
  if (session.total_records === 0) return 'empty';
  if (session.schedule_id === BATCH_TEST) return 'batch test';
  if (isSearch(session)) return 'search listing';
  return null;
}

/** With automatic sync on, a finished scan is queued at once, which also protects it from the cleanup of old snapshots. */
export async function queueForAutomaticSync(session: CollectionSession): Promise<void> {
  if (session.status !== 'completed' || notSyncable(session) !== null) return;
  if ((await getSyncSettings()).automatic) await updateSyncState(session.snapshot_id, {});
}

/** Every snapshot that can be synced, with its state, newest first. */
export async function listSyncStates(): Promise<Array<{ session: CollectionSession; state: SyncState }>> {
  const states = new Map((await (await getDB()).getAll('sync_sessions')).map((state) => [state.snapshot_id, state]));
  return (await listSessions())
    .filter((session) => notSyncable(session) === null)
    .map((session) => ({ session, state: states.get(session.snapshot_id) ?? newState(session.snapshot_id) }));
}

export interface SyncChoice {
  ids: string[] | null;
  dataClass: DataClass;
  /** Automatic sync sends complete snapshots only; a person may send a failed one. */
  completedOnly: boolean;
}

/** What still has to be sent, oldest first. A connection sees only its own kind of data. A blocked one waits for "Retry". */
export async function snapshotsToSync({ ids, dataClass, completedOnly }: SyncChoice): Promise<CollectionSession[]> {
  return (await listSyncStates())
    .filter(({ session, state }) =>
      ['pending', 'sending', 'waiting'].includes(state.status) &&
      Boolean(session.synthetic) === (dataClass === 'synthetic') &&
      (!ids || ids.includes(session.snapshot_id)) &&
      (!completedOnly || session.status === 'completed'))
    .map(({ session }) => session)
    .reverse();
}

/** True when a finished scan has not reached Merch Research yet. Automatic sync starts only then. */
export async function hasCompletedWaiting(): Promise<boolean> {
  return (await listSyncStates()).some(
    ({ session, state }) => session.status === 'completed' && ['pending', 'sending', 'waiting'].includes(state.status));
}

/** Give blocked snapshots another try. `ids` null: all blocked ones. A closed one only when a person names it. */
export async function unblock(ids: string[] | null): Promise<number> {
  const tx = (await getDB()).transaction('sync_sessions', 'readwrite');
  const blocked = (await tx.store.getAll()).filter((s) =>
    ids ? ['blocked', 'closed'].includes(s.status) && ids.includes(s.snapshot_id) : s.status === 'blocked');
  for (const state of blocked) await tx.store.put({ ...state, status: 'pending', problem: null, updated_at: nowIso() });
  await tx.done;
  return blocked.length;
}

// ------------------------------------------------------------------ outbox

export async function getBatches(snapshotId: string): Promise<SyncBatch[]> {
  return (await (await getDB()).getAllFromIndex('sync_queue', 'by_snapshot', snapshotId)).sort((a, b) => a.seq - b.seq);
}

export async function saveBatch(batch: SyncBatch): Promise<void> {
  await (await getDB()).put('sync_queue', batch);
}

export async function addBatch(snapshotId: string, seq: number, planned: PlannedBatch, sha256: string): Promise<void> {
  // `add`, not `put`: a used sequence number must never get other bytes.
  await (await getDB()).add('sync_queue', {
    snapshot_id: snapshotId, seq, body: planned.body, sha256, bytes: planned.bytes, page_nos: planned.pageNos,
    observations: planned.observations, status: 'stored', abandoned_reason: null,
  });
}

/** Move the content of a batch to a new sequence number, in one step. */
export async function renumberBatch(batch: SyncBatch, seq: number, reason: string): Promise<void> {
  const tx = (await getDB()).transaction('sync_queue', 'readwrite');
  await tx.store.add({ ...batch, seq });
  await tx.store.put({ ...batch, status: 'abandoned', abandoned_reason: reason, body: null });
  await tx.done;
}

/** Pages that are in no batch yet. */
export async function unplannedPages(snapshotId: string, planned: Set<number>): Promise<PagePayload[]> {
  return toPages(await getSessionObservations(snapshotId)).filter((page) => !planned.has(page.page_no));
}

/** The server has the whole snapshot, so the bytes are no longer needed. */
export async function markSynced(snapshotId: string, result: SnapshotResult | null): Promise<void> {
  const tx = (await getDB()).transaction(['sync_sessions', 'sync_queue'], 'readwrite');
  const states = tx.objectStore('sync_sessions');
  const now = nowIso();
  await states.put({
    ...((await states.get(snapshotId)) ?? newState(snapshotId)), status: 'synced', result, problem: null as SyncProblem | null,
    updated_at: now, synced_at: now,
  });
  const queue = tx.objectStore('sync_queue');
  for (const batch of await queue.index('by_snapshot').getAll(snapshotId)) await queue.put({ ...batch, body: null });
  await tx.done;
}
