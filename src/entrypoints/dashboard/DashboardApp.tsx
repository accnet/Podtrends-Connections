import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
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
  ShieldAlert,
  Square,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { computeEffectiveMaxPages } from '../../engine/adaptive-discovery';
import type {
  ListingsQueryResult,
  LogsListResult,
  OverviewSnapshot,
  RunDetailsSnapshot,
  SyncStateSnapshot,
  TasksListResult,
} from '../../messaging/protocol';
import type {
  CollectorSettings,
  LogLevel,
  ScanRun,
  TaskStatus,
} from '../../types/schemas';
import {
  HourlyBarChart,
  KpiCard,
  ProgressBar,
  RoundPerformanceChart,
  StatusBadge,
  formatDurationMs,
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
  { id: 'overview', label: 'Overview', icon: <Activity size={14} /> },
  { id: 'targets', label: 'Scan Targets', icon: <Layers size={14} /> },
  { id: 'queue', label: 'Scan Queue', icon: <ListChecks size={14} /> },
  { id: 'ads', label: 'Collected Ads', icon: <Database size={14} /> },
  { id: 'history', label: 'Scan History', icon: <Clock size={14} /> },
  { id: 'sync_export', label: 'Sync & Export', icon: <Archive size={14} /> },
  { id: 'logs', label: 'Logs', icon: <FileText size={14} /> },
  { id: 'settings', label: 'Settings', icon: <Settings size={14} /> },
];

