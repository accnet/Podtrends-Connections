import type {
  CollectorSettings,
  ExtractionOutcome,
  ScanTarget,
  TargetHealthStatus,
  TargetRunStatus,
} from '../types/schemas';
import { nowUtcIso } from '../utils/time';

export interface PagePerformanceSample {
  outcome: ExtractionOutcome;
  pageNumber?: number;
  rawAds: number;
  newlyAddedToDailyUnique: number;
  newListingsToSystem: number;
  listingsWithImageOnPage?: number;
  newUniqueWithImage?: number;
  uniqueShopsOnPage: number;
  detectedMaxPages: number | null;
  durationMs: number;
  errorReason: string | null;
  targetStatus?: TargetRunStatus;
  stopReason?: string | null;
}

/**
 * Computes the effective max pages for a target without EVER mutating `configured_max_pages`.
 *
 * CRITICAL DEEP SCAN RULE (Section 4 & 5):
 * - In `deep_scan` mode (either global `collection_strategy === 'deep_scan'` or `target.scan_mode === 'deep_scan'`)
 *   and in `tracking` mode, Adaptive Discovery NEVER reduces a 250-page target to 25 pages!
 * - Only optional `discovery` targets when `adaptive_discovery_enabled === true` and
 *   `collection_strategy !== 'deep_scan'` (or when target is explicitly `discovery` in non-deep-scan mode)
 *   apply `settings.max_pages_cap`.
 */
export function computeEffectiveMaxPages(
  target: ScanTarget,
  settings: Pick<
    CollectorSettings,
    'adaptive_discovery_enabled' | 'max_pages_cap'
  > & { collection_strategy?: CollectorSettings['collection_strategy'] }
): number {
  const configured = target.configured_max_pages ?? target.max_pages;

  if (
    target.scan_mode === 'deep_scan' ||
    target.scan_mode === 'tracking' ||
    !settings.adaptive_discovery_enabled
  ) {
    return configured;
  }

  // `target.scan_mode === 'discovery'` with `adaptive_discovery_enabled === true`
  const hardCeiling = Math.min(configured, settings.max_pages_cap);
  if (target.adaptive_allocated_pages !== null && target.adaptive_allocated_pages >= 1) {
    return Math.min(hardCeiling, target.adaptive_allocated_pages);
  }
  return hardCeiling;
}

/**
 * Updates target health, image coverage, per-page checkpoint progress, and (for optional `discovery` targets only)
 * Bayesian-shrinkage discovery score.
 */
