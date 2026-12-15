import type { BatchTestState } from '../core/scheduler';
import {
  sendBackgroundRequest,
  type RuntimeEventMessage,
  type TabInspectionState,
} from '../core/messaging';
import {
  downloadSessionCsv,
  downloadSessionZip,
} from '../exporters/download';
import {
  applySnapshotRetention,
  deleteSession,
  getSession,
  getSessionLogs,
  getSettings,
  getStorageDiagnostics,
  listSchedules,
  listSessions,
  saveSettings,
  setActiveSnapshotId,
  type StorageDiagnostics,
} from '../storage/repositories';
import {
  DEFAULT_PAGE_LIMIT,
  DEFAULT_SETTINGS,
  EXTRACTOR_VERSION,
  SCHEMA_VERSION,
  type ActivityLogEntry,
  type CaptureMode,
  type CollectionSession,
  type CollectorSettings,
  type QualityGrade,
  type ScheduleIntervalType,
  type ScheduleJobConfig,
  type SupportedSchemaVersion,
} from '../types/models';
import {
  escapeHtml,
  formatBytes,
  formatDateTime,
  formatShortTime,
} from './utils';
import { createSyncScreen } from './sync-screen';

type ActiveScreenName = 'collector' | 'schedule' | 'history' | 'sync' | 'logs';
type LogFilterMode = 'all' | 'warnings_errors' | 'quality' | 'extraction' | 'scheduler';

export interface MountAppOptions {
  mode: 'popup' | 'sidepanel';
}

const REDBUBBLE_CATEGORY_PRESETS: Array<{ label: string; url: string }> = [
  {
    label: 'T-Shirts (Trending)',
    url: 'https://www.redbubble.com/shop/t-shirts?iaCode=u-tees&sortOrder=trending',
  },
  {
    label: 'T-Shirts (Trending + Mature)',
    url: 'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true',
  },
  {
    label: 'All Departments (Trending)',
    url: 'https://www.redbubble.com/shop?iaCode=all-departments&sortOrder=trending',
  },
  {
    label: 'Stickers (Trending)',
    url: 'https://www.redbubble.com/shop/stickers?iaCode=all-stickers&sortOrder=trending',
  },
  {
    label: 'Hoodies & Sweatshirts (Trending)',
    url: 'https://www.redbubble.com/shop/sweatshirts?iaCode=u-sweatshirts&sortOrder=trending',
  },
];

