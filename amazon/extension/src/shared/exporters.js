/**
 * Normalized Best Sale Exporters for Amazon Collector V1 (`accnet/merch-research` Contract).
 *
 * Strictly separates:
 *  1. `exportNormalizedBestSalePackage`: `{ manifest, page_messages, detail_records }`
 *     conforming 100% to `docs/amazon-collector/schemas/amazon-best-sale-export.v1.schema.json`.
 *  2. `exportBestSellerSnapshotCsv`: Exact `amazon_bestsellers_YYYYMMDD.csv` format consumed by
 *     `apps/best_sellers/service.py :: BestSellerService.load_rows()`.
 *  3. `exportBenchmarkReportMarkdown`: Operational telemetry export (isolated from product data).
 */

import {
  CONTRACT_ID,
  CONTRACT_SCHEMA_VERSION,
  DEFAULT_MARKETPLACE,
  DEFAULT_SOURCE,
  DETAIL_STATUS,
  JOB_STATUS,
  PAGE_STATUS,
} from './constants.js';

export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Exact columns supported by `apps/best_sellers/service.py :: _parse_csv_row` + `ProductPayload`.
 */
export const BEST_SELLER_SNAPSHOT_CSV_COLUMNS = Object.freeze([
  'crawl_time',
  'page_number',
  'position',
  'asin',
  'title',
  'image_url',
  'product_url',
  'is_sponsored',
  'rating',
  'review_count',
  'bought_past_month',
  'source_url',
  'error',
]);

function mapJobToContractCollectionStatus(job, pagesFailed = 0) {
  if (!job) return 'stopped';
  if (job.status === JOB_STATUS.RUNNING) return 'running';
  if (job.status === JOB_STATUS.PAUSED_RATE_LIMIT || job.stopReason === 'ACCESS_RESTRICTED') {
    return 'blocked';
  }
  if (job.status === JOB_STATUS.STOPPED || job.status === JOB_STATUS.PAUSED) {
    return 'stopped';
  }
  if (job.status === JOB_STATUS.ERROR) {
    return 'failed';
  }
  if (pagesFailed > 0) {
    return 'partial';
  }
  return 'success';
}

/**
 * Computes `SnapshotCompleteness` using the exact formulas of `BestSellerService._build_snapshot`.
 */
