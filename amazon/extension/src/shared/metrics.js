/**
 * Operational & Contract Coverage Telemetry Engine for Amazon Collector V1.
 * Kept strictly separate from backend product export data.
 */

import { DETAIL_STATUS } from './constants.js';

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round2(sorted[0]);
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return round2(sorted[low] * (1 - weight) + sorted[high] * weight);
}

export function average(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return round2(sum / values.length);
}

export function round2(num) {
  return Math.round((Number(num) || 0) * 100) / 100;
}

export function sampleSelfMemory() {
  try {
    if (typeof performance !== 'undefined' && performance && performance.memory) {
      return {
        measurableInExtension: true,
        source: 'performance.memory (JS Heap only)',
        usedJSHeapBytes: performance.memory.usedJSHeapSize,
        totalJSHeapBytes: performance.memory.totalJSHeapSize,
        jsHeapLimitBytes: performance.memory.jsHeapSizeLimit,
      };
    }
  } catch (_) {
    // Ignore restricted environments
  }
  return {
    measurableInExtension: false,
    source: 'Requires external Chrome Task Manager / CDP / OS process profiler',
    usedJSHeapBytes: null,
    totalJSHeapBytes: null,
    jsHeapLimitBytes: null,
  };
}

export function computeJobMetrics({
  job,
  requestLogs = [],
  sessionDetails = [],
  runtimeState = {},
}) {
  if (!job) {
    return createEmptyMetrics();
  }

  const nowMs = Date.now();
  const startedMs = job.startedAtMs || (job.startedAt ? Date.parse(job.startedAt) : nowMs);
  const endedMs = job.endedAtMs || (job.endedAt ? Date.parse(job.endedAt) : nowMs);
  // `idleMs`: time an ended run waited before it was continued.
  const elapsedMs = Math.max(1, (job.isFinished ? endedMs : nowMs) - startedMs - (job.idleMs || 0));
  const elapsedMin = elapsedMs / 60000;
  const elapsedSec = elapsedMs / 1000;

  const networkLogs = requestLogs.filter(
    (l) => l.isNetworkRequest !== false && typeof l.responseTimeMs === 'number'
  );
  const latencies = networkLogs.map((l) => l.responseTimeMs);

  const httpStatusDistribution = {};
  let totalResponseBytes = 0;
  let successfulRequests = 0;
  let failedRequests = 0;

  for (const log of networkLogs) {
    const codeKey = String(log.httpStatus ?? 'ERR');
    httpStatusDistribution[codeKey] = (httpStatusDistribution[codeKey] || 0) + 1;
    totalResponseBytes += Number(log.responseBytes) || 0;
    if (log.ok) successfulRequests += 1;
    else failedRequests += 1;
  }

  const totalRequests = networkLogs.length;
  const totalListings = job.totalListings || 0;
  const uniqueAsins = job.uniqueAsins || 0;
  const completedTasks = runtimeState.completed ?? job.completedTasks ?? 0;
  const pendingTasks = runtimeState.pending ?? job.pendingTasks ?? 0;
  const failedTasks = runtimeState.failed ?? job.failedTasks ?? 0;
  const activeWorkers = runtimeState.activeWorkers ?? 0;
  const currentQueueSize = pendingTasks + activeWorkers;

  const evaluatedCount = sessionDetails.length;
  let bsrPresentCount = 0;
  let artworkPresentCount = 0;
  let imagePresentCount = 0;
  let dfaPresentCount = 0;
  let fullContractCompleteCount = 0;
  let asinMismatchCount = 0;

  for (const d of sessionDetails) {
    if (d.detail_status === DETAIL_STATUS.ASIN_MISMATCH) {
      asinMismatchCount += 1;
    }
    const hasBsr = typeof d.bsr_rank === 'number' && d.bsr_rank > 0;
    const hasArtwork = typeof d.artwork_url === 'string' && d.artwork_url.length > 0;
    const hasImage = typeof d.image_url === 'string' && d.image_url.length > 0;
    const hasDfa = typeof d.date_first_available === 'string' && d.date_first_available.length > 0;

    if (hasBsr) bsrPresentCount += 1;
    if (hasArtwork) artworkPresentCount += 1;
    if (hasImage) imagePresentCount += 1;
    if (hasDfa) dfaPresentCount += 1;
    if (d.detail_status === DETAIL_STATUS.OK && hasBsr && hasImage && hasDfa) {
      fullContractCompleteCount += 1;
    }
  }

  const pageTimings = Array.isArray(job.pageTimingsMs) ? job.pageTimingsMs : [];
  const duplicateCount = Math.max(0, totalListings - uniqueAsins);

  return {
    jobId: job.jobId,
    crawlProfileKey: job.crawlProfileKey || 'unknown',
    zipcode: job.zipcode || '93210',
    status: job.status,
    collectionMode: job.settings?.collectionMode || 'pipeline',
    detailStrategy: job.settings?.detailStrategy || 'sw_fetch_offscreen',
    concurrentWorkers: runtimeState.concurrentWorkers ?? job.settings?.concurrentWorkers ?? 2,

    elapsedMs,
    totalDurationMs: elapsedMs,
    pageTimingsMs: pageTimings,
    avgPageCollectionMs: average(pageTimings),
    listingsPerMin: round2(totalListings / elapsedMin),
    completedAsinsPerMin: round2(completedTasks / elapsedMin),
    requestsPerSec: round2(totalRequests / elapsedSec),

    currentPage: job.currentPage || 1,
    pagesCollected: job.pagesCollected || 0,
    totalListings,
    uniqueAsins,
    duplicateCount,
    duplicateAsinRate: totalListings > 0 ? round2((duplicateCount / totalListings) * 100) : 0,
    completedTasks,
    pendingTasks,
    failedTasks,
    currentQueueSize,
    peakQueueSize: Math.max(job.peakQueueSize || 0, currentQueueSize),
    activeWorkers,
    peakActiveWorkers: Math.max(job.peakActiveWorkers || 0, activeWorkers),

    totalRequests,
    successfulRequests,
    failedRequests,
    successRate: totalRequests > 0 ? round2((successfulRequests / totalRequests) * 100) : 0,
    httpStatusDistribution,
    latencyAvgMs: average(latencies),
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    latencyP99Ms: percentile(latencies, 99),
    totalResponseBytes,
    avgBytesPerAsin: completedTasks > 0 ? Math.round(totalResponseBytes / completedTasks) : 0,

    detailEvaluatedCount: evaluatedCount,
    bsrCoverageRate: evaluatedCount > 0 ? round2((bsrPresentCount / evaluatedCount) * 100) : 0,
    artworkCoverageRate: evaluatedCount > 0 ? round2((artworkPresentCount / evaluatedCount) * 100) : 0,
    imageCoverageRate: evaluatedCount > 0 ? round2((imagePresentCount / evaluatedCount) * 100) : 0,
    dfaCoverageRate: evaluatedCount > 0 ? round2((dfaPresentCount / evaluatedCount) * 100) : 0,
    fullDataCompletenessRate:
      evaluatedCount > 0 ? round2((fullContractCompleteCount / evaluatedCount) * 100) : 0,
    asinMismatchCount,

    accessLimitCount: job.accessLimitCount || 0,
    stopReason: job.stopReason || null,
    memoryTelemetry: runtimeState.memoryTelemetry || sampleSelfMemory(),
  };
}

