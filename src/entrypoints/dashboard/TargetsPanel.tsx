import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Edit2,
  Eye,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { createDefaultSortStrategies } from '../../categories/default-targets';
import { parseEtsyUrl } from '../../categories/url-builder';
import { computeEffectiveMaxPages } from '../../engine/adaptive-discovery';
import type { TargetDiagnosticsSnapshot } from '../../messaging/protocol';
import type {
  CollectorSettings,
  ScanMode,
  ScanTarget,
  ScanTargetInput,
} from '../../types/schemas';
import { StatusBadge, formatShortTime } from '../../ui/components';
import { sendCollectorCommand } from '../../ui/rpc-client';

export function TargetsPanel({
  targets,
  settings,
  onChanged,
}: {
  targets: ScanTarget[];
  settings: CollectorSettings;
  onChanged: () => Promise<void>;
}) {
  const [modeFilter, setModeFilter] = useState<'ALL' | ScanMode>('ALL');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkPages, setBulkPages] = useState<string>('');
  const [bulkPriority, setBulkPriority] = useState<string>('');

  const [editing, setEditing] = useState<ScanTarget | null>(null);
  const [showModal, setShowModal] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [detailSnap, setDetailSnap] = useState<TargetDiagnosticsSnapshot | null>(null);

  // Modal fields
  const [name, setName] = useState('');
  const [parentCat, setParentCat] = useState('Clothing');
  const [url, setUrl] = useState('');
  const [scanMode, setScanMode] = useState<ScanMode>('discovery');
  const [priority, setPriority] = useState(75);
  const [configuredMaxPages, setConfiguredMaxPages] = useState(5);
  const [freqMin, setFreqMin] = useState(180);
  const [relevancyWeight, setRelevancyWeight] = useState(70);
  const [recentWeight, setRecentWeight] = useState(30);

  const filtered = useMemo(
    () =>
      targets.filter((t) => (modeFilter === 'ALL' ? true : t.scan_mode === modeFilter)),
    [targets, modeFilter]
  );

  const grouped = useMemo(() => {
    const map = new Map<string, ScanTarget[]>();
    for (const t of filtered) {
      const list = map.get(t.parent_category) ?? [];
      list.push(t);
      map.set(t.parent_category, list);
    }
    return Array.from(map.entries());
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

  const openAddModal = () => {
    setEditing(null);
    setName('');
    setParentCat('Clothing');
    setUrl('https://www.etsy.com/search?q=custom+shirt&explicit=1');
    setScanMode('discovery');
    setPriority(75);
    setConfiguredMaxPages(5);
    setFreqMin(180);
    setRelevancyWeight(70);
    setRecentWeight(30);
    setFormError(null);
    setShowModal(true);
  };

  const openEditModal = (t: ScanTarget) => {
    setEditing(t);
    setName(t.name);
    setParentCat(t.parent_category);
    setUrl(t.category_url);
    setScanMode(t.scan_mode);
    setPriority(t.priority);
    setConfiguredMaxPages(t.configured_max_pages);
    setFreqMin(t.scan_frequency_minutes);
    setRelevancyWeight(t.sort_strategies.find((s) => s.mode === 'relevancy')?.weight ?? 70);
    setRecentWeight(t.sort_strategies.find((s) => s.mode === 'most_recent')?.weight ?? 30);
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

      const id =
        editing?.id ??
        `${parentCat.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}`;

      const targetPayload: ScanTargetInput = {
        ...(editing ?? { id, url_verified: false, enabled: true }),
        name: name.trim(),
        parent_category: parentCat.trim(),
        source_type: parsed.sourceType,
        category_url: url.trim(),
        scan_mode: scanMode,
        priority: Number(priority),
        max_pages: Number(configuredMaxPages),
        configured_max_pages: Number(configuredMaxPages),
        scan_frequency_minutes: Number(freqMin),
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
            <option value="ALL">All Scan Groups</option>
            <option value="tracking">Tracking (Fixed Panel)</option>
            <option value="discovery">Discovery (Adaptive)</option>
          </select>

          <span className="text-xs text-slate-500 dark:text-slate-400">
            Showing {filtered.length} of {targets.length} targets (
            {targets.filter((t) => t.enabled).length} enabled)
          </span>
        </div>

        <div className="flex items-center gap-1.5">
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
            <Plus size={12} /> Add Target
          </button>
        </div>
      </div>

      {/* Bulk Action Bar */}
      {selectedIds.size > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 bg-slate-100 dark:bg-slate-800/80 border border-slate-300 dark:border-slate-700 rounded text-xs">
          <span className="font-medium">{selectedIds.size} target(s) selected</span>
          <div className="flex flex-wrap items-center gap-1.5">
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
              className="px-2.5 py-1 rounded bg-slate-900 text-white dark:bg-slate-700"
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

      {/* Grouped Collapsible Parent Categories */}
      {grouped.map(([parentCategory, groupItems]) => {
        const isCollapsed = Boolean(collapsedGroups[parentCategory]);
        const groupAllSelected = groupItems.every((i) => selectedIds.has(i.id));
        const groupUniqueSum = groupItems.reduce((s, i) => s + i.unique_ads_collected, 0);

        return (
          <div
            key={parentCategory}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded overflow-hidden"
          >
            <div className="px-3 py-2 bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={groupAllSelected}
                  onChange={() => toggleGroupSelection(groupItems)}
                />
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedGroups((prev) => ({
                      ...prev,
                      [parentCategory]: !prev[parentCategory],
                    }))
                  }
                  className="flex items-center gap-1 font-semibold text-slate-900 dark:text-slate-100"
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  {parentCategory} ({groupItems.length})
                </button>
              </div>
              <div className="text-[11px] text-slate-500">
                {groupItems.filter((i) => i.enabled).length} enabled ·{' '}
                {groupUniqueSum.toLocaleString()} unique ads
              </div>
            </div>

            {!isCollapsed && (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-[11px] text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 px-2.5 w-7" />
                      <th className="py-2 px-2.5 font-medium">Target</th>
                      <th className="py-2 px-2.5 font-medium">Source / Group</th>
                      <th className="py-2 px-2.5 font-medium">Sort Mix</th>
                      <th className="py-2 px-2.5 font-medium text-right" title="Configured / Effective Max Pages">
                        Cfg / Eff Pg
                      </th>
                      <th className="py-2 px-2.5 font-medium text-right">Scanned</th>
                      <th className="py-2 px-2.5 font-medium text-right">Unique Ads</th>
                      <th className="py-2 px-2.5 font-medium text-right">New</th>
                      <th className="py-2 px-2.5 font-medium">Health / Score</th>
                      <th className="py-2 px-2.5 font-medium">Last Scan</th>
                      <th className="py-2 px-2.5 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {groupItems.map((t) => {
                      const effectivePages = computeEffectiveMaxPages(t, settings);
                      const activeSorts = t.sort_strategies
                        .filter((s) => s.enabled && s.weight > 0)
                        .map(
                          (s) =>
                            `${s.mode === 'relevancy' ? 'Rel' : s.mode === 'most_recent' ? 'Rec' : s.mode} ${s.weight}%`
                        )
                        .join(' / ');

                      return (
                        <tr
                          key={t.id}
                          className={`hover:bg-slate-50/80 dark:hover:bg-slate-800/40 ${
                            !t.enabled ? 'opacity-55' : ''
                          }`}
                        >
                          <td className="py-2 px-2.5">
                            <input
                              type="checkbox"
                              checked={selectedIds.has(t.id)}
                              onChange={() => toggleSelect(t.id)}
                            />
                          </td>
                          <td className="py-2 px-2.5 font-medium text-slate-900 dark:text-slate-100">
                            {t.name}
                          </td>
                          <td className="py-2 px-2.5 text-[11px] text-slate-500">
                            {t.source_type} · <span className="font-medium">{t.scan_mode}</span>
                          </td>
                          <td className="py-2 px-2.5 tabular-nums text-[11px]">{activeSorts}</td>
                          <td className="py-2 px-2.5 text-right tabular-nums">
                            {t.configured_max_pages} / <b>{effectivePages}</b>
                          </td>
                          <td className="py-2 px-2.5 text-right tabular-nums">
                            {t.valid_pages}
                          </td>
                          <td className="py-2 px-2.5 text-right tabular-nums font-medium">
                            {t.unique_ads_collected.toLocaleString()}
                          </td>
                          <td className="py-2 px-2.5 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                            {t.new_listings_collected.toLocaleString()}
                          </td>
                          <td className="py-2 px-2.5">
                            <div className="flex items-center gap-1.5">
                              <StatusBadge status={t.target_health} />
                              <span className="text-[11px] tabular-nums text-slate-500">
                                D:{t.discovery_score}
                              </span>
                            </div>
                          </td>
                          <td className="py-2 px-2.5 text-[11px] text-slate-500">
                            {formatShortTime(t.last_scanned_at)}
                          </td>
                          <td className="py-2 px-2.5 text-right">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => void openDiagnostics(t.id)}
                                className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                                title="Inspect Target Diagnostics"
                              >
                                <Eye size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  await sendCollectorCommand({
                                    type: 'UPSERT_TARGET',
                                    target: { ...t, enabled: !t.enabled },
                                  });
                                  await onChanged();
                                }}
                                className="px-1.5 py-0.5 text-[11px] rounded border border-slate-200 dark:border-slate-700"
                              >
                                {t.enabled ? 'Off' : 'On'}
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditModal(t)}
                                className="p-1 rounded border border-slate-200 dark:border-slate-700"
                                title="Edit"
                              >
                                <Edit2 size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  await sendCollectorCommand({ type: 'DELETE_TARGET', id: t.id });
                                  await onChanged();
                                }}
                                className="p-1 rounded border border-slate-200 dark:border-slate-700 text-rose-600"
                                title="Delete"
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
              </div>
            )}
          </div>
        );
      })}

      {/* Target Detail Diagnostics Modal */}
      {detailSnap && detailSnap.target && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <div className="w-full max-w-3xl max-h-[85vh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
              <div>
                <h3 className="text-sm font-semibold">
                  Target Diagnostics: {detailSnap.target.name} ({detailSnap.target.source_type})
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

            <div className="grid grid-cols-4 gap-2">
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Configured / Effective</div>
                <div className="font-semibold mt-0.5">
                  {detailSnap.target.configured_max_pages} / {detailSnap.effectiveMaxPages} pages
                </div>
              </div>
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Valid / Attempted</div>
                <div className="font-semibold mt-0.5">
                  {detailSnap.target.valid_pages} / {detailSnap.target.attempted_pages}
                </div>
              </div>
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Health / Discovery</div>
                <div className="font-semibold mt-0.5">
                  {detailSnap.target.target_health.toUpperCase()} ({detailSnap.target.target_health_score}) · Score {detailSnap.target.discovery_score}
                </div>
              </div>
              <div className="p-2 border border-slate-200 dark:border-slate-800 rounded">
                <div className="text-slate-500">Last Outcome</div>
                <div className="font-semibold mt-0.5">
                  {detailSnap.target.last_outcome ?? 'UNTESTED'}
                </div>
              </div>
            </div>

            <h4 className="font-semibold pt-1">Recent Page Tasks & Identity Diagnostics</h4>
            <table className="w-full text-[11px] text-left border border-slate-200 dark:border-slate-800">
              <thead className="bg-slate-50 dark:bg-slate-800">
                <tr>
                  <th className="p-2">Round</th>
                  <th className="p-2">Expected / Detected Pg</th>
                  <th className="p-2">Sort</th>
                  <th className="p-2">Outcome</th>
                  <th className="p-2 text-right">Cards / Ads</th>
                  <th className="p-2">Skip / Error Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {detailSnap.recentTasks.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-4 text-center text-slate-500">
                      No tasks executed for this target yet.
                    </td>
                  </tr>
                ) : (
                  detailSnap.recentTasks.map((tk) => (
                    <tr key={tk.task_id}>
                      <td className="p-2">#{tk.round_number}</td>
                      <td className="p-2 tabular-nums">
                        p.{tk.page_number} / det:{tk.detected_page ?? '—'}
                      </td>
                      <td className="p-2">{tk.sort_mode}</td>
                      <td className="p-2">
                        <StatusBadge status={tk.outcome ?? tk.status} />
                      </td>
                      <td className="p-2 text-right tabular-nums">
                        {tk.diagnostics?.total_cards ?? '—'} / <b>{tk.ads_found}</b>
                      </td>
                      <td className="p-2 text-rose-600 dark:text-rose-400">
                        {tk.skip_reason ?? tk.error_message ?? '—'}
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
              {editing ? `Edit Scan Target: ${editing.name}` : 'Add Etsy Scan Target'}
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
                <label className="block font-medium mb-1">Parent Category</label>
                <input
                  required
                  value={parentCat}
                  onChange={(e) => setParentCat(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
            </div>

            <div className="text-xs">
              <label className="block font-medium mb-1">Etsy Category / Search / Market URL</label>
              <input
                required
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono text-[11px]"
              />
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-xs">
              <div>
                <label className="block font-medium mb-1">Scan Group</label>
                <select
                  value={scanMode}
                  onChange={(e) => setScanMode(e.target.value as ScanMode)}
                  className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                >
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
                <label className="block font-medium mb-1">Configured Max Pages</label>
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
                <label className="block font-medium mb-1">Relevancy %</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={relevancyWeight}
                  onChange={(e) => setRelevancyWeight(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
              <div>
                <label className="block font-medium mb-1">Most Recent %</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={recentWeight}
                  onChange={(e) => setRecentWeight(Number(e.target.value))}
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
