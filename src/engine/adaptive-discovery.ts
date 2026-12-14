import type {
  CollectorSettings,
  ExtractionOutcome,
  ScanTarget,
  TargetHealthStatus,
} from '../types/schemas';
import { nowUtcIso } from '../utils/time';

export interface PagePerformanceSample {
  outcome: ExtractionOutcome;
  rawAds: number;
  newlyAddedToDailyUnique: number;
  newListingsToSystem: number;
  uniqueShopsOnPage: number;
  detectedMaxPages: number | null;
  durationMs: number;
  errorReason: string | null;
}

/**
 * Computes the effective max pages for a target without EVER mutating `configured_max_pages`.
 * - Fixed Tracking targets ALWAYS use `configured_max_pages`.
 * - Discovery targets respect `Math.min(configured_max_pages, settings.max_pages_cap)` when adaptive mode is enabled.
 */
export function computeEffectiveMaxPages(
  target: ScanTarget,
  settings: Pick<CollectorSettings, 'adaptive_discovery_enabled' | 'max_pages_cap'>
): number {
  const configured = target.configured_max_pages ?? target.max_pages;

  if (target.scan_mode === 'tracking' || !settings.adaptive_discovery_enabled) {
    return configured;
  }

  const hardCeiling = Math.min(configured, settings.max_pages_cap);
  if (target.adaptive_allocated_pages !== null && target.adaptive_allocated_pages >= 1) {
    return Math.min(hardCeiling, target.adaptive_allocated_pages);
  }
  return hardCeiling;
}

/**
 * Section 10: Decoupled Target Health & Bayesian-Shrinkage Discovery Score (V1.1).
 *
 * Key properties:
 * 1. `Target Health` tracks technical validity (`valid_pages / attempted_pages`, consecutive failures, access restrictions).
 * 2. `Discovery Score` evaluates market discovery yield ONLY from valid observation pages (`SUCCESS_WITH_ADS` / `SUCCESS_ZERO_ADS`),
 *    never treating extraction errors or CAPTCHAs as "low market demand".
 * 3. Uses Bayesian shrinkage toward prior `50` with sample size `K = adaptive_min_sample_pages` (default 5)
 *    so 1-2 pages never saturate scores to `100` or `40`.
 * 4. Fixed `tracking` targets NEVER have their priority, configured pages, or cooldown modified.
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

  // Rolling latency & error rate
  const avgDuration =
    attemptedPages <= 1
      ? sample.durationMs
      : Math.round(target.avg_scan_duration_ms * 0.8 + sample.durationMs * 0.2);
  const errorRate = Number(((attemptedPages - validPages) / attemptedPages).toFixed(4));

  // If NOT a valid observation page, do NOT pollute discovery metrics or discovery_score!
  if (!isValidPage) {
    return {
      ...target,
      last_scanned_at: now,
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

  // 2. Discovery Yield Metrics (computed strictly across valid observation pages!)
  const rawAdsTotal = target.raw_ads_collected + sample.rawAds;
  const uniqueAdsTotal = target.unique_ads_collected + sample.newlyAddedToDailyUnique;
  const newListingsTotal = target.new_listings_collected + sample.newListingsToSystem;
  const observedShopsCount = Math.max(
    target.observed_shops_count ?? 0,
    (target.observed_shops_count ?? 0) + Math.min(sample.uniqueShopsOnPage, sample.newListingsToSystem)
  );

  const duplicateRate =
    rawAdsTotal > 0 ? Math.max(0, Math.min(1, (rawAdsTotal - uniqueAdsTotal) / rawAdsTotal)) : 0;
  const discoveryRate =
    rawAdsTotal > 0 ? Math.max(0, Math.min(1, newListingsTotal / rawAdsTotal)) : 0;
  const uniqueAdsPerPage = validPages > 0 ? uniqueAdsTotal / validPages : 0;
  const newListingsPerPage = validPages > 0 ? newListingsTotal / validPages : 0;

  // Bayesian shrinkage discovery score (prior = 50, sample weight = validPages / (validPages + K))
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

  const updatedBase: ScanTarget = {
    ...target,
    last_scanned_at: now,
    next_scheduled_at: new Date(
      Date.now() + target.scan_frequency_minutes * 60_000
    ).toISOString(),
    detected_available_pages: detectedAvailablePages,
    raw_ads_collected: rawAdsTotal,
    unique_ads_collected: uniqueAdsTotal,
    new_listings_collected: newListingsTotal,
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

  // Fixed Tracking targets NEVER have their priority, page depth, or cooldown altered!
  if (target.scan_mode === 'tracking' || !settings.adaptive_discovery_enabled) {
    return updatedBase;
  }

  // Adaptive allocation for Discovery targets ONLY (strictly bounded by configured_max_pages & max_pages_cap)
  const configured = target.configured_max_pages ?? target.max_pages;
  const hardCeiling = Math.min(configured, settings.max_pages_cap);
  const currentAlloc = target.adaptive_allocated_pages ?? hardCeiling;

  const isLowYieldSample = sample.newlyAddedToDailyUnique <= settings.low_yield_threshold;
  const consecutiveLowYield = isLowYieldSample ? target.consecutive_low_yield + 1 : 0;

  let nextAlloc = currentAlloc;
  let priority = target.priority;
  let cooldownUntil = target.cooldown_until;

  // Only adjust allocation once minimum sample size is reached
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
