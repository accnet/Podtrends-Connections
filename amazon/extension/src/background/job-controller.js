/**
 * V1 Job Controller orchestrating Session-Scoped Best Sale Listing Collection,
 * Mandatory Detail Enrichment, Auto Pagination (Sequential & Pipeline with Backpressure),
 * Runtime Concurrency Scaling, Crash Recovery, and Normalized Contract Exports.
 */

import {
  ACCESS_SIGNAL,
  COLLECTION_MODE,
  DEFAULT_SOURCE,
  DETAIL_STATUS,
  JOB_STATUS,
  PAGE_STATUS,
  REPEATED_PAGES_BEFORE_STOP,
  STOP_REASON,
  TASK_STATUS,
  inferCrawlProfile,
} from '../shared/constants.js';
import {
  addRequestLog,
  clearSessionData,
  confirmDoubtfulDetails,
  createDetailTasks,
  getAllBenchmarkResults,
  getLatestJob,
  getPageMessagesByJob,
  getQueueCounts,
  getRequestLogsByJob,
  getSessionDetailsByJob,
  getSettings,
  getTasksByJob,
  persistPageObservationBatch,
  persistSessionDetailOutcome,
  putBackDoubtfulDetails,
  resetInProgressTasksForJob,
  saveBenchmarkResult,
  saveJob,
  saveSettings,
  updateTaskStatus,
} from '../shared/db.js';
import {
  buildSnapshotCsvFilename,
  exportBenchmarkReportMarkdown,
  exportBestSellerSnapshotCsv,
  exportNormalizedBestSalePackageJson,
} from '../shared/exporters.js';
import { computeBsrProgress, computeJobMetrics, createEmptyMetrics, sampleSelfMemory } from '../shared/metrics.js';
import {
  buildCrawlJobId,
  buildSessionDetailRecord,
  normalizeSettings,
} from '../shared/models.js';
import { DONE_STATUSES, createOutboxSession, getOutboxSession, listOutboxSessions } from '../shared/outbox.js';
import {
  BSR_MAIN_MISSING_BEFORE_PAUSE,
  BSR_MAIN_WINDOW,
  BSR_MISSING_BEFORE_PAUSE,
  BSR_REFRESH_KIND,
  BSR_SYNC_EVERY,
  PRESET_LABELS,
  PRESET_MIN_LISTINGS,
  PRESET_MIN_REQUESTS,
  capWorkers,
  pauseBeforeRequestMs,
} from '../shared/presets.js';
import { newSessionId } from '../shared/sync-contract.js';
import { closeOffscreenDocumentSafe, executeDetailStrategy } from './fetch-strategies.js';
import { AsyncWorkerPool, POOL_STATE } from './worker-pool.js';

const KEEPALIVE_ALARM = 'amz_collector_keepalive';
const SOLVE_HINT = 'Nothing more is requested. Solve the CAPTCHA in the browser, then press Resume.';

function samePath(a, b) {
  try {
    const trim = (url) => new URL(url).pathname.replace(/\/+$/, '');
    return trim(a) === trim(b);
  } catch (_) {
    return false;
  }
}

export class JobController {
  constructor() {
    this.job = null;
    this.workerPool = null;
    this.seenAsinsInSession = new Set();
    this.backpressureActive = false;
    this.lastMemorySample = sampleSelfMemory();
    this.initialized = false;
    this._initPromise = null;
    this._pauseGateResolvers = [];
    this._jobDoneResolvers = [];
    this._lastBroadcastMs = 0;
    this._badgeText = null;
    /** The run whose list this service worker reads; null after a restart. */
    this._lifecycleJobId = null;
    /** How long one list page may load, and the waits before the page is opened again (1.1.5). */
    this.listPageTimeoutMs = 25000;
    this.listPageRetryDelaysMs = [3000, 10000];
    /** Called with the job when a preset run ended (completed, stopped, failed). Set by the service worker. */
    this.onPresetRunEnded = null;
    /** Called with the job each time a BSR update has readings to send while it goes on. Set by the service worker. */
    this.onBsrReadings = null;
    this._bsrUnsent = 0;
    this._resetBsrDoubt();
  }

  /** Products of a BSR update read without a BSR since the last one that had it. */
  _resetBsrDoubt() {
    this._bsrMissing = [];
    /** Whether the last products of MAIN came without a BSR. */
    this._bsrMainMissing = [];
    /** How often a task was put back, and whether a BSR was read after the last pause. */
    this._bsrPutBack = new Map();
    this._bsrSeenSincePutBack = false;
  }

