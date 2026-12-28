/**
 * IndexedDB Storage Layer for Amazon Collector V1 (Data Contract First).
 *
 * Strictly separates:
 *  A. Contract Data Stores (exportable to `merch-research`):
 *     1. `products`        (keyPath: `asin`)
 *     2. `page_messages`   (keyPath: `page_message_key`, index: `crawl_job_id`)
 *     3. `session_details` (keyPath: `session_detail_key`, indexes: `crawl_job_id`, `asin`)
 *
 *  B. Operational & Telemetry Stores (never mixed into product exports):
 *     4. `collection_jobs`   (keyPath: `jobId`)
 *     5. `task_queue`        (keyPath: `taskId`)
 *     6. `request_logs`      (keyPath: `id`)
 *     7. `benchmark_results` (keyPath: `benchmarkId`)
 *     8. `extension_settings`(keyPath: `key`)
 *
 *  C. Sync outbox (DB_VERSION 3, see `outbox.js`):
 *     9. `sync_sessions` (keyPath: `job_id`)
 *    10. `sync_batches`  (keyPath: `batch_key`, index: `job_id`) — exact bytes + SHA-256 of every batch
 */

import {
  DB_NAME,
  DB_VERSION,
  DEFAULT_SETTINGS,
  PAGE_STATUS,
  STORES,
  TASK_STATUS,
} from './constants.js';
import {
  createPageMessageRecord,
  mergeDetailRecordIntoProduct,
  normalizeSettings,
  upsertProductFromListing,
} from './models.js';

let dbPromise = null;

export function openDatabase() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;

      // Drop removed V0 PoC stores if upgrading from version 1
      for (const legacyName of ['search_snapshots', 'bsr_snapshots']) {
        if (db.objectStoreNames.contains(legacyName)) {
          db.deleteObjectStore(legacyName);
        }
      }

      // Recreate `products` on v1 -> v2 upgrade to strip legacy non-contract fields cleanly
      if (event.oldVersion > 0 && event.oldVersion < 2 && db.objectStoreNames.contains(STORES.PRODUCTS)) {
        db.deleteObjectStore(STORES.PRODUCTS);
      }

      if (!db.objectStoreNames.contains(STORES.PRODUCTS)) {
        const store = db.createObjectStore(STORES.PRODUCTS, { keyPath: 'asin' });
        store.createIndex('last_crawl_job_id', 'last_crawl_job_id', { unique: false });
        store.createIndex('last_seen_at', 'last_seen_at', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.PAGE_MESSAGES)) {
        const store = db.createObjectStore(STORES.PAGE_MESSAGES, {
          keyPath: 'page_message_key',
        });
        store.createIndex('crawl_job_id', 'crawl_job_id', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SESSION_DETAILS)) {
        const store = db.createObjectStore(STORES.SESSION_DETAILS, {
          keyPath: 'session_detail_key',
        });
        store.createIndex('crawl_job_id', 'crawl_job_id', { unique: false });
        store.createIndex('asin', 'asin', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.COLLECTION_JOBS)) {
        const store = db.createObjectStore(STORES.COLLECTION_JOBS, { keyPath: 'jobId' });
        store.createIndex('status', 'status', { unique: false });
        store.createIndex('startedAtMs', 'startedAtMs', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.TASK_QUEUE)) {
        const store = db.createObjectStore(STORES.TASK_QUEUE, { keyPath: 'taskId' });
        store.createIndex('jobId', 'jobId', { unique: false });
        store.createIndex('status', 'status', { unique: false });
        store.createIndex('jobStatus', ['jobId', 'status'], { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.REQUEST_LOGS)) {
        const store = db.createObjectStore(STORES.REQUEST_LOGS, {
          keyPath: 'id',
          autoIncrement: true,
        });
        store.createIndex('jobId', 'jobId', { unique: false });
        store.createIndex('asin', 'asin', { unique: false });
        store.createIndex('timestampMs', 'timestampMs', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.BENCHMARK_RESULTS)) {
        const store = db.createObjectStore(STORES.BENCHMARK_RESULTS, {
          keyPath: 'benchmarkId',
        });
        store.createIndex('createdAtMs', 'createdAtMs', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.EXTENSION_SETTINGS)) {
        db.createObjectStore(STORES.EXTENSION_SETTINGS, { keyPath: 'key' });
      }

      // v2 -> v3 only adds the outbox; every existing store and record stays as it is.
      if (!db.objectStoreNames.contains(STORES.SYNC_SESSIONS)) {
        const store = db.createObjectStore(STORES.SYNC_SESSIONS, { keyPath: 'job_id' });
        store.createIndex('session_id', 'session_id', { unique: true });
      }

      if (!db.objectStoreNames.contains(STORES.SYNC_BATCHES)) {
        const store = db.createObjectStore(STORES.SYNC_BATCHES, { keyPath: 'batch_key' });
        store.createIndex('job_id', 'job_id', { unique: false });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });

  return dbPromise;
}

