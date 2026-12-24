/**
 * Data models, validators, and session-scoped merge helpers for Amazon Collector V1.
 *
 * Strictly aligned with `accnet/merch-research` (`apps/shared/contracts.py`,
 * `apps/ingest_worker/run_worker.py`, and `apps/crawler/app/crawl_details.py`).
 * Zero extraneous product fields; zero backend-computed scores.
 */

import {
  ASIN_REGEX,
  COLLECTION_MODE,
  CRAWL_PROFILE,
  DEFAULT_SETTINGS,
  DEFAULT_SOURCE,
  DETAIL_ERROR_TYPE,
  DETAIL_STATUS,
  DETAIL_STRATEGY,
  PAGE_STATUS,
  VALID_CRAWL_PROFILES,
  inferCrawlProfile,
} from './constants.js';

export function isValidAsin(value) {
  if (typeof value !== 'string') return false;
  return ASIN_REGEX.test(value.trim().toUpperCase());
}

export function normalizeAsin(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toUpperCase();
  return ASIN_REGEX.test(cleaned) ? cleaned : null;
}

export function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function sanitizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\x00/g, '').trim();
}

export function normalizeSettings(partial = {}) {
  const merged = { ...DEFAULT_SETTINGS, ...(partial || {}) };
  const validModes = Object.values(COLLECTION_MODE);
  const validStrategies = Object.values(DETAIL_STRATEGY);
  const allowedProfileSettings = [CRAWL_PROFILE.AUTO, ...VALID_CRAWL_PROFILES];

  const rawProfile = String(merged.crawlProfileKey || CRAWL_PROFILE.AUTO)
    .trim()
    .toLowerCase();
  const rawZip = sanitizeText(merged.zipcode ?? DEFAULT_SETTINGS.zipcode).slice(0, 16);

  return {
    concurrentWorkers: clampInt(merged.concurrentWorkers, 1, 50, DEFAULT_SETTINGS.concurrentWorkers),
    requestTimeoutMs: clampInt(merged.requestTimeoutMs, 1000, 120000, DEFAULT_SETTINGS.requestTimeoutMs),
    queueCapacity: clampInt(merged.queueCapacity, 5, 10000, DEFAULT_SETTINGS.queueCapacity),
    maxRequestsPerCollection: clampInt(
      merged.maxRequestsPerCollection,
      1,
      100000,
      DEFAULT_SETTINGS.maxRequestsPerCollection
    ),
    maxRetries: clampInt(merged.maxRetries, 0, 5, DEFAULT_SETTINGS.maxRetries),
    retryBaseDelayMs: clampInt(merged.retryBaseDelayMs, 50, 30000, DEFAULT_SETTINGS.retryBaseDelayMs),
    autoPagination: Boolean(merged.autoPagination),
    startPage: clampInt(merged.startPage, 1, 400, DEFAULT_SETTINGS.startPage),
    maxPages: clampInt(merged.maxPages, 1, 400, DEFAULT_SETTINGS.maxPages),
    maxListings: clampInt(merged.maxListings, 1, 50000, DEFAULT_SETTINGS.maxListings),
    collectionMode: validModes.includes(merged.collectionMode)
      ? merged.collectionMode
      : DEFAULT_SETTINGS.collectionMode,
    detailStrategy: validStrategies.includes(merged.detailStrategy)
      ? merged.detailStrategy
      : DEFAULT_SETTINGS.detailStrategy,
    crawlProfileKey: allowedProfileSettings.includes(rawProfile)
      ? rawProfile
      : DEFAULT_SETTINGS.crawlProfileKey,
    zipcode: rawZip || DEFAULT_SETTINGS.zipcode,
  };
}

/**
 * Generates a `crawl_job_id` matching `crawl_50_pages.py` format:
 * `crawl-<profile_slug>-YYYYMMDDTHHMMSSZ-<short_rand>`
 */
