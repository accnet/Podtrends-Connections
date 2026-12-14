import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Archive,
  Clock,
  Database,
  Download,
  ExternalLink,
  FileText,
  Layers,
  ListChecks,
  Moon,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Settings,
  Square,
  Sun,
  Trash2,
} from 'lucide-react';
import type {
  ListingsQueryResult,
  LogsListResult,
  OverviewSnapshot,
  SyncStateSnapshot,
  TasksListResult,
} from '../../messaging/protocol';
import type { LogLevel, ScanRun, TaskStatus } from '../../types/schemas';
import {
  HourlyBarChart,
  KpiCard,
  ProgressBar,
  StatusBadge,
  formatShortTime,
} from '../../ui/components';
import { applyThemePreference, sendCollectorCommand } from '../../ui/rpc-client';
import { SettingsPanel } from './SettingsPanel';
import { TargetsPanel } from './TargetsPanel';

type DashboardTab =
  | 'overview'
  | 'targets'
  | 'queue'
  | 'ads'
  | 'history'
  | 'sync_export'
  | 'logs'
  | 'settings';

const NAV_ITEMS: Array<{ id: DashboardTab; label: string; icon: React.ReactNode }> = [
  { id: 'overview', label: 'Overview', icon: <Activity size={15} /> },
  { id: 'targets', label: 'Scan Targets', icon: <Layers size={15} /> },
  { id: 'queue', label: 'Scan Queue', icon: <ListChecks size={15} /> },
  { id: 'ads', label: 'Collected Ads', icon: <Database size={15} /> },
  { id: 'history', label: 'Scan History', icon: <Clock size={15} /> },
  { id: 'sync_export', label: 'Sync & Export', icon: <Archive size={15} /> },
  { id: 'logs', label: 'Logs', icon: <FileText size={15} /> },
  { id: 'settings', label: 'Settings', icon: <Settings size={15} /> },
];

