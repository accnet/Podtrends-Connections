import React from 'react';
import type { ScanRun } from '../types/schemas';

export function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  let classes =
    'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';

  if (
    normalized === 'running' ||
    normalized === 'completed' ||
    normalized === 'synced' ||
    normalized === 'healthy' ||
    normalized === 'enabled' ||
    normalized === 'success_with_ads'
  ) {
    classes =
      'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800';
  } else if (
    normalized === 'paused' ||
    normalized === 'partially_completed' ||
    normalized === 'stopping' ||
    normalized === 'pending' ||
    normalized === 'ready_to_sync' ||
    normalized === 'queued' ||
    normalized === 'uploading' ||
    normalized === 'retry_scheduled' ||
    normalized === 'degraded' ||
    normalized === 'warn' ||
    normalized === 'partial' ||
    normalized === 'success_zero_ads'
  ) {
    classes =
      'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800';
  } else if (
    normalized === 'safety_paused' ||
    normalized === 'paused_safety' ||
    normalized === 'failed' ||
    normalized === 'failing' ||
    normalized === 'restricted' ||
    normalized === 'error' ||
    normalized === 'safety' ||
    normalized === 'captcha_detected' ||
    normalized === 'access_restricted'
  ) {
    classes =
      'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:bg-rose-300 dark:border-rose-800';
  } else if (normalized === 'local_only') {
    classes =
      'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800';
  }

  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 text-[10px] font-medium border rounded ${classes}`}
    >
      {status.replace(/_/g, ' ').toUpperCase()}
    </span>
  );
}

/**
 * Compact operational KPI card (reduced vertical height per V1.1 P2 spec).
 */
export function KpiCard({
  label,
  value,
  subtext,
  tone = 'default',
}: {
  label: string;
  value: string | number;
  subtext?: string;
  tone?: 'default' | 'emerald' | 'amber' | 'rose';
}) {
  const valueTone =
    tone === 'emerald'
      ? 'text-emerald-700 dark:text-emerald-400'
      : tone === 'amber'
        ? 'text-amber-700 dark:text-amber-400'
        : tone === 'rose'
          ? 'text-rose-700 dark:text-rose-400'
          : 'text-slate-900 dark:text-slate-50';

  return (
    <div className="py-2.5 px-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
      <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
        {label}
      </div>
      <div className={`mt-0.5 text-lg font-semibold leading-tight tracking-tight tabular-nums ${valueTone}`}>
        {value}
      </div>
      {subtext && (
        <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400 truncate">
          {subtext}
        </div>
      )}
    </div>
  );
}

export function ProgressBar({
  current,
  target,
  label,
}: {
  current: number;
  target: number;
  label: string;
}) {
  const pct = target > 0 ? Math.min(100, Math.round((current / target) * 100)) : 0;
  return (
    <div>
      <div className="flex items-center justify-between text-xs mb-1">
        <span className="font-medium text-slate-600 dark:text-slate-300">{label}</span>
        <span className="tabular-nums text-slate-500 dark:text-slate-400">
          {current.toLocaleString()} / {target.toLocaleString()} ({pct}%)
        </span>
      </div>
      <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded overflow-hidden border border-slate-200/70 dark:border-slate-700/70">
        <div
          className="h-full bg-slate-900 dark:bg-emerald-500 transition-all duration-300"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Compact Hourly Collection Chart — automatically shrinks vertical footprint when < 2 active hours exist.
 */
export function HourlyBarChart({
  rawHourly,
  uniqueHourly,
}: {
  rawHourly: number[];
  uniqueHourly: number[];
}) {
  const maxVal = Math.max(1, ...rawHourly, ...uniqueHourly);
  const activeHours = rawHourly.filter((v) => v > 0).length;
  const chartHeightClass = activeHours <= 1 ? 'h-20' : 'h-28';
  const barAreaHeightClass = activeHours <= 1 ? 'h-16' : 'h-24';

  return (
    <div className="p-3.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
      <div className="flex items-center justify-between mb-2">
        <div>
          <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Hourly Ad Collection (Reporting Timezone)
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {activeHours === 0
              ? 'No observations recorded today yet'
              : `${activeHours} active hour(s) today`}
          </p>
        </div>
        <div className="flex items-center gap-3 text-[11px] text-slate-600 dark:text-slate-400">
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-sm bg-slate-300 dark:bg-slate-700 inline-block" />
            Raw
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-sm bg-slate-900 dark:bg-emerald-500 inline-block" />
            Daily Additions
          </span>
        </div>
      </div>

      <div
        className={`grid gap-1 items-end ${chartHeightClass} pt-2 border-b border-slate-200 dark:border-slate-800`}
        style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}
      >
        {Array.from({ length: 24 }).map((_, hour) => {
          const raw = rawHourly[hour] ?? 0;
          const uniq = uniqueHourly[hour] ?? 0;
          const rawPct = Math.round((raw / maxVal) * 100);
          const uniqPct = Math.round((uniq / maxVal) * 100);

          return (
            <div
              key={hour}
              className="flex flex-col items-center h-full justify-end"
              title={`${String(hour).padStart(2, '0')}:00 — Raw: ${raw}, New Daily Uniques: ${uniq}`}
            >
              <div className={`w-full flex items-end justify-center gap-0.5 ${barAreaHeightClass}`}>
                <div
                  className="w-1/2 bg-slate-300 dark:bg-slate-700 rounded-t-sm"
                  style={{ height: `${raw > 0 ? Math.max(8, rawPct) : 0}%` }}
                />
                <div
                  className="w-1/2 bg-slate-900 dark:bg-emerald-500 rounded-t-sm"
                  style={{ height: `${uniq > 0 ? Math.max(8, uniqPct) : 0}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div
        className="grid mt-1 text-[10px] tabular-nums text-slate-400"
        style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}
      >
        {Array.from({ length: 24 }).map((_, hour) => (
          <div key={hour} className="text-center">
            {hour % 3 === 0 ? `${String(hour).padStart(2, '0')}h` : ''}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Compact Round Performance Comparison Chart (Section 17 Overview requirement).
 */
export function RoundPerformanceChart({ runs }: { runs: ScanRun[] }) {
  const recent = [...runs].slice(0, 6).reverse();
  const maxAds = Math.max(
    1,
    ...recent.map((r) => Math.max(r.raw_ads_found, r.round_unique_ads ?? r.unique_ads_found))
  );

  return (
    <div className="p-3.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
      <div className="flex items-center justify-between mb-2">
        <div>
          <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Round Performance (Round Unique vs Daily New Additions)
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Recent collection rounds comparison
          </p>
        </div>
      </div>

      {recent.length === 0 ? (
        <div className="py-6 text-center text-xs text-slate-400">
          No completed or active rounds yet.
        </div>
      ) : (
        <div className="space-y-2">
          {recent.map((r) => {
            const roundUniq = r.round_unique_ads ?? r.unique_ads_found;
            const dailyAdd = r.daily_new_additions ?? r.unique_ads_found;
            const uniqPct = Math.round((roundUniq / maxAds) * 100);
            const addPct = Math.round((dailyAdd / maxAds) * 100);

            return (
              <div key={r.run_id} className="text-[11px]">
                <div className="flex items-center justify-between mb-0.5">
                  <span className="font-medium">
                    Round #{r.round_number}{' '}
                    <span className="text-slate-400 font-normal">
                      ({r.valid_pages ?? r.pages_scanned} valid pg · {r.status})
                    </span>
                  </span>
                  <span className="tabular-nums text-slate-600 dark:text-slate-300">
                    Round Unique: <b>{roundUniq}</b> · Daily New: <b>+{dailyAdd}</b>
                  </span>
                </div>
                <div className="w-full h-2 bg-slate-100 dark:bg-slate-800 rounded overflow-hidden relative">
                  <div
                    className="h-full bg-slate-400 dark:bg-slate-600 absolute left-0 top-0"
                    style={{ width: `${uniqPct}%` }}
                  />
                  <div
                    className="h-full bg-slate-900 dark:bg-emerald-500 absolute left-0 top-0"
                    style={{ width: `${addPct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}m ${sec}s`;
}