export function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction error'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

// ---------- Extension Settings ----------

export async function getSettings() {
  const db = await openDatabase();
  const tx = db.transaction(STORES.EXTENSION_SETTINGS, 'readonly');
  const record = await reqToPromise(tx.objectStore(STORES.EXTENSION_SETTINGS).get('user_settings'));
  return normalizeSettings(record?.value || DEFAULT_SETTINGS);
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...(partial || {}) });
  const db = await openDatabase();
  const tx = db.transaction(STORES.EXTENSION_SETTINGS, 'readwrite');
  tx.objectStore(STORES.EXTENSION_SETTINGS).put({
    key: 'user_settings',
    value: next,
    updatedAt: new Date().toISOString(),
  });
  await txDone(tx);
  return next;
}

// ---------- Operational Collection Jobs ----------

export async function saveJob(job) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.COLLECTION_JOBS, 'readwrite');
  tx.objectStore(STORES.COLLECTION_JOBS).put({
    ...job,
    updatedAt: new Date().toISOString(),
  });
  await txDone(tx);
  return job;
}

export async function getJob(jobId) {
  if (!jobId) return null;
  const db = await openDatabase();
  const tx = db.transaction(STORES.COLLECTION_JOBS, 'readonly');
  return reqToPromise(tx.objectStore(STORES.COLLECTION_JOBS).get(jobId));
}

export async function getLatestJob() {
  const db = await openDatabase();
  const tx = db.transaction(STORES.COLLECTION_JOBS, 'readonly');
  const all = await reqToPromise(tx.objectStore(STORES.COLLECTION_JOBS).getAll());
  if (!all || all.length === 0) return null;
  all.sort((a, b) => (b.startedAtMs || 0) - (a.startedAtMs || 0));
  return all[0];
}

// ---------- Atomic PageMessage + Session-Scoped Queue Persistence ----------

/**
 * Persists a single scanned listing page into `page_messages`, updates `products`,
 * and enqueues ONLY unique ASINs belonging to the CURRENT session (`crawlJobId`).
 *
 * Enforces Section 5 Update Rules:
 *  - New ASIN: enqueued for full detail collection.
 *  - Existing ASIN from an older session that appears in THIS session: enqueued ONCE in
 *    this session to refresh BSR & volatile metrics (while preserving `first_seen_at` & `date_first_available`).
 *  - Duplicate ASIN within THIS session: NOT enqueued again, while ALL page appearances
 *    remain preserved in `page_messages.items`.
 *  - Old ASINs from past sessions NOT on this session's pages: NEVER touched or enqueued.
 */