export function DashboardApp() {
  const [activeTab, setActiveTab] = useState<DashboardTab>('overview');
  const [overview, setOverview] = useState<OverviewSnapshot | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [safetyConfirmChecked, setSafetyConfirmChecked] = useState(false);

  // Persistent Settings Draft (survives tab switches without resetting!)
  const [settingsDraft, setSettingsDraft] = useState<CollectorSettings | null>(null);
  const [settingsBaseline, setSettingsBaseline] = useState<CollectorSettings | null>(null);

  // Scan Queue state (defaults to Active & Attention only — hides bulk skipped/completed clutter!)
  const [tasks, setTasks] = useState<TasksListResult>([]);
  const [queueFilter, setQueueFilter] = useState<'ACTIVE_FOCUS' | 'ALL' | TaskStatus>('ACTIVE_FOCUS');
  const [queuePage, setQueuePage] = useState(0);
  const QUEUE_PAGE_SIZE = 50;

  // Collected Ads state
  const [listingsRes, setListingsRes] = useState<ListingsQueryResult>({ items: [], total: 0 });
  const [adSearch, setAdSearch] = useState('');
  const [adCategoryFilter, setAdCategoryFilter] = useState('');
  const [adSortFilter, setAdSortFilter] = useState('');
  const [adSyncFilter, setAdSyncFilter] = useState('');
  const [adStateFilter, setAdStateFilter] = useState<'all' | 'new_today' | 'multi_day'>('all');
  const [adPage, setAdPage] = useState(0);
  const AD_PAGE_SIZE = 30;

  // Scan History & Run Details modal
  const [runs, setRuns] = useState<ScanRun[]>([]);
  const [selectedRunDetail, setSelectedRunDetail] = useState<RunDetailsSnapshot | null>(null);

  // Sync & Date-Range Export state
  const [syncState, setSyncState] = useState<SyncStateSnapshot | null>(null);
  const [exportStartDate, setExportStartDate] = useState('');
  const [exportEndDate, setExportEndDate] = useState('');

  // Logs filter state
  const [logs, setLogs] = useState<LogsListResult>([]);
  const [logLevelFilter, setLogLevelFilter] = useState<string>('ALL');
  const [logSearch, setLogSearch] = useState('');
  const [logRoundFilter, setLogRoundFilter] = useState('');
  const [logTargetFilter, setLogTargetFilter] = useState('');
  const [logCodeFilter, setLogCodeFilter] = useState('');

  const loadOverview = useCallback(async () => {
    const data = await sendCollectorCommand<OverviewSnapshot>({
      type: 'GET_OVERVIEW_SNAPSHOT',
    });
    setOverview(data);
    if (!exportStartDate) {
      setExportStartDate(data.dailyStats.report_date);
      setExportEndDate(data.dailyStats.report_date);
    }
    setSettingsBaseline((prevBase) => {
      if (!prevBase) {
        setSettingsDraft(data.settings);
        return data.settings;
      }
      // Only update draft automatically if operator has no unsaved edits
      setSettingsDraft((prevDraft) => {
        if (!prevDraft || JSON.stringify(prevDraft) === JSON.stringify(prevBase)) {
          return data.settings;
        }
        return prevDraft;
      });
      return data.settings;
    });
    applyThemePreference(data.settings.theme);
  }, [exportStartDate]);

  const loadActiveTabData = useCallback(async () => {
    try {
      await loadOverview();

      if (activeTab === 'queue') {
        const list = await sendCollectorCommand<TasksListResult>({
          type: 'GET_TASKS',
          activeFocusOnly: queueFilter === 'ACTIVE_FOCUS',
          status:
            queueFilter === 'ACTIVE_FOCUS' || queueFilter === 'ALL'
              ? undefined
              : queueFilter,
          offset: queuePage * QUEUE_PAGE_SIZE,
          limit: QUEUE_PAGE_SIZE,
        });
        setTasks(list);
      } else if (activeTab === 'ads') {
        const res = await sendCollectorCommand<ListingsQueryResult>({
          type: 'QUERY_LISTINGS',
          search: adSearch || undefined,
          categoryId: adCategoryFilter || undefined,
          sortMode: adSortFilter || undefined,
          syncStatus: adSyncFilter || undefined,
          listingState: adStateFilter,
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
          search: logSearch || undefined,
          roundNumber: logRoundFilter ? Number(logRoundFilter) : undefined,
          targetId: logTargetFilter || undefined,
          code: logCodeFilter || undefined,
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
    adStateFilter,
    adSyncFilter,
    loadOverview,
    logCodeFilter,
    logLevelFilter,
    logRoundFilter,
    logSearch,
    logTargetFilter,
    queueFilter,
    queuePage,
  ]);

  useEffect(() => {
    void loadActiveTabData();
    const timer = setInterval(() => void loadActiveTabData(), 3500);
    return () => clearInterval(timer);
  }, [loadActiveTabData]);

  const runEngineControl = async (
    action:
      | 'start'
      | 'start_tracking'
      | 'start_discovery'
      | 'pause'
      | 'resume'
      | 'clear_safety'
      | 'resume_safety'
      | 'stop'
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
      } else if (action === 'clear_safety') {
        await sendCollectorCommand({ type: 'ACKNOWLEDGE_SAFETY_LOCK', resumeNow: false });
        setSafetyConfirmChecked(false);
      } else if (action === 'resume_safety') {
        await sendCollectorCommand({ type: 'ACKNOWLEDGE_SAFETY_LOCK', resumeNow: true });
        setSafetyConfirmChecked(false);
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
    const saved = await sendCollectorCommand<CollectorSettings>({
      type: 'SAVE_SETTINGS',
      settings: { theme: nextTheme },
    });
    setSettingsBaseline(saved);
    setSettingsDraft((prev) => (prev ? { ...prev, theme: saved.theme } : saved));
    await loadOverview();
  };

  const handleExport = async (
    format: 'zip' | 'csv' | 'json',
    singleFile?:
      | 'listings'
      | 'observations'
      | 'runs'
      | 'categories'
      | 'errors'
      | 'diagnostics'
  ) => {
    try {
      const res = await sendCollectorCommand<{ filename: string }>({
        type: 'TRIGGER_EXPORT',
        startDate: exportStartDate || undefined,
        endDate: exportEndDate || exportStartDate || undefined,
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
        rejectedObservations: number;
        batchesProcessed: number;
        failedBatches: number;
      }>({ type: 'TRIGGER_SYNC_NOW' });
      setBannerMsg(
        `Sync completed: ${res.syncedObservations} synced, ${res.rejectedObservations} rejected (${res.batchesProcessed} batches, ${res.failedBatches} failed).`
      );
      await loadActiveTabData();
    } catch (err: unknown) {
      setBannerMsg(`Sync error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const openRunDetail = async (runId: string) => {
    const snap = await sendCollectorCommand<RunDetailsSnapshot>({
      type: 'GET_RUN_DETAILS',
      runId,
    });
    setSelectedRunDetail(snap);
  };

  if (!overview) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        {bannerMsg ? `Error: ${bannerMsg}` : 'Initializing Etsy Ads Collector Dashboard...'}
      </div>
    );
  }

  const {
    runtime,
    settings,
    dailyStats,
    feasibility,
    queueCounts,
    pendingSyncCount,
    syncBacklog,
    targets,
    recentRuns,
    activeJobs,
    recentIssues,
    storage,
  } = overview;

  const isSafetyLocked =
    runtime.safety_lock_active ||
    runtime.status === 'safety_paused' ||
    runtime.status === 'paused_safety';
  const effectiveEngineStatus = isSafetyLocked ? 'safety_paused' : runtime.status;

  const healthyCount = targets.filter((t) => t.enabled && t.target_health === 'healthy').length;
  const degradedOrFailingCount = targets.filter(
    (t) =>
      t.enabled &&
      (t.target_health === 'degraded' ||
        t.target_health === 'failing' ||
        t.target_health === 'restricted')
  ).length;

  const hasUnsavedSettings =
    settingsDraft &&
    settingsBaseline &&
    JSON.stringify(settingsDraft) !== JSON.stringify(settingsBaseline);

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Sidebar */}
      <aside className="w-52 shrink-0 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col justify-between">
        <div>
          <div className="p-3.5 border-b border-slate-200 dark:border-slate-800">
            <div className="text-sm font-semibold tracking-tight">Etsy Ads Collector</div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Merch Research · v1.1.0
            </div>
            <div className="mt-2">
              <StatusBadge status={effectiveEngineStatus} />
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
                  className={`w-full flex items-center justify-between px-2.5 py-1.5 text-xs font-medium rounded transition-colors ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-slate-800 dark:text-emerald-400'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    {item.icon}
                    <span>{item.label}</span>
                  </span>
                  {item.id === 'settings' && hasUnsavedSettings && (
                    <span className="w-2 h-2 rounded-full bg-amber-500" title="Unsaved changes" />
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="p-3 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5">
          <div>Market: {settings.market}</div>
          <div>TZ: {settings.reporting_timezone}</div>
          <div>Master IDs: {storage.counts.master_listings.toLocaleString()}</div>
          <div>Mode: {settings.backend_enabled ? 'Backend Sync' : 'Local Only'}</div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Operational Header */}
        <header className="h-12 px-5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <h2 className="text-sm font-semibold">
              {NAV_ITEMS.find((n) => n.id === activeTab)?.label}
            </h2>
            {runtime.current_category_name && (
              <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                · Scanning: {runtime.current_category_name}
              </span>
            )}
            {settings.simulation_fixture_mode && (
              <span className="px-2 py-0.5 text-[10px] font-medium rounded border border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300">
                Fixture Dry-Run Active
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {!isSafetyLocked &&
              (effectiveEngineStatus === 'idle' || effectiveEngineStatus === 'stopped') && (
                <>
                  <button
                    type="button"
                    onClick={() => void runEngineControl('start')}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
                  >
                    <Play size={12} /> Start Round
                  </button>
                  <button
                    type="button"
                    onClick={() => void runEngineControl('start_tracking')}
                    className="px-2 py-1 text-xs font-medium rounded border border-slate-200 dark:border-slate-700"
                  >
                    Tracking Only
                  </button>
                </>
              )}

            {!isSafetyLocked && effectiveEngineStatus === 'running' && (
              <>
                <button
                  type="button"
                  onClick={() => void runEngineControl('pause')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
                >
                  <Pause size={12} /> Pause
                </button>
                <button
                  type="button"
                  onClick={() => void runEngineControl('stop')}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded border border-slate-200 dark:border-slate-700"
                >
                  <Square size={11} /> Stop
                </button>
              </>
            )}

            {!isSafetyLocked && effectiveEngineStatus === 'paused' && (
              <>
                <button
                  type="button"
                  onClick={() => void runEngineControl('resume')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
                >
                  <RotateCcw size={12} /> Resume
                </button>
                <button
                  type="button"
                  onClick={() => void runEngineControl('stop')}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded border border-slate-200 dark:border-slate-700"
                >
                  <Square size={11} /> Stop
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => void loadActiveTabData()}
              className="p-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Refresh data"
            >
              <RefreshCw size={13} />
            </button>

            <button
              type="button"
              onClick={() => void toggleTheme()}
              className="p-1.5 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="Toggle theme"
            >
              {settings.theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
            </button>
          </div>
        </header>

        {/* Active Safety Lock Global Banner */}
        {isSafetyLocked && (
          <div className="mx-5 mt-3 p-3 rounded border border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/70 dark:text-rose-100 text-xs flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2">
              <ShieldAlert size={16} className="shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
              <div>
                <div className="font-semibold">
                  Safety Lock Active ({runtime.safety_lock_code ?? 'ACCESS_RESTRICTED'}) — Scheduled Alarms Locked
                </div>
                <div className="text-[11px] opacity-90">
                  {runtime.safety_block_reason ??
                    'CAPTCHA or HTTP 429/403 detected. Pending navigations were cancelled safely.'}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1.5 text-[11px] cursor-pointer">
                <input
                  type="checkbox"
                  checked={safetyConfirmChecked}
                  onChange={(e) => setSafetyConfirmChecked(e.target.checked)}
                />
                <span>I verified Etsy access</span>
              </label>
              <button
                type="button"
                disabled={!safetyConfirmChecked}
                onClick={() => void runEngineControl('clear_safety')}
                className="px-2.5 py-1 rounded border border-rose-300 dark:border-rose-700 bg-white dark:bg-slate-900 font-medium disabled:opacity-40"
              >
                Unlock to Idle
              </button>
              <button
                type="button"
                disabled={!safetyConfirmChecked}
                onClick={() => void runEngineControl('resume_safety')}
                className="px-2.5 py-1 rounded bg-rose-600 text-white font-medium disabled:opacity-40"
              >
                Unlock & Start Round
              </button>
            </div>
          </div>
        )}

        {/* Action Notice Banner */}
        {bannerMsg && (
          <div className="mx-5 mt-3 py-2 px-3 text-xs rounded border border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900 flex items-center justify-between">
            <span>{bannerMsg}</span>
            <button type="button" onClick={() => setBannerMsg(null)} className="underline ml-4">
              Dismiss
            </button>
          </div>
        )}

        <main className="p-5 space-y-4 flex-1 overflow-y-auto">
          {/* ==============================================================
              1. OVERVIEW (8 Structured Operational Blocks)
             ============================================================== */}
          {activeTab === 'overview' && (
            <>
              {/* Block 1 & 2: Global Status + Daily Target & Page Budget */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 p-3.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-xs space-y-1 border-b md:border-b-0 md:border-r border-slate-200 dark:border-slate-800 pb-2 md:pb-0 md:pr-3">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Collector State</span>
                    <StatusBadge status={effectiveEngineStatus} />
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Schedule</span>
                    <span className="font-medium capitalize">
                      {settings.schedule_mode} ({settings.rounds_per_day} rounds/day)
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-slate-500">Pipeline Mode</span>
                    <span className="font-medium">
                      {settings.backend_enabled
                        ? `Sync (${pendingSyncCount} backlog)`
                        : `Local Only (${syncBacklog.local_only.toLocaleString()} stored)`}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col justify-center">
                  <ProgressBar
                    label={`Daily Unique Target (${dailyStats.report_date})`}
                    current={dailyStats.daily_unique_ads}
                    target={settings.daily_unique_ads_target}
                  />
                </div>

                <div className="flex flex-col justify-center">
                  <ProgressBar
                    label="Daily Valid Page Budget"
                    current={dailyStats.valid_pages}
                    target={settings.daily_page_budget}
                  />
                </div>
              </div>

              {/* Block 3: Projected Daily Yield & Feasibility Warning */}
              <div
                className={`py-2.5 px-3.5 rounded border text-xs flex flex-wrap items-center justify-between gap-2 ${
                  feasibility.warning_message
                    ? 'border-amber-200 bg-amber-50/90 text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200'
                    : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                }`}
              >
                <div className="flex items-center gap-2">
                  {feasibility.warning_message && (
                    <AlertTriangle size={14} className="shrink-0 text-amber-600" />
                  )}
                  <span>
                    <b>Projected Daily Yield:</b>{' '}
                    ~{feasibility.projected_daily_unique_ads.toLocaleString()} unique ads/day (
                    measured <b>{feasibility.measured_unique_yield_per_page}</b> unique/valid page ·
                    sample: {feasibility.sample_valid_pages} pg · confidence:{' '}
                    <span className="uppercase font-medium">
                      {feasibility.confidence.replace('_', ' ')}
                    </span>
                    )
                  </span>
                </div>
                {feasibility.warning_message && (
                  <div className="text-[11px] opacity-90">{feasibility.warning_message}</div>
                )}
              </div>

              {/* Block 4: Core KPIs (Compact Height) */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                <KpiCard
                  label="Daily Unique Ads"
                  value={dailyStats.daily_unique_ads.toLocaleString()}
                  subtext={`Target: ${settings.daily_unique_ads_target.toLocaleString()}`}
                />
                <KpiCard
                  label="Raw Observations"
                  value={dailyStats.raw_observations.toLocaleString()}
                  subtext={`Duplicates today: ${dailyStats.duplicate_observations.toLocaleString()}`}
                />
                <KpiCard
                  label="New Master Listings"
                  value={dailyStats.new_master_listings.toLocaleString()}
                  subtext={`Existing master: ${dailyStats.existing_master_listings.toLocaleString()}`}
                  tone="emerald"
                />
                <KpiCard
                  label="Duplicate Rate"
                  value={`${(dailyStats.duplicate_rate * 100).toFixed(1)}%`}
                  subtext={`Unique yield/attempt: ${dailyStats.unique_yield_per_attempt.toFixed(2)}`}
                />
              </div>

              {/* Block 5 & 6: Page Outcomes + Collector Health */}
              <div className="grid grid-cols-2 md:grid-cols-6 gap-2.5">
                <KpiCard
                  label="Valid Pages"
                  value={dailyStats.valid_pages.toLocaleString()}
                  subtext={`Attempted: ${dailyStats.attempted_pages.toLocaleString()}`}
                />
                <KpiCard
                  label="Pages With Ads"
                  value={dailyStats.pages_with_ads.toLocaleString()}
                  subtext={`Zero-ads valid: ${dailyStats.zero_ads_pages.toLocaleString()}`}
                />
                <KpiCard
                  label="Ads / Valid Page"
                  value={dailyStats.ads_per_valid_page.toFixed(2)}
                  subtext="Excludes failed/restricted"
                />
                <KpiCard
                  label="Errors / Restricted"
                  value={`${dailyStats.extraction_errors} / ${dailyStats.restricted_pages}`}
                  subtext={`Skipped tasks: ${dailyStats.skipped_tasks}`}
                  tone={
                    dailyStats.restricted_pages > 0
                      ? 'rose'
                      : dailyStats.extraction_errors > 0
                        ? 'amber'
                        : 'default'
                  }
                />
                <KpiCard
                  label="Target Health"
                  value={`${healthyCount} healthy`}
                  subtext={`${degradedOrFailingCount} degraded/restricted`}
                  tone={degradedOrFailingCount > 0 ? 'amber' : 'emerald'}
                />
                <KpiCard
                  label="IndexedDB Records"
                  value={storage.counts.master_listings.toLocaleString()}
                  subtext={`${storage.counts.ad_observations.toLocaleString()} total obs`}
                />
              </div>

              {/* Charts Row: Round Performance + Compact Hourly Chart */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <RoundPerformanceChart runs={recentRuns} />
                <HourlyBarChart
                  rawHourly={dailyStats.hourly_observations}
                  uniqueHourly={dailyStats.hourly_unique_ads}
                />
              </div>

              {/* Block 8: Issues Requiring Attention (separates active issues vs historical events) */}
              {recentIssues.length > 0 && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-hidden">
                  <div className="px-3.5 py-2 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                    <span className="font-semibold">
                      Recent Operational Warnings & Historical Events
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveTab('logs')}
                      className="text-[11px] underline text-slate-500"
                    >
                      Open Full Logs
                    </button>
                  </div>
                  <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                    {recentIssues.slice(0, 4).map((iss, idx) => (
                      <div key={iss.id ?? idx} className="px-3.5 py-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <StatusBadge status={iss.level} />
                          <span className="font-mono text-[11px] text-slate-500">{iss.code}</span>
                          <span className="truncate">{iss.message}</span>
                        </div>
                        <span className="text-[11px] text-slate-400 shrink-0">
                          {formatShortTime(iss.timestamp)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Block 7: Category Performance Table */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-hidden">
                <div className="px-3.5 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <h3 className="text-xs font-semibold">Category Performance</h3>
                  <span className="text-[11px] text-slate-500">
                    {targets.filter((t) => t.enabled).length} enabled targets
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="py-2 px-3 font-medium">Target</th>
                        <th className="py-2 px-3 font-medium">Source / Mode</th>
                        <th className="py-2 px-3 font-medium text-right">Cfg / Eff Pg</th>
                        <th className="py-2 px-3 font-medium text-right">Valid Pg</th>
                        <th className="py-2 px-3 font-medium text-right">Raw Ads</th>
                        <th className="py-2 px-3 font-medium text-right">Unique Ads</th>
                        <th className="py-2 px-3 font-medium text-right">New</th>
                        <th className="py-2 px-3 font-medium">Health</th>
                        <th className="py-2 px-3 font-medium text-right">Discovery</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {targets.slice(0, 14).map((t) => (
                        <tr key={t.id}>
                          <td className="py-1.5 px-3 font-medium">
                            {t.name}{' '}
                            <span className="text-slate-400 font-normal">
                              ({t.parent_category})
                            </span>
                          </td>
                          <td className="py-1.5 px-3 text-[11px] text-slate-500">
                            {t.source_type} · {t.scan_mode}
                          </td>
                          <td className="py-1.5 px-3 text-right tabular-nums">
                            {t.configured_max_pages} / {computeEffectiveMaxPages(t, settings)}
                          </td>
                          <td className="py-1.5 px-3 text-right tabular-nums">{t.valid_pages}</td>
                          <td className="py-1.5 px-3 text-right tabular-nums">
                            {t.raw_ads_collected}
                          </td>
                          <td className="py-1.5 px-3 text-right tabular-nums font-medium">
                            {t.unique_ads_collected}
                          </td>
                          <td className="py-1.5 px-3 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                            {t.new_listings_collected}
                          </td>
                          <td className="py-1.5 px-3">
                            <StatusBadge status={t.target_health} />
                          </td>
                          <td className="py-1.5 px-3 text-right tabular-nums">
                            {t.discovery_score}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {/* ==============================================================
              2. SCAN TARGETS
             ============================================================== */}
          {activeTab === 'targets' && (
            <TargetsPanel
              targets={targets}
              settings={settings}
              onChanged={loadActiveTabData}
            />
          )}

          {/* ==============================================================
              3. SCAN QUEUE (Lazy Parent Jobs + Active Focus Default)
             ============================================================== */}
          {activeTab === 'queue' && (
            <div className="space-y-3">
              {/* Parent Lazy Jobs Summary */}
              {activeJobs.length > 0 && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-hidden">
                  <div className="px-3.5 py-2 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold">
                    Latest Round Target Jobs — Lazy Page Progression (Round #{activeJobs[0]?.round_number})
                  </div>
                  <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                    {activeJobs.map((jb) => (
                      <div key={jb.job_id} className="px-3.5 py-1.5 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-medium">{jb.category_name}</span>{' '}
                          <span className="text-slate-400">
                            ({jb.sort_mode} · {jb.scan_mode})
                          </span>
                        </div>
                        <div className="flex items-center gap-3 shrink-0 tabular-nums">
                          <span>
                            Pages: <b>{jb.valid_pages}</b>/{jb.effective_max_pages}
                          </span>
                          <span>Ads: {jb.ads_found}</span>
                          {jb.skip_reason && (
                            <span className="text-[11px] font-mono text-amber-600">
                              {jb.skip_reason}
                            </span>
                          )}
                          <StatusBadge status={jb.status} />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Filter Pills (Default: ACTIVE_FOCUS — hides thousands of skipped/completed!) */}
              <div className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-slate-900 p-3 border border-slate-200 dark:border-slate-800 rounded">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: 'ACTIVE_FOCUS', label: 'Active & Issues (Default)' },
                      { id: 'running', label: `Running (${queueCounts.running ?? 0})` },
                      { id: 'pending', label: `Pending (${queueCounts.pending ?? 0})` },
                      { id: 'failed', label: `Failed (${queueCounts.failed ?? 0})` },
                      {
                        id: 'safety_paused',
                        label: `Safety Paused (${queueCounts.safety_paused ?? 0})`,
                      },
                      { id: 'completed', label: `Completed (${queueCounts.completed ?? 0})` },
                      { id: 'skipped', label: `Skipped (${queueCounts.skipped ?? 0})` },
                      { id: 'ALL', label: 'All Tasks' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => {
                        setQueuePage(0);
                        setQueueFilter(tab.id);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded border ${
                        queueFilter === tab.id
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-emerald-600 dark:border-emerald-600'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 px-3 font-medium">Round</th>
                      <th className="py-2 px-3 font-medium">Target</th>
                      <th className="py-2 px-3 font-medium">Sort</th>
                      <th className="py-2 px-3 font-medium">Page (Exp / Det)</th>
                      <th className="py-2 px-3 font-medium">Status</th>
                      <th className="py-2 px-3 font-medium">Outcome</th>
                      <th className="py-2 px-3 font-medium text-right">Ads / Cards</th>
                      <th className="py-2 px-3 font-medium">Skip / Error Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {tasks.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-6 text-center text-slate-500">
                          No tasks in this view. Switch to Completed or Skipped to inspect archived page tasks.
                        </td>
                      </tr>
                    ) : (
                      tasks.map((task) => (
                        <tr key={task.task_id}>
                          <td className="py-1.5 px-3 tabular-nums">#{task.round_number}</td>
                          <td className="py-1.5 px-3 font-medium">{task.category_name}</td>
                          <td className="py-1.5 px-3">{task.sort_mode}</td>
                          <td className="py-1.5 px-3 tabular-nums">
                            p.{task.page_number}
                            {task.detected_page !== null ? ` (det:${task.detected_page})` : ''}
                          </td>
                          <td className="py-1.5 px-3">
                            <StatusBadge status={task.status} />
                          </td>
                          <td className="py-1.5 px-3">
                            {task.outcome ? <StatusBadge status={task.outcome} /> : '—'}
                          </td>
                          <td className="py-1.5 px-3 text-right tabular-nums">
                            <b>{task.ads_found}</b> / {task.diagnostics?.total_cards ?? '—'}
                          </td>
                          <td className="py-1.5 px-3 text-[11px] font-mono text-rose-600 dark:text-rose-400 truncate max-w-xs">
                            {task.skip_reason ?? task.error_message ?? '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Page {queuePage + 1}</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={queuePage === 0}
                    onClick={() => setQueuePage((p) => Math.max(0, p - 1))}
                    className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={tasks.length < QUEUE_PAGE_SIZE}
                    onClick={() => setQueuePage((p) => p + 1)}
                    className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ==============================================================
              4. COLLECTED ADS (40K+ Cursor Paginated, Observed Days, State)
             ============================================================== */}
          {activeTab === 'ads' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-slate-900 p-3 border border-slate-200 dark:border-slate-800 rounded">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={adSearch}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdSearch(e.target.value);
                    }}
                    placeholder="Search exact ID, Title, Shop..."
                    className="text-xs px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent w-52"
                  />

                  <select
                    value={adCategoryFilter}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdCategoryFilter(e.target.value);
                    }}
                    className="text-xs px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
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
                    className="text-xs px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="">All Sort Modes</option>
                    <option value="relevancy">Relevancy</option>
                    <option value="most_recent">Most Recent</option>
                    <option value="top_reviews">Top Reviews</option>
                    <option value="lowest_price">Lowest Price</option>
                    <option value="highest_price">Highest Price</option>
                  </select>

                  <select
                    value={adStateFilter}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdStateFilter(e.target.value as 'all' | 'new_today' | 'multi_day');
                    }}
                    className="text-xs px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="all">All New / Existing</option>
                    <option value="new_today">First Seen Today (New)</option>
                    <option value="multi_day">Multi-Day Advertised (2+ days)</option>
                  </select>

                  <select
                    value={adSyncFilter}
                    onChange={(e) => {
                      setAdPage(0);
                      setAdSyncFilter(e.target.value);
                    }}
                    className="text-xs px-2 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="">All Sync States</option>
                    <option value="local_only">Local Only</option>
                    <option value="ready_to_sync">Ready to Sync</option>
                    <option value="synced">Synced</option>
                    <option value="failed">Failed</option>
                  </select>
                </div>

                <button
                  type="button"
                  onClick={() => void handleExport('csv', 'listings')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700"
                >
                  <Download size={12} /> Export CSV
                </button>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 px-3 font-medium">Listing</th>
                      <th className="py-2 px-3 font-medium">Categories</th>
                      <th className="py-2 px-3 font-medium">State</th>
                      <th className="py-2 px-3 font-medium text-right">Obs / Days</th>
                      <th className="py-2 px-3 font-medium">First / Last Seen</th>
                      <th className="py-2 px-3 font-medium">Sorts</th>
                      <th className="py-2 px-3 font-medium">Sync State</th>
                      <th className="py-2 px-3 font-medium text-right">URL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {listingsRes.items.length === 0 ? (
                      <tr>
                        <td colSpan={8} className="py-8 text-center text-slate-500">
                          No advertised listings match current query.
                        </td>
                      </tr>
                    ) : (
                      listingsRes.items.map((item) => {
                        const isNewToday = item.first_report_date === dailyStats.report_date;
                        return (
                          <tr key={item.listing_id}>
                            <td className="py-1.5 px-3">
                              <div className="flex items-center gap-2">
                                {item.image_url && (
                                  <img
                                    src={item.image_url}
                                    alt=""
                                    loading="lazy"
                                    className="w-7 h-7 rounded object-cover border border-slate-200 dark:border-slate-700 shrink-0"
                                  />
                                )}
                                <div className="min-w-0">
                                  <div className="font-mono font-medium">{item.listing_id}</div>
                                  {item.title && (
                                    <div className="text-[11px] text-slate-500 truncate max-w-xs">
                                      {item.title}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="py-1.5 px-3 truncate max-w-[160px]">
                              {item.category_names.join(', ')}
                            </td>
                            <td className="py-1.5 px-3">
                              <span
                                className={`px-1.5 py-0.5 text-[10px] rounded border ${
                                  isNewToday
                                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                    : 'border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                }`}
                              >
                                {isNewToday ? 'NEW TODAY' : 'EXISTING'}
                              </span>
                            </td>
                            <td className="py-1.5 px-3 text-right tabular-nums">
                              <b>{item.observed_count}</b>x · {item.observed_days_count ?? 1}d
                            </td>
                            <td className="py-1.5 px-3 text-[11px] text-slate-500">
                              <div>{formatShortTime(item.first_seen_at)}</div>
                              <div>{formatShortTime(item.last_seen_at)}</div>
                            </td>
                            <td className="py-1.5 px-3 text-[11px]">
                              {item.sort_modes.join(', ')}
                            </td>
                            <td className="py-1.5 px-3">
                              <StatusBadge status={item.sync_status} />
                            </td>
                            <td className="py-1.5 px-3 text-right">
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
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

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

          {/* ==============================================================
              5. SCAN HISTORY (Round Unique vs Daily Additions + Run Drilldown)
             ============================================================== */}
          {activeTab === 'history' && (
            <div className="space-y-3">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 px-3 font-medium">Round</th>
                      <th className="py-2 px-3 font-medium">Trigger / Mode</th>
                      <th className="py-2 px-3 font-medium">Status</th>
                      <th className="py-2 px-3 font-medium">Started / Duration</th>
                      <th className="py-2 px-3 font-medium text-right" title="Valid / Attempted / Planned Pages">
                        Pages (Val/Att/Plan)
                      </th>
                      <th className="py-2 px-3 font-medium text-right">Raw Ads</th>
                      <th className="py-2 px-3 font-medium text-right" title="Distinct listing IDs observed within this round">
                        Round Unique
                      </th>
                      <th className="py-2 px-3 font-medium text-right" title="Listings seen for the first time today in this round">
                        Daily Additions
                      </th>
                      <th className="py-2 px-3 font-medium">Completion / Stop Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {runs.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-8 text-center text-slate-500">
                          No scan runs recorded yet.
                        </td>
                      </tr>
                    ) : (
                      runs.map((r) => (
                        <tr
                          key={r.run_id}
                          onClick={() => void openRunDetail(r.run_id)}
                          className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50"
                          title="Click to inspect category performance and errors for this run"
                        >
                          <td className="py-2 px-3 font-semibold tabular-nums">
                            #{r.round_number}
                          </td>
                          <td className="py-2 px-3 text-[11px]">
                            <span className="capitalize font-medium">{r.trigger}</span> ·{' '}
                            {r.scan_mode}
                          </td>
                          <td className="py-2 px-3">
                            <StatusBadge status={r.status} />
                          </td>
                          <td className="py-2 px-3 text-[11px] text-slate-500">
                            <div>{formatShortTime(r.started_at)}</div>
                            <div>{formatDurationMs(r.duration_ms)}</div>
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums">
                            <b>{r.valid_pages ?? r.pages_scanned}</b> /{' '}
                            {r.attempted_pages ?? r.pages_scanned} / {r.planned_pages || '—'}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums">{r.raw_ads_found}</td>
                          <td className="py-2 px-3 text-right tabular-nums font-semibold">
                            {r.round_unique_ads ?? r.unique_ads_found}
                          </td>
                          <td className="py-2 px-3 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                            +{r.daily_new_additions ?? r.unique_ads_found}
                          </td>
                          <td className="py-2 px-3 text-[11px] text-slate-500 truncate max-w-xs">
                            {r.completion_reason ?? r.stop_reason ?? '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {/* Run Detail Modal */}
              {selectedRunDetail && selectedRunDetail.run && (
                <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
                  <div className="w-full max-w-3xl max-h-[85vh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-4 space-y-3 text-xs">
                    <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                      <div>
                        <h3 className="text-sm font-semibold">
                          Round #{selectedRunDetail.run.round_number} Details (
                          {selectedRunDetail.run.run_id})
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          {selectedRunDetail.run.completion_reason ??
                            selectedRunDetail.run.stop_reason ??
                            selectedRunDetail.run.status}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedRunDetail(null)}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700"
                      >
                        <X size={14} />
                      </button>
                    </div>

                    <div className="grid grid-cols-4 gap-2">
                      <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                        <div className="text-slate-500">Valid / Planned Pg</div>
                        <div className="font-semibold">
                          {selectedRunDetail.run.valid_pages} /{' '}
                          {selectedRunDetail.run.planned_pages}
                        </div>
                      </div>
                      <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                        <div className="text-slate-500">Round Unique Ads</div>
                        <div className="font-semibold">
                          {selectedRunDetail.run.round_unique_ads}
                        </div>
                      </div>
                      <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                        <div className="text-slate-500">Daily New Additions</div>
                        <div className="font-semibold text-emerald-600">
                          +{selectedRunDetail.run.daily_new_additions}
                        </div>
                      </div>
                      <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                        <div className="text-slate-500">Errors / Restricted</div>
                        <div className="font-semibold">
                          {selectedRunDetail.run.error_pages} /{' '}
                          {selectedRunDetail.run.restricted_pages}
                        </div>
                      </div>
                    </div>

                    <h4 className="font-semibold">Target Jobs in Round</h4>
                    <table className="w-full text-[11px] text-left border border-slate-200 dark:border-slate-800">
                      <thead className="bg-slate-50 dark:bg-slate-800">
                        <tr>
                          <th className="p-2">Target</th>
                          <th className="p-2">Sort</th>
                          <th className="p-2 text-right">Valid / Eff Pg</th>
                          <th className="p-2 text-right">Ads Found</th>
                          <th className="p-2">Status / Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {selectedRunDetail.jobs.map((jb) => (
                          <tr key={jb.job_id}>
                            <td className="p-2 font-medium">{jb.category_name}</td>
                            <td className="p-2">{jb.sort_mode}</td>
                            <td className="p-2 text-right tabular-nums">
                              {jb.valid_pages} / {jb.effective_max_pages}
                            </td>
                            <td className="p-2 text-right tabular-nums">{jb.ads_found}</td>
                            <td className="p-2">
                              <StatusBadge status={jb.status} />{' '}
                              <span className="text-slate-500 ml-1">
                                {jb.skip_reason ?? jb.stop_reason ?? ''}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==============================================================
              6. SYNC & EXPORT (Local Mode State + Date Range + Diagnostics)
             ============================================================== */}
          {activeTab === 'sync_export' && (
            <div className="space-y-4">
              {/* Date Range Export Panel */}
              <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold">
                      CSV / JSON / ZIP & Diagnostics Export
                    </h3>
                    <p className="text-xs text-slate-500">
                      Last export: {formatShortTime(runtime.last_export_at)} · Supports single day or multi-day range
                    </p>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <span>From</span>
                    <input
                      type="date"
                      value={exportStartDate}
                      onChange={(e) => setExportStartDate(e.target.value)}
                      className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                    />
                    <span>To</span>
                    <input
                      type="date"
                      value={exportEndDate}
                      onChange={(e) => setExportEndDate(e.target.value)}
                      className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void handleExport('zip')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
                  >
                    <Download size={12} /> Download Full ZIP Bundle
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
                    onClick={() => void handleExport('json', 'diagnostics')}
                    className="px-2.5 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700 font-medium"
                  >
                    Diagnostics JSON
                  </button>
                </div>
              </div>

              {/* Dedicated Local Mode vs Backend Sync State */}
              {!settings.backend_enabled ? (
                <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold">Local Only Mode Active</h3>
                      <StatusBadge status="local_only" />
                    </div>
                    <p className="text-xs text-slate-500 mt-1">
                      <b>{(syncState?.backlog.local_only ?? syncBacklog.local_only).toLocaleString()}</b>{' '}
                      observations are safely stored in local IndexedDB (`local_only`) for CSV/ZIP export.
                      Enable Backend Integration in Settings when ready to upload to Merch Research.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab('settings')}
                    className="px-3 py-1.5 text-xs font-medium rounded border border-slate-300 dark:border-slate-700"
                  >
                    Configure Backend
                  </button>
                </div>
              ) : (
                <div className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold">
                        Merch Research Backend Sync ({settings.backend_base_url})
                      </h3>
                      <p className="text-xs text-slate-500">
                        Last successful sync: {formatShortTime(runtime.last_sync_at)} · Last
                        heartbeat: {formatShortTime(runtime.last_heartbeat_at)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSyncNow()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
                    >
                      <RefreshCw size={12} /> Sync Now
                    </button>
                  </div>

                  {/* 7-State Sync Breakdown */}
                  <div className="grid grid-cols-3 md:grid-cols-6 gap-2">
                    <KpiCard
                      label="Ready to Sync"
                      value={(syncState?.backlog.ready_to_sync ?? syncBacklog.ready_to_sync).toLocaleString()}
                    />
                    <KpiCard
                      label="Queued"
                      value={(syncState?.backlog.queued ?? syncBacklog.queued).toLocaleString()}
                    />
                    <KpiCard
                      label="Uploading"
                      value={(syncState?.backlog.uploading ?? syncBacklog.uploading).toLocaleString()}
                    />
                    <KpiCard
                      label="Synced"
                      value={(syncState?.backlog.synced ?? syncBacklog.synced).toLocaleString()}
                      tone="emerald"
                    />
                    <KpiCard
                      label="Retry Scheduled"
                      value={(syncState?.backlog.retry_scheduled ?? syncBacklog.retry_scheduled).toLocaleString()}
                      tone="amber"
                    />
                    <KpiCard
                      label="Failed"
                      value={(syncState?.backlog.failed ?? syncBacklog.failed).toLocaleString()}
                      tone="rose"
                    />
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
                        <tr>
                          <th className="py-2 px-3 font-medium">Batch ID</th>
                          <th className="py-2 px-3 font-medium">Items</th>
                          <th className="py-2 px-3 font-medium">Status</th>
                          <th className="py-2 px-3 font-medium">Attempts</th>
                          <th className="py-2 px-3 font-medium">Next Retry</th>
                          <th className="py-2 px-3 font-medium">Last Error</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {!syncState || syncState.batches.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="py-6 text-center text-slate-500">
                              No sync batches queued.
                            </td>
                          </tr>
                        ) : (
                          syncState.batches.map((b) => (
                            <tr key={b.batch_id}>
                              <td className="py-1.5 px-3 font-mono text-[11px]">{b.batch_id}</td>
                              <td className="py-1.5 px-3 tabular-nums">
                                {b.observation_keys.length}
                              </td>
                              <td className="py-1.5 px-3">
                                <StatusBadge status={b.status} />
                              </td>
                              <td className="py-1.5 px-3 tabular-nums">{b.attempt_count}</td>
                              <td className="py-1.5 px-3 text-slate-500">
                                {formatShortTime(b.next_retry_at)}
                              </td>
                              <td className="py-1.5 px-3 text-rose-600 truncate max-w-xs">
                                {b.last_error ?? '—'}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ==============================================================
              7. LOGS (Search, Level, Round, Target, Code & Diagnostics Export)
             ============================================================== */}
          {activeTab === 'logs' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-slate-900 p-3 border border-slate-200 dark:border-slate-800 rounded">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(['ALL', 'info', 'warn', 'error', 'safety'] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setLogLevelFilter(lvl)}
                      className={`px-2 py-1 text-xs font-medium rounded border ${
                        logLevelFilter === lvl
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-emerald-600 dark:border-emerald-600'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {lvl.toUpperCase()}
                    </button>
                  ))}

                  <input
                    value={logSearch}
                    onChange={(e) => setLogSearch(e.target.value)}
                    placeholder="Search log message..."
                    className="text-xs px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 bg-transparent w-44 ml-1"
                  />

                  <input
                    type="number"
                    min={1}
                    value={logRoundFilter}
                    onChange={(e) => setLogRoundFilter(e.target.value)}
                    placeholder="Round #"
                    className="text-xs px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-transparent w-24"
                  />

                  <select
                    value={logTargetFilter}
                    onChange={(e) => setLogTargetFilter(e.target.value)}
                    className="text-xs px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="">All Targets</option>
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>

                  <input
                    value={logCodeFilter}
                    onChange={(e) => setLogCodeFilter(e.target.value)}
                    placeholder="Error Code"
                    className="text-xs px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-transparent w-32 font-mono"
                  />
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleExport('json', 'diagnostics')}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-slate-200 dark:border-slate-700"
                  >
                    <Download size={12} /> Export Diagnostics
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await sendCollectorCommand({ type: 'CLEAR_LOGS' });
                      await loadActiveTabData();
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-slate-200 dark:border-slate-700"
                  >
                    <Trash2 size={12} /> Clear
                  </button>
                </div>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 px-3 font-medium">Timestamp</th>
                      <th className="py-2 px-3 font-medium">Level</th>
                      <th className="py-2 px-3 font-medium">Round</th>
                      <th className="py-2 px-3 font-medium">Code</th>
                      <th className="py-2 px-3 font-medium">Message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {logs.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-slate-500">
                          No log entries match current filters.
                        </td>
                      </tr>
                    ) : (
                      logs.map((log, i) => (
                        <tr key={log.id ?? i}>
                          <td className="py-1.5 px-3 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                            {formatShortTime(log.timestamp)}
                          </td>
                          <td className="py-1.5 px-3">
                            <StatusBadge status={log.level} />
                          </td>
                          <td className="py-1.5 px-3 tabular-nums text-slate-500">
                            {log.round_number ? `#${log.round_number}` : '—'}
                          </td>
                          <td className="py-1.5 px-3 font-mono text-[11px]">{log.code}</td>
                          <td className="py-1.5 px-3">{log.message}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ==============================================================
              8. SETTINGS (Preserves Draft State Across Navigation!)
             ============================================================== */}
          {activeTab === 'settings' && settingsDraft && settingsBaseline && (
            <SettingsPanel
              draft={settingsDraft}
              savedBaseline={settingsBaseline}
              onDraftChange={setSettingsDraft}
              storage={storage}
              feasibility={feasibility}
              onSaved={async (fresh) => {
                setSettingsBaseline(fresh);
                setSettingsDraft(fresh);
                await loadActiveTabData();
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}
