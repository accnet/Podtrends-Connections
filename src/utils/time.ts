/**
 * UTC & Reporting Timezone Utilities
 * Stores all timestamps in ISO-8601 UTC while computing daily/hourly rollups in reportingTimezone (default: Asia/Ho_Chi_Minh).
 */

export function nowUtcIso(): string {
  return new Date().toISOString();
}

export function getReportDateAndHour(
  isoTimestamp: string,
  timeZone = 'Asia/Ho_Chi_Minh'
): { reportDate: string; reportHour: number } {
  const date = new Date(isoTimestamp);
  const effectiveZone = isValidTimeZone(timeZone) ? timeZone : 'Asia/Ho_Chi_Minh';

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: effectiveZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const rawHour = Number.parseInt(get('hour'), 10);
  const reportHour = Number.isNaN(rawHour) ? 0 : rawHour === 24 ? 0 : rawHour;

  return {
    reportDate: `${year}-${month}-${day}`,
    reportHour,
  };
}

export function getTodayReportDate(timeZone = 'Asia/Ho_Chi_Minh'): string {
  return getReportDateAndHour(nowUtcIso(), timeZone).reportDate;
}

export function isWithinOperatingHours(
  startHour: number,
  endHour: number,
  timeZone = 'Asia/Ho_Chi_Minh',
  isoNow = nowUtcIso()
): boolean {
  if (startHour === 0 && endHour === 24) return true;
  const { reportHour } = getReportDateAndHour(isoNow, timeZone);
  if (startHour <= endHour) {
    return reportHour >= startHour && reportHour < endHour;
  }
  // Overnight window, e.g., 22 -> 6
  return reportHour >= startHour || reportHour < endHour;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function generateId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}