export function computeSnapshotCompleteness({
  job,
  pageMessages = [],
  detailRecords = [],
  pendingDetailCount = 0,
  collectionStatus = 'success',
}) {
  const pageStart = job?.pageStart ?? job?.settings?.startPage ?? 1;
  const pagesPlanned = job?.pagesPlanned ?? job?.settings?.maxPages ?? Math.max(1, pageMessages.length);
  const pageEnd = job?.pageEnd ?? pageStart + pagesPlanned - 1;

  const succeededPages = pageMessages
    .filter((p) => p.status === PAGE_STATUS.SUCCESS)
    .map((p) => p.page_number)
    .sort((a, b) => a - b);

  const succeededSet = new Set(succeededPages);
  const missingPages = [];
  for (let p = pageStart; p <= pageEnd; p += 1) {
    if (!succeededSet.has(p)) {
      missingPages.push(p);
    }
  }

  const pagesFailed = pageMessages.filter((p) => p.status !== PAGE_STATUS.SUCCESS).length;

  let rowCount = 0;
  let organicRowCount = 0;
  let sponsoredRowCount = 0;
  const asinCounts = new Map();
  const titleSet = new Set();

  for (const pm of pageMessages) {
    for (const item of pm.items || []) {
      rowCount += 1;
      if (item.is_sponsored) sponsoredRowCount += 1;
      else organicRowCount += 1;
      asinCounts.set(item.asin, (asinCounts.get(item.asin) || 0) + 1);
      if (item.title) titleSet.add(item.title);
    }
  }

  const uniqueAsins = asinCounts.size;
  let repeatedAsins = 0;
  for (const count of asinCounts.values()) {
    if (count > 1) repeatedAsins += 1;
  }

  const repeatRateRows =
    rowCount > 0 ? Math.round(((rowCount - uniqueAsins) / rowCount) * 10000) / 10000 : 0;
  const repeatRateAsins =
    uniqueAsins > 0 ? Math.round((repeatedAsins / uniqueAsins) * 10000) / 10000 : 0;

  let detailCompletedCount = 0;
  let detailFailedCount = 0;
  let mismatchCount = 0;

  for (const rec of detailRecords) {
    if (rec.detail_status === DETAIL_STATUS.OK) {
      detailCompletedCount += 1;
    } else {
      detailFailedCount += 1;
      if (rec.detail_status === DETAIL_STATUS.ASIN_MISMATCH) {
        mismatchCount += 1;
      }
    }
  }

  const isCompleteSnapshot =
    collectionStatus === 'success' &&
    pagesFailed === 0 &&
    missingPages.length === 0 &&
    pendingDetailCount === 0 &&
    rowCount > 0;

  return {
    pages_total: pageMessages.length,
    pages_succeeded: succeededPages.length,
    pages_failed: pagesFailed,
    collected_page_numbers: succeededPages,
    missing_page_numbers: missingPages,
    row_count: rowCount,
    organic_row_count: organicRowCount,
    sponsored_row_count: sponsoredRowCount,
    unique_asins: uniqueAsins,
    unique_titles: titleSet.size,
    repeat_rate_rows: repeatRateRows,
    repeat_rate_asins: repeatRateAsins,
    detail_target_count: uniqueAsins,
    detail_completed_count: detailCompletedCount,
    detail_failed_count: detailFailedCount,
    detail_pending_count: pendingDetailCount,
    confirmed_asin_mismatch_count: mismatchCount,
    is_complete_snapshot: isCompleteSnapshot,
  };
}

/**
 * Strips internal IndexedDB primary keys (`page_message_key`, `session_detail_key`, `title`)
 * so the exported JSON package strictly satisfies `additionalProperties: false` in
 * `amazon-best-sale-export.v1.schema.json` and `apps/shared/contracts.py`.
 */