export async function persistPageObservationBatch({
  crawlJobId,
  crawlTime,
  source,
  zipcode,
  pageNumber,
  sourceUrl,
  crawlProfileKey,
  pageStatus = PAGE_STATUS.SUCCESS,
  error = '',
  items = [],
  pagesPlanned = null,
  pageStart = null,
  pageEnd = null,
  seenAsinsInSession = new Set(),
}) {
  const pageMsg = createPageMessageRecord({
    crawlJobId,
    crawlTime,
    source,
    zipcode,
    pageNumber,
    sourceUrl,
    crawlProfileKey,
    status: pageStatus,
    error,
    items,
    pagesPlanned,
    pageStart,
    pageEnd,
  });

  const db = await openDatabase();
  const tx = db.transaction(
    [STORES.PAGE_MESSAGES, STORES.PRODUCTS, STORES.TASK_QUEUE],
    'readwrite'
  );
  const pageStore = tx.objectStore(STORES.PAGE_MESSAGES);
  const productStore = tx.objectStore(STORES.PRODUCTS);
  const queueStore = tx.objectStore(STORES.TASK_QUEUE);

  pageStore.put(pageMsg);

  const newTasks = [];
  let acceptedListings = 0;
  let newUniqueInSession = 0;
  let duplicateInSession = 0;
  let existingFromPriorSessionsCount = 0;

  for (const item of pageMsg.items) {
    acceptedListings += 1;

    const existingProduct = await reqToPromise(productStore.get(item.asin));
    const existedInPriorSession = Boolean(
      existingProduct && existingProduct.last_crawl_job_id !== crawlJobId
    );
    if (existedInPriorSession && !seenAsinsInSession.has(item.asin)) {
      existingFromPriorSessionsCount += 1;
    }

    const updatedProduct = upsertProductFromListing(
      existingProduct,
      item,
      crawlJobId,
      pageMsg.crawl_time
    );
    productStore.put(updatedProduct);

    if (seenAsinsInSession.has(item.asin)) {
      duplicateInSession += 1;
    } else {
      seenAsinsInSession.add(item.asin);
      newUniqueInSession += 1;

      const taskId = `${crawlJobId}:${item.asin}`;
      const existingTask = await reqToPromise(queueStore.get(taskId));
      if (!existingTask) {
        const task = {
          taskId,
          jobId: crawlJobId,
          asin: item.asin,
          productUrl: item.product_url,
          pageNumber: pageMsg.page_number,
          position: item.position,
          isRefreshOfExistingAsin: existedInPriorSession,
          status: TASK_STATUS.PENDING,
          attempts: 0,
          lastError: null,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        };
        queueStore.put(task);
        newTasks.push(task);
      }
    }
  }

  await txDone(tx);
  return {
    pageMessage: pageMsg,
    acceptedListings,
    newUniqueCount: newUniqueInSession,
    duplicateCount: duplicateInSession,
    existingFromPriorSessionsCount,
    newTasks,
  };
}

// ---------- Task Queue & Service Worker Crash Recovery ----------

/** Stores the detail tasks of a run that reads given ASINs instead of a list (BSR update). Keeps their order. */
export async function createDetailTasks({ jobId, asins, origin }) {
  const now = Date.now();
  const tasks = asins.map((asin, index) => ({
    taskId: `${jobId}:${asin}`,
    jobId,
    asin,
    productUrl: `${origin}/dp/${asin}`,
    pageNumber: 1,
    position: index + 1,
    isRefreshOfExistingAsin: true,
    status: TASK_STATUS.PENDING,
    attempts: 0,
    lastError: null,
    createdAtMs: now,
    updatedAtMs: now,
  }));
  const db = await openDatabase();
  const tx = db.transaction(STORES.TASK_QUEUE, 'readwrite');
  const store = tx.objectStore(STORES.TASK_QUEUE);
  for (const task of tasks) store.put(task);
  await txDone(tx);
  return tasks;
}

export async function updateTaskStatus(taskId, patch = {}) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.TASK_QUEUE, 'readwrite');
  const store = tx.objectStore(STORES.TASK_QUEUE);
  const existing = await reqToPromise(store.get(taskId));
  if (!existing) {
    await txDone(tx);
    return null;
  }
  const updated = {
    ...existing,
    ...patch,
    updatedAtMs: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function getTasksByJob(jobId, status = null) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.TASK_QUEUE, 'readonly');
  const store = tx.objectStore(STORES.TASK_QUEUE);
  if (status) {
    return reqToPromise(store.index('jobStatus').getAll([jobId, status]));
  }
  return reqToPromise(store.index('jobId').getAll(jobId));
}

export async function getQueueCounts(jobId) {
  const tasks = await getTasksByJob(jobId);
  const counts = {
    total: tasks.length,
    pending: 0,
    inProgress: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
  };
  for (const t of tasks) {
    if (t.status === TASK_STATUS.PENDING) counts.pending += 1;
    else if (t.status === TASK_STATUS.IN_PROGRESS) counts.inProgress += 1;
    else if (t.status === TASK_STATUS.COMPLETED) counts.completed += 1;
    else if (t.status === TASK_STATUS.FAILED) counts.failed += 1;
    else if (t.status === TASK_STATUS.SKIPPED) counts.skipped += 1;
  }
  return counts;
}

