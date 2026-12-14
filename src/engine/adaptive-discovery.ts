import type { CollectorSettings, ScanTarget } from '../types/schemas';
import { nowUtcIso } from '../utils/time';

export interface PagePerformanceSample {
  rawAds: number;
  newlyAddedToDailyUnique: number;
  newListingsToSystem: number;
  durationMs: number;
  hadError: boolean;
}

/**
 * Section 11: Explainable, Rule-Based Adaptive Discovery Engine (V1).
 *
 * Strictly preserves fixed `tracking` targets (never modifies priority, max_pages, or cooldown).
 * For `discovery` targets, updates rolling performance metrics and computes an explainable score:
 *   Score = clamp(1..100, 40 + 14 * newListingsPerPage + 4 * uniqueAdsPerPage - 25 * duplicateRate - 45 * errorRate)
 */
export function applyAdaptiveTargetUpdate(
  target: ScanTarget,
  sample: PagePerformanceSample,
  settings: Pick<
    CollectorSettings,
    'adaptive_discovery_enabled' | 'low_yield_threshold' | 'max_pages_cap'
  >
): ScanTarget {
  const now = nowUtcIso();
  const prevPages = target.pages_scanned;
  const totalPages = prevPages + (sample.hadError ? 0 : 1);

  const rawAdsTotal = target.raw_ads_collected + sample.rawAds;
  const uniqueAdsTotal = target.unique_ads_collected + sample.newlyAddedToDailyUnique;
  const newListingsTotal = target.new_listings_collected + sample.newListingsToSystem;

  const duplicateRate =
    rawAdsTotal > 0 ? Math.max(0, Math.min(1, (rawAdsTotal - uniqueAdsTotal) / rawAdsTotal)) : 0;
  const discoveryRate =
    rawAdsTotal > 0 ? Math.max(0, Math.min(1, newListingsTotal / rawAdsTotal)) : 0;
  const uniqueAdsPerPage = totalPages > 0 ? uniqueAdsTotal / totalPages : 0;
  const newListingsPerPage = totalPages > 0 ? newListingsTotal / totalPages : 0;

  const avgDuration =
    prevPages === 0
      ? sample.durationMs
      : Math.round(target.avg_scan_duration_ms * 0.8 + sample.durationMs * 0.2);

  const errorSample = sample.hadError ? 1 : 0;
  const errorRate =
    prevPages === 0
      ? errorSample
      : Number((target.error_rate * 0.85 + errorSample * 0.15).toFixed(4));

  const rawScore =
    40 +
    14 * newListingsPerPage +
    4 * uniqueAdsPerPage -
    25 * duplicateRate -
    45 * errorRate;
  const adaptiveScore = Math.round(Math.max(1, Math.min(100, rawScore)));

  const updatedBase: ScanTarget = {
    ...target,
    last_scanned_at: now,
    next_scheduled_at: new Date(
      Date.now() + target.scan_frequency_minutes * 60_000
    ).toISOString(),
    raw_ads_collected: rawAdsTotal,
    unique_ads_collected: uniqueAdsTotal,
    new_listings_collected: newListingsTotal,
    pages_scanned: totalPages,
    duplicate_rate: Number(duplicateRate.toFixed(4)),
    discovery_rate: Number(discoveryRate.toFixed(4)),
    unique_ads_per_page: Number(uniqueAdsPerPage.toFixed(2)),
    new_listings_per_page: Number(newListingsPerPage.toFixed(2)),
    avg_scan_duration_ms: avgDuration,
    error_rate: errorRate,
    adaptive_score: adaptiveScore,
  };

  // CRITICAL RULE (Section 9 & 11): Never alter configuration of fixed Tracking targets!
  if (target.scan_mode === 'tracking' || !settings.adaptive_discovery_enabled) {
    return updatedBase;
  }

  // Adaptive adjustments for Discovery targets only
  const isLowYieldSample =
    !sample.hadError && sample.newlyAddedToDailyUnique <= settings.low_yield_threshold;
  const consecutiveLowYield = isLowYieldSample ? target.consecutive_low_yield + 1 : 0;

  let priority = adaptiveScore;
  let maxPages = target.max_pages;
  let cooldownUntil = target.cooldown_until;

  if (sample.newListingsToSystem >= 4 && maxPages < settings.max_pages_cap) {
    // High discovery yield -> expand page depth gradually
    maxPages = Math.min(settings.max_pages_cap, maxPages + 1);
    cooldownUntil = null;
  } else if (consecutiveLowYield >= 4) {
    // Saturated target -> reduce priority and put on temporary cooldown (2x scan frequency)
    priority = Math.max(10, priority - 15);
    maxPages = Math.max(2, maxPages - 1);
    cooldownUntil = new Date(
      Date.now() + target.scan_frequency_minutes * 2 * 60_000
    ).toISOString();
  }

  return {
    ...updatedBase,
    priority,
    max_pages: maxPages,
    consecutive_low_yield: consecutiveLowYield,
    cooldown_until: cooldownUntil,
  };
}