export function buildNormalizedBestSalePackageObject({
  job,
  pageMessages = [],
  detailRecords = [],
  pendingDetailCount = 0,
  exportedAt = new Date().toISOString(),
}) {
  const crawlJobId = job?.jobId || `crawl-empty-${Date.now()}`;
  const pageStart = job?.pageStart ?? job?.settings?.startPage ?? 1;
  const pagesPlanned = job?.pagesPlanned ?? job?.settings?.maxPages ?? Math.max(1, pageMessages.length);
  const pageEnd = job?.pageEnd ?? pageStart + pagesPlanned - 1;

  const pagesFailed = pageMessages.filter((p) => p.status !== PAGE_STATUS.SUCCESS).length;
  const collectionStatus = mapJobToContractCollectionStatus(job, pagesFailed);

  const cleanPages = pageMessages.map((pm) => ({
    crawl_job_id: pm.crawl_job_id,
    crawl_time: pm.crawl_time,
    source: pm.source || DEFAULT_SOURCE,
    zipcode: pm.zipcode ?? '',
    page_number: pm.page_number,
    source_url: pm.source_url,
    crawl_profile_key: pm.crawl_profile_key,
    status: pm.status,
    error: pm.error ?? '',
    items: (pm.items || []).map((it) => ({
      position: it.position,
      asin: it.asin,
      title: it.title,
      image_url: it.image_url ?? '',
      product_url: it.product_url,
      is_sponsored: Boolean(it.is_sponsored),
      rating: it.rating ?? null,
      review_count: it.review_count ?? null,
      bought_past_month: it.bought_past_month ?? null,
    })),
    pages_planned: pm.pages_planned ?? pagesPlanned,
    page_start: pm.page_start ?? pageStart,
    page_end: pm.page_end ?? pageEnd,
  }));

  const cleanDetails = detailRecords.map((dr) => ({
    asin: dr.asin,
    confirmed_asin: dr.confirmed_asin ?? null,
    captured_at: dr.captured_at,
    detail_status: dr.detail_status,
    error_type: dr.error_type ?? null,
    http_status: dr.http_status ?? null,
    date_first_available: dr.date_first_available ?? null,
    bsr_rank: dr.bsr_rank ?? null,
    bsr_category: dr.bsr_category ?? null,
    sub_bsrs: (dr.sub_bsrs || []).map((s) => ({
      category: s.category,
      rank: s.rank,
    })),
    image_url: dr.image_url ?? null,
    artwork_url: dr.artwork_url ?? null,
    rating: dr.rating ?? null,
    review_count: dr.review_count ?? null,
  }));

  const completeness = computeSnapshotCompleteness({
    job,
    pageMessages: cleanPages,
    detailRecords: cleanDetails,
    pendingDetailCount,
    collectionStatus,
  });

  const manifest = {
    schema_version: CONTRACT_SCHEMA_VERSION,
    contract_id: CONTRACT_ID,
    exported_at: exportedAt,
    crawl_job_id: crawlJobId,
    source: job?.source || DEFAULT_SOURCE,
    marketplace: DEFAULT_MARKETPLACE,
    zipcode: job?.zipcode ?? job?.settings?.zipcode ?? '93210',
    crawl_profile_key: job?.crawlProfileKey || cleanPages[0]?.crawl_profile_key || 'unknown',
    source_url: job?.initialUrl || cleanPages[0]?.source_url || 'https://www.amazon.com/s',
    started_at: job?.startedAt || exportedAt,
    finished_at: job?.endedAt || (job?.isFinished ? exportedAt : null),
    collection_status: collectionStatus,
    stop_reason: job?.stopReason || '',
    error_summary: job?.lastAlert || '',
    page_start: pageStart,
    page_end: pageEnd,
    pages_planned: pagesPlanned,
    completeness,
  };

  return {
    manifest,
    page_messages: cleanPages,
    detail_records: cleanDetails,
  };
}

export function exportNormalizedBestSalePackageJson(params) {
  return JSON.stringify(buildNormalizedBestSalePackageObject(params), null, 2);
}

/**
 * Exports session listing appearances as `amazon_bestsellers_YYYYMMDD.csv`
 * directly compatible with `apps/best_sellers/service.py :: BestSellerService.load_rows()`.
 */
export function exportBestSellerSnapshotCsv(pageMessages = []) {
  const header = BEST_SELLER_SNAPSHOT_CSV_COLUMNS.join(',');
  const rows = [];

  for (const pm of pageMessages) {
    const items = pm.items || [];
    if (items.length === 0 && pm.status !== PAGE_STATUS.SUCCESS) {
      // Exact error row convention from `crawl_50_pages.py :: build_error_row`
      const errRecord = {
        crawl_time: pm.crawl_time,
        page_number: pm.page_number,
        position: '',
        asin: '',
        title: '',
        image_url: '',
        product_url: '',
        is_sponsored: '',
        rating: '',
        review_count: '',
        bought_past_month: '',
        source_url: pm.source_url,
        error: pm.error || pm.status,
      };
      rows.push(
        BEST_SELLER_SNAPSHOT_CSV_COLUMNS.map((col) => escapeCsvCell(errRecord[col])).join(',')
      );
      continue;
    }

    for (const item of items) {
      const record = {
        crawl_time: pm.crawl_time,
        page_number: pm.page_number,
        position: item.position ?? '',
        asin: item.asin,
        title: item.title,
        image_url: item.image_url ?? '',
        product_url: item.product_url,
        is_sponsored: item.is_sponsored ? 'true' : 'false',
        rating: item.rating ?? '',
        review_count: item.review_count ?? '',
        bought_past_month: item.bought_past_month ?? '',
        source_url: pm.source_url,
        error: '',
      };
      rows.push(
        BEST_SELLER_SNAPSHOT_CSV_COLUMNS.map((col) => escapeCsvCell(record[col])).join(',')
      );
    }
  }

  return '\uFEFF' + [header, ...rows].join('\r\n');
}

