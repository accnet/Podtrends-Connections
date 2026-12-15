/** Scan windows that repeat every year, as `MM-DD`, both ends included. `08-01`..`12-15`, or `11-15`..`01-10` over New Year. */
import type { ScanTarget } from '../types/schemas';

type Season = Pick<ScanTarget, 'season_start' | 'season_end'>;

/** A target without a window is always in season. `reportDate` is `YYYY-MM-DD` in the reporting timezone. */
export function isInSeason(target: Season, reportDate: string): boolean {
  const { season_start: start, season_end: end } = target;
  if (!start || !end) return true;
  const day = reportDate.slice(5);
  return start <= end ? day >= start && day <= end : day >= start || day <= end;
}

/** What a round scans when nobody picked targets by hand. */
export function isScannable(target: Season & Pick<ScanTarget, 'enabled'>, reportDate: string): boolean {
  return target.enabled && isInSeason(target, reportDate);
}
