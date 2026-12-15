import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Download,
  Edit2,
  Eye,
  Play,
  Plus,
  RotateCcw,
  Target,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { CORE_POD_SETTINGS, CORE_POD_TARGETS } from '../../categories/core-pod-preset';
import { isInSeason } from '../../categories/season';
import {
  createDefaultSortStrategies,
  defaultSortWeights,
  detectEnabledOverlapAdvisories,
} from '../../categories/default-targets';
import { parseEtsyUrl, sortModeInUrl } from '../../categories/url-builder';
import { computeEffectiveMaxPages } from '../../engine/adaptive-discovery';
import { sortPoolForTarget } from '../../engine/scheduler';
import type { TargetDiagnosticsSnapshot } from '../../messaging/protocol';
import type {
  CollectorSettings,
  ScanMode,
  ScanTarget,
  ScanTargetInput,
  SortMode,
  TargetGroup,
} from '../../types/schemas';
import { StatusBadge, formatShortTime } from '../../ui/components';
import { sendCollectorCommand } from '../../ui/rpc-client';
import { getTodayReportDate } from '../../utils/time';

const ORDERED_TARGET_GROUPS: TargetGroup[] = [
  'Clothing',
  'Home & Living',
  'Accessories',
  'Art & Other POD',
  'Custom Targets',
];

const SORT_LABELS: Record<SortMode, string> = {
  relevancy: 'Relevancy',
  most_recent: 'Most Recent',
  top_reviews: 'Top Reviews',
  lowest_price: 'Lowest Price',
  highest_price: 'Highest Price',
};

const NEW_TARGET_URL = 'https://www.etsy.com/search?q=custom+pod+shirt&explicit=1';

function resolveTargetGroup(target: ScanTarget): TargetGroup {
  if (target.is_custom || target.parent_category === 'Custom Targets') {
    return 'Custom Targets';
  }
  if (
    target.parent_category === 'Clothing' ||
    target.parent_category === 'Home & Living' ||
    target.parent_category === 'Accessories' ||
    target.parent_category === 'Art & Other POD'
  ) {
    return target.parent_category;
  }
  return 'Custom Targets';
}