export function applyAdaptiveTargetUpdate(
  target: ScanTarget,
  sample: PagePerformanceSample,
  settings: Pick<
    CollectorSettings,
    | 'adaptive_discovery_enabled'
    | 'adaptive_min_sample_pages'
    | 'low_yield_threshold'
    | 'max_pages_cap'
  >
): ScanTarget {
  const now = nowUtcIso();
  const isValidPage =
    sample.outcome === 'SUCCESS_WITH_ADS' || sample.outcome === 'SUCCESS_ZERO_ADS';
  const isRestricted =
    sample.outcome === 'CAPTCHA_DETECTED' || sample.outcome === 'ACCESS_RESTRICTED';
  const isTechnicalError = !isValidPage && !isRestricted;

  const attemptedPages = (target.attempted_pages ?? target.pages_scanned) + 1;
  const validPages = (target.valid_pages ?? target.pages_scanned) + (isValidPage ? 1 : 0);
  const pagesWithAds =
    (target.pages_with_ads ?? 0) + (sample.outcome === 'SUCCESS_WITH_ADS' ? 1 : 0);
  const zeroAdsPages =
    (target.zero_ads_pages ?? 0) + (sample.outcome === 'SUCCESS_ZERO_ADS' ? 1 : 0);
  const restrictedPages = (target.restricted_pages ?? 0) + (isRestricted ? 1 : 0);
  const errorPages = (target.error_pages ?? 0) + (isTechnicalError ? 1 : 0);

  const consecutiveFailures = isValidPage ? 0 : (target.consecutive_failures ?? 0) + 1;

  // 1. Target Health Evaluation
  const validRatio = attemptedPages > 0 ? validPages / attemptedPages : 1;
  let targetHealth: TargetHealthStatus;
  let targetHealthScore: number;

  if (isRestricted) {
    targetHealth = 'restricted';
    targetHealthScore = Math.max(10, Math.round(validRatio * 70));
  } else if (consecutiveFailures >= 3 || (attemptedPages >= 3 && validRatio < 0.4)) {
    targetHealth = 'failing';
    targetHealthScore = Math.max(5, Math.round(validRatio * 100));
  } else if (consecutiveFailures >= 1 || validRatio < 0.85) {
    targetHealth = 'degraded';
    targetHealthScore = Math.max(30, Math.round(validRatio * 100));
  } else {
    targetHealth = 'healthy';
    targetHealthScore = Math.round(validRatio * 100);
  }

  const avgDuration =
    attemptedPages <= 1
      ? sample.durationMs
      : Math.round(target.avg_scan_duration_ms * 0.8 + sample.durationMs * 0.2);
  const errorRate = Number(((attemptedPages - validPages) / attemptedPages).toFixed(4));

  const pageNum = sample.pageNumber ?? target.current_page;

  if (!isValidPage) {
    return {
      ...target,
      last_scanned_at: now,
      current_page: pageNum,
      last_status:
        sample.targetStatus ??
        (isRestricted ? 'safety_paused' : 'failed'),
      last_stop_reason: sample.stopReason ?? sample.errorReason,
      attempted_pages: attemptedPages,
      valid_pages: validPages,
      pages_scanned: validPages,
      pages_with_ads: pagesWithAds,
      zero_ads_pages: zeroAdsPages,
      restricted_pages: restrictedPages,
      error_pages: errorPages,
      avg_scan_duration_ms: avgDuration,
      error_rate: errorRate,
      target_health: targetHealth,
      target_health_score: targetHealthScore,
      consecutive_failures: consecutiveFailures,
      last_outcome: sample.outcome,
      last_error_reason: sample.errorReason,
    };
  }

  // 2. Valid Page Metrics & Image Coverage
  const rawAdsTotal = target.raw_ads_collected + sample.rawAds;
  const uniqueAdsTotal = target.unique_ads_collected + sample.newlyAddedToDailyUnique;
  const newListingsTotal = target.new_listings_collected + sample.newListingsToSystem;
  const addedWithImage = sample.newUniqueWithImage ?? 0;
  const listingsWithImageCount = Math.min(
    uniqueAdsTotal,
    (target.listings_with_image_count ?? 0) + addedWithImage
  );
  const imageCoverage =
    uniqueAdsTotal > 0 ? Number((listingsWithImageCount / uniqueAdsTotal).toFixed(4)) : 0;

  const observedShopsCount = Math.max(
    target.observed_shops_count ?? 0,
    (target.observed_shops_count ?? 0) +
      Math.min(sample.uniqueShopsOnPage, sample.newListingsToSystem)
  );

  const duplicateRate =
    rawAdsTotal > 0 ? Math.max(0, Math.min(1, (rawAdsTotal - uniqueAdsTotal) / rawAdsTotal)) : 0;
  const discoveryRate =
    rawAdsTotal > 0 ? Math.max(0, Math.min(1, newListingsTotal / rawAdsTotal)) : 0;
  const uniqueAdsPerPage = validPages > 0 ? uniqueAdsTotal / validPages : 0;
  const newListingsPerPage = validPages > 0 ? newListingsTotal / validPages : 0;

  const minSampleK = Math.max(2, settings.adaptive_min_sample_pages ?? 5);
  const normNew = Math.min(1, newListingsPerPage / 12);
  const normUnique = Math.min(1, uniqueAdsPerPage / 14);
  const shopDiversityBonus = sample.rawAds > 0 ? Math.min(1, sample.uniqueShopsOnPage / 10) : 0;

  const empiricalQuality =
    100 *
    (0.45 * normNew +
      0.30 * normUnique +
      0.15 * (1 - duplicateRate) +
      0.10 * shopDiversityBonus);

  const sampleWeight = validPages / (validPages + minSampleK);
  const discoveryScore = Math.round(
    Math.max(5, Math.min(98, (1 - sampleWeight) * 50 + sampleWeight * empiricalQuality))
  );

  const detectedAvailablePages =
    sample.detectedMaxPages !== null
      ? sample.detectedMaxPages
      : target.detected_available_pages;

  const lastSuccessfulPage = pageNum > 0 ? pageNum : target.last_successful_page;
  const nextPage = pageNum > 0 ? pageNum + 1 : target.next_page;

  const updatedBase: ScanTarget = {
    ...target,
    last_scanned_at: now,
    next_scheduled_at: new Date(
      Date.now() + target.scan_frequency_minutes * 60_000
    ).toISOString(),
    detected_available_pages: detectedAvailablePages,
    current_page: pageNum,
    last_successful_page: lastSuccessfulPage,
    next_page: nextPage,
    last_status: sample.targetStatus ?? target.last_status,
    last_stop_reason:
      sample.stopReason !== undefined ? sample.stopReason : target.last_stop_reason,
    raw_ads_collected: rawAdsTotal,
    unique_ads_collected: uniqueAdsTotal,
    new_listings_collected: newListingsTotal,
    listings_with_image_count: listingsWithImageCount,
    image_coverage: imageCoverage,
    attempted_pages: attemptedPages,
    valid_pages: validPages,
    pages_scanned: validPages,
    pages_with_ads: pagesWithAds,
    zero_ads_pages: zeroAdsPages,
    restricted_pages: restrictedPages,
    error_pages: errorPages,
    observed_shops_count: observedShopsCount,
    duplicate_rate: Number(duplicateRate.toFixed(4)),
    discovery_rate: Number(discoveryRate.toFixed(4)),
    unique_ads_per_page: Number(uniqueAdsPerPage.toFixed(2)),
    new_listings_per_page: Number(newListingsPerPage.toFixed(2)),
    avg_scan_duration_ms: avgDuration,
    error_rate: errorRate,
    target_health: targetHealth,
    target_health_score: targetHealthScore,
    discovery_score: discoveryScore,
    adaptive_score: discoveryScore,
    consecutive_failures: 0,
    last_outcome: sample.outcome,
    last_error_reason: null,
  };

  // Deep Scan and Tracking targets NEVER have their priority, page depth, or cooldown altered!
  if (
    target.scan_mode === 'deep_scan' ||
    target.scan_mode === 'tracking' ||
    !settings.adaptive_discovery_enabled
  ) {
    return updatedBase;
  }

  // Optional Discovery mode adaptive allocation
  const configured = target.configured_max_pages ?? target.max_pages;
  const hardCeiling = Math.min(configured, settings.max_pages_cap);
  const currentAlloc = target.adaptive_allocated_pages ?? hardCeiling;

  const isLowYieldSample = sample.newlyAddedToDailyUnique <= settings.low_yield_threshold;
  const consecutiveLowYield = isLowYieldSample ? target.consecutive_low_yield + 1 : 0;

  let nextAlloc = currentAlloc;
  let priority = target.priority;
  let cooldownUntil = target.cooldown_until;

  if (validPages >= minSampleK) {
    priority = discoveryScore;
    if (sample.newListingsToSystem >= 4 && nextAlloc < hardCeiling) {
      nextAlloc = Math.min(hardCeiling, nextAlloc + 1);
      cooldownUntil = null;
    } else if (consecutiveLowYield >= 4) {
      nextAlloc = Math.max(1, nextAlloc - 1);
      priority = Math.max(10, discoveryScore - 10);
      cooldownUntil = new Date(
        Date.now() + target.scan_frequency_minutes * 2 * 60_000
      ).toISOString();
    }
  }

  return {
    ...updatedBase,
    priority,
    adaptive_allocated_pages: nextAlloc,
    consecutive_low_yield: consecutiveLowYield,
    cooldown_until: cooldownUntil,
  };
}
