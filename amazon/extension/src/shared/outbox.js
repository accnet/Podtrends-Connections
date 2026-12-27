/**
 * Sync outbox in IndexedDB (DB_VERSION 3).
 *
 * One `sync_sessions` record per preset run (keyed by the local job id) and its `sync_batches`. A batch is built
 * once: its exact body text, SHA-256 and `seq` are stored before the first request, and the same text is sent on
 * every retry until Merch Research confirms it. The pages and details already put into a batch are remembered with
 * their `crawl_time` / `captured_at`, so a later "Sync now" only adds what is new or was collected again.
 */

import { STORES } from './constants.js';
import { openDatabase, reqToPromise, txDone } from './db.js';

/** Local states of a session. `partial`: everything collected so far was sent, the run has not ended. */
export const OUTBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  SENDING: 'sending',
  WAITING: 'waiting',
  PARTIAL: 'partial',
  BLOCKED: 'blocked',
  FINALIZED: 'finalized',
  CLOSED: 'closed',
});

export const DONE_STATUSES = Object.freeze([OUTBOX_STATUS.FINALIZED, OUTBOX_STATUS.CLOSED]);

export const BATCH_STATUS = Object.freeze({
  STORED: 'stored',
  CONFIRMED: 'confirmed',
});

const batchKey = (jobId, seq) => `${jobId}:${String(seq).padStart(6, '0')}`;

export function emptyOutboxSession({ jobId, sessionId, kind, createdAt = new Date().toISOString() }) {
  return {
    job_id: jobId,
    session_id: sessionId,
    kind,
    created_at: createdAt,
    registration: null,
    registered: false,
    server_status: null,
    status: OUTBOX_STATUS.PENDING,
    planned_pages: {},
    planned_details: {},
    next_seq: 0,
    finalize: { state: 'not_sent', collection_status: null, at: null },
    snapshot: null,
    problem: null,
    counts: { batches: 0, confirmed: 0, pages: 0, items: 0, details: 0 },
    last_sent_at: null,
    updated_at: createdAt,
  };
}

export async function createOutboxSession({ jobId, sessionId, kind }) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.SYNC_SESSIONS, 'readwrite');
  const store = tx.objectStore(STORES.SYNC_SESSIONS);
  const existing = await reqToPromise(store.get(jobId));
  const record = existing || emptyOutboxSession({ jobId, sessionId, kind });
  if (!existing) store.put(record);
  await txDone(tx);
  return record;
}

export async function getOutboxSession(jobId) {
  if (!jobId) return null;
  const db = await openDatabase();
  const tx = db.transaction(STORES.SYNC_SESSIONS, 'readonly');
  return (await reqToPromise(tx.objectStore(STORES.SYNC_SESSIONS).get(jobId))) || null;
}

export async function listOutboxSessions() {
  const db = await openDatabase();
  const tx = db.transaction(STORES.SYNC_SESSIONS, 'readonly');
  const all = await reqToPromise(tx.objectStore(STORES.SYNC_SESSIONS).getAll());
  all.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return all;
}

/** Read, patch and write one session record in one transaction. `patch` may be a function of the record. */
export async function updateOutboxSession(jobId, patch) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.SYNC_SESSIONS, 'readwrite');
  const store = tx.objectStore(STORES.SYNC_SESSIONS);
  const existing = await reqToPromise(store.get(jobId));
  if (!existing) {
    await txDone(tx);
    return null;
  }
  const changes = typeof patch === 'function' ? patch(existing) : patch;
  const next = { ...existing, ...changes, updated_at: new Date().toISOString() };
  store.put(next);
  await txDone(tx);
  return next;
}

export async function getOutboxBatches(jobId) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.SYNC_BATCHES, 'readonly');
  const all = await reqToPromise(tx.objectStore(STORES.SYNC_BATCHES).index('job_id').getAll(jobId));
  all.sort((a, b) => a.seq - b.seq);
  return all;
}

export async function saveOutboxBatch(batch) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.SYNC_BATCHES, 'readwrite');
  tx.objectStore(STORES.SYNC_BATCHES).put(batch);
  await txDone(tx);
  return batch;
}

function countsOf(batches) {
  return {
    batches: batches.length,
    confirmed: batches.filter((b) => b.status === BATCH_STATUS.CONFIRMED).length,
    pages: batches.reduce((s, b) => s + b.pages, 0),
    items: batches.reduce((s, b) => s + b.items, 0),
    details: batches.reduce((s, b) => s + b.details, 0),
    details_confirmed: batches.reduce((s, b) => s + (b.status === BATCH_STATUS.CONFIRMED ? b.details : 0), 0),
  };
}

/**
 * Stores planned batches (each `{ body, sha256, bytes, pages, items, details, page_numbers, page_times, detail_asins,
 * detail_times }`) under the next free `seq` numbers and remembers what they hold, all in one transaction: either
 * the batches and the bookkeeping are stored together, or neither is.
 */
export async function addPlannedBatches(jobId, planned) {
  const db = await openDatabase();
  const tx = db.transaction([STORES.SYNC_SESSIONS, STORES.SYNC_BATCHES], 'readwrite');
  const sessions = tx.objectStore(STORES.SYNC_SESSIONS);
  const batchesStore = tx.objectStore(STORES.SYNC_BATCHES);
  const record = await reqToPromise(sessions.get(jobId));
  if (!record) {
    tx.abort();
    throw new Error(`No outbox session for ${jobId}`);
  }
  const plannedPages = { ...record.planned_pages };
  const plannedDetails = { ...record.planned_details };
  let seq = record.next_seq;
  const now = new Date().toISOString();
  for (const batch of planned) {
    batchesStore.put({
      batch_key: batchKey(jobId, seq),
      job_id: jobId,
      seq,
      body: batch.body,
      sha256: batch.sha256,
      bytes: batch.bytes,
      pages: batch.pages,
      items: batch.items,
      details: batch.details,
      page_numbers: batch.page_numbers,
      detail_asins: batch.detail_asins,
      status: BATCH_STATUS.STORED,
      server_status: null,
      attempts: 0,
      created_at: now,
      confirmed_at: null,
    });
    batch.page_numbers.forEach((n, i) => {
      plannedPages[n] = batch.page_times[i];
    });
    batch.detail_asins.forEach((asin, i) => {
      plannedDetails[asin] = batch.detail_times[i];
    });
    seq += 1;
  }
  const all = await reqToPromise(batchesStore.index('job_id').getAll(jobId));
  const next = {
    ...record,
    planned_pages: plannedPages,
    planned_details: plannedDetails,
    next_seq: seq,
    counts: countsOf(all),
    updated_at: now,
  };
  sessions.put(next);
  await txDone(tx);
  return next;
}

/** Recounts the session's batches into its record. */
export async function refreshOutboxCounts(jobId) {
  const batches = await getOutboxBatches(jobId);
  return updateOutboxSession(jobId, { counts: countsOf(batches) });
}