export function buildSnapshotCsvFilename(crawlProfileKey = 'best_sellers_main', date = new Date()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const ymd = `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`;
  if (crawlProfileKey === 'newest_products') {
    return `amazon_newarrivals90_${ymd}.csv`;
  }
  return `amazon_bestsellers_${ymd}.csv`;
}

export function exportBenchmarkReportMarkdown({
  currentMetrics = null,
  benchmarkResults = [],
  generatedAt = new Date().toISOString(),
}) {
  const lines = [
    '# Amazon Collector V1 — Operational Benchmark Report',
    '',
    `- **Generated At**: ${generatedAt}`,
    `- **Benchmark Runs Recorded**: ${benchmarkResults.length}`,
    '',
  ];

  if (currentMetrics && currentMetrics.jobId) {
    lines.push(
      '## Latest Session Operational Telemetry',
      '',
      `- **Crawl Job ID**: \`${currentMetrics.jobId}\``,
      `- **Profile / Zipcode**: \`${currentMetrics.crawlProfileKey}\` / \`${currentMetrics.zipcode}\``,
      `- **Mode / Strategy**: \`${currentMetrics.collectionMode}\` / \`${currentMetrics.detailStrategy}\``,
      `- **Concurrency**: ${currentMetrics.concurrentWorkers} workers`,
      `- **Duration**: ${currentMetrics.totalDurationMs} ms`,
      `- **Listings / Unique ASINs**: ${currentMetrics.totalListings} / ${currentMetrics.uniqueAsins} (Dup Rate: ${currentMetrics.duplicateAsinRate}%)`,
      `- **Throughput**: ${currentMetrics.completedAsinsPerMin} ASIN/min | ${currentMetrics.requestsPerSec} req/s | ${currentMetrics.listingsPerMin} listings/min`,
      `- **Latency (Avg / P50 / P95 / P99)**: ${currentMetrics.latencyAvgMs} / ${currentMetrics.latencyP50Ms} / ${currentMetrics.latencyP95Ms} / ${currentMetrics.latencyP99Ms} ms`,
      `- **Network**: ${currentMetrics.totalResponseBytes} bytes (${currentMetrics.avgBytesPerAsin} B/ASIN) | Success Rate: ${currentMetrics.successRate}%`,
      `- **Contract Coverage**: BSR ${currentMetrics.bsrCoverageRate}% | Artwork (.png) ${currentMetrics.artworkCoverageRate}% | DFA ${currentMetrics.dfaCoverageRate}%`,
      `- **Confirmed ASIN Mismatches**: ${currentMetrics.asinMismatchCount} | **Access Limit Detections**: ${currentMetrics.accessLimitCount}`,
      ''
    );
  }

  if (benchmarkResults.length > 0) {
    lines.push(
      '## Recorded Benchmark Runs',
      '',
      '| Run ID | Label | Mode | Strategy | Workers | Duration (ms) | ASIN/min | Req/s | P50 (ms) | P95 (ms) | P99 (ms) | Success % | BSR % | Artwork % | Bytes/ASIN |',
      '|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
    );

    for (const run of benchmarkResults) {
      const m = run.metrics || {};
      lines.push(
        `| \`${run.benchmarkId}\` | ${run.label || '-'} | ${m.collectionMode || '-'} | ${m.detailStrategy || '-'} | ${m.concurrentWorkers ?? '-'} | ${m.totalDurationMs ?? 0} | ${m.completedAsinsPerMin ?? 0} | ${m.requestsPerSec ?? 0} | ${m.latencyP50Ms ?? 0} | ${m.latencyP95Ms ?? 0} | ${m.latencyP99Ms ?? 0} | ${m.successRate ?? 0}% | ${m.bsrCoverageRate ?? 0}% | ${m.artworkCoverageRate ?? 0}% | ${m.avgBytesPerAsin ?? 0} |`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}
