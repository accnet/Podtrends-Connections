import React, { useState } from 'react';
import { Download, Edit2, Plus, Trash2, Upload } from 'lucide-react';
import { createDefaultSortStrategies } from '../../categories/default-targets';
import { parseEtsyUrl } from '../../categories/url-builder';
import type { ScanMode, ScanTarget } from '../../types/schemas';
import { StatusBadge, formatShortTime } from '../../ui/components';
import { sendCollectorCommand } from '../../ui/rpc-client';

export function TargetsPanel({
  targets,
  onChanged,
}: {
  targets: ScanTarget[];
  onChanged: () => Promise<void>;
}) {
  const [parentFilter, setParentFilter] = useState<string>('ALL');
  const [modeFilter, setModeFilter] = useState<'ALL' | ScanMode>('ALL');
  const [editing, setEditing] = useState<ScanTarget | null>(null);
  const [showModal, setShowModal] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Modal fields
  const [name, setName] = useState('');
  const [parentCat, setParentCat] = useState('Clothing');
  const [url, setUrl] = useState('');
  const [scanMode, setScanMode] = useState<ScanMode>('discovery');
  const [priority, setPriority] = useState(75);
  const [maxPages, setMaxPages] = useState(5);
  const [freqMin, setFreqMin] = useState(180);
  const [relevancyWeight, setRelevancyWeight] = useState(70);
  const [recentWeight, setRecentWeight] = useState(30);

  const openAddModal = () => {
    setEditing(null);
    setName('');
    setParentCat('Clothing');
    setUrl('https://www.etsy.com/search?q=custom+shirt&explicit=1');
    setScanMode('discovery');
    setPriority(75);
    setMaxPages(5);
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
    setMaxPages(t.max_pages);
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
        setFormError('Target URL must belong to etsy.com (or localhost mock fixture host).');
        return;
      }

      const id =
        editing?.id ??
        `${parentCat.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36).slice(-4)}`;

      const targetPayload: ScanTarget = {
        ...(editing ?? {
          id,
          url_verified: false,
          taxonomy_id: null,
          enabled: true,
          last_scanned_at: null,
          next_scheduled_at: null,
          raw_ads_collected: 0,
          unique_ads_collected: 0,
          new_listings_collected: 0,
          pages_scanned: 0,
          duplicate_rate: 0,
          discovery_rate: 0,
          unique_ads_per_page: 0,
          new_listings_per_page: 0,
          avg_scan_duration_ms: 0,
          error_rate: 0,
          adaptive_score: priority,
          consecutive_low_yield: 0,
          cooldown_until: null,
        }),
        name: name.trim(),
        parent_category: parentCat.trim(),
        source_type: parsed.sourceType,
        category_url: url.trim(),
        scan_mode: scanMode,
        priority: Number(priority),
        max_pages: Number(maxPages),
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

  const handleToggleEnabled = async (t: ScanTarget) => {
    await sendCollectorCommand({
      type: 'UPSERT_TARGET',
      target: { ...t, enabled: !t.enabled },
    });
    await onChanged();
  };

  const handleDelete = async (id: string) => {
    await sendCollectorCommand({ type: 'DELETE_TARGET', id });
    await onChanged();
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

  const parentCategories = ['ALL', ...Array.from(new Set(targets.map((t) => t.parent_category)))];
  const filtered = targets.filter((t) => {
    if (parentFilter !== 'ALL' && t.parent_category !== parentFilter) return false;
    if (modeFilter !== 'ALL' && t.scan_mode !== modeFilter) return false;
    return true;
  });

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-slate-900 p-3.5 border border-slate-200 dark:border-slate-800 rounded-md">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={parentFilter}
            onChange={(e) => setParentFilter(e.target.value)}
            className="text-xs px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
          >
            {parentCategories.map((c) => (
              <option key={c} value={c}>
                {c === 'ALL' ? 'All Parent Categories' : c}
              </option>
            ))}
          </select>

          <select
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value as 'ALL' | ScanMode)}
            className="text-xs px-2.5 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
          >
            <option value="ALL">All Scan Modes</option>
            <option value="tracking">Tracking (Fixed Panel)</option>
            <option value="discovery">Discovery (Adaptive)</option>
          </select>

          <span className="text-xs text-slate-500 dark:text-slate-400 ml-1">
            Showing {filtered.length} of {targets.length} targets
          </span>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportTargetsJson}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <Download size={13} /> Export JSON
          </button>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
            <Upload size={13} /> Import JSON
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
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600 hover:opacity-90"
          >
            <Plus size={13} /> Add Target
          </button>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md overflow-x-auto">
        <table className="w-full text-xs text-left">
          <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800">
            <tr>
              <th className="py-2.5 px-3 font-medium">Category</th>
              <th className="py-2.5 px-3 font-medium">Mode</th>
              <th className="py-2.5 px-3 font-medium">Sort Mix</th>
              <th className="py-2.5 px-3 font-medium">Pages</th>
              <th className="py-2.5 px-3 font-medium">Priority</th>
              <th className="py-2.5 px-3 font-medium">Status</th>
              <th className="py-2.5 px-3 font-medium">Last Scan</th>
              <th className="py-2.5 px-3 font-medium text-right">Unique Ads</th>
              <th className="py-2.5 px-3 font-medium text-right">Discovery Rate</th>
              <th className="py-2.5 px-3 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
            {filtered.map((t) => {
              const activeSorts = t.sort_strategies
                .filter((s) => s.enabled && s.weight > 0)
                .map((s) => `${s.mode === 'relevancy' ? 'Rel' : s.mode === 'most_recent' ? 'Rec' : s.mode} ${s.weight}%`)
                .join(' / ');

              return (
                <tr key={t.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                  <td className="py-2.5 px-3">
                    <div className="font-medium text-slate-900 dark:text-slate-100">
                      {t.name}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t.parent_category} · {t.source_type}
                    </div>
                  </td>
                  <td className="py-2.5 px-3">
                    <span
                      className={`px-2 py-0.5 rounded text-[11px] font-medium border ${
                        t.scan_mode === 'tracking'
                          ? 'border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900 dark:bg-blue-950/60 dark:text-blue-300'
                          : 'border-purple-200 bg-purple-50 text-purple-700 dark:border-purple-900 dark:bg-purple-950/60 dark:text-purple-300'
                      }`}
                    >
                      {t.scan_mode}
                    </span>
                  </td>
                  <td className="py-2.5 px-3 tabular-nums text-slate-600 dark:text-slate-300">
                    {activeSorts || 'Rel 100%'}
                  </td>
                  <td className="py-2.5 px-3 tabular-nums">{t.max_pages}</td>
                  <td className="py-2.5 px-3 tabular-nums font-medium">{t.priority}</td>
                  <td className="py-2.5 px-3">
                    <StatusBadge status={t.enabled ? 'enabled' : 'disabled'} />
                  </td>
                  <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400">
                    {formatShortTime(t.last_scanned_at)}
                  </td>
                  <td className="py-2.5 px-3 text-right tabular-nums font-medium">
                    {t.unique_ads_collected.toLocaleString()}
                  </td>
                  <td className="py-2.5 px-3 text-right tabular-nums">
                    {(t.discovery_rate * 100).toFixed(1)}%
                  </td>
                  <td className="py-2.5 px-3 text-right">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleToggleEnabled(t)}
                        className="px-2 py-1 text-[11px] rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        {t.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditModal(t)}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title="Edit target"
                      >
                        <Edit2 size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(t.id)}
                        className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-rose-50 dark:hover:bg-rose-950/50 text-rose-600"
                        title="Delete target"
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

      {/* Add/Edit Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4">
          <form
            onSubmit={(e) => void handleSaveTarget(e)}
            className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md p-5 space-y-3.5"
          >
            <h3 className="text-sm font-semibold">
              {editing ? `Edit Scan Target: ${editing.name}` : 'Add Etsy Scan Target'}
            </h3>

            {formError && (
              <div className="p-2.5 text-xs rounded border border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-200">
                {formError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-medium mb-1">Target Name</label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  placeholder="e.g. Vintage Cat T-Shirts"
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

            <div className="grid grid-cols-3 gap-3 text-xs">
              <div>
                <label className="block font-medium mb-1">Scan Group</label>
                <select
                  value={scanMode}
                  onChange={(e) => setScanMode(e.target.value as ScanMode)}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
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
                <label className="block font-medium mb-1">Max Pages</label>
                <input
                  type="number"
                  min={1}
                  max={250}
                  value={maxPages}
                  onChange={(e) => setMaxPages(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 text-xs">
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
                <label className="block font-medium mb-1">Relevancy Weight %</label>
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
                <label className="block font-medium mb-1">Most Recent Weight %</label>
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