export function buildCrawlJobId(crawlProfileKey = 'best_sellers', date = new Date()) {
  const slug =
    String(crawlProfileKey || 'unknown')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'unknown';
  const pad2 = (n) => String(n).padStart(2, '0');
  const stamp =
    `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  const suffix = Math.random().toString(36).slice(2, 6);
  return `crawl-${slug}-${stamp}-${suffix}`;
}

/**
 * Enforces Migration 061 phantom-rating rule (`review_count` null or <= 0 => `rating = null`).
 */
export function enforceReviewRatingInvariant(rating, reviewCount) {
  const cleanReviews =
    typeof reviewCount === 'number' && Number.isFinite(reviewCount) && reviewCount >= 0
      ? Math.trunc(reviewCount)
      : null;
  if (cleanReviews === null || cleanReviews <= 0) {
    return { rating: null, review_count: cleanReviews };
  }
  const cleanRating =
    typeof rating === 'number' && Number.isFinite(rating) && rating >= 0 && rating <= 5
      ? Math.round(rating * 10) / 10
      : null;
  return { rating: cleanRating, review_count: cleanReviews };
}

/**
 * Normalizes a single listing item into an exact `apps.shared.contracts.ProductPayload`.
 */
export function createProductPayloadItem(rawItem) {
  const asin = normalizeAsin(rawItem?.asin);
  if (!asin) return null;
  const title = sanitizeText(rawItem?.title);
  const productUrl = sanitizeText(rawItem?.product_url || rawItem?.productUrl);
  if (!title || !productUrl) return null;

  const { rating, review_count } = enforceReviewRatingInvariant(
    rawItem.rating,
    rawItem.review_count ?? rawItem.reviewCount ?? null
  );

  const rawBought = rawItem.bought_past_month ?? rawItem.boughtInPastMonthMin ?? null;
  const boughtPastMonth =
    typeof rawBought === 'number' && Number.isFinite(rawBought) && rawBought >= 0
      ? Math.trunc(rawBought)
      : null;

  const pos = Number.parseInt(rawItem.position ?? rawItem.listingPosition, 10);

  return {
    position: !Number.isNaN(pos) && pos >= 1 ? pos : null,
    asin,
    title,
    image_url: sanitizeText(rawItem.image_url ?? rawItem.imageUrl ?? ''),
    product_url: productUrl,
    is_sponsored: Boolean(rawItem.is_sponsored ?? rawItem.isSponsored ?? false),
    rating,
    review_count,
    bought_past_month: boughtPastMonth,
  };
}

/**
 * Builds an exact `apps.shared.contracts.PageMessage` record.
 */
export function createPageMessageRecord({
  crawlJobId,
  crawlTime,
  source = DEFAULT_SOURCE,
  zipcode = '93210',
  pageNumber = 1,
  sourceUrl,
  crawlProfileKey = '',
  status = PAGE_STATUS.SUCCESS,
  error = '',
  items = [],
  pagesPlanned = null,
  pageStart = null,
  pageEnd = null,
}) {
  const resolvedProfile = inferCrawlProfile(sourceUrl, crawlProfileKey);
  const normalizedItems = items
    .map((item) => createProductPayloadItem(item))
    .filter(Boolean);

  return {
    page_message_key: `${crawlJobId}:${String(pageNumber).padStart(4, '0')}`,
    crawl_job_id: crawlJobId,
    crawl_time: crawlTime || new Date().toISOString(),
    source: sanitizeText(source).slice(0, 32) || DEFAULT_SOURCE,
    zipcode: sanitizeText(zipcode),
    page_number: Math.max(1, Number.parseInt(pageNumber, 10) || 1),
    source_url: sanitizeText(sourceUrl),
    crawl_profile_key: resolvedProfile,
    status,
    error: sanitizeText(error),
    items: normalizedItems,
    pages_planned: pagesPlanned !== null ? Math.max(1, Number.parseInt(pagesPlanned, 10) || 1) : null,
    page_start: pageStart !== null ? Math.max(1, Number.parseInt(pageStart, 10) || 1) : null,
    page_end: pageEnd !== null ? Math.max(1, Number.parseInt(pageEnd, 10) || 1) : null,
  };
}

/**
 * Creates or updates a local `products` record from a SERP `ProductPayload`,
 * matching `apps/ingest_worker/run_worker.py :: upsert_products` semantics.
 */
export function upsertProductFromListing(existing, item, crawlJobId, observedAtIso) {
  const nowIso = observedAtIso || new Date().toISOString();

  if (!existing) {
    return {
      asin: item.asin,
      title: item.title,
      image_url: item.image_url,
      artwork_url: null,
      product_url: item.product_url,
      is_sponsored: item.is_sponsored,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      rating: item.rating,
      review_count: item.review_count,
      bought_past_month: item.bought_past_month,
      crawl_status: 'active',
      seen_count: 1,
      first_seen_at: nowIso,
      last_seen_at: nowIso,
      details_updated_at: null,
      last_crawl_job_id: crawlJobId,
    };
  }

  const nextReviewCount = item.review_count ?? existing.review_count ?? null;
  const rawRating = item.rating ?? existing.rating ?? null;
  const { rating, review_count } = enforceReviewRatingInvariant(rawRating, nextReviewCount);

  return {
    ...existing,
    title: item.title || existing.title,
    image_url: item.image_url || existing.image_url,
    product_url: item.product_url || existing.product_url,
    is_sponsored: Boolean(item.is_sponsored),
    rating,
    review_count,
    bought_past_month: item.bought_past_month ?? existing.bought_past_month ?? null,
    crawl_status: existing.crawl_status === 'not_found' ? 'active' : existing.crawl_status || 'active',
    seen_count: (existing.seen_count || 0) + 1,
    last_seen_at: nowIso,
    last_crawl_job_id: crawlJobId,
  };
}

/**
 * Classifies a detail fetch outcome and builds a normalized `ProductDetailRecord`
 * matching `apps/crawler/app/crawl_details.py`.
 */
export function buildSessionDetailRecord({
  crawlJobId,
  asin,
  httpStatus = null,
  detailParsed = null,
  capturedAt = new Date().toISOString(),
  isTimeout = false,
  restricted = false,
  accessSignal = null,
}) {
  const baseKey = `${crawlJobId}:${asin}`;

  if (restricted) {
    const isRateLimit = accessSignal === 'HTTP_429' || accessSignal === 'HTTP_503_THROTTLE';
    return {
      session_detail_key: baseKey,
      crawl_job_id: crawlJobId,
      asin,
      confirmed_asin: null,
      captured_at: capturedAt,
      detail_status: DETAIL_STATUS.BLOCKED,
      error_type: isRateLimit ? DETAIL_ERROR_TYPE.RATE_LIMIT : DETAIL_ERROR_TYPE.BLOCKED_CAPTCHA,
      http_status: typeof httpStatus === 'number' ? httpStatus : null,
      title: null,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      image_url: null,
      artwork_url: null,
      rating: null,
      review_count: null,
    };
  }

  if (isTimeout) {
    return {
      session_detail_key: baseKey,
      crawl_job_id: crawlJobId,
      asin,
      confirmed_asin: null,
      captured_at: capturedAt,
      detail_status: DETAIL_STATUS.TIMEOUT,
      error_type: DETAIL_ERROR_TYPE.TIMEOUT,
      http_status: null,
      title: null,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      image_url: null,
      artwork_url: null,
      rating: null,
      review_count: null,
    };
  }

  if (httpStatus === 404 || httpStatus === 400) {
    return {
      session_detail_key: baseKey,
      crawl_job_id: crawlJobId,
      asin,
      confirmed_asin: null,
      captured_at: capturedAt,
      detail_status: DETAIL_STATUS.NOT_FOUND,
      error_type: DETAIL_ERROR_TYPE.HTTP_404,
      http_status: httpStatus,
      title: null,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      image_url: null,
      artwork_url: null,
      rating: null,
      review_count: null,
    };
  }

  if (!detailParsed || (typeof httpStatus === 'number' && (httpStatus < 200 || httpStatus >= 300))) {
    return {
      session_detail_key: baseKey,
      crawl_job_id: crawlJobId,
      asin,
      confirmed_asin: null,
      captured_at: capturedAt,
      detail_status: DETAIL_STATUS.ERROR,
      error_type: DETAIL_ERROR_TYPE.NETWORK_ERROR,
      http_status: typeof httpStatus === 'number' ? httpStatus : null,
      title: null,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      image_url: null,
      artwork_url: null,
      rating: null,
      review_count: null,
    };
  }

  // Soft-404 Dog page check from `crawl_details.py`
  if (detailParsed.isDogPage && !detailParsed.hasSubstantiveData) {
    return {
      session_detail_key: baseKey,
      crawl_job_id: crawlJobId,
      asin,
      confirmed_asin: detailParsed.confirmed_asin || null,
      captured_at: capturedAt,
      detail_status: DETAIL_STATUS.NOT_FOUND,
      error_type: DETAIL_ERROR_TYPE.DOG_PAGE,
      http_status: typeof httpStatus === 'number' ? httpStatus : 200,
      title: null,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      image_url: null,
      artwork_url: null,
      rating: null,
      review_count: null,
    };
  }

  // Strict Confirmed ASIN verification guard
  if (detailParsed.confirmed_asin && detailParsed.confirmed_asin !== asin) {
    return {
      session_detail_key: baseKey,
      crawl_job_id: crawlJobId,
      asin,
      confirmed_asin: detailParsed.confirmed_asin,
      captured_at: capturedAt,
      detail_status: DETAIL_STATUS.ASIN_MISMATCH,
      error_type: DETAIL_ERROR_TYPE.ASIN_MISMATCH,
      http_status: typeof httpStatus === 'number' ? httpStatus : 200,
      title: null,
      date_first_available: null,
      bsr_rank: null,
      bsr_category: null,
      sub_bsrs: [],
      image_url: null,
      artwork_url: null,
      rating: null,
      review_count: null,
    };
  }

  const { rating, review_count } = enforceReviewRatingInvariant(
    detailParsed.rating,
    detailParsed.review_count
  );

  const subBsrs = Array.isArray(detailParsed.sub_bsrs)
    ? detailParsed.sub_bsrs.filter(
        (s) =>
          s &&
          typeof s.category === 'string' &&
          s.category.trim().length > 0 &&
          Number.isInteger(s.rank) &&
          s.rank > 0
      )
    : [];

  const isSubstantive = Boolean(
    detailParsed.date_first_available || detailParsed.bsr_rank || detailParsed.artwork_url
  );

  return {
    session_detail_key: baseKey,
    crawl_job_id: crawlJobId,
    asin,
    confirmed_asin: detailParsed.confirmed_asin || null,
    captured_at: capturedAt,
    detail_status: isSubstantive ? DETAIL_STATUS.OK : DETAIL_STATUS.EMPTY_DETAIL,
    error_type: isSubstantive ? null : DETAIL_ERROR_TYPE.EMPTY_DETAIL,
    http_status: typeof httpStatus === 'number' ? httpStatus : 200,
    title: detailParsed.title || null,
    date_first_available: detailParsed.date_first_available || null,
    bsr_rank: detailParsed.bsr_rank ?? null,
    bsr_category: detailParsed.bsr_rank ? detailParsed.bsr_category ?? null : null,
    sub_bsrs: subBsrs,
    image_url: detailParsed.image_url || null,
    artwork_url: detailParsed.artwork_url || null,
    rating,
    review_count,
  };
}

/**
 * Merges a `ProductDetailRecord` into `products` following exact SQL `COALESCE` rules
 * of `apps/crawler/app/crawl_details.py :: update_db`:
 *  - `date_first_available` is write-once (`existing.date_first_available || detail.date_first_available`).
 *  - Never overwrites valid existing fields when a fetch fails or mismatches ASIN.
 */
export function mergeDetailRecordIntoProduct(existing, detailRecord) {
  const base = existing || {
    asin: detailRecord.asin,
    title: detailRecord.title || '',
    image_url: detailRecord.image_url || '',
    artwork_url: null,
    product_url: `https://www.amazon.com/dp/${detailRecord.asin}`,
    is_sponsored: false,
    date_first_available: null,
    bsr_rank: null,
    bsr_category: null,
    sub_bsrs: [],
    rating: null,
    review_count: null,
    bought_past_month: null,
    crawl_status: 'active',
    seen_count: 1,
    first_seen_at: detailRecord.captured_at,
    last_seen_at: detailRecord.captured_at,
    details_updated_at: null,
    last_crawl_job_id: detailRecord.crawl_job_id,
  };

  if (detailRecord.detail_status === DETAIL_STATUS.NOT_FOUND) {
    return {
      ...base,
      crawl_status: 'not_found',
      details_updated_at: detailRecord.captured_at,
      last_seen_at: detailRecord.captured_at,
    };
  }

  // On blocked, timeout, network error, or ASIN mismatch, preserve existing product untouched!
  if (
    detailRecord.detail_status !== DETAIL_STATUS.OK &&
    detailRecord.detail_status !== DETAIL_STATUS.EMPTY_DETAIL
  ) {
    return base;
  }

  const nextReviewCount = detailRecord.review_count ?? base.review_count ?? null;
  const rawRating = detailRecord.rating ?? base.rating ?? null;
  const { rating, review_count } = enforceReviewRatingInvariant(rawRating, nextReviewCount);

  const hasNewBsr = detailRecord.bsr_rank !== null && detailRecord.bsr_rank !== undefined;
  const hasNewSubs = Array.isArray(detailRecord.sub_bsrs) && detailRecord.sub_bsrs.length > 0;

  return {
    ...base,
    title: detailRecord.title || base.title,
    image_url: detailRecord.image_url || base.image_url,
    artwork_url: detailRecord.artwork_url || base.artwork_url || null,
    // Write-once Date First Available (`COALESCE(products.date_first_available, EXCLUDED.date_first_available)`)
    date_first_available: base.date_first_available || detailRecord.date_first_available || null,
    bsr_rank: hasNewBsr ? detailRecord.bsr_rank : base.bsr_rank,
    bsr_category: hasNewBsr ? detailRecord.bsr_category : base.bsr_category,
    sub_bsrs: hasNewSubs ? detailRecord.sub_bsrs : base.sub_bsrs || [],
    rating,
    review_count,
    crawl_status: 'active',
    details_updated_at:
      hasNewBsr || base.bsr_rank === null ? detailRecord.captured_at : base.details_updated_at,
    last_seen_at: detailRecord.captured_at,
    last_crawl_job_id: detailRecord.crawl_job_id,
  };
}