export function DashboardApp() {
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [overview, setOverview] = useState<OverviewSnapshot | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);

  // Tab-specific states
  const [tasks, setTasks] = useState<TasksListResult>([]);
  const [taskStatusFilter, setTaskStatusFilter] = useState<string>('ALL');

  const [listingsRes, setListingsRes] = useState<ListingsQueryResult>({ items: [], total: 0 });
  const [adSearch, setAdSearch] = useState('');
  const [adCategoryFilter, setAdCategoryFilter] = useState('');
  const [adSortFilter, setAdSortFilter] = useState('');
  const [adSyncFilter, setAdSyncFilter] = useState('');
  const [adPage, setAdPage] = useState(0);
  const AD_PAGE_SIZE = 25;

  const [runs, setRuns] = useState<ScanRun[]>([]);
  const [syncState, setSyncState] = useState<SyncStateSnapshot | null>(null);
  const [exportDate, setExportDate] = useState('');
  const [logs, setLogs] = useState<LogsListResult>([]);
  const [logLevelFilter, setLogLevelFilter] = useState<string>('ALL');

  const loadOverview = useCallback(async () => {
    const data = await sendCollectorCommand<OverviewSnapshot>({
      type: 'GET_OVERVIEW_SNAPSHOT',
    });
    setOverview(data);
    if (!exportDate) {
      setExportDate(data.dailyStats.report_date);
    }
    applyThemePreference(data.settings.theme);
  }, [exportDate]);

  const loadActiveTabData = useCallback(async () => {
    try {
      await loadOverview();

      if (activeTab === 'queue') {
        const list = await sendCollectorCommand<TasksListResult>({
          type: 'GET_TASKS',
          status: taskStatusFilter === 'ALL' ? undefined : (taskStatusFilter as TaskStatus),
          limit: 250,
        });
        setTasks(list);
      } else if (activeTab === 'ads') {
        const res = await sendCollectorCommand<ListingsQueryResult>({
          type: 'QUERY_LISTINGS',
          search: adSearch || undefined,
          categoryId: adCategoryFilter || undefined,
          sortMode: adSortFilter || undefined,
          syncStatus: adSyncFilter || undefined,
          offset: adPage * AD_PAGE_SIZE,
          limit: AD_PAGE_SIZE,
        });
        setListingsRes(res);
      } else if (activeTab === 'history') {
        const list = await sendCollectorCommand<ScanRun[]>({
          type: 'GET_RUNS',
          limit: 100,
        });
        setRuns(list);
      } else if (activeTab === 'sync_export') {
        const st = await sendCollectorCommand<SyncStateSnapshot>({
          type: 'GET_SYNC_STATE',
        });
        setSyncState(st);
      } else if (activeTab === 'logs') {
        const list = await sendCollectorCommand<LogsListResult>({
          type: 'GET_LOGS',
          level: logLevelFilter === 'ALL' ? undefined : (logLevelFilter as LogLevel),
          limit: 300,
        });
        setLogs(list);
      }
    } catch (err: unknown) {
      setBannerMsg(err instanceof Error ? err.message : String(err));
    }
  }, [
    activeTab,
    adCategoryFilter,
    adPage,
    adSearch,
    adSortFilter,
    adSyncFilter,
    loadOverview,
    logLevelFilter,
    taskStatusFilter,
  ]);

  useEffect(() => {
    void loadActiveTabData();
    const timer = setInterval(() => void loadActiveTabData(), 3500);
    return () => clearInterval(timer);
  }, [loadActiveTabData]);

  const runEngineControl = async (
    action: 'start' | 'start_tracking' | 'start_discovery' | 'pause' | 'resume' | 'resume_safety' | 'stop'
  ) => {
    setBannerMsg(null);
    try {
      if (action === 'start') {
        await sendCollectorCommand({ type: 'START_SCAN', modeFilter: 'all' });
      } else if (action === 'start_tracking') {
        await sendCollectorCommand({ type: 'START_SCAN', modeFilter: 'tracking' });
      } else if (action === 'start_discovery') {
        await sendCollectorCommand({ type: 'START_SCAN', modeFilter: 'discovery' });
      } else if (action === 'pause') {
        await sendCollectorCommand({ type: 'PAUSE_SCAN' });
      } else if (action === 'resume') {
        await sendCollectorCommand({ type: 'RESUME_SCAN', acknowledgeSafety: false });
      } else if (action === 'resume_safety') {
        await sendCollectorCommand({ type: 'RESUME_SCAN', acknowledgeSafety: true });
      } else if (action === 'stop') {
        await sendCollectorCommand({ type: 'STOP_SCAN' });
      }
      await loadActiveTabData();
    } catch (err: unknown) {
      setBannerMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleTheme = async () => {
    if (!overview) return;
    const nextTheme = overview.settings.theme === 'dark' ? 'light' : 'dark';
    await sendCollectorCommand({
      type: 'SAVE_SETTINGS',
      settings: { theme: nextTheme },
    });
    await loadOverview();
  };

  const handleExport = async (
    format: 'zip' | 'csv' | 'json',
    singleFile?: 'listings' | 'observations' | 'runs' | 'categories' | 'errors'
  ) => {
    try {
      const res = await sendCollectorCommand<{ filename: string }>({
        type: 'TRIGGER_EXPORT',
        reportDate: exportDate || undefined,
        format,
        singleFile,
      });
      setBannerMsg(`Exported ${res.filename}`);
      await loadActiveTabData();
    } catch (err: unknown) {
      setBannerMsg(`Export error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSyncNow = async () => {
    try {
      const res = await sendCollectorCommand<{
        syncedObservations: number;
        batchesProcessed: number;
        failedBatches: number;
      }>({ type: 'TRIGGER_SYNC_NOW' });
      setBannerMsg(
        `Sync finished: ${res.syncedObservations} observations uploaded (${res.batchesProcessed} batches, ${res.failedBatches} failed).`
      );
      await loadActiveTabData();
    } catch (err: unknown) {
      setBannerMsg(`Sync error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (!overview) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        {bannerMsg ? `Error: ${bannerMsg}` : 'Initializing Etsy Ads Collector Dashboard...'}
      </div>
    );
  }

  const { runtime, settings, dailyStats, queueCounts, pendingSyncCount, targets, storage } =
    overview;

  // Estimate scan throughput (pages/hour from recent runs)
  const latestRun = overview.recentRuns[0];
  let throughputText = '—';
  if (latestRun && latestRun.pages_scanned > 0) {
    const endMs = latestRun.ended_at ? new Date(latestRun.ended_at).getTime() : Date.now();
    const elapsedHours = Math.max(0.01, (endMs - new Date(latestRun.started_at).getTime()) / 3_600_000);
    const pagesPerHour = Math.round(latestRun.pages_scanned / elapsedHours);
    throughputText = `~${pagesPerHour.toLocaleString()} pages/hr`;
  }

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Sidebar */}
      <aside className="w-56 shrink-0 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col justify-between">
        <div>
          <div className="p-4 border-b border-slate-200 dark:border-slate-800">
            <div className="text-sm font-semibold tracking-tight">Etsy Ads Collector</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              Merch Research · v1.0.0
            </div>
            <div className="mt-2">
              <StatusBadge status={runtime.status} />
            </div>
          </div>

          <nav className="p-2 space-y-0.5">
            {NAV_ITEMS.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 text-xs font-medium rounded transition-colors ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-slate-800 dark:text-emerald-400'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                  }`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="p-3 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
          <div>Market: {settings.market}</div>
          <div>TZ: {settings.reporting_timezone}</div>
          <div>Master IDs: {storage.counts.master_listings.toLocaleString()}</div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Operational Header */}
        <header className="h-14 px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <h2 className="text-base font-semibold capitalize">
              {NAV_ITEMS.find((n) => n.id === activeTab)?.label}
            </h2>
            {runtime.current_category_name && (
              <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                · Scanning: {runtime.current_category_name}
              </span>
            )}
            {settings.simulation_fixture_mode && (
              <span className="px-2 py-0.5 text-[11px] font-medium rounded border border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300">
                Fixture Dry-Run Active
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {(runtime.status === 'idle' || runtime.status === 'stopped') && (
              <>
                <button
                  type="button"
                  onClick={() => void runEngineControl('start')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600 hover:opacity-90"
                >
                  <Play size={13} /> Start Round
                </button>
                <button
                  type="button"
                  onClick={() => void runEngineControl('start_tracking')}
                  className="px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Tracking Only
                </button>
              </>
            )}

            {runtime.status === 'running' && (
              <>
                <button
                  type="button"
                  onClick={() => void runEngineControl('pause')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
                >
                  <Pause size={13} /> Pause
                </button>
                <button
                  type="button"
                  onClick={() => void runEngineControl('stop')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700"
                >
                  <Square size={12} /> Stop
                </button>
              </>
            )}

            {runtime.status === 'paused' && (
              <>
                <button
                  type="button"
                  onClick={() => void runEngineControl('resume')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
                >
                  <RotateCcw size={13} /> Resume
                </button>
                <button
                  type="button"
                  onClick={() => void runEngineControl('stop')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700"
                >
                  <Square size={12} /> Stop
                </button>
              </>
            )}

            {runtime.status === 'paused_safety' && (
              <button
                type="button"
                onClick={() => void runEngineControl('resume_safety')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-rose-600 text-white"
              >
                <RotateCcw size={13} /> Confirm Access & Resume
              </button>
            )}

            <button
              type="button"
              onClick={() => void loadActiveTabData()}
              className="p-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Refresh data"
            >
              <RefreshCw size={14} />
            </button>

            <button
              type="button"
              onClick={() => void toggleTheme()}
              className="p-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Toggle theme"
            >
              {settings.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
          </div>
        </header>

        {/* Banner Notification / Error */}
        {(bannerMsg || runtime.safety_block_reason) && (
          <div className="mx-6 mt-4 p-3 text-xs rounded-md border border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200 flex items-center justify-between">
            <span>{runtime.safety_block_reason ?? bannerMsg}</span>
            {bannerMsg && (
              <button
                type="button"
                onClick={() => setBannerMsg(null)}
                className="underline ml-4"
              >
                Dismiss
              </button>
            )}
          </div>
        )}

        {/* Active View */}
        <main className="p-6 space-y-5 flex-1 overflow-y-auto">
          {/* 1. OVERVIEW */}
          {activeTab === 'overview' && (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md">
                <ProgressBar
                  label={`Daily Unique Ads Progress (${dailyStats.report_date})`}
                  current={dailyStats.daily_unique_ads}
                  target={settings.daily_unique_ads_target}
                />
                <ProgressBar
                  label="Daily Page Scan Budget"
                  current={dailyStats.pages_scanned}
                  target={settings.daily_page_budget}
                />
              </div>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-3.5">
                <KpiCard
                  label="Daily Unique Ads"
                  value={dailyStats.daily_unique_ads.toLocaleString()}
                  subtext={`Target: ${settings.daily_unique_ads_target.toLocaleString()}`}
                />
                <KpiCard
                  label="Raw Observations"
                  value={dailyStats.raw_ads.toLocaleString()}
                  subtext={`Duplicates today: ${dailyStats.duplicate_ads.toLocaleString()}`}
                />
                <KpiCard
                  label="New Listings (First Seen)"
                  value={dailyStats.new_listings.toLocaleString()}
                  subtext={`Existing: ${dailyStats.existing_listings.toLocaleString()}`}
                />
                <KpiCard
                  label="Duplicate Rate"
                  value={`${(dailyStats.duplicate_rate * 100).toFixed(1)}%`}
                  subtext="Lower = higher discovery yield"
                />
                <KpiCard
                  label="Pages Scanned Today"
                  value={dailyStats.pages_scanned.toLocaleString()}
                  subtext={`Queue pending: ${queueCounts.pending ?? 0}`}
                />
                <KpiCard
                  label="Avg Ads / Page"
                  value={dailyStats.ads_per_page.toFixed(1)}
                  subtext="Observed verified ad density"
                />
                <KpiCard
                  label="Scan Throughput"
                  value={throughputText}
                  subtext={`Round #${runtime.current_round || overview.recentRuns.length}`}
                />
                <KpiCard
                  label="Backend Sync Status"
                  value={
                    settings.backend_enabled
                      ? `${pendingSyncCount.toLocaleString()} pending`
                      : 'Local Only'
                  }
                  subtext={`Last sync: ${formatShortTime(runtime.last_sync_at)}`}
                />
              </div>

              <HourlyBarChart
                rawHourly={dailyStats.hourly_observations}
                uniqueHourly={dailyStats.hourly_unique_ads}
              />

              {/* Category Performance Table */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <h3 className="text-sm font-semibold">Category Performance</h3>
                  <span className="text-xs text-slate-500">
                    {targets.filter((t) => t.enabled).length} enabled categories
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="py-2 px-3 font-medium">Category</th>
                        <th className="py-2 px-3 font-medium">Group</th>
                        <th className="py-2 px-3 font-medium text-right">Pages</th>
                        <th className="py-2 px-3 font-medium text-right">Raw Ads</th>
                        <th className="py-2 px-3 font-medium text-right">Unique Ads</th>
                        <th className="py-2 px-3 font-medium text-right">New Listings</th>
                        <th className="py-2 px-3 font-medium text-right">Unique / Page</th>
                        <th className="py-2 px-3 font-medium text-right">Adaptive Score</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {targets.slice(0, 12).map((t) => (
                        <tr key={t.id}>
                          <td className="py-2 px-3 font-medium">
                            {t.name}{' '}
                            <span className="text-slate-400 font-normal">
                              ({t.parent_category})
                            </span>
                          </td>
                          <td className="py-2 px-3 capitalize">{t.scan_mode}</td>
                          <td className="py-2 px-3 text-right tabular-nums">{t.pages_scanned}</td>
                          <td className="py-2 px-3 text-right tabular-nums">
                            {t.raw_ads_collected}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums font-medium">
                            {t.unique_ads_collected}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                            {t.new_listings_collected}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums">
                            {t.unique_ads_per_page.toFixed(1)}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums">{t.adaptive_score}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {/* 2. SCAN TARGETS */}
          {activeTab === 'targets' && (
            <TargetsPanel targets={targets} onChanged={loadActiveTabData} />
          )}

          {/* 3. SCAN QUEUE */}
          {activeTab === 'queue' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-2 bg-white dark:bg-slate-900 p-3.5 border border-slate-200 dark:border-slate-800 rounded-md">
                {(
                  ['ALL', 'pending', 'running', 'completed', 'failed', 'paused', 'skipped'] as const
                ).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setTaskStatusFilter(st)}
                    className={`px-2.5 py-1 text-xs font-medium rounded border ${
                      taskStatusFilter === st
                        ? 'bg-slate-900 text-white border-slate-900 dark:bg-emerald-600 dark:border-emerald-600'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    {st.toUpperCase()}{' '}
                    {st !== 'ALL' ? `(${queueCounts[st] ?? 0})` : ''}
                  </button>
                ))}
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2.5 px-3 font-medium">Task ID</th>
                      <th className="py-2.5 px-3 font-medium">Round</th>
                      <th className="py-2.5 px-3 font-medium">Category</th>
                      <th className="py-2.5 px-3 font-medium">Sort</th>
                      <th className="py-2.5 px-3 font-medium">Page</th>
                      <th className="py-2.5 px-3 font-medium">Status</th>
                      <th className="py-2.5 px-3 font-medium text-right">Ads</th>
                      <th className="py-2.5 px-3 font-medium text-right">Attempts</th>
                      <th className="py-2.5 px-3 font-medium">Error</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {tasks.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-8 text-center text-slate-500">
                          No tasks in selected status. Start a collection round to populate persistent queue.
                        </td>
                      </tr>
                    ) : (
                      tasks.map((task) => (
                        <tr key={task.task_id}>
                          <td className="py-2 px-3 font-mono text-[11px]">{task.task_id}</td>
                          <td className="py-2 px-3 tabular-nums">#{task.round_number}</td>
                          <td className="py-2 px-3 font-medium">{task.category_name}</td>
                          <td className="py-2 px-3">{task.sort_mode}</td>
                          <td className="py-2 px-3 tabular-nums">{task.page_number}</td>
                          <td className="py-2 px-3">
                            <StatusBadge status={task.status} />
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums">{task.ads_found}</td>
                          <td className="py-2 px-3 text-right tabular-nums">
                            {task.attempt_count}/{task.max_attempts}
                          </td>
                          <td className="py-2 px-3 text-rose-600 dark:text-rose-400 truncate max-w-xs">
                            {task.error_message ?? '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 4. COLLECTED ADS */}
          {activeTab === 'ads' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-slate-900 p-3.5 border border-slate-200 dark:border-slate-800 rounded-md">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={adSearch}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdSearch(e.target.value);
                    }}
                    placeholder="Search Listing ID, Title, Shop..."
                    className="text-xs px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent w-56"
                  />

                  <select
                    value={adCategoryFilter}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdCategoryFilter(e.target.value);
                    }}
                    className="text-xs px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="">All Categories</option>
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>

                  <select
                    value={adSortFilter}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdSortFilter(e.target.value);
                    }}
                    className="text-xs px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="">All Sort Modes</option>
                    <option value="relevancy">Relevancy</option>
                    <option value="most_recent">Most Recent</option>
                    <option value="top_reviews">Top Reviews</option>
                    <option value="lowest_price">Lowest Price</option>
                    <option value="highest_price">Highest Price</option>
                  </select>

                  <select
                    value={adSyncFilter}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdSyncFilter(e.target.value);
                    }}
                    className="text-xs px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="">All Sync Statuses</option>
                    <option value="pending">Pending</option>
                    <option value="synced">Synced</option>
                  </select>
                </div>

                <button
                  type="button"
                  onClick={() => void handleExport('csv', 'listings')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Download size={13} /> Export Listings CSV
                </button>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2.5 px-3 font-medium">Listing ID</th>
                      <th className="py-2.5 px-3 font-medium">Category</th>
                      <th className="py-2.5 px-3 font-medium">First Seen</th>
                      <th className="py-2.5 px-3 font-medium">Last Seen</th>
                      <th className="py-2.5 px-3 font-medium text-right">Observed Count</th>
                      <th className="py-2.5 px-3 font-medium">Sort Modes</th>
                      <th className="py-2.5 px-3 font-medium">Sync Status</th>
                      <th className="py-2.5 px-3 font-medium text-right">Listing URL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {listingsRes.items.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-slate-500">
                          No advertised listings collected yet.
                        </td>
                      </tr>
                    ) : (
                      listingsRes.items.map((item) => (
                        <tr key={item.listing_id}>
                          <td className="py-2 px-3">
                            <div className="font-mono font-medium">{item.listing_id}</div>
                            {item.title && (
                              <div className="text-[11px] text-slate-500 truncate max-w-xs">
                                {item.title}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3">{item.category_names.join(', ')}</td>
                          <td className="py-2 px-3 text-slate-500">
                            {formatShortTime(item.first_seen_at)}
                          </td>
                          <td className="py-2 px-3 text-slate-500">
                            {formatShortTime(item.last_seen_at)}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums font-semibold">
                            {item.observed_count}
                          </td>
                          <td className="py-2 px-3">{item.sort_modes.join(', ')}</td>
                          <td className="py-2 px-3">
                            <StatusBadge status={item.sync_status} />
                          </td>
                          <td className="py-2 px-3 text-right">
                            <a
                              href={item.listing_url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-slate-700 dark:text-emerald-400 hover:underline"
                            >
                              Open <ExternalLink size={11} />
                            </a>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>
                  Showing {listingsRes.items.length} of {listingsRes.total.toLocaleString()} master
                  listings
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={adPage === 0}
                    onClick={() => setAdPage((p) => Math.max(0, p - 1))}
                    className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <span>Page {adPage + 1}</span>
                  <button
                    type="button"
                    disabled={(adPage + 1) * AD_PAGE_SIZE >= listingsRes.total}
                    onClick={() => setAdPage((p) => p + 1)}
                    className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 5. SCAN HISTORY */}
          {activeTab === 'history' && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3 font-medium">Run ID</th>
                    <th className="py-2.5 px-3 font-medium">Round</th>
                    <th className="py-2.5 px-3 font-medium">Mode</th>
                    <th className="py-2.5 px-3 font-medium">Trigger</th>
                    <th className="py-2.5 px-3 font-medium">Status</th>
                    <th className="py-2.5 px-3 font-medium">Started</th>
                    <th className="py-2.5 px-3 font-medium text-right">Pages</th>
                    <th className="py-2.5 px-3 font-medium text-right">Raw Ads</th>
                    <th className="py-2.5 px-3 font-medium text-right">Unique</th>
                    <th className="py-2.5 px-3 font-medium text-right">New</th>
                    <th className="py-2.5 px-3 font-medium">Stop Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {runs.length === 0 ? (
                    <tr>
                      <td colSpan={11} className="py-8 text-center text-slate-500">
                        No scan runs recorded yet.
                      </td>
                    </tr>
                  ) : (
                    runs.map((r) => (
                      <tr key={r.run_id}>
                        <td className="py-2 px-3 font-mono text-[11px]">{r.run_id}</td>
                        <td className="py-2 px-3 tabular-nums font-medium">#{r.round_number}</td>
                        <td className="py-2 px-3 capitalize">{r.scan_mode}</td>
                        <td className="py-2 px-3 capitalize">{r.trigger}</td>
                        <td className="py-2 px-3">
                          <StatusBadge status={r.status} />
                        </td>
                        <td className="py-2 px-3 text-slate-500">
                          {formatShortTime(r.started_at)}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums">{r.pages_scanned}</td>
                        <td className="py-2 px-3 text-right tabular-nums">{r.raw_ads_found}</td>
                        <td className="py-2 px-3 text-right tabular-nums font-medium">
                          {r.unique_ads_found}
                        </td>
                        <td className="py-2 px-3 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                          {r.new_listings_found}
                        </td>
                        <td className="py-2 px-3 text-slate-500 truncate max-w-xs">
                          {r.stop_reason ?? '—'}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          {/* 6. SYNC & EXPORT */}
          {activeTab === 'sync_export' && (
            <div className="space-y-4">
              <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold">CSV / JSON / ZIP Export</h3>
                    <p className="text-xs text-slate-500">
                      Export daily unique listing IDs, full observation history, scan runs, category stats, and manifest
                    </p>
                  </div>
                  <input
                    type="date"
                    value={exportDate}
                    onChange={(e) => setExportDate(e.target.value)}
                    className="text-xs px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleExport('zip')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
                  >
                    <Download size={13} /> Download Full ZIP Bundle
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport('csv', 'listings')}
                    className="px-2.5 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700"
                  >
                    Listings CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport('csv', 'observations')}
                    className="px-2.5 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700"
                  >
                    Observations CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport('csv', 'runs')}
                    className="px-2.5 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700"
                  >
                    Runs CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport('csv', 'categories')}
                    className="px-2.5 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700"
                  >
                    Categories CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport('json')}
                    className="px-2.5 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700"
                  >
                    Full JSON + Manifest
                  </button>
                </div>
              </div>

              <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold">Merch Research Backend Sync Queue</h3>
                    <p className="text-xs text-slate-500">
                      Endpoint: {settings.backend_base_url} · Pending observations:{' '}
                      {(syncState?.pendingObservations ?? pendingSyncCount).toLocaleString()}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSyncNow()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <RefreshCw size={13} /> Sync Now
                  </button>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="py-2 px-3 font-medium">Batch ID</th>
                        <th className="py-2 px-3 font-medium">Items</th>
                        <th className="py-2 px-3 font-medium">Status</th>
                        <th className="py-2 px-3 font-medium">Attempts</th>
                        <th className="py-2 px-3 font-medium">Next Retry</th>
                        <th className="py-2 px-3 font-medium">Last Error</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                      {!syncState || syncState.batches.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-6 text-center text-slate-500">
                            Sync batch queue is empty.
                          </td>
                        </tr>
                      ) : (
                        syncState.batches.map((b) => (
                          <tr key={b.batch_id}>
                            <td className="py-2 px-3 font-mono text-[11px]">{b.batch_id}</td>
                            <td className="py-2 px-3 tabular-nums">{b.observation_keys.length}</td>
                            <td className="py-2 px-3">
                              <StatusBadge status={b.status} />
                            </td>
                            <td className="py-2 px-3 tabular-nums">{b.attempt_count}</td>
                            <td className="py-2 px-3 text-slate-500">
                              {formatShortTime(b.next_retry_at)}
                            </td>
                            <td className="py-2 px-3 text-rose-600 truncate max-w-xs">
                              {b.last_error ?? '—'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* 7. LOGS */}
          {activeTab === 'logs' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between bg-white dark:bg-slate-900 p-3.5 border border-slate-200 dark:border-slate-800 rounded-md">
                <div className="flex items-center gap-1.5">
                  {(['ALL', 'info', 'warn', 'error', 'safety'] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setLogLevelFilter(lvl)}
                      className={`px-2.5 py-1 text-xs font-medium rounded border ${
                        logLevelFilter === lvl
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-emerald-600 dark:border-emerald-600'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {lvl.toUpperCase()}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    await sendCollectorCommand({ type: 'CLEAR_LOGS' });
                    await loadActiveTabData();
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Trash2 size={12} /> Clear Logs
                </button>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 px-3 font-medium">Timestamp</th>
                      <th className="py-2 px-3 font-medium">Level</th>
                      <th className="py-2 px-3 font-medium">Scope</th>
                      <th className="py-2 px-3 font-medium">Code</th>
                      <th className="py-2 px-3 font-medium">Message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {logs.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-slate-500">
                          No log entries recorded.
                        </td>
                      </tr>
                    ) : (
                      logs.map((log, i) => (
                        <tr key={log.id ?? i}>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                            {formatShortTime(log.timestamp)}
                          </td>
                          <td className="py-2 px-3">
                            <StatusBadge status={log.level} />
                          </td>
                          <td className="py-2 px-3 font-mono text-[11px]">{log.scope}</td>
                          <td className="py-2 px-3 font-mono text-[11px]">{log.code}</td>
                          <td className="py-2 px-3">{log.message}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 8. SETTINGS */}
          {activeTab === 'settings' && (
            <SettingsPanel
              initialSettings={settings}
              storage={storage}
              onSaved={loadActiveTabData}
            />
          )}
        </main>
      </div>
    </div>
  );
}
