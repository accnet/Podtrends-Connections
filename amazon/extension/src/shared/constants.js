/**
 * Shared constants, contract enums, crawl profile resolver, and default settings
 * for Amazon Collector V1 (Data Contract First — accnet/merch-research Best Sale pipeline).
 */

export const CONTRACT_ID = 'amazon-best-sale-collector-contract';
export const CONTRACT_SCHEMA_VERSION = '1.0.0';
export const DEFAULT_SOURCE = 'amazon_collector_ext';
export const DEFAULT_MARKETPLACE = 'US';

export const DB_NAME = 'AmazonCollectorDB';
export const DB_VERSION = 3;

export const STORES = Object.freeze({
  // Contract Data Stores (feed normalized Best Sale export package)
  PRODUCTS: 'products',
  PAGE_MESSAGES: 'page_messages',
  SESSION_DETAILS: 'session_details',

  // Operational & Telemetry Stores (strictly excluded from backend product exports)
  COLLECTION_JOBS: 'collection_jobs',
  TASK_QUEUE: 'task_queue',
  REQUEST_LOGS: 'request_logs',
  BENCHMARK_RESULTS: 'benchmark_results',
  EXTENSION_SETTINGS: 'extension_settings',

  // Sync outbox (DB_VERSION 3): what is sent to Merch Research, kept until the server confirmed it
  SYNC_SESSIONS: 'sync_sessions',
  SYNC_BATCHES: 'sync_batches',
});

/**
 * Exact crawl profile vocabulary from `apps/shared/crawl_profiles.py`.
 */
export const CRAWL_PROFILE = Object.freeze({
  AUTO: 'auto', // UI setting sentinel: resolves dynamically via inferCrawlProfile(sourceUrl)
  NEWEST_PRODUCTS: 'newest_products',
  BEST_SELLERS: 'best_sellers',
  BEST_SELLERS_MAIN: 'best_sellers_main',
  UNKNOWN: 'unknown',
  MIXED: 'mixed',
});

export const VALID_CRAWL_PROFILES = Object.freeze([
  CRAWL_PROFILE.NEWEST_PRODUCTS,
  CRAWL_PROFILE.BEST_SELLERS,
  CRAWL_PROFILE.BEST_SELLERS_MAIN,
  CRAWL_PROFILE.UNKNOWN,
  CRAWL_PROFILE.MIXED,
]);

/**
 * Direct port of `apps/shared/crawl_profiles.py :: infer_crawl_profile`.
 */
export function inferCrawlProfile(sourceUrl = '', explicit = '') {
  const candidate = String(explicit || '').trim().toLowerCase();
  if (candidate && candidate !== CRAWL_PROFILE.AUTO) {
    if (VALID_CRAWL_PROFILES.includes(candidate)) {
      return candidate;
    }
    throw new Error(`Unsupported crawl_profile_key: ${candidate}`);
  }

  const rawUrl = String(sourceUrl || '').trim();
  let sortMode = '';
  try {
    const parsed = new URL(rawUrl);
    sortMode = (parsed.searchParams.get('s') || '').toLowerCase();
  } catch (_) {
    sortMode = '';
  }

  const lowerUrl = rawUrl.toLowerCase();
  if (sortMode === 'date-desc-rank' || lowerUrl.includes('date-desc-rank')) {
    return CRAWL_PROFILE.NEWEST_PRODUCTS;
  }
  if (
    sortMode === 'exact-aware-popularity-rank' ||
    lowerUrl.includes('exact-aware-popularity-rank') ||
    lowerUrl.includes('/bestsellers') ||
    lowerUrl.includes('/zgbs')
  ) {
    return CRAWL_PROFILE.BEST_SELLERS;
  }
  return CRAWL_PROFILE.UNKNOWN;
}

/**
 * Internal diagnostic tri-state for parser quality checks (kept out of backend export).
 */
export const FIELD_STATUS = Object.freeze({
  UNCOLLECTED: 'UNCOLLECTED',
  PRESENT: 'PRESENT',
  NOT_PRESENT: 'NOT_PRESENT',
  PARSER_ERROR: 'PARSER_ERROR',
  FETCH_FAILED: 'FETCH_FAILED',
});

export const PAGE_STATUS = Object.freeze({
  SUCCESS: 'success',
  EMPTY: 'empty',
  BLOCKED: 'blocked',
  ERROR: 'error',
});

export const DETAIL_STATUS = Object.freeze({
  OK: 'ok',
  NOT_FOUND: 'not_found',
  EMPTY_DETAIL: 'empty_detail',
  BLOCKED: 'blocked',
  TIMEOUT: 'timeout',
  ASIN_MISMATCH: 'asin_mismatch',
  ERROR: 'error',
});