/** The pace is measured over the last minutes, so a pause or a slower start does not distort the time left. */
const PACE_WINDOW_MS = 5 * 60000;
const PACE_MIN_MS = 15000;

/** Where a BSR update stands: products read, what the readings hold, and the time left (null while unknown). */
export function computeBsrProgress({ job, sessionDetails = [], nowMs = Date.now() }) {
  const total = job.uniqueAsins || 0;
  const out = { total, read: sessionDetails.length, withBsr: 0, withoutBsr: 0, notFound: 0, failed: 0, perMin: null, remainingMs: null };
  const from = Math.max(nowMs - PACE_WINDOW_MS, job.resumedAtMs || job.startedAtMs || 0);
  let recent = 0;
  for (const d of sessionDetails) {
    if (d.detail_status === DETAIL_STATUS.NOT_FOUND) out.notFound += 1;
    else if (d.detail_status !== DETAIL_STATUS.OK && d.detail_status !== DETAIL_STATUS.EMPTY_DETAIL) out.failed += 1;
    else if (typeof d.bsr_rank === 'number' && d.bsr_rank > 0) out.withBsr += 1;
    else out.withoutBsr += 1;
    if (Date.parse(d.captured_at) >= from) recent += 1;
  }
  if (job.status === 'running' && !job.isFinished && recent > 0 && nowMs - from >= PACE_MIN_MS) {
    out.perMin = round2(recent / ((nowMs - from) / 60000));
    out.remainingMs = Math.round((Math.max(0, total - out.read) / out.perMin) * 60000);
  }
  return out;
}

export function createEmptyMetrics() {
  return {
    jobId: null,
    crawlProfileKey: 'unknown',
    zipcode: '93210',
    status: 'idle',
    collectionMode: 'pipeline',
    detailStrategy: 'sw_fetch_offscreen',
    concurrentWorkers: 2,
    elapsedMs: 0,
    totalDurationMs: 0,
    pageTimingsMs: [],
    avgPageCollectionMs: 0,
    listingsPerMin: 0,
    completedAsinsPerMin: 0,
    requestsPerSec: 0,
    currentPage: 0,
    pagesCollected: 0,
    totalListings: 0,
    uniqueAsins: 0,
    duplicateCount: 0,
    duplicateAsinRate: 0,
    completedTasks: 0,
    pendingTasks: 0,
    failedTasks: 0,
    currentQueueSize: 0,
    peakQueueSize: 0,
    activeWorkers: 0,
    peakActiveWorkers: 0,
    totalRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    successRate: 0,
    httpStatusDistribution: {},
    latencyAvgMs: 0,
    latencyP50Ms: 0,
    latencyP95Ms: 0,
    latencyP99Ms: 0,
    totalResponseBytes: 0,
    avgBytesPerAsin: 0,
    detailEvaluatedCount: 0,
    bsrCoverageRate: 0,
    artworkCoverageRate: 0,
    imageCoverageRate: 0,
    dfaCoverageRate: 0,
    fullDataCompletenessRate: 0,
    asinMismatchCount: 0,
    accessLimitCount: 0,
    stopReason: null,
    memoryTelemetry: sampleSelfMemory(),
  };
}