export function TargetsPanel({
  targets,
  settings,
  onChanged,
  onSettingsSaved,
}: {
  targets: ScanTarget[];
  settings: CollectorSettings;
  onChanged: () => Promise<void>;
  onSettingsSaved: (saved: CollectorSettings) => void;
}) {
  const [modeFilter, setModeFilter] = useState<'ALL' | ScanMode>('ALL');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkPages, setBulkPages] = useState<string>('');
  const [bulkPriority, setBulkPriority] = useState<string>('');
  const [confirmRestoreDefaults, setConfirmRestoreDefaults] = useState(false);
  const [confirmCorePod, setConfirmCorePod] = useState(false);
  const [corePodError, setCorePodError] = useState<string | null>(null);

  const [editing, setEditing] = useState<ScanTarget | null>(null);
  const [showModal, setShowModal] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [detailSnap, setDetailSnap] = useState<TargetDiagnosticsSnapshot | null>(null);

  // Modal fields
  const [name, setName] = useState('');
  const [parentCat, setParentCat] = useState<TargetGroup>('Custom Targets');
  const [url, setUrl] = useState('');
  const [scanMode, setScanMode] = useState<ScanMode>('deep_scan');
  const [priority, setPriority] = useState(80);
  const [configuredMaxPages, setConfiguredMaxPages] = useState(250);
  const [freqMin, setFreqMin] = useState(180);
  const [relevancyWeight, setRelevancyWeight] = useState(100);
  const [recentWeight, setRecentWeight] = useState(0);
  const [weightsEdited, setWeightsEdited] = useState(false);
  const [seasonStart, setSeasonStart] = useState('');
  const [seasonEnd, setSeasonEnd] = useState('');

  const today = getTodayReportDate(settings.reporting_timezone);

  const overlapAdvisories = useMemo(
    () => detectEnabledOverlapAdvisories(targets),
    [targets]
  );

  const sortedTargets = useMemo(
    () =>
      [...targets].sort((a, b) => {
        if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
        return b.priority - a.priority;
      }),
    [targets]
  );

  const filtered = useMemo(
    () =>
      sortedTargets.filter((t) => (modeFilter === 'ALL' ? true : t.scan_mode === modeFilter)),
    [sortedTargets, modeFilter]
  );

  const grouped = useMemo(() => {
    const map = new Map<TargetGroup, ScanTarget[]>();
    for (const g of ORDERED_TARGET_GROUPS) {
      map.set(g, []);
    }
    for (const t of filtered) {
      const grp = resolveTargetGroup(t);
      const list = map.get(grp) ?? [];
      list.push(t);
      map.set(grp, list);
    }
    return ORDERED_TARGET_GROUPS.map((g) => [g, map.get(g) ?? []] as const).filter(
      ([g, items]) => items.length > 0 || g === 'Custom Targets'
    );
  }, [filtered]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroupSelection = (items: ScanTarget[]) => {
    if (items.length === 0) return;
    const allSelected = items.every((i) => selectedIds.has(i.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const i of items) {
        if (allSelected) next.delete(i.id);
        else next.add(i.id);
      }
      return next;
    });
  };

  const handleBulkEnable = async (enabled: boolean) => {
    if (selectedIds.size === 0) return;
    await sendCollectorCommand({
      type: 'BULK_UPDATE_TARGETS',
      ids: Array.from(selectedIds),
      patch: { enabled },
    });
    await onChanged();
  };

  const handleSet250Pages = async () => {
    if (selectedIds.size === 0) return;
    await sendCollectorCommand({
      type: 'BULK_UPDATE_TARGETS',
      ids: Array.from(selectedIds),
      patch: { configured_max_pages: 250, scan_mode: 'deep_scan' },
    });
    await onChanged();
  };

  const handleStartSelected = async () => {
    if (selectedIds.size === 0) return;
    await sendCollectorCommand({
      type: 'START_SCAN',
      targetIds: Array.from(selectedIds),
    });
    await onChanged();
  };

  const handleStartSingleTarget = async (target: ScanTarget) => {
    if (!target.enabled) {
      await sendCollectorCommand({
        type: 'UPSERT_TARGET',
        target: { ...target, enabled: true },
      });
    }
    await sendCollectorCommand({
      type: 'START_SCAN',
      targetIds: [target.id],
    });
    await onChanged();
  };

  const handleReorder = async (id: string, direction: 'up' | 'down') => {
    await sendCollectorCommand({
      type: 'REORDER_TARGET',
      id,
      direction,
    });
    await onChanged();
  };

  const handleRestoreDefaults = async () => {
    await sendCollectorCommand({ type: 'RESTORE_DEFAULT_TARGETS' });
    setConfirmRestoreDefaults(false);
    setSelectedIds(new Set());
    await onChanged();
  };

  const handleApplyCorePod = async () => {
    setCorePodError(null);
    try {
      const res = await sendCollectorCommand<{ settings: CollectorSettings }>({
        type: 'APPLY_CORE_POD_PRESET',
      });
      onSettingsSaved(res.settings);
      setConfirmCorePod(false);
      setSelectedIds(new Set());
      await onChanged();
    } catch (err: unknown) {
      setCorePodError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleBulkApplySettings = async () => {
    if (selectedIds.size === 0) return;
    const patch: { configured_max_pages?: number; priority?: number } = {};
    if (bulkPages.trim()) {
      const p = Number(bulkPages);
      if (p >= 1 && p <= 250) patch.configured_max_pages = p;
    }
    if (bulkPriority.trim()) {
      const pr = Number(bulkPriority);
      if (pr >= 1 && pr <= 100) patch.priority = pr;
    }
    if (Object.keys(patch).length === 0) return;
    await sendCollectorCommand({
      type: 'BULK_UPDATE_TARGETS',
      ids: Array.from(selectedIds),
      patch,
    });
    setBulkPages('');
    setBulkPriority('');
    await onChanged();
  };

  const openDiagnostics = async (targetId: string) => {
    const snap = await sendCollectorCommand<TargetDiagnosticsSnapshot>({
      type: 'GET_TARGET_DIAGNOSTICS',
      targetId,
    });
    setDetailSnap(snap);
  };

  const applyDefaultWeights = (address: string) => {
    const weights = defaultSortWeights(parseEtsyUrl(address).sourceType);
    setRelevancyWeight(weights.relevancy);
    setRecentWeight(weights.mostRecent);
  };

  /** The scan sets `order=` from the weights, so an `order=` in the pasted address has to become weights or it is lost. */
  const changeUrl = (address: string) => {
    setUrl(address);
    const asked = sortModeInUrl(address.trim());
    if (asked === 'relevancy' || asked === 'most_recent') {
      setRelevancyWeight(asked === 'relevancy' ? 100 : 0);
      setRecentWeight(asked === 'most_recent' ? 100 : 0);
    } else if (!editing && !weightsEdited && URL.canParse(address.trim())) {
      applyDefaultWeights(address.trim());
    }
  };

  const openAddModal = () => {
    setEditing(null);
    setName('');
    setParentCat('Custom Targets');
    setUrl(NEW_TARGET_URL);
    setScanMode('deep_scan');
    setPriority(80);
    setConfiguredMaxPages(250);
    setFreqMin(180);
    applyDefaultWeights(NEW_TARGET_URL);
    setWeightsEdited(false);
    setSeasonStart('');
    setSeasonEnd('');
    setFormError(null);
    setShowModal(true);
  };

  const openEditModal = (t: ScanTarget) => {
    setEditing(t);
    setName(t.name);
    setParentCat(resolveTargetGroup(t));
    setUrl(t.category_url);
    setScanMode(t.scan_mode);
    setPriority(t.priority);
    setConfiguredMaxPages(t.configured_max_pages);
    setFreqMin(t.scan_frequency_minutes);
    setRelevancyWeight(t.sort_strategies.find((s) => s.mode === 'relevancy')?.weight ?? 100);
    setRecentWeight(t.sort_strategies.find((s) => s.mode === 'most_recent')?.weight ?? 0);
    setSeasonStart(t.season_start ?? '');
    setSeasonEnd(t.season_end ?? '');
    setFormError(null);
    setShowModal(true);
  };

  const handleSaveTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      const parsed = parseEtsyUrl(url.trim());
      if (!parsed.isEtsyDomain) {
        setFormError('Target URL must belong to etsy.com (or localhost mock host).');
        return;
      }

      if (Boolean(seasonStart.trim()) !== Boolean(seasonEnd.trim())) {
        setFormError('Fill in both season dates, or leave both empty to scan all year.');
        return;
      }

      const id =
        editing?.id ??
        `custom-${name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}`;

      const isCustom = editing ? editing.is_custom || parentCat === 'Custom Targets' : true;
      const nextSortOrder =
        editing?.sort_order ??
        targets.reduce((max, item) => Math.max(max, item.sort_order), 0) + 1;

      const targetPayload: ScanTargetInput = {
        ...(editing ?? { id, url_verified: false, enabled: true }),
        name: name.trim(),
        parent_category: parentCat,
        is_custom: isCustom,
        sort_order: nextSortOrder,
        source_type: parsed.sourceType,
        category_url: url.trim(),
        scan_mode: scanMode,
        priority: Number(priority),
        max_pages: Number(configuredMaxPages),
        configured_max_pages: Number(configuredMaxPages),
        scan_frequency_minutes: Number(freqMin),
        season_start: seasonStart.trim() || null,
        season_end: seasonEnd.trim() || null,
        sort_strategies: createDefaultSortStrategies(
          Number(relevancyWeight),
          Number(recentWeight)
        ),
      };

      await sendCollectorCommand({ type: 'UPSERT_TARGET', target: targetPayload });
      setShowModal(false);
      await onChanged();
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportTargetsJson = () => {
    const blob = new Blob([JSON.stringify(targets, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = 'etsy_scan_targets.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
  };

  const handleImportTargetsJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!Array.isArray(parsed)) throw new Error('Expected JSON array of scan targets');
        await sendCollectorCommand({
          type: 'IMPORT_TARGETS',
          targets: parsed,
          replaceExisting: false,
        });
        await onChanged();
      } catch (err: unknown) {
        alert(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    reader.readAsText(file);
  };

  return (
    <div className="space-y-3">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-slate-900 p-3 border border-slate-200 dark:border-slate-800 rounded">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value as 'ALL' | ScanMode)}
            className="text-xs px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
          >
            <option value="ALL">All Scan Strategies</option>
            <option value="deep_scan">Deep Scan (1–250 Pages)</option>
            <option value="discovery">Discovery (Adaptive)</option>
            <option value="tracking">Tracking (Fixed Panel)</option>
          </select>

          <span className="text-xs text-slate-500 dark:text-slate-400">
            Showing {filtered.length} of {targets.length} targets (
            {targets.filter((t) => t.enabled).length} enabled)
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setCorePodError(null);
              setConfirmCorePod(true);
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-emerald-300 text-emerald-800 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-300 dark:hover:bg-emerald-950/40"
          >
            <Target size={12} /> Use Core POD
          </button>

          {!confirmRestoreDefaults ? (
            <button
              type="button"
              onClick={() => setConfirmRestoreDefaults(true)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <RotateCcw size={12} /> Restore Default Targets
            </button>
          ) : (
            <div className="inline-flex items-center gap-1 px-2 py-1 rounded border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/50 text-xs">
              <span className="text-amber-800 dark:text-amber-200">Reset default POD targets?</span>
              <button
                type="button"
                onClick={() => void handleRestoreDefaults()}
                className="px-2 py-0.5 rounded bg-amber-600 text-white font-medium"
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setConfirmRestoreDefaults(false)}
                className="px-1.5 py-0.5 text-slate-500"
              >
                Cancel
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={handleExportTargetsJson}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <Download size={12} /> Export JSON
          </button>

          <label className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
            <Upload size={12} /> Import JSON
            <input
              type="file"
              accept="application/json"
              onChange={handleImportTargetsJson}
              className="hidden"
            />
          </label>

          <button
            type="button"
            onClick={openAddModal}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
          >
            <Plus size={12} /> Add Custom Target
          </button>
        </div>
      </div>

      {confirmCorePod && (
        <div
          role="dialog"
          aria-label="Use Core POD"
          className="p-3 rounded border border-emerald-300 bg-emerald-50 text-emerald-950 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-100 text-xs space-y-2"
        >
          <div className="font-semibold">Scan only the core POD groups?</div>
          <ul className="space-y-0.5">
            {CORE_POD_TARGETS.map((t) => (
              <li key={t.id} className="tabular-nums">
                “{t.query}” · up to {t.pages} pages
                {t.season && ` · only ${t.season.start} to ${t.season.end}`}
              </li>
            ))}
          </ul>
          <p>
            Every other target, custom ones included, is turned off but not deleted. Pages, order and search of the
            groups above are replaced. Settings change to {CORE_POD_SETTINGS.daily_page_budget} pages a day shared
            between the groups, and a group stops after {CORE_POD_SETTINGS.early_stop_low_pages} pages in a row with
            fewer than {CORE_POD_SETTINGS.early_stop_min_new_ads} new ads (not before page{' '}
            {CORE_POD_SETTINGS.early_stop_min_pages}). Collected ads stay.
          </p>
          {corePodError && (
            <p role="alert" className="text-rose-700 dark:text-rose-300">
              {corePodError}
            </p>
          )}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleApplyCorePod()}
              className="px-2.5 py-1 rounded bg-emerald-600 text-white font-medium"
            >
              Apply Core POD
            </button>
            <button
              type="button"
              onClick={() => setConfirmCorePod(false)}
              className="px-2 py-1 text-slate-600 dark:text-slate-300"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Parent-Child Ad Auction Overlap Advisories (Section 3) */}
      {overlapAdvisories.length > 0 && (
        <div className="p-2.5 rounded border border-amber-200 bg-amber-50/90 text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200 text-xs space-y-1">
          {overlapAdvisories.map((adv) => (
            <div key={adv.parentId} className="flex items-start gap-2">
              <AlertTriangle size={14} className="shrink-0 mt-0.5 text-amber-600" />
              <span>
                <b>Parent-Child Overlap Notice:</b> {adv.message}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Bulk Action Bar */}
      {selectedIds.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-slate-100 dark:bg-slate-800/80 border border-slate-300 dark:border-slate-700 rounded text-xs">
          <span className="font-medium">{selectedIds.size} target(s) selected</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleStartSelected()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-900 text-white dark:bg-emerald-600 font-medium"
            >
              <Play size={11} /> Start Selected
            </button>
            <button
              type="button"
              onClick={() => void handleSet250Pages()}
              className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 font-medium"
            >
              Set 250 Pages
            </button>
            <button
              type="button"
              onClick={() => void handleBulkEnable(true)}
              className="px-2 py-1 rounded bg-emerald-600 text-white"
            >
              Bulk Enable
            </button>
            <button
              type="button"
              onClick={() => void handleBulkEnable(false)}
              className="px-2 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900"
            >
              Bulk Disable
            </button>
            <input
              type="number"
              min={1}
              max={250}
              value={bulkPages}
              onChange={(e) => setBulkPages(e.target.value)}
              placeholder="Max Pages"
              className="w-24 px-2 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900"
            />
            <input
              type="number"
              min={1}
              max={100}
              value={bulkPriority}
              onChange={(e) => setBulkPriority(e.target.value)}
              placeholder="Priority"
              className="w-20 px-2 py-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900"
            />
            <button
              type="button"
              onClick={() => void handleBulkApplySettings()}
              className="px-2.5 py-1 rounded bg-slate-800 text-white dark:bg-slate-700"
            >
              Apply Bulk Edit
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="px-2 py-1 text-slate-500 hover:underline"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* 5 Curated POD Groups + Custom Targets (Section 14) */}
      {grouped.map(([groupName, groupItems]) => {
        const isCollapsed = Boolean(collapsedGroups[groupName]);
        const groupAllSelected =
          groupItems.length > 0 && groupItems.every((i) => selectedIds.has(i.id));
        const groupUniqueSum = groupItems.reduce((s, i) => s + i.unique_ads_collected, 0);

        return (
          <div
            key={groupName}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-hidden"
          >
            <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  disabled={groupItems.length === 0}
                  checked={groupAllSelected}
                  onChange={() => toggleGroupSelection(groupItems)}
                />
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedGroups((prev) => ({
                      ...prev,
                      [groupName]: !prev[groupName],
                    }))
                  }
                  className="flex items-center gap-1 font-semibold text-slate-900 dark:text-slate-100"
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  {groupName} ({groupItems.length})
                </button>
              </div>
              <div className="text-[11px] text-slate-500">
                {groupItems.filter((i) => i.enabled).length} enabled ·{' '}
                {groupUniqueSum.toLocaleString()} unique ads
              </div>
            </div>

            {!isCollapsed && (
              <div className="overflow-x-auto">
                {groupItems.length === 0 ? (
                  <div className="py-4 px-3 text-xs text-slate-500 flex items-center justify-between">
                    <span>No custom scan targets configured yet.</span>
                    <button
                      type="button"
                      onClick={openAddModal}
                      className="text-xs font-medium underline text-slate-700 dark:text-emerald-400"
                    >
                      + Add Custom Target
                    </button>
                  </div>
                ) : (
                  <table className="w-full text-xs text-left">
                    <thead className="text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="py-2 px-2 w-7" />
                        <th className="py-2 px-2 font-medium">Enabled</th>
                        <th className="py-2 px-2.5 font-medium">Target Name</th>
                        <th className="py-2 px-2 font-medium">Source Type</th>
                        <th className="py-2 px-2 font-medium">Sort Mode</th>
                        <th className="py-2 px-2 font-medium text-right">Max Pages</th>
                        <th className="py-2 px-2 font-medium text-right">Current Page</th>
                        <th className="py-2 px-2 font-medium text-right">Unique Ads</th>
                        <th className="py-2 px-2 font-medium text-right">Image Cov</th>
                        <th className="py-2 px-2 font-medium">Last Scanned</th>
                        <th className="py-2 px-2 font-medium">Status</th>
                        <th className="py-2 px-2.5 font-medium text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {groupItems.map((t) => {
                        const effectivePages = computeEffectiveMaxPages(t, settings);
                        const activeSorts = sortPoolForTarget(t, settings)
                          .map((s) => SORT_LABELS[s.mode])
                          .join(' + ');

                        const imgCovDisplay =
                          t.unique_ads_collected > 0
                            ? `${Math.round(t.image_coverage * 100)}%`
                            : '—';

                        return (
                          <tr
                            key={t.id}
                            className={`hover:bg-slate-50/80 dark:hover:bg-slate-800/40 ${
                              !t.enabled ? 'opacity-60' : ''
                            }`}
                          >
                            <td className="py-2 px-2">
                              <input
                                type="checkbox"
                                checked={selectedIds.has(t.id)}
                                onChange={() => toggleSelect(t.id)}
                              />
                            </td>
                            <td className="py-2 px-2">
                              <button
                                type="button"
                                onClick={async () => {
                                  await sendCollectorCommand({
                                    type: 'UPSERT_TARGET',
                                    target: { ...t, enabled: !t.enabled },
                                  });
                                  await onChanged();
                                }}
                                className={`px-2 py-0.5 text-[10px] font-medium rounded border ${
                                  t.enabled
                                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                    : 'border-slate-200 bg-slate-100 text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400'
                                }`}
                              >
                                {t.enabled ? 'ON' : 'OFF'}
                              </button>
                            </td>
                            <td className="py-2 px-2.5 font-medium text-slate-900 dark:text-slate-100">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[10px] font-mono text-slate-400">
                                  #{t.sort_order}
                                </span>
                                <span>{t.name}</span>
                                <span className="text-[10px] text-slate-400 font-normal">
                                  P{t.priority}
                                </span>
                                {t.season_start && t.season_end && (
                                  <span
                                    title={`Scanned only from ${t.season_start} to ${t.season_end} (MM-DD)`}
                                    className="px-1.5 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-[10px] text-slate-500 font-normal whitespace-nowrap"
                                  >
                                    {isInSeason(t, today) ? 'In season' : 'Off season'}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2 px-2 text-[11px] text-slate-500">
                              {t.source_type} ·{' '}
                              <span className="font-medium">{t.scan_mode}</span>
                            </td>
                            <td className="py-2 px-2 text-[11px]">{activeSorts}</td>
                            <td className="py-2 px-2 text-right tabular-nums">
                              <b>{t.configured_max_pages}</b>
                              {effectivePages !== t.configured_max_pages && (
                                <span className="text-[10px] text-slate-400">
                                  {' '}
                                  (eff:{effectivePages})
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-2 text-right tabular-nums">
                              <span>
                                {t.current_page} / {t.configured_max_pages}
                              </span>
                              {t.valid_pages > 0 && (
                                <div className="text-[10px] text-slate-400">
                                  {t.valid_pages} valid pg
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-2 text-right tabular-nums font-medium">
                              {t.unique_ads_collected.toLocaleString()}
                            </td>
                            <td className="py-2 px-2 text-right tabular-nums">
                              {imgCovDisplay}
                            </td>
                            <td className="py-2 px-2 text-[11px] text-slate-500 whitespace-nowrap">
                              {formatShortTime(t.last_scanned_at)}
                            </td>
                            <td className="py-2 px-2">
                              <StatusBadge status={t.last_status} />
                            </td>
                            <td className="py-2 px-2.5 text-right">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => void handleReorder(t.id, 'up')}
                                  className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                                  title="Move Up in Scan Order"
                                >
                                  <ArrowUp size={11} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleReorder(t.id, 'down')}
                                  className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                                  title="Move Down in Scan Order"
                                >
                                  <ArrowDown size={11} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleStartSingleTarget(t)}
                                  className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-emerald-700 dark:text-emerald-400"
                                  title="Start Deep Scan on This Target"
                                >
                                  <Play size={11} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void openDiagnostics(t.id)}
                                  className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                                  title="View Target Statistics & Diagnostics"
                                >
                                  <Eye size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openEditModal(t)}
                                  className="p-1 rounded border border-slate-200 dark:border-slate-700"
                                  title="Edit Target & Priority"
                                >
                                  <Edit2 size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await sendCollectorCommand({
                                      type: 'DELETE_TARGET',
                                      id: t.id,
                                    });
                                    await onChanged();
                                  }}
                                  className="p-1 rounded border border-slate-200 dark:border-slate-700 text-rose-600"
                                  title="Delete Target"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>
        );
      })}

      {/* Target Statistics & Diagnostics Modal (Sections 12 & 14) */}
      {detailSnap && detailSnap.target && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="w-full max-w-4xl max-h-[88vh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
              <div>
                <h3 className="text-sm font-semibold">
                  Target Statistics & Checkpoint: {detailSnap.target.name} (
                  {detailSnap.target.source_type} · {detailSnap.target.scan_mode})
                </h3>
                <p className="text-[11px] font-mono text-slate-500 break-all">
                  {detailSnap.target.category_url}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailSnap(null)}
                className="p-1 rounded border border-slate-200 dark:border-slate-700"
              >
                <X size={14} />
              </button>
            </div>

            {detailSnap.target.overlap_note && (
              <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] text-slate-600 dark:text-slate-300">
                <b>Category Overlap Note:</b> {detailSnap.target.overlap_note}
              </div>
            )}

            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Checkpoint (Cur / Last OK / Next)</div>
                <div className="font-semibold mt-0.5 tabular-nums">
                  p.{detailSnap.target.current_page} / ok:{detailSnap.target.last_successful_page} /
                  next:{detailSnap.target.next_page} (max {detailSnap.effectiveMaxPages})
                </div>
              </div>
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Pages Completed (Valid / Attempted)</div>
                <div className="font-semibold mt-0.5 tabular-nums">
                  {detailSnap.target.valid_pages} / {detailSnap.target.attempted_pages}
                </div>
              </div>
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Raw / Unique / New Listings</div>
                <div className="font-semibold mt-0.5 tabular-nums">
                  {detailSnap.target.raw_ads_collected.toLocaleString()} /{' '}
                  {detailSnap.target.unique_ads_collected.toLocaleString()} / +
                  {detailSnap.target.new_listings_collected.toLocaleString()}
                </div>
              </div>
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Dup Rate / Image Coverage / Avg Ads</div>
                <div className="font-semibold mt-0.5 tabular-nums">
                  {(detailSnap.target.duplicate_rate * 100).toFixed(1)}% ·{' '}
                  {Math.round(detailSnap.target.image_coverage * 100)}% img ·{' '}
                  {detailSnap.target.valid_pages > 0
                    ? (detailSnap.target.raw_ads_collected / detailSnap.target.valid_pages).toFixed(1)
                    : '0.0'}{' '}
                  ads/pg
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
              <span>
                Status: <StatusBadge status={detailSnap.target.last_status} /> · Stop reason:{' '}
                <b>{detailSnap.target.last_stop_reason ?? '—'}</b>
              </span>
              <span>
                Health: <b>{detailSnap.target.target_health.toUpperCase()}</b> (
                {detailSnap.target.target_health_score}) · Last outcome:{' '}
                <b>{detailSnap.target.last_outcome ?? 'UNTESTED'}</b>
              </span>
            </div>

            <h4 className="font-semibold pt-1">Recent Page Scans (`page_scans` Store)</h4>
            <table className="w-full text-[11px] text-left border border-slate-200 dark:border-slate-800">
              <thead className="bg-slate-50 dark:bg-slate-800">
                <tr>
                  <th className="p-2">Scanned At</th>
                  <th className="p-2">Page (Exp / Det)</th>
                  <th className="p-2">Sort</th>
                  <th className="p-2">Result / Outcome</th>
                  <th className="p-2 text-right">Ads / Organic</th>
                  <th className="p-2">Next Pg / Error</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {detailSnap.recentPageScans.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-4 text-center text-slate-500">
                      No page scans recorded for this target yet.
                    </td>
                  </tr>
                ) : (
                  detailSnap.recentPageScans.slice(0, 15).map((ps) => (
                    <tr key={ps.page_scan_id}>
                      <td className="p-2 whitespace-nowrap">{formatShortTime(ps.scanned_at)}</td>
                      <td className="p-2 tabular-nums">
                        p.{ps.page_number} / det:{ps.detected_page ?? '—'}
                      </td>
                      <td className="p-2">{ps.sort_mode}</td>
                      <td className="p-2">
                        <StatusBadge status={ps.outcome} />
                      </td>
                      <td className="p-2 text-right tabular-nums">
                        <b>{ps.ads_count}</b> / {ps.organic_count}
                      </td>
                      <td className="p-2 text-slate-500">
                        {ps.error_reason ?? (ps.has_next_page ? 'Has next page' : 'End of pages')}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Add/Edit Target Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form
            onSubmit={(e) => void handleSaveTarget(e)}
            className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-4 space-y-3"
          >
            <h3 className="text-sm font-semibold">
              {editing ? `Edit Scan Target: ${editing.name}` : 'Add Custom Etsy Scan Target'}
            </h3>

            {formError && (
              <div className="p-2 text-xs rounded border border-rose-200 bg-rose-50 text-rose-700">
                {formError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <div>
                <label className="block font-medium mb-1">Target Name</label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">POD Group</label>
                <select
                  value={parentCat}
                  onChange={(e) => setParentCat(e.target.value as TargetGroup)}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                >
                  {ORDERED_TARGET_GROUPS.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="text-xs">
              <label htmlFor="target-url" className="block font-medium mb-1">
                Etsy Category / Search / Market URL
              </label>
              <input
                id="target-url"
                required
                type="url"
                value={url}
                onChange={(e) => changeUrl(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono text-[11px]"
              />
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-xs">
              <div>
                <label className="block font-medium mb-1">Scan Strategy</label>
                <select
                  value={scanMode}
                  onChange={(e) => setScanMode(e.target.value as ScanMode)}
                  className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                >
                  <option value="deep_scan">Deep Scan (250p)</option>
                  <option value="discovery">Discovery (Adaptive)</option>
                  <option value="tracking">Tracking (Fixed)</option>
                </select>
              </div>
              <div>
                <label className="block font-medium mb-1">Priority (1-100)</label>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={priority}
                  onChange={(e) => setPriority(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Max Pages (1-250)</label>
                <input
                  type="number"
                  min={1}
                  max={250}
                  value={configuredMaxPages}
                  onChange={(e) => setConfiguredMaxPages(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-xs">
              <div>
                <label className="block font-medium mb-1">Frequency (min)</label>
                <input
                  type="number"
                  min={15}
                  max={10080}
                  value={freqMin}
                  onChange={(e) => setFreqMin(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
              <div>
                <label htmlFor="relevancy-weight" className="block font-medium mb-1">
                  Relevancy %
                </label>
                <input
                  id="relevancy-weight"
                  type="number"
                  min={0}
                  max={100}
                  value={relevancyWeight}
                  onChange={(e) => {
                    setRelevancyWeight(Number(e.target.value));
                    setWeightsEdited(true);
                  }}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
              <div>
                <label htmlFor="recent-weight" className="block font-medium mb-1">
                  Most Recent %
                </label>
                <input
                  id="recent-weight"
                  type="number"
                  min={0}
                  max={100}
                  value={recentWeight}
                  onChange={(e) => {
                    setRecentWeight(Number(e.target.value));
                    setWeightsEdited(true);
                  }}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <div>
                <label htmlFor="season-start" className="block font-medium mb-1">
                  Season Start (MM-DD)
                </label>
                <input
                  id="season-start"
                  value={seasonStart}
                  onChange={(e) => setSeasonStart(e.target.value)}
                  placeholder="All year"
                  pattern="(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
              <div>
                <label htmlFor="season-end" className="block font-medium mb-1">
                  Season End (MM-DD)
                </label>
                <input
                  id="season-end"
                  value={seasonEnd}
                  onChange={(e) => setSeasonEnd(e.target.value)}
                  placeholder="All year"
                  pattern="(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="px-3 py-1.5 text-xs rounded border border-slate-200 dark:border-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600"
              >
                Save Target
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