export const DETAIL_ERROR_TYPE = Object.freeze({
  HTTP_404: 'http_404',
  DOG_PAGE: 'dog_page',
  EMPTY_DETAIL: 'empty_detail',
  TIMEOUT: 'timeout',
  RATE_LIMIT: 'rate_limit',
  BLOCKED_CAPTCHA: 'blocked_captcha',
  ASIN_MISMATCH: 'asin_mismatch',
  NETWORK_ERROR: 'network_error',
});

export const JOB_STATUS = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  PAUSED: 'paused',
  PAUSED_RATE_LIMIT: 'paused_rate_limit',
  STOPPED: 'stopped',
  COMPLETED: 'completed',
  ERROR: 'error',
});

export const TASK_STATUS = Object.freeze({
  PENDING: 'pending',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

export const COLLECTION_MODE = Object.freeze({
  SEQUENTIAL: 'sequential',
  PIPELINE: 'pipeline',
});

export const DETAIL_STRATEGY = Object.freeze({
  SW_FETCH_OFFSCREEN: 'sw_fetch_offscreen',
  OFFSCREEN_FETCH: 'offscreen_fetch',
  BACKGROUND_TAB: 'background_tab',
});

export const STOP_REASON = Object.freeze({
  COMPLETED_SINGLE_PAGE: 'COMPLETED_SINGLE_PAGE',
  MAX_PAGES_REACHED: 'MAX_PAGES_REACHED',
  MAX_LISTINGS_REACHED: 'MAX_LISTINGS_REACHED',
  MAX_REQUESTS_REACHED: 'MAX_REQUESTS_REACHED',
  NO_NEXT_PAGE: 'NO_NEXT_PAGE',
  ABNORMAL_DUPLICATE_PAGE: 'ABNORMAL_DUPLICATE_PAGE',
  ACCESS_RESTRICTED: 'ACCESS_RESTRICTED',
  USER_STOPPED: 'USER_STOPPED',
  NAVIGATION_ERROR: 'NAVIGATION_ERROR',
  /** A BSR update read every product it was given (1.2.0). */
  ALL_TARGETS_READ: 'ALL_TARGETS_READ',
});

/**
 * Repeated listing pages in a row that end a run as a pagination loop. Amazon's lists repeat a whole page now and then
 * and go on (the Best Sellers list of 2026-12-24 had three such pages among 200), so one repeated page ends nothing.
 */
export const REPEATED_PAGES_BEFORE_STOP = 3;

export const ACCESS_SIGNAL = Object.freeze({
  NONE: 'NONE',
  HTTP_429: 'HTTP_429',
  HTTP_403: 'HTTP_403',
  HTTP_503_THROTTLE: 'HTTP_503_THROTTLE',
  CAPTCHA_PAGE: 'CAPTCHA_PAGE',
  ROBOT_CHECK: 'ROBOT_CHECK',
  ACCESS_DENIED_BODY: 'ACCESS_DENIED_BODY',
  DOG_ERROR_PAGE: 'DOG_ERROR_PAGE',
  UNEXPECTED_PAGE: 'UNEXPECTED_PAGE',
  /** Product pages keep coming, but without the Best Sellers Rank (amazon.com, 2026-12-28, after a CAPTCHA). */
  BSR_WITHHELD: 'BSR_WITHHELD',
});

/**
 * V1 Production Collection Settings:
 * Mandatory Best Sale fields (BSR, Date First Available, Image URL, Artwork URL,
 * Rating, Review Count) are ALWAYS collected and cannot be disabled arbitrarily.
 */
export const DEFAULT_SETTINGS = Object.freeze({
  concurrentWorkers: 2,
  requestTimeoutMs: 15000,
  queueCapacity: 250,
  maxRequestsPerCollection: 2000,
  maxRetries: 2,
  retryBaseDelayMs: 600,
  autoPagination: false,
  startPage: 1,
  maxPages: 5,
  maxListings: 500,
  collectionMode: COLLECTION_MODE.PIPELINE,
  detailStrategy: DETAIL_STRATEGY.SW_FETCH_OFFSCREEN,
  crawlProfileKey: CRAWL_PROFILE.AUTO,
  zipcode: '93210',
});

export const BENCHMARK_CONCURRENCY_LEVELS = Object.freeze([1, 2, 5, 10, 20, 30, 50]);

export const ASIN_REGEX = /^[A-Z0-9]{10}$/;
export const AMAZON_MEDIA_HOST = 'm.media-amazon.com';
