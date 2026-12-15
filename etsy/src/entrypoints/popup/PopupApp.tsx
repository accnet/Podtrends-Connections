import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Moon,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  Square,
  Sun,
} from 'lucide-react';
import { getBrowserAdapter } from '../../adapters/browser-adapter';
import type { OverviewSnapshot } from '../../messaging/protocol';
import { ProgressBar, StatusBadge } from '../../ui/components';
import { applyThemePreference, sendCollectorCommand } from '../../ui/rpc-client';

/**
 * Section 15: Minimal Operational Popup
 * Displays essential session/target progress and ONLY Start, Pause, Resume, Stop, and Open Dashboard.
 * Never exposes Factory Reset directly in the popup.
 */
export function PopupApp() {
  const [snapshot, setSnapshot] = useState<OverviewSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [safetyConfirmedChecked, setSafetyConfirmedChecked] = useState(false);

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
    action: 'start' | 'pause' | 'resume' | 'show_blocked' | 'clear_safety' | 'resume_safety' | 'stop'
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
      } else if (action === 'show_blocked') {
        await sendCollectorCommand({ type: 'SHOW_BLOCKED_PAGE' });
      } else if (action === 'clear_safety') {
        await sendCollectorCommand({ type: 'ACKNOWLEDGE_SAFETY_LOCK', resumeNow: false });
        setSafetyConfirmedChecked(false);
      } else if (action === 'resume_safety') {
        await sendCollectorCommand({ type: 'ACKNOWLEDGE_SAFETY_LOCK', resumeNow: true });
        setSafetyConfirmedChecked(false);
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

  const { runtime, settings, dailyStats, pendingSyncCount, syncBacklog, feasibility } =
    snapshot;
  const isSafetyLocked =
    runtime.safety_lock_active ||
    runtime.status === 'safety_paused' ||
    runtime.status === 'paused_safety';
  const status = isSafetyLocked ? 'safety_paused' : runtime.status;
  const activeMaxPages = runtime.current_target_max_pages || settings.default_max_pages_per_target || 250;

  return (
    <div className="w-[380px] bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-3 select-none space-y-2.5">
      {/* Header */}
      <div className="flex items-center justify-between pb-2.5 border-b border-slate-200 dark:border-slate-800">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-sm font-semibold tracking-tight">Etsy Ads Collector</h1>
            <StatusBadge status={status} />
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            {settings.market} · {dailyStats.report_date} ·{' '}
            {settings.collection_strategy.replace('_', ' ')}
            {settings.simulation_fixture_mode ? ' · Dry-Run' : ''}
          </p>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void toggleTheme()}
            title="Toggle Light/Dark theme"
            className="p-1.5 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          >
            {settings.theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
          </button>
          <button
            type="button"
            onClick={() => void openDashboard()}
            title="Open Full Dashboard"
            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            Open Dashboard <ExternalLink size={11} />
          </button>
        </div>
      </div>

      {/* Active Safety Lock Panel (strictly distinguishes active lock from historical logs!) */}
      {isSafetyLocked ? (
        <div className="p-2.5 rounded border border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/70 dark:text-rose-100 text-xs space-y-2">
          <div className="flex items-start gap-2">
            <ShieldAlert size={15} className="shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
            <div>
              <div className="font-semibold">
                Active Safety Lock ({runtime.safety_lock_code ?? 'RESTRICTED'})
              </div>
              <div className="text-[11px] mt-0.5 opacity-90">
                {runtime.safety_block_reason ??
                  'Collection halted due to CAPTCHA or access restriction. Scheduled runs are locked.'}
              </div>
            </div>
          </div>

          <label className="flex items-center gap-1.5 text-[11px] cursor-pointer pt-1 border-t border-rose-200 dark:border-rose-800/70">
            <input
              type="checkbox"
              checked={safetyConfirmedChecked}
              onChange={(e) => setSafetyConfirmedChecked(e.target.checked)}
            />
            <span>Etsy works again in the browser, and I allow the scan to go on</span>
          </label>

          <button
            type="button"
            disabled={busy}
            onClick={() => void handleAction('show_blocked')}
            className="w-full py-1 px-2 text-[11px] font-medium rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 disabled:opacity-40"
          >
            Open the page on Etsy
          </button>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={busy || !safetyConfirmedChecked}
              onClick={() => void handleAction('clear_safety')}
              className="py-1 px-2 text-[11px] font-medium rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 disabled:opacity-40"
            >
              Unlock to Idle
            </button>
            <button
              type="button"
              disabled={busy || !safetyConfirmedChecked}
              onClick={() => void handleAction('resume_safety')}
              className="py-1 px-2 text-[11px] font-medium rounded bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-40"
            >
              {runtime.active_run_id ? `Continue at page ${runtime.current_page}` : 'Unlock & Start'}
            </button>
          </div>
        </div>
      ) : (
        /* Primary Controls: Start, Pause, Resume, Stop */
        <div className="grid grid-cols-3 gap-1.5">
          {(status === 'idle' || status === 'stopped') && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAction('start')}
              className="col-span-3 inline-flex items-center justify-center gap-1.5 py-1.5 px-3 text-xs font-medium rounded bg-slate-900 text-white hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 disabled:opacity-50"
            >
              <Play size={13} /> Start Deep Scan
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
        </div>
      )}

      {/* Active Target Progress + Daily Target Progress */}
      <div className="p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded space-y-2">
        {runtime.current_category_name && (
          <ProgressBar
            label={`${runtime.current_category_name} (Page ${runtime.current_page} / ${activeMaxPages})`}
            current={runtime.current_page}
            target={activeMaxPages}
          />
        )}
        <ProgressBar
          label="Daily Unique Ads Target"
          current={dailyStats.daily_unique_ads}
          target={settings.daily_unique_ads_target}
        />
      </div>

      {/* 4 Compact Metrics */}
      <div className="grid grid-cols-2 gap-1.5">
        <div className="p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Unique Ads Today</div>
          <div className="text-base font-semibold tabular-nums">
            {dailyStats.daily_unique_ads.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400">
            Raw: {dailyStats.raw_observations.toLocaleString()} · Img:{' '}
            {Math.round(dailyStats.image_coverage * 100)}%
          </div>
        </div>

        <div className="p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Pages Completed</div>
          <div className="text-base font-semibold tabular-nums">
            {dailyStats.valid_pages.toLocaleString()}
          </div>
          <div className="text-[10px] text-slate-400">
            Budget: {settings.daily_page_budget.toLocaleString()} ·{' '}
            {dailyStats.ads_per_valid_page.toFixed(1)} ads/pg
          </div>
        </div>

        <div className="p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Active Target</div>
          <div className="text-xs font-semibold truncate">
            {runtime.current_category_name ?? 'Idle'}
          </div>
          <div className="text-[10px] text-slate-400 tabular-nums">
            {runtime.current_round > 0
              ? `Session #${runtime.current_round} · p.${runtime.current_page}/${activeMaxPages}`
              : 'Ready'}
          </div>
        </div>

        <div className="p-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Storage / Sync</div>
          <div className="text-sm font-semibold tabular-nums">
            {settings.backend_enabled
              ? `${pendingSyncCount.toLocaleString()} backlog`
              : 'Local Only'}
          </div>
          <div className="text-[10px] text-slate-400">
            {settings.backend_enabled
              ? `${syncBacklog.synced.toLocaleString()} synced`
              : `${syncBacklog.local_only.toLocaleString()} stored locally`}
          </div>
        </div>
      </div>

      {/* Important Active Warning */}
      {actionError && (
        <div className="p-2 rounded border border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200 text-[11px] flex items-start gap-1.5">
          <AlertTriangle size={13} className="shrink-0 mt-0.5" />
          <div className="break-words">{actionError}</div>
        </div>
      )}

      {!isSafetyLocked && status === 'paused' && runtime.last_error && (
        <div role="alert" className="p-2 rounded border border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200 text-[11px] break-words">
          {runtime.last_error}
        </div>
      )}

      {!isSafetyLocked && !actionError && feasibility.warning_message && (
        <div className="p-2 rounded border border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200 text-[10px]">
          Projected yield: ~{feasibility.projected_daily_unique_ads.toLocaleString()} unique/day (
          {feasibility.actual_unique_ads_per_valid_page}/pg · {feasibility.remaining_budget_pages}{' '}
          pg left).
        </div>
      )}
    </div>
  );
}