export async function resetInProgressTasksForJob(jobId) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.TASK_QUEUE, 'readwrite');
  const store = tx.objectStore(STORES.TASK_QUEUE);
  const inFlight = await reqToPromise(store.index('jobStatus').getAll([jobId, TASK_STATUS.IN_PROGRESS]));
  const recovered = [];

  for (const task of inFlight) {
    const reset = {
      ...task,
      status: TASK_STATUS.PENDING,
      recoveredCount: (task.recoveredCount || 0) + 1,
      updatedAtMs: Date.now(),
    };
    store.put(reset);
    recovered.push(reset);
  }

  await txDone(tx);
  return recovered;
}

// ---------- Atomic Detail Persistence (Success & Failure) ----------

export async function persistSessionDetailOutcome({
  crawlJobId,
  taskId,
  asin,
  detailRecord,
  taskCompleted = true,
  requeueAsPending = false,
  attempts = 1,
  errorReason = null,
  logEntry = null,
}) {
  const db = await openDatabase();
  const tx = db.transaction(
    [STORES.PRODUCTS, STORES.SESSION_DETAILS, STORES.TASK_QUEUE, STORES.REQUEST_LOGS],
    'readwrite'
  );

  const productStore = tx.objectStore(STORES.PRODUCTS);
  const detailStore = tx.objectStore(STORES.SESSION_DETAILS);
  const queueStore = tx.objectStore(STORES.TASK_QUEUE);
  const logStore = tx.objectStore(STORES.REQUEST_LOGS);

  if (detailRecord && !requeueAsPending) {
    detailStore.put(detailRecord);
    const existingProduct = await reqToPromise(productStore.get(asin));
    const mergedProduct = mergeDetailRecordIntoProduct(existingProduct, detailRecord);
    productStore.put(mergedProduct);
  }

  if (taskId) {
    const task = await reqToPromise(queueStore.get(taskId));
    if (task) {
      let nextStatus = task.status;
      if (requeueAsPending) nextStatus = TASK_STATUS.PENDING;
      else if (taskCompleted) nextStatus = TASK_STATUS.COMPLETED;
      else nextStatus = TASK_STATUS.FAILED;

      queueStore.put({
        ...task,
        status: nextStatus,
        attempts,
        lastError: errorReason,
        completedAtMs: taskCompleted ? Date.now() : null,
        updatedAtMs: Date.now(),
      });
    }
  }

  if (logEntry) {
    logStore.add({
      ...logEntry,
      jobId: crawlJobId,
      asin,
      timestamp: logEntry.timestamp || new Date().toISOString(),
      timestampMs: logEntry.timestampMs || Date.now(),
    });
  }

  await txDone(tx);
}

/** Doubtful readings of a BSR update (1.3.1): confirmed when a BSR was read after them. */
export async function confirmDoubtfulDetails(crawlJobId, asins) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.SESSION_DETAILS, 'readwrite');
  const store = tx.objectStore(STORES.SESSION_DETAILS);
  const wanted = new Set(asins);
  for (const row of await reqToPromise(store.index('crawl_job_id').getAll(crawlJobId))) {
    if (!row.bsr_doubt || !wanted.has(row.asin)) continue;
    const { bsr_doubt: _, ...rest } = row;
    store.put(rest);
  }
  await txDone(tx);
}

/** Forgets doubtful readings and makes their products pending again. */
export async function putBackDoubtfulDetails(crawlJobId, tasks) {
  const db = await openDatabase();
  const tx = db.transaction([STORES.SESSION_DETAILS, STORES.TASK_QUEUE], 'readwrite');
  const details = tx.objectStore(STORES.SESSION_DETAILS);
  const queue = tx.objectStore(STORES.TASK_QUEUE);
  const wanted = new Set(tasks.map((t) => t.asin));
  for (const row of await reqToPromise(details.index('crawl_job_id').getAll(crawlJobId))) {
    if (row.bsr_doubt && wanted.has(row.asin)) details.delete(row.session_detail_key);
  }
  for (const { taskId } of tasks) {
    const task = await reqToPromise(queue.get(taskId));
    if (task) queue.put({ ...task, status: TASK_STATUS.PENDING, completedAtMs: null, updatedAtMs: Date.now() });
  }
  await txDone(tx);
}

// ---------- Readers for Session Export & Operational Telemetry ----------

