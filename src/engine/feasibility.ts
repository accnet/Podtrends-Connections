import type {
  CollectorSettings,
  DailyStatsSummary,
  FeasibilityAssessment,
  ScanTarget,
} from '../types/schemas';
import { computeEffectiveMaxPages } from './adaptive-discovery';

/**
 * Section 12: Evaluates Daily Target & Page Budget Feasibility using measured yield.
 * Never automatically mutates page budget or request pacing.
 */
export function evaluateCollectionFeasibility(
  settings: CollectorSettings,
  dailyStats: DailyStatsSummary,
  targets: ScanTarget[]
): FeasibilityAssessment {
  const enabledTargets = targets.filter((t) => t.enabled);
  const pagesPerSingleRound = enabledTargets.reduce(
    (sum, t) => sum + computeEffectiveMaxPages(t, settings),
    0
  );
  const effectiveRoundCapacityPages = Math.min(
    settings.daily_page_budget,
    pagesPerSingleRound * Math.max(1, settings.rounds_per_day)
  );

  // Measure unique yield per valid page (today's valid pages first, fallback to historical targets valid pages)
  let sampleValidPages = dailyStats.valid_pages;
  let measuredYield =
    dailyStats.valid_pages > 0
      ? dailyStats.daily_unique_ads / dailyStats.valid_pages
      : 0;

  if (sampleValidPages < 3) {
    const histPages = targets.reduce((s, t) => s + (t.valid_pages ?? t.pages_scanned), 0);
    const histUniques = targets.reduce((s, t) => s + t.unique_ads_collected, 0);
    if (histPages >= 3) {
      sampleValidPages = histPages;
      measuredYield = histUniques / histPages;
    }
  }

  let confidence: FeasibilityAssessment['confidence'];
  if (sampleValidPages < 5) {
    confidence = 'insufficient_data';
  } else if (sampleValidPages < 20) {
    confidence = 'low';
  } else if (sampleValidPages < 60) {
    confidence = 'medium';
  } else {
    confidence = 'high';
  }

  // Fallback conservative benchmark yield (8.0 unique/page) ONLY when 0 empirical data exists
  const yieldForProjection = sampleValidPages >= 1 ? measuredYield : 8.0;

  const remainingBudgetPages = Math.max(
    0,
    effectiveRoundCapacityPages - dailyStats.valid_pages
  );
  const projectedDailyUniqueAds = Math.round(
    dailyStats.daily_unique_ads + remainingBudgetPages * yieldForProjection
  );

  const isTargetFeasible =
    projectedDailyUniqueAds >= Math.round(settings.daily_unique_ads_target * 0.9) ||
    dailyStats.daily_unique_ads >= settings.daily_unique_ads_target;

  let warningMessage: string | null = null;

  if (enabledTargets.length === 0) {
    warningMessage = 'No scan targets are enabled. Enable at least one target to collect ads.';
  } else if (effectiveRoundCapacityPages < settings.daily_page_budget && !isTargetFeasible) {
    warningMessage =
      `Configured rounds × effective target pages (${effectiveRoundCapacityPages} pages/day) is below Daily Page Budget ` +
      `(${settings.daily_page_budget}) and projects ~${projectedDailyUniqueAds.toLocaleString()} unique ads vs ` +
      `${settings.daily_unique_ads_target.toLocaleString()} target.`;
  } else if (!isTargetFeasible && sampleValidPages >= 3) {
    warningMessage =
      `At measured yield (${measuredYield.toFixed(2)} unique ads/page across ${sampleValidPages} valid pages), ` +
      `a ${settings.daily_page_budget}-page budget projects ~${projectedDailyUniqueAds.toLocaleString()} unique ads/day — ` +
      `below the ${settings.daily_unique_ads_target.toLocaleString()} target.`;
  } else if (!isTargetFeasible) {
    warningMessage =
      `Preliminary estimate: a ${settings.daily_page_budget}-page budget projects ~${projectedDailyUniqueAds.toLocaleString()} unique ads/day ` +
      `(below the ${settings.daily_unique_ads_target.toLocaleString()} target). Scan >= 5 pages for measured confidence.`;
  }

  return {
    daily_target: settings.daily_unique_ads_target,
    daily_page_budget: settings.daily_page_budget,
    effective_round_capacity_pages: effectiveRoundCapacityPages,
    measured_unique_yield_per_page: Number(yieldForProjection.toFixed(2)),
    sample_valid_pages: sampleValidPages,
    confidence,
    projected_daily_unique_ads: projectedDailyUniqueAds,
    already_collected_unique_ads: dailyStats.daily_unique_ads,
    remaining_budget_pages: remainingBudgetPages,
    is_target_feasible: isTargetFeasible,
    warning_message: warningMessage,
  };
}
