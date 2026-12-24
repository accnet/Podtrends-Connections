/**
 * Dynamic Asynchronous Background Worker Pool (1–50 workers).
 *
 * Features:
 *  - Live runtime concurrency scaling (`setConcurrency(1..50)`) without restarting or losing tasks.
 *  - Bounded queue capacity & event-driven backpressure (`waitForBackpressureRelief()`).
 *  - Hard request cap (`maxRequestsPerCollection`).
 *  - Per-request timeout + bounded exponential backoff retries for transient network errors.
 *  - Immediate auto-pause circuit breaker on CAPTCHA / HTTP 429 / 403 / 503 access restriction.
 *  - Start / Pause / Resume / Stop lifecycle controls + `waitForIdle()` for Sequential mode.
 *  - Optional pause per worker before every request after its first one (`pauseBeforeRequestMsFn`).
 */

import { clampInt } from '../shared/models.js';

export const POOL_STATE = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  PAUSED: 'paused',
  PAUSED_RATE_LIMIT: 'paused_rate_limit',
  STOPPED: 'stopped',
});

export class AsyncWorkerPool {
  constructor(options = {}) {
    this.targetConcurrency = clampInt(options.concurrency ?? 2, 1, 50, 2);
    this.requestTimeoutMs = clampInt(options.requestTimeoutMs ?? 15000, 500, 120000, 15000);
    this.queueCapacity = clampInt(options.queueCapacity ?? 250, 1, 20000, 250);
    this.maxRequestsPerCollection = clampInt(
      options.maxRequestsPerCollection ?? 1000,
      1,
      200000,
      1000
    );
    this.maxRetries = clampInt(options.maxRetries ?? 2, 0, 5, 2);
    this.retryBaseDelayMs = clampInt(options.retryBaseDelayMs ?? 400, 20, 30000, 400);

    // Callbacks injected by job controller (or unit test harness)
    this.executeTaskFn = options.executeTaskFn; // async (task, { signal, timeoutMs, attempt }) => result
    // () => milliseconds to wait before a worker's next request (0 = none). amazon.com: 800-1600 ms.
    this.pauseBeforeRequestMsFn = options.pauseBeforeRequestMsFn || (() => 0);
    this.onTaskStart = options.onTaskStart || (async () => {});
    this.onTaskSuccess = options.onTaskSuccess || (async () => {});
    this.onTaskRetry = options.onTaskRetry || (async () => {});
    this.onTaskFailure = options.onTaskFailure || (async () => {});
    this.onAccessRestricted = options.onAccessRestricted || (async () => {});
    this.onMaxRequestsReached = options.onMaxRequestsReached || (async () => {});
    this.onStateChange = options.onStateChange || (() => {});

    this.state = POOL_STATE.IDLE;
    this.queue = [];
    this.queuedTaskIds = new Set();

    this.activeWorkers = 0;
    this.spawnedLoops = 0;
    this.peakActiveWorkers = 0;
    this.peakQueueSize = 0;

    this.totalRequestsIssued = 0;
    this.completedCount = 0;
    this.failedCount = 0;
    this.maxRequestsTriggered = false;

    this.stopAbortController = new AbortController();
    this._idleResolvers = [];
    this._capacityResolvers = [];
    this._resumeResolvers = [];
  }

  get pendingCount() {
    return this.queue.length;
  }

  get currentQueueLoad() {
    return this.queue.length + this.activeWorkers;
  }

  getStats() {
    return {
      state: this.state,
      targetConcurrency: this.targetConcurrency,
      activeWorkers: this.activeWorkers,
      peakActiveWorkers: this.peakActiveWorkers,
      pending: this.queue.length,
      currentQueueSize: this.currentQueueLoad,
      peakQueueSize: this.peakQueueSize,
      queueCapacity: this.queueCapacity,
      totalRequestsIssued: this.totalRequestsIssued,
      maxRequestsPerCollection: this.maxRequestsPerCollection,
      completed: this.completedCount,
      failed: this.failedCount,
    };
  }