export function mountMerchCollectorApp(
  root: HTMLElement,
  options: MountAppOptions,
): void {
  let currentScreen: ActiveScreenName = 'collector';
  let tabInspection: TabInspectionState | null = null;
  let currentSession: CollectionSession | null = null;
  let logs: ActivityLogEntry[] = [];
  let historySessions: CollectionSession[] = [];
  let schedules: ScheduleJobConfig[] = [];
  let batchState: BatchTestState | null = null;
  let settings: CollectorSettings = { ...DEFAULT_SETTINGS };
  let diagnostics: StorageDiagnostics | null = null;

  // Collector controls
  let selectedMode: CaptureMode = 'multi_assisted';
  let pageLimitInput = DEFAULT_PAGE_LIMIT;
  let formInitializedFromSettings = false;

  // Logs & History UI states
  let logFilter: LogFilterMode = 'all';
  let logScopeSessionOnly = false;
  let expandedLogIds = new Set<number>();
  let expandedHistorySnapshotIds = new Set<string>();
  let showRuntimeSettingsOnSchedule = false;

  let bannerMessage: { type: 'error' | 'info' | 'success'; text: string } | null =
    null;
  let isBusy = false;
  let confirmDeleteId: string | null = null;

  const syncScreen = createSyncScreen({ root, setBanner, reload: loadAllData });

  const supportsSidePanel =
    options.mode === 'popup' &&
    typeof chrome !== 'undefined' &&
    Boolean(
      (chrome as unknown as { sidePanel?: { open?: unknown } }).sidePanel?.open,
    );

  // Support URL hash / query param deep-linking for UI review & screenshots (e.g. ?tab=schedule)
  try {
    const initialTab = new URLSearchParams(window.location.search).get('tab');
    if (
      initialTab === 'collector' ||
      initialTab === 'schedule' ||
      initialTab === 'history' ||
      initialTab === 'sync' ||
      initialTab === 'logs'
    ) {
      currentScreen = initialTab;
    }
  } catch {
    // ignore
  }

  async function loadAllData(): Promise<void> {
    settings = await getSettings();
    if (!formInitializedFromSettings) {
      selectedMode = settings.default_capture_mode;
      pageLimitInput = settings.default_page_limit;
      formInitializedFromSettings = true;
    }

    const tabRes = await sendBackgroundRequest<TabInspectionState>({
      type: 'BG_GET_TAB_STATE',
    });

    if (tabRes.ok && tabRes.data) {
      tabInspection = tabRes.data;
      currentSession = tabRes.data.activeSession;
    } else {
      const all = await listSessions();
      currentSession = all[0] ?? null;
    }

    if (currentSession) {
      currentSession =
        (await getSession(currentSession.snapshot_id)) ?? currentSession;
    }

    if (currentScreen === 'schedule') {
      schedules = await listSchedules();
      const bRes = await sendBackgroundRequest<BatchTestState | null>({
        type: 'BG_GET_BATCH_STATE',
      });
      batchState = bRes.ok ? (bRes.data ?? null) : null;
    } else if (currentScreen === 'history') {
      [historySessions, diagnostics] = await Promise.all([
        listSessions(),
        getStorageDiagnostics(),
      ]);
    } else if (currentScreen === 'sync') {
      await syncScreen.load();
    } else if (currentScreen === 'logs') {
      logs = await getSessionLogs(
        logScopeSessionOnly ? (currentSession?.snapshot_id ?? null) : null,
        200,
      );
    } else {
      logs = await getSessionLogs(currentSession?.snapshot_id ?? null, 15);
    }

    render();
  }

  function setBanner(
    type: 'error' | 'info' | 'success',
    text: string,
    autoClearMs = 4500,
  ): void {
    bannerMessage = { type, text };
    render();
    if (autoClearMs > 0) {
      setTimeout(() => {
        if (bannerMessage?.text === text) {
          bannerMessage = null;
          if (!(currentScreen === 'sync' && syncScreen.isEditing())) render();
        }
      }, autoClearMs);
    }
  }

  function renderQualityBadge(grade: QualityGrade | undefined): string {
    if (!grade) {
      return `<span class="inline-block whitespace-nowrap shrink-0 border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 rounded-sm">PENDING</span>`;
    }
    const styles: Record<QualityGrade, string> = {
      verified: 'border-emerald-300 bg-emerald-50 text-emerald-800',
      degraded: 'border-amber-300 bg-amber-50 text-amber-900',
      invalid: 'border-red-300 bg-red-50 text-red-800',
    };
    const labels: Record<QualityGrade, string> = {
      verified: 'VERIFIED',
      degraded: 'DEGRADED',
      invalid: 'INVALID',
    };
    return `<span class="inline-block whitespace-nowrap shrink-0 border px-1.5 py-0.5 text-[11px] font-semibold tracking-wide rounded-sm ${styles[grade]}">${labels[grade]}</span>`;
  }

  function renderStatusBadge(status: string): string {
    const map: Record<string, string> = {
      running: 'border-blue-300 bg-blue-50 text-blue-800',
      paused: 'border-amber-300 bg-amber-50 text-amber-900',
      paused_blocked: 'border-red-400 bg-red-50 text-red-900',
      completed: 'border-emerald-300 bg-emerald-50 text-emerald-800',
      failed: 'border-red-300 bg-red-50 text-red-800',
    };
    const cls = map[status] ?? 'border-slate-300 bg-slate-100 text-slate-700';
    const label =
      status === 'paused_blocked' ? 'BLOCKED' : status.toUpperCase();
    return `<span class="inline-block whitespace-nowrap shrink-0 border px-1.5 py-0.5 text-[11px] font-semibold tracking-wide rounded-sm ${cls}">${escapeHtml(label)}</span>`;
  }

  function renderHeader(): string {
    const navBtn = (id: ActiveScreenName, label: string) => {
      const active = currentScreen === id;
      return `<button
        type="button"
        data-nav-tab="${id}"
        class="px-2.5 py-2 text-[13px] font-medium border-b-2 transition-colors ${
          active
            ? 'border-slate-900 text-slate-900'
            : 'border-transparent text-slate-500 hover:text-slate-800'
        }"
      >${label}</button>`;
    };

    return `
      <header class="border-b border-slate-200 bg-slate-50 px-3 pt-2.5">
        <div class="flex items-center justify-between pb-1.5">
          <div class="flex items-center gap-2">
            <span class="inline-block h-2.5 w-2.5 rounded-sm bg-slate-900"></span>
            <h1 class="text-[14px] font-semibold tracking-tight text-slate-900">Merch Collector</h1>
            <span class="border border-slate-300 bg-white px-1.5 py-0.5 text-[11px] font-mono text-slate-600 rounded-sm">v${chrome.runtime.getManifest().version}</span>
          </div>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              data-action="refresh"
              title="Refresh operational state"
              class="border border-slate-300 bg-white px-2 py-0.5 text-[12px] text-slate-700 hover:bg-slate-100 rounded-sm"
            >Refresh</button>
            ${
              supportsSidePanel
                ? `<button
                    type="button"
                    data-action="open-sidepanel"
                    title="Dock persistent Side Panel beside Redbubble"
                    class="border border-slate-900 bg-slate-900 px-2 py-0.5 text-[12px] text-white hover:bg-slate-800 rounded-sm"
                  >Side Panel ↗</button>`
                : ''
            }
          </div>
        </div>
        <nav class="flex gap-1 -mb-px">
          ${navBtn('collector', 'Collector')}
          ${navBtn('schedule', 'Schedule')}
          ${navBtn('history', 'History')}
          ${navBtn('sync', 'Sync')}
          ${navBtn('logs', 'Logs')}
        </nav>
      </header>
    `;
  }

  function renderBanner(): string {
    if (!bannerMessage) return '';
    const styles =
      bannerMessage.type === 'error'
        ? 'border-red-300 bg-red-50 text-red-900'
        : bannerMessage.type === 'success'
          ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
          : 'border-slate-300 bg-slate-50 text-slate-800';
    return `
      <div class="mx-3 mt-2.5 border px-2.5 py-1.5 text-[12px] rounded flex items-start justify-between gap-2 ${styles}">
        <span>${escapeHtml(bannerMessage.text)}</span>
        <button type="button" data-action="dismiss-banner" class="font-semibold opacity-70 hover:opacity-100">×</button>
      </div>
    `;
  }

  function renderCollectorScreen(): string {
    const val = tabInspection?.validation;
    const ctx = val?.context;

    let sourceBadge = `<span class="border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 rounded-sm">Idle / No Target</span>`;
    if (val?.blocked) {
      sourceBadge = `<span class="border border-red-400 bg-red-50 px-1.5 py-0.5 text-[11px] font-semibold text-red-800 rounded-sm">BLOCKED (${escapeHtml(val.blockReason)})</span>`;
    } else if (val?.valid && val.isTrending) {
      sourceBadge = `<span class="border border-emerald-300 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800 rounded-sm">Redbubble Trending</span>`;
    } else if (val?.valid) {
      sourceBadge = `<span class="border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900 rounded-sm">Redbubble (${escapeHtml(ctx?.sort_type || 'Listing')})</span>`;
    }

    const canCaptureTab = Boolean(
      tabInspection?.tabId &&
        val &&
        !val.blocked &&
        (val.valid || val.isCollectibleListing),
    );
    const statusNote =
      tabInspection?.error ||
      val?.message ||
      'Open a Redbubble Trending listing page to collect ranking observations.';
    const showOpenTrendingHelper = !val?.blocked && (!val?.valid || !val?.isTrending);

    return `
      <div class="p-3 space-y-2.5">
        <!-- Source & Context Strip -->
        <section class="border border-slate-200 p-2.5 rounded-md space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-[12px] font-semibold uppercase tracking-wider text-slate-500">Target Context</span>
            ${sourceBadge}
          </div>

          <div class="grid grid-cols-4 gap-1.5 bg-slate-50 border border-slate-200 p-2 rounded text-[12px]">
            <div>
              <div class="text-[11px] text-slate-500">Market</div>
              <div class="font-semibold text-slate-900 truncate">${escapeHtml(ctx ? `${ctx.country} (${ctx.currency})` : '—')}</div>
            </div>
            <div>
              <div class="text-[11px] text-slate-500">Category</div>
              <div class="font-semibold text-slate-900 truncate" title="${escapeHtml(ctx?.category || '')}">${escapeHtml(ctx?.category || '—')}</div>
            </div>
            <div>
              <div class="text-[11px] text-slate-500">Sort</div>
              <div class="font-semibold text-slate-900 truncate">${escapeHtml(ctx?.sort_type || '—')}</div>
            </div>
            <div>
              <div class="text-[11px] text-slate-500">Page</div>
              <div class="font-semibold text-slate-900 tabular-nums">${ctx ? ctx.page : '—'}</div>
            </div>
          </div>

          <div class="flex items-center justify-between gap-2 text-[12px]">
            <span class="${val?.blocked ? 'text-red-700 font-medium' : 'text-slate-600'}">${escapeHtml(statusNote)}</span>
            ${
              showOpenTrendingHelper
                ? `<button
                    type="button"
                    data-action="open-trending-grid"
                    class="shrink-0 border border-slate-300 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-800 hover:bg-slate-100 rounded-sm"
                  >Open Trending Grid ↗</button>`
                : ''
            }
          </div>
        </section>

        <!-- Start / Capture Bar -->
        <section class="border border-slate-200 p-2.5 rounded-md space-y-2">
          <div class="grid grid-cols-12 gap-2">
            <div class="col-span-8">
              <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Capture Mode</label>
              <select
                id="capture-mode-select"
                class="w-full border border-slate-300 bg-white px-2 py-1.5 text-[13px] text-slate-900 rounded-sm focus:border-slate-900 focus:outline-none"
              >
                <option value="current_page" ${selectedMode === 'current_page' ? 'selected' : ''}>Capture Current Page</option>
                <option value="multi_assisted" ${selectedMode === 'multi_assisted' ? 'selected' : ''}>Multi-page (Assisted Click)</option>
                <option value="multi_auto" ${selectedMode === 'multi_auto' ? 'selected' : ''}>Multi-page (Auto-navigate${settings.allow_auto_navigation ? '' : ' · Off'})</option>
              </select>
            </div>
            <div class="col-span-4">
              <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Target Pages</label>
              <input
                id="page-limit-input"
                type="number"
                min="1"
                max="200"
                value="${selectedMode === 'current_page' ? 1 : pageLimitInput}"
                ${selectedMode === 'current_page' ? 'disabled' : ''}
                class="w-full border border-slate-300 bg-white px-2 py-1.5 text-[13px] text-slate-900 tabular-nums rounded-sm disabled:bg-slate-100 disabled:text-slate-400 focus:border-slate-900 focus:outline-none"
              />
            </div>
          </div>

          <button
            type="button"
            data-action="start-collection"
            ${!canCaptureTab || isBusy ? 'disabled' : ''}
            class="w-full border border-slate-900 bg-slate-900 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-slate-800 disabled:border-slate-300 disabled:bg-slate-200 disabled:text-slate-500 rounded-sm"
          >
            ${
              selectedMode === 'current_page'
                ? 'Capture Current Page (New Snapshot)'
                : selectedMode === 'multi_auto'
                  ? `Start ${pageLimitInput}-Page Auto Snapshot`
                  : `Start ${pageLimitInput}-Page Assisted Snapshot (Manual Click)`
            }
          </button>
        </section>

        ${currentSession ? renderActiveSessionOperationalPanel(canCaptureTab, ctx?.page ?? null) : ''}
      </div>
    `;
  }

  function renderActiveSessionOperationalPanel(
    canCaptureTab: boolean,
    openPageNumber: number | null,
  ): string {
    const s = currentSession!;
    const pageList = Object.values(s.pages).sort((a, b) => a.page - b.page);
    const completedPages = pageList.filter((p) => p.status === 'completed').length;
    const progressPct =
      s.target_pages > 0
        ? Math.min(100, Math.round((completedPages / s.target_pages) * 100))
        : 0;

    const q = s.quality_summary;
    const dupRatePct = (
      (q?.duplicate_rate ??
        s.duplicate_rate ??
        (s.total_records > 0 ? s.duplicate_count / s.total_records : 0)) * 100
    ).toFixed(1);

    const isRunning = s.status === 'running';
    const isPaused = s.status === 'paused' || s.status === 'paused_blocked';
    const isFinished = s.status === 'completed' || s.status === 'failed';

    return `
      <section class="border border-slate-300 bg-white p-2.5 rounded-md space-y-2.5">
        <!-- Session Header -->
        <div class="flex items-center justify-between gap-1.5 flex-wrap">
          <div>
            <div class="text-[11px] font-mono text-slate-500">${escapeHtml(s.snapshot_id)}</div>
            <div class="text-[13px] font-semibold text-slate-900">${escapeHtml(s.country)} · ${escapeHtml(s.category)} <span class="font-normal text-slate-500">[${escapeHtml(s.sort_type)}]</span></div>
          </div>
          <div class="flex items-center gap-1.5">
            ${renderQualityBadge(q?.grade)}
            ${renderStatusBadge(s.status)}
          </div>
        </div>

        ${
          s.status === 'paused_blocked'
            ? `<div class="border border-red-300 bg-red-50 px-2 py-1.5 text-[12px] text-red-900 rounded">
                Stopped on <strong>${escapeHtml(s.block_reason || 'access restriction')}</strong>. Resolve challenge in browser before resuming.
              </div>`
            : ''
        }

        <!-- Progress Bar -->
        <div>
          <div class="flex justify-between text-[12px] mb-1 tabular-nums">
            <span class="text-slate-600">Progress (${escapeHtml(s.capture_mode)})</span>
            <span class="font-semibold text-slate-900">${completedPages} / ${s.target_pages} pages (${progressPct}%)</span>
          </div>
          <div class="h-1.5 w-full bg-slate-100 border border-slate-200 rounded-sm overflow-hidden">
            <div class="h-full bg-slate-900 transition-all" style="width: ${progressPct}%"></div>
          </div>
        </div>

        <!-- 4 Operational Metrics -->
        <div class="grid grid-cols-4 gap-1.5 text-center">
          <div class="border border-slate-200 bg-slate-50 p-1.5 rounded">
            <div class="text-[11px] text-slate-500">Records</div>
            <div class="text-[14px] font-semibold text-slate-900 tabular-nums">${s.total_records}</div>
          </div>
          <div class="border border-slate-200 bg-slate-50 p-1.5 rounded">
            <div class="text-[11px] text-slate-500">Unique</div>
            <div class="text-[14px] font-semibold text-slate-900 tabular-nums">${s.unique_works}</div>
          </div>
          <div class="border border-slate-200 bg-slate-50 p-1.5 rounded">
            <div class="text-[11px] text-slate-500">Dup Rate</div>
            <div class="text-[14px] font-semibold ${Number(dupRatePct) >= 10 ? 'text-amber-800' : 'text-slate-900'} tabular-nums">${dupRatePct}%</div>
          </div>
          <div class="border border-slate-200 bg-slate-50 p-1.5 rounded">
            <div class="text-[11px] text-slate-500">Page Size</div>
            <div class="text-[14px] font-semibold text-slate-900 tabular-nums">${s.inferred_page_size ?? q?.inferred_page_size ?? '—'}</div>
          </div>
        </div>

        <!-- Data Quality Telemetry Box -->
        ${
          q
            ? `<div class="border border-slate-200 bg-slate-50 px-2.5 py-2 rounded text-[12px] space-y-1">
                <div class="flex items-center justify-between font-medium text-slate-800">
                  <span>Data Quality & Rank Integrity</span>
                  <span class="tabular-nums text-[11px] font-mono">Verified Ranks: ${q.verified_rank_records}/${q.total_records}</span>
                </div>
                <div class="grid grid-cols-3 gap-1 text-[11px] text-slate-600 tabular-nums">
                  <span>Missing Title: <strong>${q.missing_fields_totals.title}</strong></span>
                  <span>Missing Artist: <strong>${q.missing_fields_totals.artist}</strong></span>
                  <span>Missing Price: <strong>${q.missing_fields_totals.price}</strong></span>
                </div>
                ${
                  q.warnings.length > 0
                    ? `<div class="border-t border-slate-200 pt-1 text-[11px] text-amber-900 space-y-0.5">
                        ${q.warnings.map((w) => `<div>• ${escapeHtml(w)}</div>`).join('')}
                      </div>`
                    : `<div class="text-[11px] text-emerald-800">All captured pages passed fingerprint, overlap, and field completeness checks.</div>`
                }
              </div>`
            : ''
        }

        <!-- Page Status Grid -->
        <div>
          <div class="flex items-center justify-between mb-1">
            <span class="text-[11px] font-medium text-slate-600">Page Status & Quality Grid</span>
            ${
              canCaptureTab && !isFinished
                ? `<button
                    type="button"
                    data-action="capture-into-session"
                    data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                    ${isBusy ? 'disabled' : ''}
                    class="border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800 hover:bg-slate-100 rounded-sm"
                  >Capture / Replace Page${openPageNumber ? ` #${openPageNumber}` : ''}</button>`
                : ''
            }
          </div>
          <div class="grid grid-cols-10 gap-1">
            ${pageList
              .map((p) => {
                let cellStyle = 'border-slate-200 bg-slate-50 text-slate-400';
                if (p.status === 'completed') {
                  if (p.quality_grade === 'invalid' || p.is_duplicate_page) {
                    cellStyle = 'border-red-400 bg-red-50 text-red-900 font-semibold';
                  } else if (p.quality_grade === 'degraded') {
                    cellStyle = 'border-amber-400 bg-amber-50 text-amber-900 font-semibold';
                  } else {
                    cellStyle = 'border-emerald-400 bg-emerald-50 text-emerald-900 font-semibold';
                  }
                } else if (p.status === 'failed' || p.status === 'blocked') {
                  cellStyle = 'border-red-400 bg-red-50 text-red-900 font-semibold';
                }
                const ring = openPageNumber === p.page ? 'ring-1 ring-slate-900' : '';
                const overlapPct = p.max_overlap_ratio
                  ? `, max overlap ${(p.max_overlap_ratio * 100).toFixed(0)}% (P${p.max_overlap_page})`
                  : '';
                const tip = `Page ${p.page}: ${p.status} (${p.record_count} cards${overlapPct})${
                  p.warnings?.length ? ` | ${p.warnings.join('; ')}` : ''
                }${p.error ? ` | ${p.error}` : ''}`;

                return `<div
                  title="${escapeHtml(tip)}"
                  class="border py-1 text-center text-[11px] tabular-nums rounded-sm ${cellStyle} ${ring}"
                >${p.page}</div>`;
              })
              .join('')}
          </div>
        </div>

        <!-- Operational Controls & Export -->
        <div class="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-200 flex-wrap">
          <div class="flex gap-1.5">
            ${
              isRunning
                ? `<button
                    type="button"
                    data-action="pause-session"
                    data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                    class="border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-medium text-slate-800 hover:bg-slate-100 rounded-sm"
                  >Pause</button>`
                : ''
            }
            ${
              isPaused
                ? `<button
                    type="button"
                    data-action="resume-session"
                    data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                    class="border border-slate-900 bg-slate-900 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-slate-800 rounded-sm"
                  >Resume</button>`
                : ''
            }
            ${
              !isFinished
                ? `<button
                    type="button"
                    data-action="finish-session"
                    data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                    class="border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-medium text-slate-800 hover:bg-slate-100 rounded-sm"
                  >Finish</button>`
                : `<span class="text-[11px] text-slate-500 self-center">Done ${escapeHtml(formatShortTime(s.finished_at))}</span>`
            }
          </div>

          <div class="flex gap-1.5">
            <button
              type="button"
              data-action="export-csv"
              data-snapshot-id="${escapeHtml(s.snapshot_id)}"
              ${s.total_records === 0 ? 'disabled' : ''}
              title="Export products.csv (Schema v${settings.csv_schema_version})"
              class="border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-40 rounded-sm"
            >CSV (v${escapeHtml(settings.csv_schema_version)})</button>
            <button
              type="button"
              data-action="export-zip"
              data-snapshot-id="${escapeHtml(s.snapshot_id)}"
              ${s.total_records === 0 ? 'disabled' : ''}
              title="Export ZIP containing products.csv, pages.csv, and manifest.json"
              class="border border-slate-900 bg-slate-900 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-slate-800 disabled:opacity-40 rounded-sm"
            >Export ZIP</button>
          </div>
        </div>
      </section>
    `;
  }

  function renderScheduleScreen(): string {
    const defaultBatchUrl =
      tabInspection?.url && tabInspection.url.includes('redbubble.com/shop')
        ? tabInspection.url
        : 'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true';

    return `
      <div class="p-3 space-y-3">
        <!-- 5-Session Consecutive Cloudflare Stability Runner -->
        <section class="border border-slate-300 bg-white p-2.5 rounded-md space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-[12px] font-semibold uppercase tracking-wider text-slate-700">Consecutive Cloudflare Check</span>
            ${
              batchState?.active
                ? `<span class="border border-blue-300 bg-blue-50 px-1.5 py-0.5 text-[11px] font-semibold text-blue-800 rounded-sm">RUNNING ${batchState.currentRunIndex}/${batchState.totalSessions}</span>`
                : batchState?.haltedByChallenge
                  ? `<span class="border border-red-300 bg-red-50 px-1.5 py-0.5 text-[11px] font-semibold text-red-800 rounded-sm">CF BLOCKED</span>`
                  : batchState?.finishedAt
                    ? `<span class="border border-emerald-300 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800 rounded-sm">FINISHED (${batchState.runs.length}/${batchState.totalSessions})</span>`
                    : `<span class="text-[11px] text-slate-500">Halts on CF/CAPTCHA</span>`
            }
          </div>

          <form id="batch-test-form" class="space-y-2">
            <div>
              <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Test URL</label>
              <input
                name="batch_target_url"
                type="url"
                required
                value="${escapeHtml(batchState?.targetUrl || defaultBatchUrl)}"
                class="w-full border border-slate-300 px-2 py-1 text-[11px] font-mono rounded-sm"
              />
            </div>
            <div class="grid grid-cols-3 gap-2">
              <div>
                <label class="block text-[11px] text-slate-600 mb-0.5">Sessions</label>
                <input name="batch_sessions" type="number" min="1" max="20" value="${batchState?.totalSessions ?? 5}" class="w-full border border-slate-300 px-2 py-1 text-[12px] tabular-nums rounded-sm" />
              </div>
              <div>
                <label class="block text-[11px] text-slate-600 mb-0.5">Pages / Run</label>
                <input name="batch_pages" type="number" min="1" max="50" value="${batchState?.pagesPerSession ?? 5}" class="w-full border border-slate-300 px-2 py-1 text-[12px] tabular-nums rounded-sm" />
              </div>
              <div>
                <label class="block text-[11px] text-slate-600 mb-0.5">Cooldown (s)</label>
                <input name="batch_cooldown" type="number" min="3" max="300" value="${batchState?.cooldownSeconds ?? 15}" class="w-full border border-slate-300 px-2 py-1 text-[12px] tabular-nums rounded-sm" />
              </div>
            </div>
            <div class="flex gap-1.5">
              ${
                batchState?.active
                  ? `<button type="button" data-action="stop-batch-test" class="w-full border border-red-600 bg-red-600 py-1.5 text-[12px] font-medium text-white rounded-sm">Stop Batch Test</button>`
                  : `<button type="submit" class="w-full border border-slate-900 bg-slate-900 py-1.5 text-[12px] font-medium text-white hover:bg-slate-800 rounded-sm">Run 5-Session Cloudflare Check</button>`
              }
            </div>
          </form>

          ${
            batchState && batchState.runs.length > 0
              ? `<div class="border border-slate-200 bg-slate-50 p-2 rounded text-[11px] space-y-1 font-mono">
                  ${batchState.runs
                    .map(
                      (r) =>
                        `<div class="${r.status === 'blocked' ? 'text-red-700 font-semibold' : 'text-slate-700'}">#${r.runIndex}: ${escapeHtml(r.status.toUpperCase())} · ${r.completedPages}p · ${r.totalRecords} rows${r.blockReason ? ` (${escapeHtml(r.blockReason)})` : ''}</div>`,
                    )
                    .join('')}
                  ${batchState.haltReason ? `<div class="text-red-800 font-sans pt-0.5">${escapeHtml(batchState.haltReason)}</div>` : ''}
                </div>`
              : ''
          }
        </section>

        <!-- Create 24/7 Schedule Form -->
        <section class="border border-slate-200 p-2.5 rounded-md space-y-2.5">
          <div class="flex items-center justify-between">
            <span class="text-[12px] font-semibold uppercase tracking-wider text-slate-500">24/7 Ubuntu Chrome Scheduler</span>
            <span class="text-[11px] text-slate-500">Persistent Alarms · No Overlap</span>
          </div>

          <form id="schedule-create-form" class="space-y-2">
            <div class="grid grid-cols-12 gap-2">
              <div class="col-span-7">
                <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Category Preset (Redbubble)</label>
                <select
                  name="preset_url"
                  id="schedule-preset-select"
                  class="w-full border border-slate-300 bg-white px-2 py-1 text-[12px] rounded-sm"
                >
                  ${REDBUBBLE_CATEGORY_PRESETS.map(
                    (p) =>
                      `<option value="${escapeHtml(p.url)}" data-label="${escapeHtml(p.label)}">${escapeHtml(p.label)}</option>`,
                  ).join('')}
                </select>
              </div>
              <div class="col-span-5">
                <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Target Pages</label>
                <input
                  name="target_pages"
                  type="number"
                  min="1"
                  max="100"
                  value="20"
                  class="w-full border border-slate-300 px-2 py-1 text-[12px] tabular-nums rounded-sm"
                />
              </div>
            </div>

            <div>
              <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Target Listing URL</label>
              <input
                name="target_url"
                id="schedule-url-input"
                type="url"
                required
                value="${escapeHtml(REDBUBBLE_CATEGORY_PRESETS[0]!.url)}"
                class="w-full border border-slate-300 px-2 py-1 text-[12px] font-mono rounded-sm"
              />
            </div>

            <div class="grid grid-cols-3 gap-2">
              <div>
                <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Cadence</label>
                <select
                  name="interval_type"
                  class="w-full border border-slate-300 bg-white px-2 py-1 text-[12px] rounded-sm"
                >
                  <option value="interval_minutes">Every N mins</option>
                  <option value="daily_time">Daily (UTC)</option>
                </select>
              </div>
              <div>
                <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Mins / HH:MM</label>
                <input
                  name="cadence_value"
                  type="text"
                  value="360"
                  placeholder="360 or 02:00"
                  class="w-full border border-slate-300 px-2 py-1 text-[12px] font-mono rounded-sm"
                />
              </div>
              <div>
                <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Auto Export</label>
                <select
                  name="auto_export_format"
                  class="w-full border border-slate-300 bg-white px-2 py-1 text-[12px] rounded-sm"
                >
                  <option value="zip">ZIP (Full)</option>
                  <option value="csv">CSV Only</option>
                  <option value="none">None</option>
                </select>
              </div>
            </div>

            <div class="grid grid-cols-12 gap-2 items-center pt-0.5">
              <div class="col-span-5">
                <label class="block text-[11px] font-medium text-slate-600 mb-0.5">Retention (Snapshots)</label>
                <input
                  name="retention_max_snapshots"
                  type="number"
                  min="1"
                  max="500"
                  value="50"
                  class="w-full border border-slate-300 px-2 py-1 text-[12px] tabular-nums rounded-sm"
                />
              </div>
              <div class="col-span-7 pt-3">
                <label class="flex items-start gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                  <input name="source_permission_confirmed" type="checkbox" class="mt-0.5" />
                  <span>Source allows automated run (stops on CF/CAPTCHA/429)</span>
                </label>
              </div>
            </div>

            <button
              type="submit"
              class="w-full border border-slate-900 bg-slate-900 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-slate-800 rounded-sm"
            >Add 24/7 Schedule</button>
          </form>
        </section>

        <!-- Active Schedules List -->
        <section class="border border-slate-200 p-2.5 rounded-md space-y-2">
          <div class="text-[12px] font-semibold uppercase tracking-wider text-slate-500">Configured Schedules (${schedules.length})</div>
          ${
            schedules.length === 0
              ? `<div class="text-[12px] text-slate-500 py-2 text-center">No scheduled jobs configured.</div>`
              : `<div class="space-y-2">
                  ${schedules
                    .map(
                      (job) => `
                        <div class="border border-slate-200 p-2 rounded bg-slate-50 space-y-1.5 text-[12px]">
                          <div class="flex items-center justify-between gap-2">
                            <div class="font-semibold text-slate-900 truncate">${escapeHtml(job.name)}</div>
                            <span class="border px-1.5 py-0.5 text-[10px] font-semibold rounded-sm ${
                              job.enabled
                                ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                : 'border-slate-300 bg-white text-slate-600'
                            }">${job.enabled ? 'ENABLED' : 'PAUSED'}</span>
                          </div>
                          <div class="text-[11px] text-slate-600 font-mono truncate">${escapeHtml(job.target_url)}</div>
                          <div class="grid grid-cols-2 gap-1 text-[11px] text-slate-600 tabular-nums">
                            <span>Cadence: <strong>${
                              job.interval_type === 'daily_time'
                                ? `Daily ${escapeHtml(job.daily_time_utc)} UTC`
                                : `Every ${job.interval_minutes}m`
                            }</strong> (${job.target_pages}p)</span>
                            <span>Export: <strong>${escapeHtml(job.auto_export_format.toUpperCase())}</strong> · Keep <strong>${job.retention_max_snapshots}</strong></span>
                            <span>Next: <strong>${escapeHtml(formatDateTime(job.next_run_at))}</strong></span>
                            <span>Last: <strong>${escapeHtml(job.last_status || 'never')}</strong></span>
                          </div>
                          <div class="flex items-center justify-between pt-1 border-t border-slate-200">
                            <div class="flex gap-1.5">
                              <button
                                type="button"
                                data-action="toggle-schedule"
                                data-schedule-id="${escapeHtml(job.id)}"
                                class="border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800 hover:bg-slate-100 rounded-sm"
                              >${job.enabled ? 'Disable' : 'Enable'}</button>
                              <button
                                type="button"
                                data-action="run-schedule-now"
                                data-schedule-id="${escapeHtml(job.id)}"
                                class="border border-slate-900 bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-slate-800 rounded-sm"
                              >Run Now</button>
                            </div>
                            <button
                              type="button"
                              data-action="delete-schedule"
                              data-schedule-id="${escapeHtml(job.id)}"
                              class="border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-red-700 hover:bg-red-50 rounded-sm"
                            >Delete</button>
                          </div>
                        </div>
                      `,
                    )
                    .join('')}
                </div>`
          }
        </section>

        <!-- Runtime & Export Preferences Accordion -->
        <section class="border border-slate-200 p-2.5 rounded-md space-y-2">
          <button
            type="button"
            data-action="toggle-runtime-settings"
            class="w-full flex items-center justify-between text-[12px] font-semibold uppercase tracking-wider text-slate-600"
          >
            <span>Runtime & CSV Schema Settings (v${escapeHtml(settings.csv_schema_version)})</span>
            <span>${showRuntimeSettingsOnSchedule ? '−' : '+'}</span>
          </button>
          ${
            showRuntimeSettingsOnSchedule
              ? `<form id="settings-form" class="space-y-2 pt-1.5 border-t border-slate-200 text-[12px]">
                  <div class="grid grid-cols-3 gap-2">
                    <div>
                      <label class="block text-[11px] text-slate-600 mb-0.5">CSV Schema</label>
                      <select name="csv_schema_version" class="w-full border border-slate-300 bg-white px-2 py-1 rounded-sm">
                        <option value="1.1" ${settings.csv_schema_version === '1.1' ? 'selected' : ''}>v1.1 (Default)</option>
                        <option value="1.0" ${settings.csv_schema_version === '1.0' ? 'selected' : ''}>v1.0 (Legacy)</option>
                      </select>
                    </div>
                    <div>
                      <label class="block text-[11px] text-slate-600 mb-0.5">Page Delay (ms)</label>
                      <input name="auto_nav_delay_ms" type="number" min="1500" step="250" value="${settings.auto_nav_delay_ms}" class="w-full border border-slate-300 px-2 py-1 tabular-nums rounded-sm" />
                    </div>
                    <div>
                      <label class="block text-[11px] text-slate-600 mb-0.5">Default Limit</label>
                      <input name="default_page_limit" type="number" min="1" max="200" value="${settings.default_page_limit}" class="w-full border border-slate-300 px-2 py-1 tabular-nums rounded-sm" />
                    </div>
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <input name="filename_prefix" type="text" value="${escapeHtml(settings.filename_prefix)}" placeholder="Filename prefix" class="border border-slate-300 px-2 py-1 rounded-sm" />
                    <select name="default_capture_mode" class="border border-slate-300 bg-white px-2 py-1 rounded-sm">
                      <option value="multi_assisted" ${settings.default_capture_mode === 'multi_assisted' ? 'selected' : ''}>Default: Assisted</option>
                      <option value="current_page" ${settings.default_capture_mode === 'current_page' ? 'selected' : ''}>Default: Current Page</option>
                      <option value="multi_auto" ${settings.default_capture_mode === 'multi_auto' ? 'selected' : ''}>Default: Auto-nav</option>
                    </select>
                  </div>
                  <label class="flex items-center gap-2 text-[11px] text-slate-700">
                    <input name="allow_auto_navigation" type="checkbox" ${settings.allow_auto_navigation ? 'checked' : ''} />
                    <span>Allow manual Auto-Navigation mode (when permitted by source)</span>
                  </label>
                  <label class="flex items-center gap-2 text-[11px] text-slate-700">
                    <input name="csv_include_utf8_bom" type="checkbox" ${settings.csv_include_utf8_bom ? 'checked' : ''} />
                    <span>Include UTF-8 BOM in CSV exports</span>
                  </label>
                  <button type="submit" class="w-full border border-slate-900 bg-slate-900 py-1 text-[12px] font-medium text-white rounded-sm">Save Preferences</button>
                </form>`
              : ''
          }
        </section>
      </div>
    `;
  }

  function renderHistoryScreen(): string {
    const diag = diagnostics;

    return `
      <div class="p-3 space-y-2.5">
        <!-- Storage & Diagnostics Bar -->
        <section class="border border-slate-200 bg-slate-50 p-2.5 rounded-md space-y-1.5">
          <div class="flex items-center justify-between">
            <span class="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Storage & Diagnostics</span>
            <div class="flex gap-1.5">
              <button
                type="button"
                data-action="prune-retention-now"
                title="Keep latest 50 terminal snapshots"
                class="border border-slate-300 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100 rounded-sm"
              >Prune (>50)</button>
              <button
                type="button"
                data-action="copy-diagnostics"
                class="border border-slate-300 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100 rounded-sm"
              >Copy Diag JSON</button>
            </div>
          </div>
          <div class="grid grid-cols-4 gap-1.5 text-[11px] text-slate-700 tabular-nums">
            <span>Snapshots: <strong>${diag?.sessionCount ?? historySessions.length}</strong></span>
            <span>Records: <strong>${diag?.observationCount ?? 0}</strong></span>
            <span>Schedules: <strong>${diag?.scheduleCount ?? 0}</strong></span>
            <span>Disk: <strong>${formatBytes(diag?.usageBytes ?? null)}</strong></span>
          </div>
        </section>

        ${
          historySessions.length === 0
            ? `<div class="p-6 text-center text-slate-500 text-[13px] border border-slate-200 rounded-md">No snapshots stored yet.</div>`
            : `<div class="space-y-2">
                ${historySessions
                  .map((s) => {
                    const completedPages = Object.values(s.pages).filter(
                      (p) => p.status === 'completed',
                    ).length;
                    const isIncomplete =
                      s.status !== 'completed' &&
                      completedPages < s.target_pages;
                    const isConfirmingDelete = confirmDeleteId === s.snapshot_id;
                    const isExpanded = expandedHistorySnapshotIds.has(
                      s.snapshot_id,
                    );
                    const q = s.quality_summary;
                    const dupPct = (
                      (q?.duplicate_rate ??
                        s.duplicate_rate ??
                        (s.total_records > 0
                          ? s.duplicate_count / s.total_records
                          : 0)) * 100
                    ).toFixed(1);

                    return `
                      <div class="border border-slate-200 p-2.5 rounded-md space-y-2 bg-white">
                        <div class="flex items-start justify-between gap-2">
                          <div>
                            <div class="font-semibold text-[13px] text-slate-900">
                              ${s.synthetic ? 'Test snapshot: ' : ''}${escapeHtml(s.country)} · ${escapeHtml(s.category)} <span class="font-normal text-slate-500">[${escapeHtml(s.sort_type)}]</span>
                            </div>
                            <div class="text-[11px] text-slate-500 font-mono">
                              ${escapeHtml(formatDateTime(s.started_at))} · ${escapeHtml(s.snapshot_id)}
                            </div>
                          </div>
                          <div class="flex items-center gap-1">
                            ${renderQualityBadge(q?.grade)}
                            ${renderStatusBadge(s.status)}
                          </div>
                        </div>

                        <div class="grid grid-cols-4 gap-1 text-[11px] text-slate-700 tabular-nums bg-slate-50 border border-slate-200 px-2 py-1 rounded">
                          <span>Pages: <strong>${completedPages}/${s.target_pages}</strong></span>
                          <span>Rows: <strong>${s.total_records}</strong></span>
                          <span>Unique: <strong>${s.unique_works}</strong></span>
                          <span>Dup: <strong>${dupPct}%</strong></span>
                        </div>

                        ${
                          isExpanded
                            ? `<div class="border border-slate-200 bg-slate-50 p-2 rounded text-[11px] space-y-1 font-mono text-slate-700">
                                <div>Extractor: ${escapeHtml(s.extractor_version)} | Mode: ${escapeHtml(s.capture_mode)} | PageSize: ${s.inferred_page_size ?? 'n/a'}</div>
                                <div>Verified Ranks: ${q?.verified_rank_records ?? 'n/a'} | Unverified Ranks: ${q?.unverified_rank_records ?? 0}</div>
                                <div>Missing -> Title: ${q?.missing_fields_totals.title ?? 0}, Artist: ${q?.missing_fields_totals.artist ?? 0}, Variant: ${q?.missing_fields_totals.product_variant ?? 0}, Price: ${q?.missing_fields_totals.price ?? 0}</div>
                                ${
                                  q?.warnings.length
                                    ? `<div class="text-amber-900 font-sans pt-0.5">${q.warnings.map((w) => `• ${escapeHtml(w)}`).join('<br/>')}</div>`
                                    : ''
                                }
                              </div>`
                            : ''
                        }

                        <div class="flex items-center justify-between gap-1.5">
                          <div class="flex gap-1 flex-wrap">
                            <button
                              type="button"
                              data-action="export-csv"
                              data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                              ${s.total_records === 0 || s.synthetic ? 'disabled' : ''}
                              class="border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-40 rounded-sm"
                            >CSV</button>
                            <button
                              type="button"
                              data-action="export-zip"
                              data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                              ${s.total_records === 0 || s.synthetic ? 'disabled' : ''}
                              class="border border-slate-900 bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-slate-800 disabled:opacity-40 rounded-sm"
                            >ZIP</button>
                            <button
                              type="button"
                              data-action="toggle-history-diag"
                              data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                              class="border border-slate-300 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100 rounded-sm"
                            >${isExpanded ? 'Hide Diag' : 'Diagnostics'}</button>
                            <button
                              type="button"
                              data-action="view-session"
                              data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                              class="border border-slate-300 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100 rounded-sm"
                            >Open</button>
                            ${
                              isIncomplete
                                ? `<button
                                    type="button"
                                    data-action="history-resume"
                                    data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                                    class="border border-slate-900 bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-slate-800 rounded-sm"
                                  >Resume</button>`
                                : ''
                            }
                          </div>

                          <div>
                            ${
                              isConfirmingDelete
                                ? `<button
                                    type="button"
                                    data-action="confirm-delete-session"
                                    data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                                    class="border border-red-600 bg-red-600 px-2 py-0.5 text-[11px] font-medium text-white rounded-sm"
                                  >Confirm</button>`
                                : `<button
                                    type="button"
                                    data-action="ask-delete-session"
                                    data-snapshot-id="${escapeHtml(s.snapshot_id)}"
                                    class="border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-red-700 hover:bg-red-50 rounded-sm"
                                  >Delete</button>`
                            }
                          </div>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
        }
      </div>
    `;
  }

  function renderLogsScreen(): string {
    const filtered = logs.filter((entry) => {
      if (logFilter === 'warnings_errors') {
        return entry.level === 'warn' || entry.level === 'error';
      }
      if (logFilter === 'quality') {
        return entry.category === 'quality' || entry.category === 'validation';
      }
      if (logFilter === 'extraction') {
        return entry.category === 'extraction';
      }
      if (logFilter === 'scheduler') {
        return entry.category === 'scheduler';
      }
      return true;
    });

    const filterPill = (mode: LogFilterMode, label: string) => {
      const active = logFilter === mode;
      return `<button
        type="button"
        data-log-filter="${mode}"
        class="border px-2 py-0.5 text-[11px] font-medium rounded-sm ${
          active
            ? 'border-slate-900 bg-slate-900 text-white'
            : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
        }"
      >${label}</button>`;
    };

    return `
      <div class="p-3 space-y-2.5">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <div class="flex gap-1 flex-wrap">
            ${filterPill('all', 'All')}
            ${filterPill('warnings_errors', 'Warn / Error')}
            ${filterPill('quality', 'Quality')}
            ${filterPill('extraction', 'Extraction')}
            ${filterPill('scheduler', 'Scheduler')}
          </div>
          <label class="flex items-center gap-1 text-[11px] text-slate-600 cursor-pointer">
            <input type="checkbox" id="log-scope-checkbox" ${logScopeSessionOnly ? 'checked' : ''} />
            <span>Active snapshot only</span>
          </label>
        </div>

        <div class="border border-slate-200 rounded-md divide-y divide-slate-100 bg-white max-h-[450px] overflow-y-auto">
          ${
            filtered.length === 0
              ? `<div class="p-6 text-center text-slate-400 text-[12px]">No matching log events.</div>`
              : filtered
                  .map((entry) => {
                    const levelCls =
                      entry.level === 'error'
                        ? 'text-red-800 bg-red-50/40'
                        : entry.level === 'warn'
                          ? 'text-amber-900 bg-amber-50/40'
                          : entry.level === 'success'
                            ? 'text-emerald-900'
                            : 'text-slate-800';
                    const hasDetails = Boolean(entry.details);
                    const expanded =
                      typeof entry.id === 'number' &&
                      expandedLogIds.has(entry.id);

                    return `
                      <div class="p-2 text-[12px] space-y-1 ${levelCls}">
                        <div class="flex items-start justify-between gap-2">
                          <div class="leading-snug">
                            <span class="font-mono text-[11px] text-slate-400">[${escapeHtml(formatShortTime(entry.timestamp))}]</span>
                            ${
                              entry.category
                                ? `<span class="border border-slate-300 bg-white px-1 py-0 text-[10px] font-mono uppercase text-slate-600 rounded-sm mr-1">${escapeHtml(entry.category)}</span>`
                                : ''
                            }
                            ${
                              entry.page
                                ? `<span class="border border-slate-300 bg-slate-50 px-1 py-0 text-[10px] font-mono text-slate-700 rounded-sm mr-1">P${entry.page}</span>`
                                : ''
                            }
                            <span>${escapeHtml(entry.message)}</span>
                          </div>
                          ${
                            hasDetails && typeof entry.id === 'number'
                              ? `<button
                                  type="button"
                                  data-action="toggle-log-details"
                                  data-log-id="${entry.id}"
                                  class="shrink-0 border border-slate-300 bg-white px-1.5 py-0 text-[10px] font-mono text-slate-700 rounded-sm"
                                >${expanded ? 'Hide' : 'Details'}</button>`
                              : ''
                          }
                        </div>
                        ${
                          expanded && entry.details
                            ? `<pre class="border border-slate-200 bg-slate-50 p-1.5 rounded text-[11px] font-mono text-slate-700 overflow-x-auto whitespace-pre-wrap">${escapeHtml(entry.details)}</pre>`
                            : ''
                        }
                      </div>
                    `;
                  })
                  .join('')
          }
        </div>
      </div>
    `;
  }

  function render(): void {
    const bodyContent =
      currentScreen === 'collector'
        ? renderCollectorScreen()
        : currentScreen === 'schedule'
          ? renderScheduleScreen()
          : currentScreen === 'history'
            ? renderHistoryScreen()
            : currentScreen === 'sync'
              ? syncScreen.render()
              : renderLogsScreen();

    root.innerHTML = `
      <div class="min-h-screen flex flex-col bg-white text-slate-900">
        ${renderHeader()}
        ${renderBanner()}
        <main class="flex-1">${bodyContent}</main>
      </div>
    `;
  }

  root.addEventListener('input', (e) => syncScreen.handleInput(e.target as HTMLElement));

  root.addEventListener('change', async (e) => {
    const target = e.target as HTMLElement;
    if (target.id === 'mr-automatic') {
      syncScreen.setAutomatic((target as HTMLInputElement).checked);
      return;
    }
    if (target.id === 'capture-mode-select') {
      selectedMode = (target as HTMLSelectElement).value as CaptureMode;
      render();
    } else if (target.id === 'page-limit-input') {
      const val = Number.parseInt((target as HTMLInputElement).value, 10);
      if (Number.isFinite(val) && val >= 1) {
        pageLimitInput = Math.min(200, val);
      }
    } else if (target.id === 'schedule-preset-select') {
      const sel = target as HTMLSelectElement;
      const urlInput = root.querySelector<HTMLInputElement>('#schedule-url-input');
      if (urlInput && sel.value) {
        urlInput.value = sel.value;
      }
    } else if (target.id === 'log-scope-checkbox') {
      logScopeSessionOnly = (target as HTMLInputElement).checked;
      await loadAllData();
    }
  });

  root.addEventListener('submit', async (e) => {
    const form = e.target as HTMLFormElement;
    if (form.id === 'sync-connection-form') {
      e.preventDefault();
      await syncScreen.test();
      return;
    }

    if (form.id === 'batch-test-form') {
      e.preventDefault();
      const fd = new FormData(form);
      const targetUrl = String(fd.get('batch_target_url') || '').trim();
      const totalSessions = Math.max(1, Number(fd.get('batch_sessions')) || 5);
      const pagesPerSession = Math.max(1, Number(fd.get('batch_pages')) || 5);
      const cooldownSeconds = Math.max(3, Number(fd.get('batch_cooldown')) || 15);

      const res = await sendBackgroundRequest<BatchTestState>({
        type: 'BG_START_BATCH_TEST',
        targetUrl,
        totalSessions,
        pagesPerSession,
        cooldownSeconds,
      });
      if (!res.ok) {
        setBanner('error', res.error || 'Batch test halted.');
      } else {
        setBanner(
          'info',
          `Started ${totalSessions}-session consecutive Cloudflare check.`,
        );
      }
      await loadAllData();
      return;
    }

    if (form.id === 'settings-form') {
      e.preventDefault();
      const fd = new FormData(form);
      settings = await saveSettings({
        csv_schema_version:
          (fd.get('csv_schema_version') as SupportedSchemaVersion) || '1.1',
        default_page_limit:
          Number(fd.get('default_page_limit')) || DEFAULT_PAGE_LIMIT,
        default_capture_mode:
          (fd.get('default_capture_mode') as CaptureMode) || 'multi_assisted',
        allow_auto_navigation: fd.get('allow_auto_navigation') === 'on',
        auto_nav_delay_ms: Number(fd.get('auto_nav_delay_ms')) || 3200,
        filename_prefix: String(
          fd.get('filename_prefix') || 'merch_collector',
        ).trim(),
        csv_include_utf8_bom: fd.get('csv_include_utf8_bom') === 'on',
      });
      selectedMode = settings.default_capture_mode;
      pageLimitInput = settings.default_page_limit;
      setBanner('success', `Saved preferences (CSV schema v${settings.csv_schema_version}).`);
      return;
    }

    if (form.id === 'schedule-create-form') {
      e.preventDefault();
      const fd = new FormData(form);
      const targetUrl = String(fd.get('target_url') || '').trim();
      const intervalType =
        (fd.get('interval_type') as ScheduleIntervalType) || 'interval_minutes';
      const cadenceRaw = String(fd.get('cadence_value') || '360').trim();
      const permissionConfirmed =
        fd.get('source_permission_confirmed') === 'on';

      if (!permissionConfirmed) {
        setBanner(
          'error',
          'Confirm source permission checkbox before enabling automated 24/7 schedules.',
        );
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(targetUrl);
      } catch {
        setBanner('error', 'Invalid Redbubble target URL.');
        return;
      }
      if (!parsedUrl.hostname.endsWith('redbubble.com')) {
        setBanner('error', 'Target URL must be on redbubble.com.');
        return;
      }

      const presetSel = root.querySelector<HTMLSelectElement>(
        '#schedule-preset-select',
      );
      const selectedOption = presetSel?.selectedOptions[0];
      const label =
        selectedOption?.getAttribute('data-label') ||
        parsedUrl.pathname.replace('/shop/', '') ||
        'Redbubble Trending';

      const nowIso = new Date().toISOString();
      const job: ScheduleJobConfig = {
        id: `sched_${Date.now().toString(36)}`,
        name: label,
        enabled: true,
        source: 'redbubble',
        target_url: parsedUrl.href,
        category_label: label,
        sort_type: parsedUrl.searchParams.get('sortOrder') || 'trending',
        target_pages: Math.min(
          100,
          Math.max(1, Number(fd.get('target_pages')) || 20),
        ),
        interval_type: intervalType,
        interval_minutes:
          intervalType === 'interval_minutes'
            ? Math.max(5, Number.parseInt(cadenceRaw, 10) || 360)
            : 1440,
        daily_time_utc:
          intervalType === 'daily_time' && /^\d{1,2}:\d{2}$/.test(cadenceRaw)
            ? cadenceRaw
            : '02:00',
        auto_export_format:
          (fd.get('auto_export_format') as 'none' | 'csv' | 'zip') || 'zip',
        retention_max_snapshots: Math.max(
          1,
          Number(fd.get('retention_max_snapshots')) || 50,
        ),
        source_permission_confirmed: permissionConfirmed,
        created_at: nowIso,
        updated_at: nowIso,
        last_run_at: null,
        last_snapshot_id: null,
        last_status: null,
        next_run_at: null,
      };

      const res = await sendBackgroundRequest<ScheduleJobConfig>({
        type: 'BG_SAVE_SCHEDULE',
        schedule: job,
      });
      if (!res.ok) {
        setBanner('error', res.error || 'Failed to save schedule.');
      } else {
        setBanner('success', `24/7 Schedule "${job.name}" created and alarm armed.`);
      }
      await loadAllData();
    }
  });

  root.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>(
      '[data-nav-tab], [data-action], [data-log-filter]',
    );
    if (!btn) return;

    const navTab = btn.getAttribute('data-nav-tab') as ActiveScreenName | null;
    if (navTab) {
      currentScreen = navTab;
      confirmDeleteId = null;
      await loadAllData();
      return;
    }

    const filterAttr = btn.getAttribute('data-log-filter') as LogFilterMode | null;
    if (filterAttr) {
      logFilter = filterAttr;
      render();
      return;
    }

    const action = btn.getAttribute('data-action');
    const snapshotId = btn.getAttribute('data-snapshot-id') || '';
    const scheduleId = btn.getAttribute('data-schedule-id') || '';

    if (syncScreen.handleAction(action, snapshotId)) return;

    if (action === 'dismiss-banner') {
      bannerMessage = null;
      render();
      return;
    }

    if (action === 'refresh') {
      await loadAllData();
      return;
    }

    if (action === 'stop-batch-test') {
      await sendBackgroundRequest({ type: 'BG_STOP_BATCH_TEST' });
      setBanner('info', 'Stopped consecutive batch test.');
      await loadAllData();
      return;
    }

    if (action === 'toggle-runtime-settings') {
      showRuntimeSettingsOnSchedule = !showRuntimeSettingsOnSchedule;
      render();
      return;
    }

    if (action === 'open-sidepanel') {
      try {
        const win = await chrome.windows.getCurrent();
        if (win.id !== undefined && chrome.sidePanel?.open) {
          await chrome.sidePanel.open({ windowId: win.id });
          window.close();
        }
      } catch (err) {
        setBanner(
          'error',
          err instanceof Error ? err.message : 'Unable to open Side Panel.',
        );
      }
      return;
    }

    if (action === 'open-trending-grid') {
      const defaultTrendingUrl =
        'https://www.redbubble.com/shop/t-shirts?iaCode=u-tees&sortOrder=trending';
      let targetUrl = defaultTrendingUrl;
      if (tabInspection?.url) {
        try {
          const u = new URL(tabInspection.url);
          if (
            u.hostname.endsWith('redbubble.com') &&
            u.pathname.startsWith('/shop/') &&
            !u.pathname.startsWith('/shop/trends') &&
            !u.pathname.startsWith('/shop/ap/')
          ) {
            u.searchParams.set('sortOrder', 'trending');
            u.searchParams.delete('page');
            targetUrl = u.href;
          }
        } catch {
          targetUrl = defaultTrendingUrl;
        }
      }
      if (tabInspection?.tabId) {
        await chrome.tabs.update(tabInspection.tabId, { url: targetUrl });
      } else {
        await chrome.tabs.create({ url: targetUrl });
      }
      setTimeout(() => void loadAllData(), 1200);
      return;
    }

    if (action === 'start-collection') {
      if (!tabInspection?.tabId) {
        setBanner('error', 'No active Redbubble tab found.');
        return;
      }
      const limitInputEl =
        root.querySelector<HTMLInputElement>('#page-limit-input');
      if (limitInputEl && selectedMode !== 'current_page') {
        pageLimitInput = Math.max(
          1,
          Number.parseInt(limitInputEl.value, 10) || DEFAULT_PAGE_LIMIT,
        );
      }

      isBusy = true;
      render();
      const res = await sendBackgroundRequest<CollectionSession>({
        type: 'BG_START_COLLECTION',
        tabId: tabInspection.tabId,
        captureMode: selectedMode,
        targetPages: selectedMode === 'current_page' ? 1 : pageLimitInput,
      });
      isBusy = false;

      if (!res.ok) {
        setBanner('error', res.error || 'Collection failed.');
      } else {
        setBanner('success', 'Page validated and checkpoint committed.');
      }
      await loadAllData();
      return;
    }

    if (action === 'capture-into-session' && snapshotId) {
      if (!tabInspection?.tabId) return;
      isBusy = true;
      render();
      const res = await sendBackgroundRequest<CollectionSession>({
        type: 'BG_CAPTURE_PAGE_NOW',
        tabId: tabInspection.tabId,
        snapshotId,
      });
      isBusy = false;
      if (!res.ok) {
        setBanner('error', res.error || 'Failed to capture open page.');
      } else {
        setBanner('success', 'Checkpoint updated for open page.');
      }
      await loadAllData();
      return;
    }

    if (action === 'pause-session' && snapshotId) {
      await sendBackgroundRequest({ type: 'BG_PAUSE_SESSION', snapshotId });
      await loadAllData();
      return;
    }

    if (action === 'resume-session' && snapshotId) {
      const res = await sendBackgroundRequest({
        type: 'BG_RESUME_SESSION',
        snapshotId,
        tabId: tabInspection?.tabId ?? undefined,
      });
      if (!res.ok && res.error) {
        setBanner('error', res.error);
      }
      await loadAllData();
      return;
    }

    if (action === 'history-resume' && snapshotId) {
      currentScreen = 'collector';
      const res = await sendBackgroundRequest({
        type: 'BG_RESUME_SESSION',
        snapshotId,
        tabId: tabInspection?.tabId ?? undefined,
      });
      if (!res.ok && res.error) {
        setBanner('error', res.error);
      }
      await loadAllData();
      return;
    }

    if (action === 'view-session' && snapshotId) {
      await setActiveSnapshotId(snapshotId);
      currentScreen = 'collector';
      await loadAllData();
      return;
    }

    if (action === 'toggle-history-diag' && snapshotId) {
      if (expandedHistorySnapshotIds.has(snapshotId)) {
        expandedHistorySnapshotIds.delete(snapshotId);
      } else {
        expandedHistorySnapshotIds.add(snapshotId);
      }
      render();
      return;
    }

    if (action === 'finish-session' && snapshotId) {
      await sendBackgroundRequest({ type: 'BG_FINISH_SESSION', snapshotId });
      setBanner('info', 'Snapshot finalized.');
      await loadAllData();
      return;
    }

    if (action === 'export-csv' && snapshotId) {
      try {
        const fname = await downloadSessionCsv(snapshotId);
        setBanner('success', `Downloaded ${fname}`);
      } catch (err) {
        setBanner(
          'error',
          err instanceof Error ? err.message : 'CSV export failed.',
        );
      }
      return;
    }

    if (action === 'export-zip' && snapshotId) {
      try {
        const fname = await downloadSessionZip(snapshotId);
        setBanner('success', `Downloaded ${fname} (products + pages + manifest)`);
      } catch (err) {
        setBanner(
          'error',
          err instanceof Error ? err.message : 'ZIP export failed.',
        );
      }
      return;
    }

    if (action === 'ask-delete-session' && snapshotId) {
      confirmDeleteId = snapshotId;
      render();
      return;
    }

    if (action === 'confirm-delete-session' && snapshotId) {
      confirmDeleteId = null;
      try {
        await deleteSession(snapshotId);
        setBanner('info', `Deleted snapshot ${snapshotId}.`);
      } catch (err) {
        setBanner('error', err instanceof Error ? err.message : String(err));
      }
      await loadAllData();
      return;
    }

    if (action === 'toggle-schedule' && scheduleId) {
      const target = schedules.find((j) => j.id === scheduleId);
      if (target) {
        target.enabled = !target.enabled;
        await sendBackgroundRequest({
          type: 'BG_SAVE_SCHEDULE',
          schedule: target,
        });
        await loadAllData();
      }
      return;
    }

    if (action === 'run-schedule-now' && scheduleId) {
      const res = await sendBackgroundRequest({
        type: 'BG_RUN_SCHEDULE_NOW',
        scheduleId,
      });
      if (!res.ok) {
        setBanner('error', res.error || 'Scheduled run rejected.');
      } else {
        currentScreen = 'collector';
        setBanner('success', 'Scheduled collection launched.');
      }
      await loadAllData();
      return;
    }

    if (action === 'delete-schedule' && scheduleId) {
      await sendBackgroundRequest({
        type: 'BG_DELETE_SCHEDULE',
        scheduleId,
      });
      setBanner('info', 'Schedule removed.');
      await loadAllData();
      return;
    }

    if (action === 'prune-retention-now') {
      const removed = await applySnapshotRetention(50);
      setBanner('info', `Retention check complete (${removed} old snapshot(s) pruned).`);
      await loadAllData();
      return;
    }

    if (action === 'copy-diagnostics') {
      const diagLogs = await getSessionLogs(null, 20);
      const diagPayload = {
        schema_version: SCHEMA_VERSION,
        extractor_version: EXTRACTOR_VERSION,
        diagnostics,
        settings,
        active_snapshot: currentSession?.snapshot_id ?? null,
        active_session_meta: currentSession
          ? {
              status: currentSession.status,
              capture_mode: currentSession.capture_mode,
              start_page: currentSession.start_page,
              current_page: currentSession.current_page,
              target_pages: currentSession.target_pages,
              last_url: currentSession.last_url,
              block_reason: currentSession.block_reason,
              schedule_id: currentSession.schedule_id ?? null,
              include_mature_content:
                currentSession.include_mature_content ?? null,
            }
          : null,
        active_quality: currentSession?.quality_summary ?? null,
        batch_test_state: batchState,
        recent_logs: diagLogs.slice(0, 15).map((l) => ({
          timestamp: l.timestamp,
          level: l.level,
          category: l.category ?? null,
          snapshot_id: l.snapshot_id,
          page: l.page ?? null,
          message: l.message,
        })),
        user_agent: navigator.userAgent,
        timestamp: new Date().toISOString(),
      };
      await navigator.clipboard.writeText(JSON.stringify(diagPayload, null, 2));
      setBanner('success', 'Diagnostics JSON copied to clipboard.');
      return;
    }

    if (action === 'toggle-log-details') {
      const id = Number(btn.getAttribute('data-log-id'));
      if (Number.isFinite(id)) {
        if (expandedLogIds.has(id)) expandedLogIds.delete(id);
        else expandedLogIds.add(id);
        render();
      }
    }
  });

  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg: RuntimeEventMessage) => {
      if (msg && msg.type === 'EVENT_SESSION_UPDATED' && !(currentScreen === 'sync' && syncScreen.isEditing())) {
        void loadAllData();
      }
    });
  }

  void loadAllData();
}
