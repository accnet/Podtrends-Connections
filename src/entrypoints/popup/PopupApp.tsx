import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Moon,
  Pause,
  Play,
  RotateCcw,
  Square,
  Sun,
} from 'lucide-react';
import { getBrowserAdapter } from '../../adapters/browser-adapter';
import type { OverviewSnapshot } from '../../messaging/protocol';
import { ProgressBar, StatusBadge } from '../../ui/components';
import { applyThemePreference, sendCollectorCommand } from '../../ui/rpc-client';

export function PopupApp() {
  const [snapshot, setSnapshot] = useState<OverviewSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await sendCollectorCommand<OverviewSnapshot>({
        type: 'GET_OVERVIEW_SNAPSHOT',
      });
      setSnapshot(data);
      applyThemePreference(data.settings.theme);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), 2000);
    return () => clearInterval(id);
  }, [refresh]);

  const handleAction = async (
    action: 'start' | 'pause' | 'resume' | 'resume_safety' | 'stop'
  ) => {
    setBusy(true);
    setActionError(null);
    try {
      if (action === 'start') {
        await sendCollectorCommand({ type: 'START_SCAN' });
      } else if (action === 'pause') {
        await sendCollectorCommand({ type: 'PAUSE_SCAN' });
      } else if (action === 'resume') {
        await sendCollectorCommand({ type: 'RESUME_SCAN', acknowledgeSafety: false });
      } else if (action === 'resume_safety') {
        await sendCollectorCommand({ type: 'RESUME_SCAN', acknowledgeSafety: true });
      } else if (action === 'stop') {
        await sendCollectorCommand({ type: 'STOP_SCAN' });
      }
      await refresh();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleTheme = async () => {
    if (!snapshot) return;
    const nextTheme = snapshot.settings.theme === 'dark' ? 'light' : 'dark';
    await sendCollectorCommand({
      type: 'SAVE_SETTINGS',
      settings: { theme: nextTheme },
    });
    await refresh();
  };

  const openDashboard = async () => {
    const adapter = getBrowserAdapter();
    if (adapter.kind !== 'mock') {
      await adapter.openExtensionPage('dashboard.html');
    } else {
      window.open('../dashboard/index.html', '_blank');
    }
  };

  if (!snapshot) {
    return (
      <div className="p-4 text-xs text-slate-500 dark:text-slate-400">
        {actionError ? `Error: ${actionError}` : 'Loading collector telemetry...'}
      </div>
    );
  }

  const { runtime, settings, dailyStats, pendingSyncCount } = snapshot;
  const status = runtime.status;
  const displayError = actionError ?? runtime.safety_block_reason ?? runtime.last_error;

  return (
    <div className="w-[380px] bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-3.5 select-none">
      {/* Header */}
      <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-semibold tracking-tight">Etsy Ads Collector</h1>
            <StatusBadge status={status} />
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            {settings.market} Market · {dailyStats.report_date}
            {settings.simulation_fixture_mode ? ' · Dry-Run Mode' : ''}
          </p>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void toggleTheme()}
            title="Toggle Light/Dark theme"
            className="p-1.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          >
            {settings.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </button>
          <button
            type="button"
            onClick={() => void openDashboard()}
            title="Open Full Dashboard"
            className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            Dashboard <ExternalLink size={12} />
          </button>
        </div>
      </div>

      {/* Controls */}
      <div className="grid grid-cols-3 gap-1.5 my-3">
        {(status === 'idle' || status === 'stopped') && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleAction('start')}
            className="col-span-3 inline-flex items-center justify-center gap-1.5 py-1.5 px-3 text-xs font-medium rounded bg-slate-900 text-white hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 disabled:opacity-50"
          >
            <Play size={13} /> Start Collection Round
          </button>
        )}

        {status === 'running' && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('pause')}
              className="col-span-2 inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 text-xs font-medium rounded border border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
            >
              <Pause size={13} /> Pause
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('stop')}
              className="inline-flex items-center justify-center gap-1 py-1.5 px-2.5 text-xs font-medium rounded border border-slate-300 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <Square size={12} /> Stop
            </button>
          </>
        )}

        {status === 'paused' && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('resume')}
              className="col-span-2 inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
            >
              <RotateCcw size={13} /> Resume
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('stop')}
              className="inline-flex items-center justify-center gap-1 py-1.5 px-2.5 text-xs font-medium rounded border border-slate-300 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <Square size={12} /> Stop
            </button>
          </>
        )}

        {status === 'paused_safety' && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('resume_safety')}
              className="col-span-2 inline-flex items-center justify-center gap-1.5 py-1.5 px-2.5 text-xs font-medium rounded bg-rose-600 text-white hover:bg-rose-500"
            >
              <RotateCcw size={13} /> Confirm Access & Resume
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('stop')}
              className="inline-flex items-center justify-center gap-1 py-1.5 px-2.5 text-xs font-medium rounded border border-slate-300 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
            >
              <Square size={12} /> Stop
            </button>
          </>
        )}
      </div>

      {/* Daily Target Progress */}
      <div className="p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md mb-2.5">
        <ProgressBar
          label="Daily Unique Ads Target"
          current={dailyStats.daily_unique_ads}
          target={settings.daily_unique_ads_target}
        />
      </div>

      {/* 4 Compact Metrics */}
      <div className="grid grid-cols-2 gap-2 mb-2.5">
        <div className="p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Unique Ads Today</div>
          <div className="text-base font-semibold tabular-nums mt-0.5">
            {dailyStats.daily_unique_ads.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400">
            Raw: {dailyStats.raw_ads.toLocaleString()}
          </div>
        </div>

        <div className="p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">New Listings</div>
          <div className="text-base font-semibold tabular-nums mt-0.5 text-emerald-700 dark:text-emerald-400">
            {dailyStats.new_listings.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400">
            Existing: {dailyStats.existing_listings.toLocaleString()}
          </div>
        </div>

        <div className="p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Pages Scanned</div>
          <div className="text-base font-semibold tabular-nums mt-0.5">
            {dailyStats.pages_scanned.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400">
            Budget: {settings.daily_page_budget.toLocaleString()}
          </div>
        </div>

        <div className="p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Pending Sync</div>
          <div className="text-base font-semibold tabular-nums mt-0.5">
            {pendingSyncCount.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400">
            {settings.backend_enabled ? 'Sync Active' : 'Local Mode'}
          </div>
        </div>
      </div>

      {/* Operational Status Rows */}
      <div className="p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md text-xs space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-slate-500 dark:text-slate-400">Current Round</span>
          <span className="font-medium tabular-nums">
            {runtime.current_round > 0 ? `Round #${runtime.current_round}` : '—'}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-slate-500 dark:text-slate-400 shrink-0">Current Category</span>
          <span className="font-medium truncate text-right">
            {runtime.current_category_name ?? 'Idle'}
          </span>
        </div>
      </div>

      {/* Last Error / Safety Notice */}
      {displayError && (
        <div className="mt-2.5 p-2.5 rounded-md border border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200 text-[11px] flex items-start gap-2">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <div className="break-words">{displayError}</div>
        </div>
      )}
    </div>
  );
}