export async function getPageMessagesByJob(crawlJobId) {
  if (!crawlJobId) return [];
  const db = await openDatabase();
  const tx = db.transaction(STORES.PAGE_MESSAGES, 'readonly');
  const pages = await reqToPromise(
    tx.objectStore(STORES.PAGE_MESSAGES).index('crawl_job_id').getAll(crawlJobId)
  );
  pages.sort((a, b) => (a.page_number || 0) - (b.page_number || 0));
  return pages;
}

export async function getSessionDetailsByJob(crawlJobId) {
  if (!crawlJobId) return [];
  const db = await openDatabase();
  const tx = db.transaction(STORES.SESSION_DETAILS, 'readonly');
  const rows = await reqToPromise(
    tx.objectStore(STORES.SESSION_DETAILS).index('crawl_job_id').getAll(crawlJobId)
  );
  rows.sort((a, b) => a.asin.localeCompare(b.asin));
  return rows;
}

export async function getAllProducts() {
  const db = await openDatabase();
  const tx = db.transaction(STORES.PRODUCTS, 'readonly');
  return reqToPromise(tx.objectStore(STORES.PRODUCTS).getAll());
}

export async function getProductsBySession(crawlJobId) {
  if (!crawlJobId) return [];
  const db = await openDatabase();
  const tx = db.transaction(STORES.PRODUCTS, 'readonly');
  return reqToPromise(
    tx.objectStore(STORES.PRODUCTS).index('last_crawl_job_id').getAll(crawlJobId)
  );
}

export async function getProduct(asin) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.PRODUCTS, 'readonly');
  return reqToPromise(tx.objectStore(STORES.PRODUCTS).get(asin));
}

export async function addRequestLog(logEntry) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.REQUEST_LOGS, 'readwrite');
  const record = {
    ...logEntry,
    timestamp: logEntry.timestamp || new Date().toISOString(),
    timestampMs: logEntry.timestampMs || Date.now(),
  };
  const id = await reqToPromise(tx.objectStore(STORES.REQUEST_LOGS).add(record));
  await txDone(tx);
  return { ...record, id };
}

export async function getRequestLogsByJob(jobId, limit = 0) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.REQUEST_LOGS, 'readonly');
  const store = tx.objectStore(STORES.REQUEST_LOGS);
  const all = jobId
    ? await reqToPromise(store.index('jobId').getAll(jobId))
    : await reqToPromise(store.getAll());
  all.sort((a, b) => (a.timestampMs || 0) - (b.timestampMs || 0));
  if (limit > 0 && all.length > limit) {
    return all.slice(all.length - limit);
  }
  return all;
}

export async function saveBenchmarkResult(benchmarkRecord) {
  const db = await openDatabase();
  const tx = db.transaction(STORES.BENCHMARK_RESULTS, 'readwrite');
  const record = {
    ...benchmarkRecord,
    createdAt: benchmarkRecord.createdAt || new Date().toISOString(),
    createdAtMs: benchmarkRecord.createdAtMs || Date.now(),
  };
  tx.objectStore(STORES.BENCHMARK_RESULTS).put(record);
  await txDone(tx);
  return record;
}

export async function getAllBenchmarkResults() {
  const db = await openDatabase();
  const tx = db.transaction(STORES.BENCHMARK_RESULTS, 'readonly');
  const all = await reqToPromise(tx.objectStore(STORES.BENCHMARK_RESULTS).getAll());
  all.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
  return all;
}

export async function clearSessionData({
  keepProductsHistory = false,
  keepSettings = true,
  keepBenchmarks = false,
} = {}) {
  const db = await openDatabase();
  const targetStores = [
    STORES.PAGE_MESSAGES,
    STORES.SESSION_DETAILS,
    STORES.COLLECTION_JOBS,
    STORES.TASK_QUEUE,
    STORES.REQUEST_LOGS,
    // The outbox describes the jobs above; without them it could never be completed.
    STORES.SYNC_SESSIONS,
    STORES.SYNC_BATCHES,
  ];
  if (!keepProductsHistory) targetStores.push(STORES.PRODUCTS);
  if (!keepBenchmarks) targetStores.push(STORES.BENCHMARK_RESULTS);
  if (!keepSettings) targetStores.push(STORES.EXTENSION_SETTINGS);

  const tx = db.transaction(targetStores, 'readwrite');
  for (const name of targetStores) {
    tx.objectStore(name).clear();
  }
  await txDone(tx);
}