  /**
   * Adjusts concurrency (1..50) on the fly during runtime!
   *  - Scaling UP immediately spawns additional worker loops if tasks are queued.
   *  - Scaling DOWN lets excess workers finish their current in-flight HTTP call cleanly and exit.
   */
  setConcurrency(newConcurrency) {
    const clamped = clampInt(newConcurrency, 1, 50, this.targetConcurrency);
    this.targetConcurrency = clamped;
    if (this.state === POOL_STATE.RUNNING) {
      this._ensureWorkersSpawned();
    }
    this._emitState();
    return this.targetConcurrency;
  }

  updateConfig(partial = {}) {
    if (partial.concurrentWorkers !== undefined) {
      this.setConcurrency(partial.concurrentWorkers);
    }
    if (partial.requestTimeoutMs !== undefined) {
      this.requestTimeoutMs = clampInt(partial.requestTimeoutMs, 500, 120000, this.requestTimeoutMs);
    }
    if (partial.queueCapacity !== undefined) {
      this.queueCapacity = clampInt(partial.queueCapacity, 1, 20000, this.queueCapacity);
      this._notifyCapacityWaiters();
    }
    if (partial.maxRequestsPerCollection !== undefined) {
      this.maxRequestsPerCollection = clampInt(
        partial.maxRequestsPerCollection,
        1,
        200000,
        this.maxRequestsPerCollection
      );
    }
    if (partial.maxRetries !== undefined) {
      this.maxRetries = clampInt(partial.maxRetries, 0, 5, this.maxRetries);
    }
  }

  /**
   * Enqueues tasks (`{ taskId, asin, productUrl, ... }`), deduplicating by `taskId`.
   */
  enqueueMany(tasks = []) {
    let added = 0;
    for (const task of tasks) {
      const id = task.taskId || task.asin;
      if (this.queuedTaskIds.has(id)) continue;
      this.queuedTaskIds.add(id);
      this.queue.push(task);
      added += 1;
    }

    if (this.currentQueueLoad > this.peakQueueSize) {
      this.peakQueueSize = this.currentQueueLoad;
    }

    if (this.state === POOL_STATE.RUNNING && added > 0) {
      this._ensureWorkersSpawned();
    }
    this._emitState();
    return added;
  }

  /**
   * Applies Pipeline Mode backpressure: resolves immediately if queue has room,
   * otherwise suspends producer until queue drains to <= low-water mark (70% capacity).
   */
  async waitForBackpressureRelief() {
    if (this.state === POOL_STATE.STOPPED) return false;
    if (this.currentQueueLoad < this.queueCapacity) return true;

    return new Promise((resolve) => {
      this._capacityResolvers.push(resolve);
    });
  }

  /** Starts an idle or stopped pool. A paused pool stays paused: only `resume()` (a person's click) continues it. */
  start() {
    if (this.state === POOL_STATE.PAUSED || this.state === POOL_STATE.PAUSED_RATE_LIMIT) return;
    if (this.state === POOL_STATE.RUNNING) {
      this._ensureWorkersSpawned();
      return;
    }
    if (this.state === POOL_STATE.STOPPED) {
      this.stopAbortController = new AbortController();
    }
    this.state = POOL_STATE.RUNNING;
    this._wakeResumeWaiters();
    this._ensureWorkersSpawned();
    this._checkIdle();
    this._emitState();
  }

  pause(reasonState = POOL_STATE.PAUSED) {
    if (this.state === POOL_STATE.STOPPED) return;
    this.state = reasonState;
    this._emitState();
  }

  resume() {
    if (this.state !== POOL_STATE.PAUSED && this.state !== POOL_STATE.PAUSED_RATE_LIMIT) {
      return;
    }
    this.state = POOL_STATE.RUNNING;
    this._wakeResumeWaiters();
    this._ensureWorkersSpawned();
    this._checkIdle();
    this._emitState();
  }