  async init() {
    if (this.initialized) return;
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      await this._recoverInterruptedJobIfAny();
      this.initialized = true;
    })();

    return this._initPromise;
  }

  async _recoverInterruptedJobIfAny() {
    const latest = await getLatestJob();
    if (!latest) return;

    this.job = latest;
    const pageMessages = await getPageMessagesByJob(latest.jobId);
    const seen = new Set();
    for (const pm of pageMessages) {
      for (const item of pm.items || []) {
        seen.add(item.asin);
      }
    }
    this.seenAsinsInSession = seen;

    const recoverableStatuses = [
      JOB_STATUS.RUNNING,
      JOB_STATUS.PAUSED,
      JOB_STATUS.PAUSED_RATE_LIMIT,
    ];
    if (!recoverableStatuses.includes(latest.status) || latest.isFinished) {
      return;
    }

    const resetTasks = await resetInProgressTasksForJob(latest.jobId);
    const pendingTasks = await getTasksByJob(latest.jobId, TASK_STATUS.PENDING);
    // The store answers in ASIN order; the run goes on in list order, best sellers first.
    pendingTasks.sort((a, b) => a.pageNumber - b.pageNumber || a.position - b.position);
    const counts = await getQueueCounts(latest.jobId);

    this.job.completedTasks = counts.completed;
    this.job.failedTasks = counts.failed;
    this.job.pendingTasks = counts.pending;
    await saveJob(this.job);

    // The worker stopped in the middle of an auto-paginated run: continue with the next page.
    const canResumePagination =
      latest.status === JOB_STATUS.RUNNING &&
      !latest.paginationComplete &&
      latest.settings?.autoPagination &&
      Boolean(latest.nextPageUrl);
    if (canResumePagination) {
      this._buildWorkerPool(this.job.settings);
      this.workerPool.completedCount = counts.completed;
      this.workerPool.failedCount = counts.failed;
      this.workerPool.enqueueMany(pendingTasks);
      await addRequestLog({
        jobId: latest.jobId,
        asin: '-',
        taskType: 'SW_RECOVERY',
        httpStatus: 'INFO',
        responseTimeMs: null,
        isNetworkRequest: false,
        ok: true,
        result: `Resumed pagination at ${latest.nextPageUrl} with ${pendingTasks.length} session tasks`,
        errorReason: null,
      });
      this._startKeepaliveAlarm();
      const tabId = await this._recoverTab(latest);
      this._runLifecycle(latest.jobId, tabId, { resumeUrl: latest.nextPageUrl });
      return;
    }

    if (
      pendingTasks.length === 0 &&
      (latest.paginationComplete || (!latest.settings?.autoPagination && latest.pagesCollected >= 1))
    ) {
      this.job.status = JOB_STATUS.COMPLETED;
      this.job.isFinished = true;
      this.job.endedAt = new Date().toISOString();
      this.job.endedAtMs = Date.now();
      await saveJob(this.job);
      return;
    }

    this._buildWorkerPool(this.job.settings);
    this.workerPool.completedCount = counts.completed;
    this.workerPool.failedCount = counts.failed;
    this.workerPool.enqueueMany(pendingTasks);
    if (latest.kind === BSR_REFRESH_KIND) {
      const doubtful = new Set((await getSessionDetailsByJob(latest.jobId)).filter((d) => d.bsr_doubt).map((d) => d.asin));
      if (doubtful.size > 0) {
        this._bsrMissing = (await getTasksByJob(latest.jobId, TASK_STATUS.COMPLETED)).filter((t) => doubtful.has(t.asin));
      }
    }

    await addRequestLog({
      jobId: latest.jobId,
      asin: '-',
      taskType: 'SW_RECOVERY',
      httpStatus: 'INFO',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: `Recovered ${pendingTasks.length} session tasks (${resetTasks.length} reset from in-flight)`,
      errorReason: null,
    });

    if (latest.status === JOB_STATUS.RUNNING) {
      this._startKeepaliveAlarm();
      this.workerPool.start();
      this._finalizeWhenIdle(latest.jobId);
    } else if (latest.status === JOB_STATUS.PAUSED_RATE_LIMIT) {
      this.workerPool.pause(POOL_STATE.PAUSED_RATE_LIMIT);
    } else {
      this.workerPool.pause(POOL_STATE.PAUSED);
    }
  }

  _buildWorkerPool(settings) {
    const norm = normalizeSettings(settings);
    this.workerPool = new AsyncWorkerPool({
      concurrency: norm.concurrentWorkers,
      requestTimeoutMs: norm.requestTimeoutMs,
      queueCapacity: norm.queueCapacity,
      maxRequestsPerCollection: norm.maxRequestsPerCollection,
      maxRetries: norm.maxRetries,
      retryBaseDelayMs: norm.retryBaseDelayMs,
      // amazon.com: a random 0.8-1.6 s pause per worker before every request after its first one
      pauseBeforeRequestMsFn: () => pauseBeforeRequestMs(this.job?.initialUrl, Math.random, this.job?.kind),

      executeTaskFn: async (task, { signal, timeoutMs }) => {
        const res = await executeDetailStrategy(this.job.settings.detailStrategy, {
          url: task.productUrl,
          asin: task.asin,
          timeoutMs,
          externalSignal: signal,
        });
        if (res.memory && res.memory.measurableInExtension) {
          this.lastMemorySample = res.memory;
        }
        return res;
      },

      onTaskStart: async (task) => {
        await updateTaskStatus(task.taskId, {
          status: TASK_STATUS.IN_PROGRESS,
          startedAtMs: Date.now(),
        });
      },

      onTaskSuccess: async ({ task, result, attempt }) => {
        const capturedAt = new Date().toISOString();
        const detailRecord = buildSessionDetailRecord({
          crawlJobId: this.job.jobId,
          asin: task.asin,
          httpStatus: result.httpStatus,
          detailParsed: result.parsed,
          capturedAt,
        });

        const isOk =
          detailRecord.detail_status === DETAIL_STATUS.OK ||
          detailRecord.detail_status === DETAIL_STATUS.EMPTY_DETAIL;

        const missing = isOk && this.job.kind === BSR_REFRESH_KIND && !detailRecord.bsr_rank;
        const doubtful = missing && !this._reallyHasNoBsr(task);
        if (doubtful) detailRecord.bsr_doubt = true;

        const bsrSummary = detailRecord.bsr_rank ? `BSR #${detailRecord.bsr_rank}` : 'No BSR';
        const artSummary = detailRecord.artwork_url ? 'artwork.png' : 'no-art';

        await persistSessionDetailOutcome({
          crawlJobId: this.job.jobId,
          taskId: task.taskId,
          asin: task.asin,
          detailRecord,
          taskCompleted: isOk,
          attempts: attempt,
          errorReason: isOk ? null : detailRecord.error_type,
          logEntry: {
            taskType: 'DETAIL_FETCH',
            httpStatus: result.httpStatus,
            responseTimeMs: result.responseTimeMs,
            fetchTimeMs: result.fetchTimeMs,
            parseTimeMs: result.parseTimeMs,
            responseBytes: result.responseBytes,
            attempt,
            ok: isOk,
            isNetworkRequest: true,
            result: isOk
              ? `OK (${bsrSummary}, ${artSummary})`
              : `REJECTED (${detailRecord.detail_status})`,
            errorReason: isOk ? null : detailRecord.error_type,
          },
        });

        if (!isOk) {
          // Adjust pool counters if a 200 HTML turned out to be soft-404 dog page or ASIN mismatch
          this.workerPool.completedCount = Math.max(0, this.workerPool.completedCount - 1);
          this.workerPool.failedCount += 1;
        }
        if (missing) await this._noteMissingBsr(task, doubtful);
        else if (detailRecord.bsr_rank && this.job.kind === BSR_REFRESH_KIND) await this._noteFoundBsr(task);

        this._syncJobCountersFromPool();
        this._noteBsrReading();
        this._broadcastStateThrottled();
      },

      onTaskRetry: async ({ task, result, attempt, maxAttempts }) => {
        await addRequestLog({
          jobId: this.job.jobId,
          asin: task.asin,
          taskType: 'DETAIL_RETRY',
          httpStatus: result.httpStatus,
          responseTimeMs: result.responseTimeMs,
          responseBytes: result.responseBytes || 0,
          attempt,
          ok: false,
          isNetworkRequest: true,
          result: `Retry ${attempt}/${maxAttempts - 1}`,
          errorReason: result.errorReason,
        });
        this._broadcastStateThrottled();
      },

      onTaskFailure: async ({ task, result, attempt }) => {
        const capturedAt = new Date().toISOString();
        const isTimeout = result.httpStatus === 'TIMEOUT';
        const detailRecord = buildSessionDetailRecord({
          crawlJobId: this.job.jobId,
          asin: task.asin,
          httpStatus: typeof result.httpStatus === 'number' ? result.httpStatus : null,
          detailParsed: null,
          capturedAt,
          isTimeout,
        });

        await persistSessionDetailOutcome({
          crawlJobId: this.job.jobId,
          taskId: task.taskId,
          asin: task.asin,
          detailRecord,
          taskCompleted: false,
          attempts: attempt,
          errorReason: result.errorReason,
          logEntry: {
            taskType: 'DETAIL_FETCH',
            httpStatus: result.httpStatus,
            responseTimeMs: result.responseTimeMs,
            responseBytes: result.responseBytes || 0,
            attempt,
            ok: false,
            isNetworkRequest: true,
            result: 'FAILED',
            errorReason: result.errorReason,
          },
        });
        this._syncJobCountersFromPool();
        this._noteBsrReading();
        this._broadcastStateThrottled();
      },

      onAccessRestricted: async ({ task, result, attempt }) => {
        if (!this.job) return;
        this.job.accessLimitCount = (this.job.accessLimitCount || 0) + 1;
        await this._stepDownAfterBlock();
        this.job.status = JOB_STATUS.PAUSED_RATE_LIMIT;
        this.job.blocked = {
          where: 'detail',
          url: task.productUrl || new URL(`/dp/${task.asin}`, this.job.initialUrl).toString(),
          page: null,
          signal: result.accessSignal,
        };
        this.job.lastAlert = `Auto-paused: ${result.errorReason} on ASIN ${task.asin}. ${SOLVE_HINT}`;

        await persistSessionDetailOutcome({
          crawlJobId: this.job.jobId,
          taskId: task.taskId,
          asin: task.asin,
          detailRecord: null,
          taskCompleted: false,
          requeueAsPending: true,
          attempts: attempt,
          errorReason: result.errorReason,
          logEntry: {
            taskType: 'RATE_LIMIT_PAUSE',
            httpStatus: result.httpStatus,
            responseTimeMs: result.responseTimeMs,
            responseBytes: result.responseBytes || 0,
            attempt,
            ok: false,
            isNetworkRequest: true,
            result: 'AUTO_PAUSED',
            errorReason: `${result.accessSignal}: ${result.errorReason}`,
          },
        });

        this._syncJobCountersFromPool();
        await saveJob(this.job);
        this._sendBsrReadings();
        this._broadcastStateImmediate();
      },

      onMaxRequestsReached: async (count) => {
        if (!this.job) return;
        this.job.stopReason = STOP_REASON.MAX_REQUESTS_REACHED;
        await addRequestLog({
          jobId: this.job.jobId,
          asin: '-',
          taskType: 'LIMIT_CAP',
          httpStatus: 'INFO',
          responseTimeMs: null,
          isNetworkRequest: false,
          ok: true,
          result: `Reached maxRequestsPerCollection (${count})`,
          errorReason: null,
        });
      },

      onStateChange: () => {
        this._syncJobCountersFromPool();
        this._broadcastStateThrottled();
      },
    });
  }

  /** Ends a run whose list is complete once its last detail is read. */
  _finalizeWhenIdle(jobId) {
    this.workerPool.waitForIdle().then(async () => {
      if (this.job && this.job.jobId === jobId && this.job.status === JOB_STATUS.RUNNING && !this.job.isFinished) {
        const done =
          this.job.kind === BSR_REFRESH_KIND ? STOP_REASON.ALL_TARGETS_READ : STOP_REASON.COMPLETED_SINGLE_PAGE;
        await this._finalizeJob(this.job.stopReason || done);
      }
    });
  }

  _syncJobCountersFromPool() {
    if (!this.job || !this.workerPool) return;
    const st = this.workerPool.getStats();
    this.job.completedTasks = st.completed;
    this.job.failedTasks = st.failed;
    this.job.pendingTasks = st.pending;
    this.job.peakQueueSize = Math.max(this.job.peakQueueSize || 0, st.peakQueueSize);
    this.job.peakActiveWorkers = Math.max(this.job.peakActiveWorkers || 0, st.peakActiveWorkers);
  }

  /**
   * Starts a preset run (`best_sellers_main` or `new_arrivals_90d`): it opens the preset URL in a tab of its own,
   * paginates `page_start..page_end` and fetches the detail of every unique ASIN once. Only these runs are synced.
   */
  async startPreset({ preset, settingsOverride = {}, label = null }) {
    if (!preset || !PRESET_LABELS[preset.kind]) {
      throw new Error('Unknown preset');
    }
    const saved = await getSettings();
    const base = { ...saved, ...(settingsOverride || {}) };
    const settings = {
      ...base,
      autoPagination: true,
      startPage: preset.page_start,
      maxPages: preset.page_end - preset.page_start + 1,
      maxListings: Math.max(Number(base.maxListings) || 0, PRESET_MIN_LISTINGS),
      maxRequestsPerCollection: Math.max(Number(base.maxRequestsPerCollection) || 0, PRESET_MIN_REQUESTS),
      crawlProfileKey: preset.crawl_profile_key,
      zipcode: preset.zipcode,
    };
    return this.startCollection({
      settingsOverride: settings,
      startUrl: preset.source_url,
      label: label || PRESET_LABELS[preset.kind],
      preset,
    });
  }

  /**
   * Starts a BSR update (1.2.0): reads the detail page of each given ASIN once, in the given order, and nothing else.
   * No list page is opened and no tab is needed. Workers, pauses, access blocks, Pause/Resume/Stop, recovery and sync
   * are those of a preset run; `preset` (Best Sellers MAIN) only gives the site and the ZIP.
   */
  async startBsrRefresh({ asins, main = 0, preset, settingsOverride = {} }) {
    await this.init();
    const saved = await getSettings();
    if (this.job && !this.job.isFinished) {
      throw new Error('A collection session is already running. Resume or Stop it first.');
    }
    const base = { ...saved, ...(settingsOverride || {}) };
    const origin = new URL(preset.source_url).origin;
    const settings = normalizeSettings({
      ...base,
      autoPagination: false,
      startPage: 1,
      maxPages: 1,
      // Every product may need its retries; the cap must not cut the run short.
      maxRequestsPerCollection: Math.max(Number(base.maxRequestsPerCollection) || 0, PRESET_MIN_REQUESTS, asins.length * 3),
      crawlProfileKey: preset.crawl_profile_key,
      zipcode: preset.zipcode,
    });
    settings.concurrentWorkers = capWorkers(settings.concurrentWorkers, origin);

    const now = new Date();
    const jobId = buildCrawlJobId(BSR_REFRESH_KIND, now);
    this.seenAsinsInSession = new Set();
    this.backpressureActive = false;
    this.job = {
      jobId,
      label: PRESET_LABELS[BSR_REFRESH_KIND],
      source: DEFAULT_SOURCE,
      marketplace: 'US',
      crawlProfileKey: preset.crawl_profile_key,
      zipcode: preset.zipcode,
      tabId: null,
      initialUrl: `${origin}/`,
      kind: BSR_REFRESH_KIND,
      preset: null,
      nextPageUrl: null,
      ownsTab: false,
      status: JOB_STATUS.RUNNING,
      isFinished: false,
      // There is no list to read: the run ends with its last product.
      paginationComplete: true,
      settings,
      pageStart: 1,
      pageEnd: 1,
      pagesPlanned: 1,
      currentPage: 0,
      pagesCollected: 0,
      totalListings: 0,
      uniqueAsins: asins.length,
      bsrMain: main || 0,
      completedTasks: 0,
      pendingTasks: asins.length,
      failedTasks: 0,
      peakQueueSize: 0,
      peakActiveWorkers: 0,
      accessLimitCount: 0,
      pageSignatures: [],
      repeatedPagesInRow: 0,
      pageTimingsMs: [],
      stopReason: null,
      lastAlert: null,
      startedAt: now.toISOString(),
      startedAtMs: now.getTime(),
      endedAt: null,
      endedAtMs: null,
    };
    this._bsrUnsent = 0;
    this._resetBsrDoubt();
    this._buildWorkerPool(settings);
    const pool = this.workerPool;

    // The job is stored last: a worker that stops before this point leaves no half-made run behind.
    const tasks = await createDetailTasks({ jobId, asins, origin });
    await createOutboxSession({ jobId, sessionId: newSessionId(now), kind: BSR_REFRESH_KIND });
    await saveJob(this.job);
    await addRequestLog({
      jobId,
      asin: '-',
      taskType: 'JOB_START',
      httpStatus: 'INFO',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: `Started (BSR update of ${asins.length} products, ${settings.concurrentWorkers}w)`,
      errorReason: null,
    });
    // Stopped or paused by the person while the tasks were being stored.
    if (this.job.jobId === jobId && !this.job.isFinished) {
      this._startKeepaliveAlarm();
      pool.enqueueMany(tasks);
      if (this.job.status === JOB_STATUS.RUNNING) {
        pool.start();
        this._finalizeWhenIdle(jobId);
      }
    }
    this._broadcastStateImmediate();
    return { ok: true, jobId, total: asins.length, job: this.job };
  }

  async startCollection({ settingsOverride = null, tabId = null, startUrl = null, label = null, preset = null } = {}) {
    await this.init();

    if (this.job && this.job.status === JOB_STATUS.RUNNING && !this.job.isFinished) {
      throw new Error('A collection session is already running. Pause or Stop it first.');
    }

    const savedSettings = await getSettings();
    const settings = normalizeSettings({ ...savedSettings, ...(settingsOverride || {}) });
    if (!settingsOverride) {
      await saveSettings(settings);
    }

    // A preset run reads in a tab of its own, so the person's tabs stay as they are.
    const resolvedTab = preset
      ? await chrome.tabs.create({ url: 'about:blank', active: false })
      : await this._resolveTargetTab(tabId, startUrl);
    if (!resolvedTab) {
      throw new Error(
        'No active Amazon US (or localhost test) tab found. Open an Amazon Best Sale page first.'
      );
    }

    if (startUrl) {
      await this._navigateTabAndWait(resolvedTab.id, startUrl);
    }

    const initialUrl = startUrl || resolvedTab.url || '';
    // amazon.com allows at most 10 workers; the local mock server 1-50.
    settings.concurrentWorkers = capWorkers(settings.concurrentWorkers, initialUrl);
    const resolvedProfileKey = inferCrawlProfile(initialUrl, settings.crawlProfileKey);
    const now = new Date();
    const crawlJobId = buildCrawlJobId(resolvedProfileKey, now);
    const pageStart = settings.startPage || 1;
    const pagesPlanned = settings.autoPagination ? settings.maxPages : 1;
    const pageEnd = pageStart + pagesPlanned - 1;

    this.seenAsinsInSession = new Set();
    this.backpressureActive = false;
    this.job = {
      jobId: crawlJobId,
      label: label || null,
      source: DEFAULT_SOURCE,
      marketplace: 'US',
      crawlProfileKey: resolvedProfileKey,
      zipcode: settings.zipcode || '93210',
      tabId: resolvedTab.id,
      initialUrl,
      kind: preset ? preset.kind : null,
      preset: preset
        ? {
            source_url: preset.source_url,
            page_start: preset.page_start,
            page_end: preset.page_end,
            crawl_profile_key: preset.crawl_profile_key,
            zipcode: preset.zipcode,
            origin: preset.origin || null,
          }
        : null,
      nextPageUrl: null,
      // A preset run reads in a tab the extension opened; it is closed when the run ends.
      ownsTab: Boolean(preset),
      status: JOB_STATUS.RUNNING,
      isFinished: false,
      paginationComplete: false,
      settings,
      pageStart,
      pageEnd,
      pagesPlanned,
      currentPage: pageStart,
      pagesCollected: 0,
      totalListings: 0,
      uniqueAsins: 0,
      completedTasks: 0,
      pendingTasks: 0,
      failedTasks: 0,
      peakQueueSize: 0,
      peakActiveWorkers: 0,
      accessLimitCount: 0,
      pageSignatures: [],
      repeatedPagesInRow: 0,
      pageTimingsMs: [],
      stopReason: null,
      lastAlert: null,
      startedAt: now.toISOString(),
      startedAtMs: now.getTime(),
      endedAt: null,
      endedAtMs: null,
    };

    await saveJob(this.job);
    if (preset) {
      await createOutboxSession({ jobId: crawlJobId, sessionId: newSessionId(now), kind: preset.kind });
    }
    this._buildWorkerPool(settings);
    this._startKeepaliveAlarm();

    await addRequestLog({
      jobId: crawlJobId,
      asin: '-',
      taskType: 'JOB_START',
      httpStatus: 'INFO',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: `Started (${resolvedProfileKey}, ${settings.collectionMode}, ${settings.concurrentWorkers}w)`,
      errorReason: null,
    });

    this._broadcastStateImmediate();
    this._runLifecycle(crawlJobId, resolvedTab.id);
    return { ok: true, jobId: crawlJobId, job: this.job };
  }

  _runLifecycle(jobId, tabId, options = {}) {
    this._lifecycleJobId = jobId;
    this._executeJobLifecycle(jobId, tabId, options).catch(async (err) => {
      if (this.job && this.job.jobId === jobId) {
        this.job.status = JOB_STATUS.ERROR;
        this.job.lastAlert = err?.message || String(err);
        this.job.isFinished = true;
        this.job.endedAt = new Date().toISOString();
        this.job.endedAtMs = Date.now();
        await saveJob(this.job);
        this._stopKeepaliveAlarm();
        this._resolveJobDoneWaiters();
        this._broadcastStateImmediate();
        this._notifyPresetRunEnded();
      }
    });
  }

  /** The tab of an interrupted run, or a new one when it was closed. */
  async _recoverTab(job) {
    if (job.tabId) {
      try {
        const tab = await chrome.tabs.get(job.tabId);
        if (tab) return tab.id;
      } catch (_) {}
    }
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    this.job.tabId = tab.id;
    this.job.ownsTab = true;
    await saveJob(this.job);
    return tab.id;
  }

  async _executeJobLifecycle(jobId, tabId, { resumeUrl = null } = {}) {
    const settings = this.job.settings;
    // The list page the tab should show now. After a CAPTCHA the run continues here, never at another page.
    let expectedUrl = resumeUrl || this.job.initialUrl;
    let resumedAfterBlock = false;

    if (resumeUrl) {
      tabId = await this._openListPage(jobId, tabId, resumeUrl);
    } else if (settings.startPage > 1) {
      const tab = await chrome.tabs.get(tabId);
      const jumpUrl = this._buildStartPageUrl(tab.url, settings.startPage);
      if (jumpUrl && jumpUrl !== tab.url) {
        expectedUrl = jumpUrl;
        tabId = await this._openListPage(jobId, tabId, jumpUrl);
      }
    }

    // Mandatory Best Sale details are ALWAYS collected for current-session ASINs
    this.workerPool.start();

    while (this.job && this.job.jobId === jobId) {
      if (this.job.status === JOB_STATUS.STOPPED) break;
      if (
        this.job.status === JOB_STATUS.PAUSED ||
        this.job.status === JOB_STATUS.PAUSED_RATE_LIMIT
      ) {
        if (this.job.status === JOB_STATUS.PAUSED_RATE_LIMIT) resumedAfterBlock = true;
        await this._waitWhileJobPaused();
        if (!this.job || this.job.jobId !== jobId || this.job.status === JOB_STATUS.STOPPED) break;
      }

      const pageT0 = performance.now();
      const extractResp = await this._extractListingsFromTab(tabId, this.job.crawlProfileKey);
      const expectedPage = this.job.pageStart + this.job.pagesCollected;

      if (resumedAfterBlock) {
        // Solving the CAPTCHA can leave the tab on the page wanted, on another page, or closed. Unless it shows the
        // page wanted, open that page once; when Amazon blocks again, the run pauses again.
        resumedAfterBlock = false;
        const landed =
          extractResp.success &&
          !extractResp.data.restricted &&
          extractResp.data.items.length > 0 &&
          extractResp.data.pageContext?.pageNumber === expectedPage;
        if (!landed) {
          tabId = await this._openListPage(jobId, tabId, expectedUrl);
          continue;
        }
      }

      if (!extractResp.success) {
        this.job.stopReason = STOP_REASON.NAVIGATION_ERROR;
        this.job.lastAlert = `Failed reading page DOM: ${extractResp.error}`;
        await addRequestLog({
          jobId,
          asin: '-',
          taskType: 'LISTING_ERROR',
          httpStatus: 'DOM_ERR',
          responseTimeMs: null,
          isNetworkRequest: false,
          ok: false,
          result: 'ERROR',
          errorReason: extractResp.error,
        });
        break;
      }

      const pageData = extractResp.data;
      // No products where the list should be is not the end of the list:
      //  - on another address, Amazon sent the tab elsewhere;
      //  - on the list address of a preset run, or after the first page of any run, Amazon showed a page of its own
      //    there (2026-12-25, page 168: a CAPTCHA without the known form, read as an empty last page by 1.1.3).
      // A person looks at the page; Resume reads it again. Only a first page without results ends a manual run.
      if (!pageData.restricted && !pageData.items?.length) {
        const elsewhere = !samePath(pageData.pageContext?.sourceUrl, expectedUrl);
        if (elsewhere || this.job.preset || this.job.pagesCollected > 0) {
          pageData.restricted = true;
          pageData.accessSignal = ACCESS_SIGNAL.UNEXPECTED_PAGE;
          pageData.errorReason = elsewhere
            ? 'Amazon opened another page instead of the list'
            : 'The list page shows no products (a CAPTCHA or another Amazon page)';
        }
      }
      // A blocked page does not say its number, so it must not be stored over page 1.
      const pageNumber = pageData.restricted
        ? expectedPage
        : pageData.pageContext?.pageNumber || expectedPage;
      this.job.currentPage = pageNumber;

      // Adopt live delivery zipcode detected from Amazon header (`#glow-ingress-line2`) if present
      if (pageData.pageContext?.detectedZipcode) {
        this.job.zipcode = pageData.pageContext.detectedZipcode;
      }

      // 1. Handle SERP Access Restriction / CAPTCHA (recording blocked PageMessage per contract)
      if (pageData.restricted) {
        // Pause first, write afterwards: no detail request may start once the block is known.
        if (this.workerPool) {
          this.workerPool.pause(POOL_STATE.PAUSED_RATE_LIMIT);
        }
        this.job.accessLimitCount = (this.job.accessLimitCount || 0) + 1;
        await this._stepDownAfterBlock();
        this.job.status = JOB_STATUS.PAUSED_RATE_LIMIT;
        this.job.stopReason = STOP_REASON.ACCESS_RESTRICTED;
        this.job.blocked = { where: 'list', url: expectedUrl, page: pageNumber, signal: pageData.accessSignal };
        this.job.lastAlert = `Auto-paused at list page ${pageNumber}: ${pageData.errorReason}. ${SOLVE_HINT}`;
        await persistPageObservationBatch({
          crawlJobId: jobId,
          crawlTime: pageData.crawlTime,
          source: this.job.source,
          zipcode: this.job.zipcode,
          pageNumber,
          sourceUrl: expectedUrl, // not the block page: its address holds a token
          crawlProfileKey: this.job.crawlProfileKey,
          pageStatus: PAGE_STATUS.BLOCKED,
          error: pageData.errorReason || 'Blocked',
          items: [],
          pagesPlanned: this.job.pagesPlanned,
          pageStart: this.job.pageStart,
          pageEnd: this.job.pageEnd,
          seenAsinsInSession: this.seenAsinsInSession,
        });

        await addRequestLog({
          jobId,
          asin: '-',
          taskType: 'SERP_BLOCKED',
          httpStatus: pageData.accessSignal || 'BLOCKED',
          responseTimeMs: null,
          isNetworkRequest: false,
          ok: false,
          result: 'AUTO_PAUSED',
          errorReason: pageData.errorReason,
        });
        await saveJob(this.job);
        this._broadcastStateImmediate();
        await this._waitWhileJobPaused();
        if (!this.job || this.job.jobId !== jobId || this.job.status === JOB_STATUS.STOPPED) break;
        resumedAfterBlock = true;
        continue;
      }

      // 2. Repeated page on page >= 2: only REPEATED_PAGES_BEFORE_STOP in a row are read as a pagination loop
      if (this.job.pagesCollected > 0) {
        const exactRepeat =
          Boolean(pageData.pageSignature) &&
          this.job.pageSignatures.includes(pageData.pageSignature);

        const freshOnPage = pageData.uniqueAsinsOnPage.filter(
          (asin) => !this.seenAsinsInSession.has(asin)
        ).length;
        const allRepeatedNonTrivial =
          pageData.uniqueAsinsOnPage.length >= 3 && freshOnPage === 0;

        const repeated = exactRepeat || allRepeatedNonTrivial;
        this.job.repeatedPagesInRow = repeated ? (this.job.repeatedPagesInRow || 0) + 1 : 0;

        if (repeated && this.job.repeatedPagesInRow < REPEATED_PAGES_BEFORE_STOP) {
          // A list repeats a whole page now and then and goes on: the page is kept like any other.
          await addRequestLog({
            jobId,
            asin: '-',
            taskType: 'PAGINATION_REPEAT',
            httpStatus: 'WARN',
            responseTimeMs: null,
            isNetworkRequest: false,
            ok: true,
            result: `Page ${pageNumber} repeated already-seen ASINs (${this.job.repeatedPagesInRow} in a row); going on`,
            errorReason: null,
          });
        }

        if (repeated && this.job.repeatedPagesInRow >= REPEATED_PAGES_BEFORE_STOP) {
          this.job.stopReason = STOP_REASON.ABNORMAL_DUPLICATE_PAGE;
          // Adjust planned end page to actual collected scope when pagination hits abnormal repeat
          this.job.pagesPlanned = Math.max(1, this.job.pagesCollected);
          this.job.pageEnd = this.job.pageStart + this.job.pagesPlanned - 1;
          await addRequestLog({
            jobId,
            asin: '-',
            taskType: 'PAGINATION_STOP',
            httpStatus: 'WARN',
            responseTimeMs: null,
            isNetworkRequest: false,
            ok: true,
            result: `Stopped: ${this.job.repeatedPagesInRow} pages in a row repeated already-seen ASINs (page ${pageNumber})`,
            errorReason: STOP_REASON.ABNORMAL_DUPLICATE_PAGE,
          });
          break;
        }
      }

      // 3. Enforce Maximum Listings cap cleanly
      const remainingListingsBudget = Math.max(
        0,
        this.job.settings.maxListings - this.job.totalListings
      );
      const slicedItems = (pageData.items || []).slice(0, remainingListingsBudget);

      const batch = await persistPageObservationBatch({
        crawlJobId: jobId,
        crawlTime: pageData.crawlTime,
        source: this.job.source,
        zipcode: this.job.zipcode,
        pageNumber,
        sourceUrl: pageData.pageContext?.sourceUrl || this.job.initialUrl,
        crawlProfileKey: this.job.crawlProfileKey,
        pageStatus: slicedItems.length > 0 ? PAGE_STATUS.SUCCESS : PAGE_STATUS.EMPTY,
        error: slicedItems.length > 0 ? '' : pageData.errorReason || 'No product rows parsed',
        items: slicedItems,
        pagesPlanned: this.job.pagesPlanned,
        pageStart: this.job.pageStart,
        pageEnd: this.job.pageEnd,
        seenAsinsInSession: this.seenAsinsInSession,
      });

      this.job.pagesCollected += 1;
      this.job.totalListings += batch.acceptedListings;
      this.job.uniqueAsins = this.seenAsinsInSession.size;
      if (pageData.pageSignature) {
        this.job.pageSignatures.push(pageData.pageSignature);
      }

      await addRequestLog({
        jobId,
        asin: '-',
        taskType: `PAGE_${pageNumber}`,
        httpStatus: 200,
        responseTimeMs: Math.round(performance.now() - pageT0),
        isNetworkRequest: false,
        ok: slicedItems.length > 0,
        result: `${batch.acceptedListings} items (${batch.newUniqueCount} session-new, ${batch.duplicateCount} dup, ${pageData.invalidFilteredCount} invalid)`,
        errorReason: slicedItems.length > 0 ? null : 'Empty listing page',
      });

      // 4. Dispatch session-scoped detail tasks (Sequential vs Pipeline Mode)
      if (batch.newTasks.length > 0) {
        if (this.job.settings.collectionMode === COLLECTION_MODE.SEQUENTIAL) {
          this.workerPool.enqueueMany(batch.newTasks);
          this.workerPool.start();
          this._syncJobCountersFromPool();
          await saveJob(this.job);
          this._broadcastStateImmediate();
          await this.workerPool.waitForIdle();
        } else {
          let offset = 0;
          while (offset < batch.newTasks.length) {
            if (this.job.status === JOB_STATUS.STOPPED) break;
            if (
              this.job.status === JOB_STATUS.PAUSED ||
              this.job.status === JOB_STATUS.PAUSED_RATE_LIMIT
            ) {
              await this._waitWhileJobPaused();
              if (this.job.status === JOB_STATUS.STOPPED) break;
            }

            const availableSlots = Math.max(
              0,
              this.workerPool.queueCapacity - this.workerPool.currentQueueLoad
            );

            if (availableSlots === 0) {
              this.backpressureActive = true;
              this._broadcastStateImmediate();
              const ok = await this.workerPool.waitForBackpressureRelief();
              this.backpressureActive = false;
              if (!ok || this.job.status === JOB_STATUS.STOPPED) break;
              continue;
            }

            const chunk = batch.newTasks.slice(offset, offset + availableSlots);
            this.workerPool.enqueueMany(chunk);
            this.workerPool.start();
            offset += chunk.length;
            this._syncJobCountersFromPool();
            this._broadcastStateThrottled();
          }

          if (
            this.job.status === JOB_STATUS.RUNNING &&
            this.workerPool.currentQueueLoad >= this.workerPool.queueCapacity
          ) {
            this.backpressureActive = true;
            this._broadcastStateImmediate();
            await this.workerPool.waitForBackpressureRelief();
            this.backpressureActive = false;
          }
        }
      }

      const pageDurationMs = Math.round((performance.now() - pageT0) * 100) / 100;
      this.job.pageTimingsMs.push(pageDurationMs);
      // Where a restarted service worker continues an auto-paginated run.
      this.job.nextPageUrl = pageData.pageContext?.nextPageUrl || null;
      this._syncJobCountersFromPool();
      await saveJob(this.job);
      this._broadcastStateImmediate();

      // 5. Evaluate Pagination Termination Conditions
      if (this.job.status === JOB_STATUS.STOPPED) {
        this.job.stopReason = STOP_REASON.USER_STOPPED;
        break;
      }
      if (this.workerPool?.maxRequestsTriggered) {
        this.job.stopReason = STOP_REASON.MAX_REQUESTS_REACHED;
        break;
      }
      if (!this.job.settings.autoPagination) {
        this.job.stopReason = STOP_REASON.COMPLETED_SINGLE_PAGE;
        break;
      }
      if (this.job.totalListings >= this.job.settings.maxListings) {
        this.job.stopReason = STOP_REASON.MAX_LISTINGS_REACHED;
        this.job.pagesPlanned = Math.max(1, this.job.pagesCollected);
        this.job.pageEnd = this.job.pageStart + this.job.pagesPlanned - 1;
        break;
      }
      if (this.job.pagesCollected >= this.job.settings.maxPages) {
        this.job.stopReason = STOP_REASON.MAX_PAGES_REACHED;
        break;
      }
      if (!pageData.pageContext?.hasNextPage || !pageData.pageContext?.nextPageUrl) {
        this.job.stopReason = STOP_REASON.NO_NEXT_PAGE;
        // Natural end of available Amazon pages -> update planned range to actual exhausted page
        this.job.pagesPlanned = Math.max(1, this.job.pagesCollected);
        this.job.pageEnd = this.job.pageStart + this.job.pagesPlanned - 1;
        break;
      }

      if (
        this.job.status === JOB_STATUS.PAUSED ||
        this.job.status === JOB_STATUS.PAUSED_RATE_LIMIT
      ) {
        await this._waitWhileJobPaused();
        if (this.job.status === JOB_STATUS.STOPPED) break;
      }

      // amazon.com: the page reader pauses like a detail worker before its next request.
      const pauseMs = pauseBeforeRequestMs(this.job.initialUrl);
      if (pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
        if (!this.job || this.job.jobId !== jobId || this.job.status === JOB_STATUS.STOPPED) break;
        // A detail worker may have been blocked during the pause.
        if (this.job.status !== JOB_STATUS.RUNNING) {
          await this._waitWhileJobPaused();
          if (!this.job || this.job.jobId !== jobId || this.job.status === JOB_STATUS.STOPPED) break;
        }
      }

      expectedUrl = pageData.pageContext.nextPageUrl;
      tabId = await this._openListPage(jobId, tabId, expectedUrl);
    }

    if (!this.job || this.job.jobId !== jobId) return;
    this.job.paginationComplete = true;
    await saveJob(this.job);

    if (this.workerPool && this.job.status !== JOB_STATUS.STOPPED) {
      await this.workerPool.waitForIdle();
    }

    if (this.job && this.job.jobId === jobId) {
      const finalReason =
        this.job.status === JOB_STATUS.STOPPED
          ? STOP_REASON.USER_STOPPED
          : this.job.stopReason || STOP_REASON.COMPLETED_SINGLE_PAGE;
      await this._finalizeJob(finalReason);
    }
  }

  async _finalizeJob(stopReason) {
    // Stop and the list reader may both get here for the same run: it ends once.
    if (!this.job || this.job.isFinished) return;
    this._syncJobCountersFromPool();
    this.backpressureActive = false;
    this.job.stopReason = stopReason;
    if (this.job.status !== JOB_STATUS.STOPPED && this.job.status !== JOB_STATUS.ERROR) {
      this.job.status = JOB_STATUS.COMPLETED;
    }
    this.job.isFinished = true;
    this.job.endedAt = new Date().toISOString();
    this.job.endedAtMs = Date.now();

    await saveJob(this.job);
    this._stopKeepaliveAlarm();
    if (this.job.ownsTab && this.job.tabId) {
      chrome.tabs.remove(this.job.tabId).catch(() => {});
    }

    await addRequestLog({
      jobId: this.job.jobId,
      asin: '-',
      taskType: 'JOB_END',
      httpStatus: 'INFO',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: `Finished (${this.job.status}, reason: ${stopReason})`,
      errorReason: null,
    });

    await closeOffscreenDocumentSafe();
    this._resolveJobDoneWaiters();
    this._broadcastStateImmediate();
    this._notifyPresetRunEnded();
  }

  /** The server names the products of Best Sellers MAIN first. */
  _isMainTarget(task) {
    return task.position <= (this.job.bsrMain || 0);
  }

  _noteMainReading(missing) {
    this._bsrMainMissing.push(missing);
    if (this._bsrMainMissing.length > BSR_MAIN_WINDOW) this._bsrMainMissing.shift();
  }

  /** A product read again without a BSR, while others show theirs, really has none. The third time ends the doubt. */
  _reallyHasNoBsr(task) {
    const times = this._bsrPutBack.get(task.taskId) || 0;
    return times >= 3 || (times >= 1 && this._bsrSeenSincePutBack);
  }

  async _noteFoundBsr(task) {
    if (this._isMainTarget(task)) this._noteMainReading(false);
    // A request sent before the pause says nothing about the time after it.
    if (this.job.status === JOB_STATUS.RUNNING) this._bsrSeenSincePutBack = true;
    const confirmed = this._bsrMissing.splice(0);
    if (confirmed.length > 0) await confirmDoubtfulDetails(this.job.jobId, confirmed.map((t) => t.asin));
  }

  /**
   * One more product without a BSR. One of MAIN goes to the end of the queue to be read again. Too many of MAIN among
   * the last ones, or too many of any list in a row, mean that Amazon leaves the rank out: the run pauses, and the
   * doubtful products are read again after Resume.
   */
  async _noteMissingBsr(task, doubtful) {
    const main = this._isMainTarget(task);
    if (main) this._noteMainReading(true);
    else if (doubtful) this._bsrMissing.push(task);
    const withheld = this.job.blocked?.signal === ACCESS_SIGNAL.BSR_WITHHELD;
    const tooMany =
      this._bsrMainMissing.filter(Boolean).length >= BSR_MAIN_MISSING_BEFORE_PAUSE ||
      this._bsrMissing.length >= BSR_MISSING_BEFORE_PAUSE;
    const tasks = withheld || tooMany ? this._bsrMissing.splice(0) : [];
    if (main && doubtful) tasks.push(task);
    if (withheld || tooMany) this._bsrMainMissing = [];
    // A CAPTCHA that already holds the run keeps its own page and message.
    const pauseNow = tooMany && !withheld && !this.job.isFinished && this.job.status !== JOB_STATUS.PAUSED_RATE_LIMIT;
    if (tasks.length === 0 && !pauseNow) return;
    if (pauseNow) {
      this.workerPool.pause(POOL_STATE.PAUSED_RATE_LIMIT);
      this.job.status = JOB_STATUS.PAUSED_RATE_LIMIT;
      this.job.accessLimitCount = (this.job.accessLimitCount || 0) + 1;
      this.job.blocked = { where: 'detail', url: task.productUrl, page: null, signal: ACCESS_SIGNAL.BSR_WITHHELD };
      this.job.lastAlert =
        'Auto-paused: too many products came without a Best Sellers Rank, so Amazon is probably leaving it out. ' +
        'Open the product page: when it shows no Best Sellers Rank, wait some hours before you press Resume. These products will be read again.';
      this._bsrSeenSincePutBack = false;
    }
    if (this.job.isFinished) return;
    await putBackDoubtfulDetails(this.job.jobId, tasks);
    for (const t of tasks) this._bsrPutBack.set(t.taskId, (this._bsrPutBack.get(t.taskId) || 0) + 1);
    this.workerPool.completedCount = Math.max(0, this.workerPool.completedCount - tasks.length);
    this.workerPool.enqueueMany(tasks);
    if (!pauseNow) return;
    await this._stepDownAfterBlock();
    this._syncJobCountersFromPool();
    await saveJob(this.job);
    await addRequestLog({
      jobId: this.job.jobId,
      asin: '-',
      taskType: 'RATE_LIMIT_PAUSE',
      httpStatus: 'WARN',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: false,
      result: 'AUTO_PAUSED',
      errorReason: `${ACCESS_SIGNAL.BSR_WITHHELD}: too many products without a BSR, ${tasks.length} put back`,
    });
    this._sendBsrReadings();
    this._broadcastStateImmediate();
  }

  _noteBsrReading() {
    if (this.job?.kind !== BSR_REFRESH_KIND) return;
    this._bsrUnsent += 1;
    if (this._bsrUnsent >= BSR_SYNC_EVERY) this._sendBsrReadings();
  }

  /** Lets the sync take what a BSR update read so far: every BSR_SYNC_EVERY products, and when the run has to wait. */
  _sendBsrReadings() {
    if (this.job?.kind !== BSR_REFRESH_KIND || this.job.isFinished || this._bsrUnsent === 0) return;
    this._bsrUnsent = 0;
    if (typeof this.onBsrReadings !== 'function') return;
    Promise.resolve(this.onBsrReadings(this.job)).catch(() => {});
  }

  _notifyPresetRunEnded() {
    if (!this.job?.kind || !this.job.isFinished || typeof this.onPresetRunEnded !== 'function') return;
    try {
      Promise.resolve(this.onPresetRunEnded(this.job)).catch(() => {});
    } catch (_) {}
  }

  async pauseCollection() {
    await this.init();
    if (!this.job || this.job.status !== JOB_STATUS.RUNNING) {
      return { ok: false, error: 'No running collection job to pause' };
    }
    this.job.status = JOB_STATUS.PAUSED;
    if (this.workerPool) {
      this.workerPool.pause(POOL_STATE.PAUSED);
    }
    await saveJob(this.job);
    await addRequestLog({
      jobId: this.job.jobId,
      asin: '-',
      taskType: 'USER_PAUSE',
      httpStatus: 'INFO',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: 'Paused by user',
      errorReason: null,
    });
    this._sendBsrReadings();
    this._broadcastStateImmediate();
    return { ok: true, status: this.job.status };
  }

  async resumeCollection() {
    await this.init();
    if (
      !this.job ||
      (this.job.status !== JOB_STATUS.PAUSED && this.job.status !== JOB_STATUS.PAUSED_RATE_LIMIT)
    ) {
      return { ok: false, error: 'No paused collection job to resume' };
    }
    this.job.status = JOB_STATUS.RUNNING;
    this.job.resumedAtMs = Date.now();
    this.job.lastAlert = null;
    this.job.blocked = null;
    if (this.job.stopReason === STOP_REASON.ACCESS_RESTRICTED) this.job.stopReason = null;
    // Chrome restarted the service worker while the run was paused, so nothing reads the list any more.
    const readerLost = !this.job.paginationComplete && this._lifecycleJobId !== this.job.jobId;
    const resumeUrl = this.job.pagesCollected > 0 ? this.job.nextPageUrl : this.job.initialUrl;
    const morePages = this.job.pagesCollected === 0 || (this.job.settings?.autoPagination && resumeUrl);
    if (readerLost && !morePages) this.job.paginationComplete = true;
    await saveJob(this.job);
    this._startKeepaliveAlarm();

    if (this.workerPool) {
      this.workerPool.resume();
      if (this.job.paginationComplete) {
        this._finalizeWhenIdle(this.job.jobId);
      }
    }

    this._wakePauseGate();
    if (readerLost && morePages) {
      const currentJobId = this.job.jobId;
      this._lifecycleJobId = currentJobId;
      this._runLifecycle(currentJobId, await this._recoverTab(this.job), { resumeUrl });
    }
    await addRequestLog({
      jobId: this.job.jobId,
      asin: '-',
      taskType: 'USER_RESUME',
      httpStatus: 'INFO',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: 'Resumed collection',
      errorReason: null,
    });
    this._broadcastStateImmediate();
    return { ok: true, status: this.job.status };
  }

  /** Shows the person the page Amazon blocked, so that they can solve the CAPTCHA. The extension never solves it. */
  async showBlockedPage() {
    await this.init();
    const blocked = this.job?.blocked;
    if (!blocked || this.job.status !== JOB_STATUS.PAUSED_RATE_LIMIT) {
      return { ok: false, error: 'No blocked page to show' };
    }
    let tab = null;
    if (blocked.where === 'list' && this.job.tabId) {
      tab = await chrome.tabs.update(this.job.tabId, { active: true }).catch(() => null);
    }
    if (!tab) tab = await chrome.tabs.create({ url: blocked.url, active: true });
    if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return { ok: true, tabId: tab.id };
  }

  async stopCollection() {
    await this.init();
    if (!this.job || this.job.isFinished) {
      return { ok: true, status: this.job?.status || JOB_STATUS.IDLE };
    }
    this.job.status = JOB_STATUS.STOPPED;
    this.job.stopReason = STOP_REASON.USER_STOPPED;
    if (this.workerPool) {
      this.workerPool.stop();
    }
    this._wakePauseGate();
    await this._finalizeJob(STOP_REASON.USER_STOPPED);
    return { ok: true, status: JOB_STATUS.STOPPED };
  }

  /**
   * Why an ended run cannot be continued at the page after its last one; null when it can.
   *
   * Only a preset run that the repeated-page rule ended before the preset's last page (1.1.1 and 1.1.2 did so on
   * Amazon's lists), whose next page is known, and that Merch Research has not received as ended: a finalized
   * session cannot take more pages.
   */
  async _whyNotContinuable(job = this.job) {
    if (!job) return 'No run to continue';
    if (!job.isFinished || job.status !== JOB_STATUS.COMPLETED) return 'The run has not ended';
    if (!job.kind || !job.preset) return 'Only a preset run can be continued';
    if (job.stopReason !== STOP_REASON.ABNORMAL_DUPLICATE_PAGE) return 'The run did not end at a repeated page';
    if (!job.nextPageUrl) return 'The next page of the run is not known';
    if (job.pageStart + job.pagesCollected > job.preset.page_end) return 'The run already read its last page';
    const sent = await getOutboxSession(job.jobId);
    if (sent && (DONE_STATUSES.includes(sent.status) || (sent.finalize && sent.finalize.state !== 'not_sent'))) {
      return 'The run was already sent to Merch Research as ended';
    }
    return null;
  }

  /**
   * Opens an ended run again and reads on at the page after its last one, in the same session: the pages and
   * details read before stay, and their ASINs are not fetched again.
   */
  async continueEndedRun() {
    await this.init();
    if (this.job && !this.job.isFinished) return { ok: false, error: 'A run is going on' };
    const whyNot = await this._whyNotContinuable();
    if (whyNot) return { ok: false, error: whyNot };

    const job = this.job;
    const fromPage = job.pageStart + job.pagesCollected;
    const endedBy = job.stopReason;
    // Time between the end and now is not time the run worked.
    job.idleMs = (job.idleMs || 0) + Math.max(0, Date.now() - (job.endedAtMs || Date.now()));
    job.status = JOB_STATUS.RUNNING;
    job.isFinished = false;
    job.paginationComplete = false;
    job.stopReason = null;
    job.endedAt = null;
    job.endedAtMs = null;
    job.lastAlert = null;
    job.blocked = null;
    job.repeatedPagesInRow = 0;
    job.pageEnd = job.preset.page_end;
    job.pagesPlanned = job.preset.page_end - job.preset.page_start + 1;
    job.settings.maxPages = job.pagesPlanned;
    job.settings.concurrentWorkers = capWorkers(job.settings.concurrentWorkers, job.initialUrl, {
      blocked: (job.accessLimitCount || 0) > 0,
    });
    await saveJob(job);

    await resetInProgressTasksForJob(job.jobId);
    const pendingTasks = await getTasksByJob(job.jobId, TASK_STATUS.PENDING);
    const counts = await getQueueCounts(job.jobId);
    this._buildWorkerPool(job.settings);
    this.workerPool.completedCount = counts.completed;
    this.workerPool.failedCount = counts.failed;
    this.workerPool.enqueueMany(pendingTasks);

    await addRequestLog({
      jobId: job.jobId,
      asin: '-',
      taskType: 'RUN_CONTINUED',
      httpStatus: 'INFO',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: `Continued at page ${fromPage} of ${job.pageEnd} (the run had ended: ${endedBy})`,
      errorReason: null,
    });
    this._startKeepaliveAlarm();
    const tabId = await this._recoverTab(job);
    this._runLifecycle(job.jobId, tabId, { resumeUrl: job.nextPageUrl });
    this._broadcastStateImmediate();
    return { ok: true, status: job.status, fromPage };
  }

  /**
   * After an access block the run goes on with at most the host's `workersAfterBlock` workers, until it ends.
   * The setting saved for later runs is not touched.
   */
  async _stepDownAfterBlock() {
    if (!this.job) return;
    const before = this.job.settings.concurrentWorkers;
    const after = capWorkers(before, this.job.initialUrl, { blocked: true });
    if (after >= before) return;
    this.job.settings.concurrentWorkers = after;
    if (this.workerPool) this.workerPool.setConcurrency(after);
    await addRequestLog({
      jobId: this.job.jobId,
      asin: '-',
      taskType: 'RUNTIME_SCALE',
      httpStatus: 'WARN',
      responseTimeMs: null,
      isNetworkRequest: false,
      ok: true,
      result: `Scaled workers: ${before} -> ${after} after an access block (kept until the run ends)`,
      errorReason: null,
    });
  }

  async updateSettingsLive(partial = {}) {
    await this.init();
    // The worker count of a BSR update is its own; the saved one belongs to the other runs.
    const { concurrentWorkers: _, ...others } = partial;
    const ofBsrRun = this.job?.kind === BSR_REFRESH_KIND && !this.job.isFinished;
    const updated = await saveSettings(ofBsrRun ? others : partial);

    if (this.job && !this.job.isFinished) {
      const prevWorkers = this.job.settings.concurrentWorkers;
      this.job.settings = normalizeSettings({ ...this.job.settings, ...partial });
      // A run that met an access block keeps the lower cap until it ends.
      this.job.settings.concurrentWorkers = capWorkers(this.job.settings.concurrentWorkers, this.job.initialUrl, {
        blocked: (this.job.accessLimitCount || 0) > 0,
      });
      if (this.workerPool) {
        this.workerPool.updateConfig(this.job.settings);
      }
      await saveJob(this.job);

      if (
        partial.concurrentWorkers !== undefined &&
        this.job.settings.concurrentWorkers !== prevWorkers
      ) {
        await addRequestLog({
          jobId: this.job.jobId,
          asin: '-',
          taskType: 'RUNTIME_SCALE',
          httpStatus: 'INFO',
          responseTimeMs: null,
          isNetworkRequest: false,
          ok: true,
          result: `Scaled workers: ${prevWorkers} -> ${this.job.settings.concurrentWorkers}`,
          errorReason: null,
        });
      }
    }

    this._broadcastStateImmediate();
    return { ok: true, settings: updated };
  }

  waitForCurrentJobCompletion(timeoutMs = 600000) {
    if (!this.job || this.job.isFinished) {
      return Promise.resolve(this.job);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for job ${this.job?.jobId} after ${timeoutMs}ms`));
      }, timeoutMs);
      this._jobDoneResolvers.push(() => {
        clearTimeout(timer);
        resolve(this.job);
      });
    });
  }

  async runSingleBenchmark({
    label = 'Benchmark Run',
    startUrl,
    tabId = null,
    settings = {},
    isolated = true,
    timeoutMs = 300000,
  }) {
    await this.init();
    if (this.job && !this.job.isFinished) {
      await this.stopCollection();
    }
    if (isolated) {
      await clearSessionData({
        keepProductsHistory: false,
        keepSettings: true,
        keepBenchmarks: true,
      });
      this.job = null;
      this.seenAsinsInSession = new Set();
    }

    const startRes = await this.startCollection({
      settingsOverride: settings,
      tabId,
      startUrl,
      label,
    });

    await this.waitForCurrentJobCompletion(timeoutMs);
    const snapshot = await this.getFullDashboardState({ logLimit: 0 });

    const benchmarkRecord = {
      benchmarkId: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      jobId: startRes.jobId,
      settings: this.job?.settings || settings,
      metrics: snapshot.metrics,
      createdAt: new Date().toISOString(),
      createdAtMs: Date.now(),
    };
    await saveBenchmarkResult(benchmarkRecord);
    return benchmarkRecord;
  }

  async clearSession({ keepProductsHistory = false, keepBenchmarks = true, force = false } = {}) {
    await this.init();
    if (!force) {
      const unsent = (await listOutboxSessions()).filter((r) => !DONE_STATUSES.includes(r.status));
      if (unsent.length > 0) {
        return {
          ok: false,
          code: 'unsent_runs',
          unsent: unsent.map((r) => r.job_id),
          error: `${unsent.length} preset run(s) are not synced to Merch Research yet. Sync them first, or clear again to discard them.`,
        };
      }
    }
    if (this.job && !this.job.isFinished) {
      await this.stopCollection();
    }
    await clearSessionData({
      keepProductsHistory,
      keepSettings: true,
      keepBenchmarks,
    });
    this.job = null;
    this.workerPool = null;
    this.seenAsinsInSession = new Set();
    this.backpressureActive = false;
    this._broadcastStateImmediate();
    return { ok: true };
  }

  async getFullDashboardState({ logLimit = 120 } = {}) {
    await this.init();
    const settings = await getSettings();
    const job = this.job || (await getLatestJob());

    if (!job) {
      return {
        ok: true,
        settings,
        job: null,
        backpressureActive: false,
        metrics: createEmptyMetrics(),
        logs: [],
      };
    }

    const [allLogs, sessionDetails, queueCounts] = await Promise.all([
      getRequestLogsByJob(job.jobId, 0),
      getSessionDetailsByJob(job.jobId),
      getQueueCounts(job.jobId),
    ]);

    const poolStats = this.workerPool ? this.workerPool.getStats() : null;
    const runtimeState = {
      concurrentWorkers: poolStats?.targetConcurrency ?? job.settings?.concurrentWorkers,
      activeWorkers: poolStats?.activeWorkers ?? 0,
      completed: poolStats?.completed ?? queueCounts.completed,
      pending: poolStats?.pending ?? queueCounts.pending,
      failed: poolStats?.failed ?? queueCounts.failed,
      memoryTelemetry: this.lastMemorySample,
    };

    const metrics = computeJobMetrics({
      job,
      requestLogs: allLogs,
      sessionDetails,
      runtimeState,
    });

    const recentLogs =
      logLimit > 0 && allLogs.length > logLimit
        ? allLogs.slice(allLogs.length - logLimit).reverse()
        : [...allLogs].reverse();

    const whyNot = await this._whyNotContinuable(job);
    return {
      ok: true,
      settings,
      job,
      // The page an ended run would continue at, or null when it cannot be continued.
      continueAtPage: whyNot ? null : job.pageStart + job.pagesCollected,
      backpressureActive: this.backpressureActive,
      metrics,
      // Progress of a BSR update; null for every other run.
      bsr: job.kind === BSR_REFRESH_KIND ? computeBsrProgress({ job, sessionDetails }) : null,
      logs: recentLogs,
    };
  }

  async buildExportPayload(format = 'csv') {
    await this.init();
    const state = await this.getFullDashboardState({ logLimit: 0 });
    const job = state.job;
    const jobId = job?.jobId || null;

    if (format === 'benchmark_md') {
      const benchmarkResults = await getAllBenchmarkResults();
      return {
        ok: true,
        filename: `amazon-collector-benchmark-${Date.now()}.md`,
        mimeType: 'text/markdown;charset=utf-8',
        content: exportBenchmarkReportMarkdown({
          currentMetrics: state.metrics,
          benchmarkResults,
        }),
      };
    }

    const [pageMessages, detailRecords, queueCounts] = await Promise.all([
      getPageMessagesByJob(jobId),
      getSessionDetailsByJob(jobId),
      jobId ? getQueueCounts(jobId) : Promise.resolve({ pending: 0, inProgress: 0 }),
    ]);

    if (format === 'csv') {
      return {
        ok: true,
        filename: buildSnapshotCsvFilename(
          job?.kind === 'new_arrivals_90d' ? 'newest_products' : job?.crawlProfileKey || 'best_sellers_main'
        ),
        mimeType: 'text/csv;charset=utf-8',
        content: exportBestSellerSnapshotCsv(pageMessages),
      };
    }

    // Default `json`: Normalized Data-Contract-First Best Sale Export Package
    const pendingDetailCount = (queueCounts.pending || 0) + (queueCounts.inProgress || 0);
    return {
      ok: true,
      filename: `${jobId || 'amazon-bestsale-session'}_package.json`,
      mimeType: 'application/json;charset=utf-8',
      content: exportNormalizedBestSalePackageJson({
        job,
        pageMessages,
        detailRecords,
        pendingDetailCount,
      }),
    };
  }

  /** The delivery ZIP the open Amazon page shows, to compare with the preset before a run. */
  async readPageZipcode() {
    const tabs = await chrome.tabs.query({});
    const isAmazon = (u = '') =>
      /^https?:\/\/(?:www\.)?amazon\.com\//i.test(u) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(u);
    const candidates = tabs.filter((t) => isAmazon(t.url)).sort((a, b) => Number(b.active) - Number(a.active));
    for (const tab of candidates) {
      try {
        const resp = await chrome.tabs.sendMessage(tab.id, { type: 'CS_READ_ZIPCODE' });
        if (resp?.ok) return { ok: true, zipcode: resp.zipcode || null, url: tab.url };
      } catch (_) {}
    }
    return { ok: true, zipcode: null, url: null };
  }

  // ---------- Tab & Content Script Helpers ----------

  async _resolveTargetTab(explicitTabId, startUrl) {
    if (explicitTabId) {
      try {
        return await chrome.tabs.get(explicitTabId);
      } catch (_) {}
    }

    const tabs = await chrome.tabs.query({ currentWindow: true });
    const isSupportedUrl = (u = '') =>
      /^https?:\/\/(?:www\.)?amazon\.com\//i.test(u) ||
      /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(u);

    const activeSupported = tabs.find((t) => t.active && isSupportedUrl(t.url));
    if (activeSupported) return activeSupported;

    const anySupported = tabs.find((t) => isSupportedUrl(t.url));
    if (anySupported) return anySupported;

    if (startUrl) {
      return chrome.tabs.create({ url: startUrl, active: true });
    }
    return null;
  }

  _buildStartPageUrl(currentUrl, startPage) {
    try {
      const u = new URL(currentUrl);
      const existingPage = Number.parseInt(
        u.searchParams.get('page') || u.searchParams.get('pg') || '1',
        10
      );
      if (existingPage === startPage) return currentUrl;
      if (u.pathname.includes('/bestsellers') || u.pathname.includes('/zgbs')) {
        u.searchParams.set('pg', String(startPage));
      } else {
        u.searchParams.set('page', String(startPage));
      }
      return u.toString();
    } catch (_) {
      return null;
    }
  }

  /**
   * Opens a list page of the run. A page that does not load is opened again; when it still does not load, the run
   * pauses and Resume opens the same page. It never ends the run: an ended run is sent at once and cannot go on
   * (2026-12-26: one slow page, 115 of 200, ended a run of 1.1.4).
   * Returns the tab id, which changes when the tab was closed. The caller checks for a stopped run.
   */
  async _openListPage(jobId, tabId, url) {
    const over = () => !this.job || this.job.jobId !== jobId || this.job.isFinished || this.job.status === JOB_STATUS.STOPPED;
    for (let failed = 0; !over(); ) {
      let reason;
      try {
        tabId = await this._recoverTab(this.job);
        await this._navigateTabAndWait(tabId, url, this.listPageTimeoutMs);
        return tabId;
      } catch (err) {
        reason = err?.message || String(err);
      }
      if (over()) break;
      const delayMs = this.listPageRetryDelaysMs[failed];
      failed += 1;
      const giveUp = delayMs === undefined;
      await addRequestLog({
        jobId,
        asin: '-',
        taskType: 'LISTING_RETRY',
        httpStatus: 'NAV_ERR',
        responseTimeMs: null,
        isNetworkRequest: false,
        ok: false,
        result: giveUp ? 'AUTO_PAUSED' : `Opening the page again in ${delayMs / 1000} s`,
        errorReason: reason,
      });
      if (over()) break;
      if (!giveUp) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      } else if (this.job.status === JOB_STATUS.RUNNING) {
        failed = 0;
        this.workerPool?.pause(POOL_STATE.PAUSED);
        this.job.status = JOB_STATUS.PAUSED;
        const page = this.job.pageStart + this.job.pagesCollected;
        this.job.lastAlert = `Auto-paused: list page ${page} did not load after ${this.listPageRetryDelaysMs.length + 1} tries. Check the connection, then press Resume.`;
        await saveJob(this.job);
        this._broadcastStateImmediate();
      } else {
        failed = 0; // paused meanwhile, by the person or by a blocked detail page
      }
      // Also when the person paused the run, or a detail page was blocked, while the page was loading.
      await this._waitWhileJobPaused();
    }
    return tabId;
  }

  async _navigateTabAndWait(tabId, targetUrl, timeoutMs = 25000) {
    await chrome.tabs.update(tabId, { url: targetUrl });

    await new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        done = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
      };
      const onUpdated = (id, changeInfo) => {
        if (id === tabId && changeInfo.status === 'complete' && !done) {
          cleanup();
          resolve();
        }
      };
      const timer = setTimeout(() => {
        if (!done) {
          cleanup();
          reject(new Error(`Navigation timeout (${timeoutMs}ms) loading ${targetUrl}`));
        }
      }, timeoutMs);

      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs
        .get(tabId)
        .then((t) => {
          if (t && t.status === 'complete' && t.url === targetUrl && !done) {
            cleanup();
            resolve();
          }
        })
        .catch(() => {});
    });
  }

  async _extractListingsFromTab(tabId, crawlProfileKey = '') {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, {
        type: 'CS_EXTRACT_LISTINGS',
        crawlProfileKey,
      });
      if (resp && resp.success) return resp;
    } catch (_) {}

    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['src/content/content-script.js'],
      });
      const retryResp = await chrome.tabs.sendMessage(tabId, {
        type: 'CS_EXTRACT_LISTINGS',
        crawlProfileKey,
      });
      return retryResp || { success: false, error: 'Empty response from content script' };
    } catch (err) {
      return {
        success: false,
        error: err?.message || String(err),
      };
    }
  }

  _waitWhileJobPaused() {
    if (
      !this.job ||
      (this.job.status !== JOB_STATUS.PAUSED && this.job.status !== JOB_STATUS.PAUSED_RATE_LIMIT)
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._pauseGateResolvers.push(resolve);
    });
  }

  _wakePauseGate() {
    const waiters = this._pauseGateResolvers.splice(0, this._pauseGateResolvers.length);
    for (const resolve of waiters) resolve();
  }

  _resolveJobDoneWaiters() {
    const waiters = this._jobDoneResolvers.splice(0, this._jobDoneResolvers.length);
    for (const resolve of waiters) resolve();
  }

  _startKeepaliveAlarm() {
    try {
      chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
    } catch (_) {}
  }

  _stopKeepaliveAlarm() {
    try {
      chrome.alarms.clear(KEEPALIVE_ALARM);
    } catch (_) {}
  }

  _broadcastStateThrottled() {
    const now = Date.now();
    if (now - this._lastBroadcastMs < 200) return;
    this._lastBroadcastMs = now;
    this._broadcastStateImmediate();
  }

  /** "!" on the toolbar icon while a CAPTCHA, or a list page that does not load, waits for the person. */
  _updateBadge() {
    const waits =
      this.job?.status === JOB_STATUS.PAUSED_RATE_LIMIT ||
      (this.job?.status === JOB_STATUS.PAUSED && Boolean(this.job.lastAlert));
    const text = waits && !this.job.isFinished ? '!' : '';
    if (text === this._badgeText) return;
    this._badgeText = text;
    try {
      chrome.action.setBadgeText({ text }).catch(() => {});
      if (text) chrome.action.setBadgeBackgroundColor({ color: '#b91c1c' }).catch(() => {});
    } catch (_) {}
  }

  _broadcastStateImmediate() {
    this._lastBroadcastMs = Date.now();
    this._updateBadge();
    this.getFullDashboardState({ logLimit: 80 })
      .then((snapshot) => {
        chrome.runtime
          .sendMessage({
            type: 'STATE_BROADCAST',
            payload: snapshot,
          })
          .catch(() => {});
      })
      .catch(() => {});
  }
}
