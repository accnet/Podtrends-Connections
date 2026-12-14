import React from 'react';

export function StatusBadge({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  let classes =
    'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';

  if (normalized === 'running' || normalized === 'completed' || normalized === 'synced') {
    classes =
      'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800';
  } else if (normalized === 'paused' || normalized === 'pending' || normalized === 'in_flight') {
    classes =
      'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800';
  } else if (
    normalized === 'paused_safety' ||
    normalized === 'failed' ||
    normalized === 'error' ||
    normalized === 'safety'
  ) {
    classes =
      'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800';
  }

  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 text-[11px] font-medium border rounded ${classes}`}
    >
      {status.replace(/_/g, ' ').toUpperCase()}
    </span>
  );
}

export function KpiCard({
  label,
  value,
  subtext,
}: {
  label: string;
  value: string | number;
  subtext?: string;
}) {
  return (
    <div className="p-3.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
      <div className="text-xs font-medium text-slate-500 dark:text-slate-400">{label}</div>
      <div className="mt-1 text-xl font-semibold tracking-tight tabular-nums text-slate-900 dark:text-slate-50">
        {value}
      </div>
      {subtext && (
        <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">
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
      <div className="w-full h-2 bg-slate-100 dark:bg-slate-800 rounded overflow-hidden border border-slate-200/70 dark:border-slate-700/70">
        <div
          className="h-full bg-slate-900 dark:bg-emerald-500 transition-all duration-300"
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export function HourlyBarChart({
  rawHourly,
  uniqueHourly,
}: {
  rawHourly: number[];
  uniqueHourly: number[];
}) {
  const maxVal = Math.max(1, ...rawHourly, ...uniqueHourly);

  return (
    <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Hourly Ad Collection (Reporting Timezone)
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            24-hour distribution of raw ad observations vs unique listings
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-slate-600 dark:text-slate-400">
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-slate-300 dark:bg-slate-700 inline-block" />
            Raw Ads
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-slate-900 dark:bg-emerald-500 inline-block" />
            Unique Ads
          </span>
        </div>
      </div>

      <div className="grid grid-cols-24 gap-1 items-end h-36 pt-4 border-b border-slate-200 dark:border-slate-800" style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}>
        {Array.from({ length: 24 }).map((_, hour) => {
          const raw = rawHourly[hour] ?? 0;
          const uniq = uniqueHourly[hour] ?? 0;
          const rawPct = Math.round((raw / maxVal) * 100);
          const uniqPct = Math.round((uniq / maxVal) * 100);

          return (
            <div
              key={hour}
              className="flex flex-col items-center h-full justify-end group relative"
              title={`${String(hour).padStart(2, '0')}:00 — Raw: ${raw}, Unique: ${uniq}`}
            >
              <div className="w-full flex items-end justify-center gap-0.5 h-28">
                <div
                  className="w-1/2 bg-slate-300 dark:bg-slate-700 rounded-t-sm transition-all"
                  style={{ height: `${raw > 0 ? Math.max(6, rawPct) : 0}%` }}
                />
                <div
                  className="w-1/2 bg-slate-900 dark:bg-emerald-500 rounded-t-sm transition-all"
                  style={{ height: `${uniq > 0 ? Math.max(6, uniqPct) : 0}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div className="grid mt-1.5 text-[10px] tabular-nums text-slate-400" style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}>
        {Array.from({ length: 24 }).map((_, hour) => (
          <div key={hour} className="text-center">
            {hour % 3 === 0 ? `${String(hour).padStart(2, '0')}h` : ''}
          </div>
        ))}
      </div>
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