  stop() {
    if (this.state === POOL_STATE.STOPPED) return;
    this.state = POOL_STATE.STOPPED;
    this.stopAbortController.abort();
    this._wakeResumeWaiters();
    this._notifyCapacityWaiters(true);
    this._resolveIdleWaiters();
    this._emitState();
  }

  /**
   * Resolves when `queue.length === 0 && activeWorkers === 0`, or when pool stops.
   * Note: If paused, `waitForIdle` waits until resumed & drained (or stopped).
   */
  waitForIdle() {
    if (
      this.state === POOL_STATE.STOPPED ||
      (this.state === POOL_STATE.RUNNING && this.queue.length === 0 && this.activeWorkers === 0)
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._idleResolvers.push(resolve);
    });
  }

  _ensureWorkersSpawned() {
    if (this.state !== POOL_STATE.RUNNING) return;

    while (this.spawnedLoops < this.targetConcurrency && this.queue.length > 0) {
      this.spawnedLoops += 1;
      this._runWorkerLoop().finally(() => {
        this.spawnedLoops -= 1;
        // Re-check in case new tasks arrived right as loop exited
        if (
          this.state === POOL_STATE.RUNNING &&
          this.queue.length > 0 &&
          this.spawnedLoops < this.targetConcurrency
        ) {
          this._ensureWorkersSpawned();
        } else {
          this._checkIdle();
        }
      });
    }
  }

  async _runWorkerLoop() {
    // Requests this worker issued; the pause applies before every request after the first one.
    const loopState = { issued: 0 };
    while (true) {
      if (this.state === POOL_STATE.STOPPED) break;

      // Dynamic down-scaling: if concurrency was reduced below current spawned loop count, exit gracefully!
      if (this.spawnedLoops > this.targetConcurrency) {
        break;
      }

      if (this.state === POOL_STATE.PAUSED || this.state === POOL_STATE.PAUSED_RATE_LIMIT) {
        await this._waitWhilePaused();
        continue;
      }

      if (this.queue.length === 0) {
        break;
      }

      if (this.totalRequestsIssued >= this.maxRequestsPerCollection) {
        if (!this.maxRequestsTriggered) {
          this.maxRequestsTriggered = true;
          await this.onMaxRequestsReached(this.totalRequestsIssued);
        }
        this.stop();
        break;
      }

      const task = this.queue.shift();
      if (!task) break;
      const taskKey = task.taskId || task.asin;
      this.queuedTaskIds.delete(taskKey);

      this.activeWorkers += 1;
      if (this.activeWorkers > this.peakActiveWorkers) {
        this.peakActiveWorkers = this.activeWorkers;
      }
      this._emitState();

      try {
        await this._processSingleTaskWithRetry(task, loopState);
      } finally {
        this.activeWorkers -= 1;
        this._notifyCapacityWaiters();
        this._emitState();
      }
    }
  }

  async _processSingleTaskWithRetry(task, loopState = { issued: 0 }) {
    let attempt = 0;
    const maxAttempts = 1 + this.maxRetries;

    await this.onTaskStart(task);

    while (attempt < maxAttempts) {
      if (this.state === POOL_STATE.STOPPED) {
        // Re-queue uncompleted task in memory & leave IndexedDB recovery ready
        this._requeueFront(task);
        return;
      }

      if (this.state === POOL_STATE.PAUSED || this.state === POOL_STATE.PAUSED_RATE_LIMIT) {
        this._requeueFront(task);
        return;
      }

      if (this.totalRequestsIssued >= this.maxRequestsPerCollection) {
        this._requeueFront(task);
        if (!this.maxRequestsTriggered) {
          this.maxRequestsTriggered = true;
          await this.onMaxRequestsReached(this.totalRequestsIssued);
        }
        this.stop();
        return;
      }

      if (loopState.issued > 0) {
        const pauseMs = Number(this.pauseBeforeRequestMsFn()) || 0;
        if (pauseMs > 0) {
          await this._sleepAbortable(pauseMs);
          if (this.state !== POOL_STATE.RUNNING) {
            this._requeueFront(task);
            return;
          }
        }
      }
      loopState.issued += 1;

      attempt += 1;
      this.totalRequestsIssued += 1;

      const result = await this.executeTaskFn(task, {
        signal: this.stopAbortController.signal,
        timeoutMs: this.requestTimeoutMs,
        attempt,
      });

      if (result.abortedByStop || this.state === POOL_STATE.STOPPED) {
        this._requeueFront(task);
        return;
      }

      // 1. Strict Access-Control / Rate-Limit Compliance: Auto-Pause immediately, NEVER retry!
      if (result.restricted) {
        this.pause(POOL_STATE.PAUSED_RATE_LIMIT);
        this._requeueFront(task);
        await this.onAccessRestricted({ task, result, attempt });
        return;
      }

      // 2. Success!
      if (result.ok) {
        this.completedCount += 1;
        await this.onTaskSuccess({ task, result, attempt });
        return;
      }

      // 3. Transient error eligible for bounded retry?
      const canRetry = Boolean(result.transient) && attempt < maxAttempts;
      if (canRetry) {
        await this.onTaskRetry({ task, result, attempt, maxAttempts });
        const backoffMs = this._computeBackoffMs(attempt);
        await this._sleepAbortable(backoffMs);
        continue;
      }

      // 4. Final failure for this ASIN (e.g., HTTP 404 or retries exhausted)
      this.failedCount += 1;
      await this.onTaskFailure({ task, result, attempt });
      return;
    }
  }

  _requeueFront(task) {
    const id = task.taskId || task.asin;
    if (!this.queuedTaskIds.has(id)) {
      this.queuedTaskIds.add(id);
      this.queue.unshift(task);
    }
  }

  _computeBackoffMs(attempt) {
    const exp = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
    const jitter = Math.floor(Math.random() * Math.min(250, this.retryBaseDelayMs));
    return Math.min(15000, exp + jitter);
  }

  _sleepAbortable(ms) {
    return new Promise((resolve) => {
      if (this.stopAbortController.signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.stopAbortController.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      this.stopAbortController.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  _waitWhilePaused() {
    if (this.state !== POOL_STATE.PAUSED && this.state !== POOL_STATE.PAUSED_RATE_LIMIT) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._resumeResolvers.push(resolve);
    });
  }

  _wakeResumeWaiters() {
    const waiters = this._resumeResolvers.splice(0, this._resumeResolvers.length);
    for (const resolve of waiters) resolve();
  }

  _notifyCapacityWaiters(forceAll = false) {
    if (this._capacityResolvers.length === 0) return;
    const lowWaterMark = Math.max(1, Math.floor(this.queueCapacity * 0.7));
    if (forceAll || this.state === POOL_STATE.STOPPED || this.currentQueueLoad <= lowWaterMark) {
      const waiters = this._capacityResolvers.splice(0, this._capacityResolvers.length);
      const ok = this.state !== POOL_STATE.STOPPED;
      for (const resolve of waiters) resolve(ok);
    }
  }

  _checkIdle() {
    if (
      (this.state === POOL_STATE.RUNNING && this.queue.length === 0 && this.activeWorkers === 0) ||
      this.state === POOL_STATE.STOPPED
    ) {
      this._resolveIdleWaiters();
    }
  }

  _resolveIdleWaiters() {
    const waiters = this._idleResolvers.splice(0, this._idleResolvers.length);
    for (const resolve of waiters) resolve();
  }

  _emitState() {
    try {
      this.onStateChange(this.getStats());
    } catch (_) {
      // Non-fatal UI notification callback
    }
  }
}
