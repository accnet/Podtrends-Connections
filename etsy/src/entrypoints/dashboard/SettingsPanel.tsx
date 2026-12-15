import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Download,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ResetExecutionResult,
  ResetPreviewSummary,
  ResetTier,
} from '../../messaging/protocol';
import type { StorageDiagnostics } from '../../storage/repositories';
import {
  CollectorSettingsSchema,
  type CollectorSettings,
  type DailyTargetPreset,
  type FeasibilityAssessment,
} from '../../types/schemas';
import { isValidTimeZone } from '../../utils/time';
import { applyThemePreference, sendCollectorCommand } from '../../ui/rpc-client';

const PRESET_MAP: Record<Exclude<DailyTargetPreset, 'custom'>, { target: number; budget: number }> = {
  '1000': { target: 1000, budget: 140 },
  '5000': { target: 5000, budget: 650 },
  '10000': { target: 10000, budget: 1300 },
  '20000': { target: 20000, budget: 2600 },
  '40000': { target: 40000, budget: 5200 },
};

type SettingsGroupKey =
  | 'general'
  | 'collection'
  | 'targets'
  | 'scheduling'
  | 'browser'
  | 'storage'
  | 'backend'
  | 'export'
  | 'safety'
  | 'advanced';

const SETTINGS_GROUPS: Array<{ id: SettingsGroupKey; label: string }> = [
  { id: 'general', label: '1. General' },
  { id: 'collection', label: '2. Collection' },
  { id: 'targets', label: '3. Targets & Sort' },
  { id: 'scheduling', label: '4. Scheduling' },
  { id: 'browser', label: '5. Browser' },
  { id: 'storage', label: '6. Storage' },
  { id: 'backend', label: '7. Backend' },
  { id: 'export', label: '8. Export' },
  { id: 'safety', label: '9. Safety' },
  { id: 'advanced', label: '10. Advanced' },
];

const RESET_TIER_LABELS: Record<ResetTier, { title: string; subtitle: string }> = {
  reset_settings: {
    title: 'A. Reset Settings',
    subtitle:
      'Restores default collection strategy, daily target, page budget, sort modes, scheduling, and UI preferences while keeping collected data, sessions, targets, and backend credentials.',
  },
  clear_collection_data: {
    title: 'B. Clear Collection Data',
    subtitle:
      'Deletes local listings, ad observations, page scans, daily statistics, sessions, scan queue, checkpoints, adaptive history, and sync outbox while preserving settings, targets, and backend credentials.',
  },
  factory_reset: {
    title: 'C. Factory Reset',
    subtitle:
      'Restores extension to a clean installation state: deletes all IndexedDB stores, extension storage, custom targets, sessions, observations, image metadata, logs, sync queue, backend connection, and alarms, then reseeds 19 default POD targets.',
  },
};

export function SettingsPanel({
  draft,
  savedBaseline,
  onDraftChange,
  storage,
  feasibility,
  onSaved,
}: {
  draft: CollectorSettings;
  savedBaseline: CollectorSettings;
  onDraftChange: (next: CollectorSettings) => void;
  storage: StorageDiagnostics;
  feasibility: FeasibilityAssessment;
  onSaved: (fresh: CollectorSettings) => Promise<void>;
}) {
  const [activeGroup, setActiveGroup] = useState<SettingsGroupKey>('general');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Reset & Maintenance Pre-Flight Modal State (Sections 17 & 18)
  const [resetPreview, setResetPreview] = useState<ResetPreviewSummary | null>(null);
  const [resetConfirmed, setResetConfirmed] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [restoreTargetsConfirm, setRestoreTargetsConfirm] = useState(false);

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(savedBaseline),
    [draft, savedBaseline]
  );

  const validationIssue = useMemo(() => {
    if (!isValidTimeZone(draft.reporting_timezone)) {
      return `Invalid IANA timezone "${draft.reporting_timezone}" (e.g. use Asia/Ho_Chi_Minh or UTC).`;
    }
    if (draft.max_delay_between_pages_ms < draft.min_delay_between_pages_ms) {
      return 'Max Delay Between Pages must be greater than or equal to Min Delay.';
    }
    const parsed = CollectorSettingsSchema.safeParse(draft);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return `${issue?.path.join('.')}: ${issue?.message}`;
    }
    return null;
  }, [draft]);

  const update = <K extends keyof CollectorSettings>(key: K, val: CollectorSettings[K]) => {
    onDraftChange({ ...draft, [key]: val });
  };

  const selectPreset = (preset: DailyTargetPreset) => {
    if (preset === 'custom') {
      update('daily_target_preset', 'custom');
      return;
    }
    const cfg = PRESET_MAP[preset];
    onDraftChange({
      ...draft,
      daily_target_preset: preset,
      daily_unique_ads_target: cfg.target,
      daily_page_budget: cfg.budget,
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (validationIssue) {
      setNotice(`Validation error: ${validationIssue}`);
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const saved = await sendCollectorCommand<CollectorSettings>({
        type: 'SAVE_SETTINGS',
        settings: draft,
      });
      applyThemePreference(saved.theme);
      setNotice('Settings saved.');
      await onSaved(saved);
    } catch (err: unknown) {
      setNotice(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleRunRetention = async () => {
    const res = await sendCollectorCommand<{
      deletedObservations: number;
      deletedTasks: number;
      deletedLogs: number;
    }>({ type: 'RUN_RETENTION_CLEANUP' });
    setNotice(
      `Pruned ${res.deletedObservations} old synced observations, ${res.deletedTasks} terminal tasks, ${res.deletedLogs} logs.`
    );
    await onSaved(savedBaseline);
  };

  const openResetModal = async (tier: ResetTier) => {
    setResetBusy(true);
    setResetConfirmed(false);
    try {
      const preview = await sendCollectorCommand<ResetPreviewSummary>({
        type: 'GET_RESET_PREVIEW',
        tier,
      });
      setResetPreview(preview);
    } catch (err: unknown) {
      setNotice(`Preview error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResetBusy(false);
    }
  };

  const handleExportBackupZip = async () => {
    setResetBusy(true);
    try {
      const res = await sendCollectorCommand<{ filename: string }>({
        type: 'TRIGGER_EXPORT',
        format: 'zip',
      });
      setNotice(`Exported backup bundle: ${res.filename}`);
    } catch (err: unknown) {
      setNotice(`Backup export error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResetBusy(false);
    }
  };

  const handleExecuteReset = async () => {
    if (!resetPreview || !resetConfirmed) return;
    setResetBusy(true);
    try {
      const res = await sendCollectorCommand<ResetExecutionResult>({
        type: 'EXECUTE_RESET',
        tier: resetPreview.tier,
        confirmed: true,
      });
      const freshSettings = await sendCollectorCommand<CollectorSettings>({
        type: 'GET_SETTINGS',
      });
      applyThemePreference(freshSettings.theme);
      setResetPreview(null);
      setResetConfirmed(false);
      setNotice(
        `${RESET_TIER_LABELS[res.tier].title} completed at ${res.completed_at}${
          res.preserved_safety_lock ? ' (active safety restriction preserved)' : ''
        }.`
      );
      await onSaved(freshSettings);
    } catch (err: unknown) {
      setNotice(`Reset error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResetBusy(false);
    }
  };

  const handleRestoreDefaultTargets = async () => {
    await sendCollectorCommand({ type: 'RESTORE_DEFAULT_TARGETS' });
    setRestoreTargetsConfirm(false);
    setNotice('Restored curated 19 POD default targets.');
    await onSaved(savedBaseline);
  };

  return (
    <form onSubmit={(e) => void handleSave(e)} className="space-y-3">
      {/* Top Action Bar with Unsaved Changes State */}
      <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 px-3.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded">
        <div className="flex items-center gap-2 text-xs">
          {isDirty ? (
            <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 font-medium">
              Unsaved changes
            </span>
          ) : (
            <span className="text-slate-500">All changes saved</span>
          )}
          {validationIssue ? (
            <span className="text-rose-600 font-medium">{validationIssue}</span>
          ) : (
            notice && <span className="text-emerald-700 dark:text-emerald-400">{notice}</span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {isDirty && (
            <button
              type="button"
              onClick={() => onDraftChange(savedBaseline)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-slate-200 dark:border-slate-700"
            >
              <RotateCcw size={12} /> Discard
            </button>
          )}
          <button
            type="submit"
            disabled={saving || Boolean(validationIssue)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600 disabled:opacity-40"
          >
            <Save size={12} /> {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      </div>

      {/* 2-Column Sub-Nav Layout */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-1.5 space-y-0.5 h-fit">
          {SETTINGS_GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => setActiveGroup(g.id)}
              className={`w-full text-left px-2.5 py-1.5 text-xs font-medium rounded ${
                activeGroup === g.id
                  ? 'bg-slate-900 text-white dark:bg-slate-800 dark:text-emerald-400'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/50'
              }`}
            >
              {g.label}
            </button>
          ))}
        </div>

        <div className="md:col-span-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-4 text-xs space-y-3">
          {activeGroup === 'general' && (
            <>
              <h3 className="text-sm font-semibold">General Configuration</h3>
              <p className="text-slate-500">
                Timestamps are persisted in UTC and rolled up by your Reporting Timezone.
              </p>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Collector ID</label>
                  <input
                    value={draft.collector_id}
                    onChange={(e) => update('collector_id', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Collector Name</label>
                  <input
                    value={draft.collector_name}
                    onChange={(e) => update('collector_name', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Reporting Timezone (IANA)</label>
                  <input
                    value={draft.reporting_timezone}
                    onChange={(e) => update('reporting_timezone', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Market Context</label>
                  <input
                    value={draft.market}
                    onChange={(e) => update('market', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Theme</label>
                  <select
                    value={draft.theme}
                    onChange={(e) => update('theme', e.target.value as CollectorSettings['theme'])}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="system">System Default</option>
                    <option value="light">Light</option>
                    <option value="dark">Dark</option>
                  </select>
                </div>
              </div>
            </>
          )}

          {activeGroup === 'collection' && (
            <>
              <h3 className="text-sm font-semibold">Collection Strategy & Daily Budget</h3>
              <p className="text-slate-500">
                Deep Scan sequentially traverses each enabled target across pages 1–250 without Adaptive Discovery truncation.
              </p>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Collection Strategy</label>
                  <select
                    value={draft.collection_strategy}
                    onChange={(e) =>
                      update(
                        'collection_strategy',
                        e.target.value as CollectorSettings['collection_strategy']
                      )
                    }
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="deep_scan">Deep Scan — Sequential 1–250 Pages (Default)</option>
                    <option value="discovery">Discovery Scan — Optional Adaptive</option>
                    <option value="tracking">Tracking Scan — Optional Fixed Panel</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium mb-1">Default Max Pages / Target (1-250)</label>
                  <input
                    type="number"
                    min={1}
                    max={250}
                    value={draft.default_max_pages_per_target}
                    onChange={(e) => update('default_max_pages_per_target', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5 pt-1">
                {(['1000', '5000', '10000', '20000', '40000', 'custom'] as DailyTargetPreset[]).map(
                  (p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => selectPreset(p)}
                      className={`px-2.5 py-1 rounded border font-medium ${
                        draft.daily_target_preset === p
                          ? 'bg-slate-900 text-white border-slate-900 dark:bg-emerald-600 dark:border-emerald-600'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      {p === 'custom' ? 'Custom' : `${Number(p).toLocaleString()}/day`}
                    </button>
                  )
                )}
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Daily Unique Ads Target</label>
                  <input
                    type="number"
                    min={10}
                    value={draft.daily_unique_ads_target}
                    onChange={(e) => {
                      onDraftChange({
                        ...draft,
                        daily_target_preset: 'custom',
                        daily_unique_ads_target: Number(e.target.value),
                      });
                    }}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Daily Page Budget</label>
                  <input
                    type="number"
                    min={5}
                    value={draft.daily_page_budget}
                    onChange={(e) => update('daily_page_budget', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
              </div>

              <div className="space-y-1.5 pt-1">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.resume_unfinished_targets}
                    onChange={(e) => update('resume_unfinished_targets', e.target.checked)}
                  />
                  <span>Resume unfinished target checkpoints across sessions</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.stop_on_target_reached}
                    onChange={(e) => update('stop_on_target_reached', e.target.checked)}
                  />
                  <span>Stop scanning automatically once daily unique target is met</span>
                </label>
              </div>

              {/* Section 13 Budget & Projection Summary */}
              <div className="grid grid-cols-2 md:grid-cols-5 gap-2 p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40">
                <div>
                  <div className="text-[10px] text-slate-500">Expected Max Raw</div>
                  <div className="font-semibold tabular-nums">
                    {feasibility.expected_max_raw_ads.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Unique / Valid Pg</div>
                  <div className="font-semibold tabular-nums">
                    {feasibility.actual_unique_ads_per_valid_page}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Projected Yield</div>
                  <div className="font-semibold tabular-nums">
                    ~{feasibility.projected_daily_unique_ads.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Rem. Page Budget</div>
                  <div className="font-semibold tabular-nums">
                    {feasibility.remaining_budget_pages.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Rem. Unique Target</div>
                  <div className="font-semibold tabular-nums">
                    {feasibility.remaining_unique_target.toLocaleString()}
                  </div>
                </div>
              </div>

              {feasibility.warning_message && (
                <div className="p-2.5 rounded border border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
                  <b>Feasibility Notice:</b> {feasibility.warning_message}
                </div>
              )}
            </>
          )}

          {activeGroup === 'targets' && (
            <>
              <h3 className="text-sm font-semibold">Sort Strategy & Optional Adaptive Discovery</h3>
              <p className="text-slate-500">
                Relevancy (100%) is the default sort mode. Most Recent and Adaptive Discovery are optional and never override Deep Scan 250-page targets.
              </p>

              <div className="space-y-1.5 pt-1">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.enable_most_recent_sort}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      onDraftChange({
                        ...draft,
                        enable_most_recent_sort: checked,
                        default_relevancy_weight: checked ? 70 : 100,
                        default_most_recent_weight: checked ? 30 : 0,
                      });
                    }}
                  />
                  <span>Enable Most Recent sort mode (optional secondary sort)</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.adaptive_discovery_enabled}
                    onChange={(e) => update('adaptive_discovery_enabled', e.target.checked)}
                  />
                  <span>
                    Enable Adaptive Discovery for Discovery targets only (Deep Scan & Tracking remain fixed)
                  </span>
                </label>
              </div>

              <div className="grid grid-cols-3 gap-3 pt-2">
                <div>
                  <label className="block font-medium mb-1">Relevancy Weight (%)</label>
                  <input
                    type="number"
                    value={draft.default_relevancy_weight}
                    onChange={(e) => update('default_relevancy_weight', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Most Recent Weight (%)</label>
                  <input
                    type="number"
                    disabled={!draft.enable_most_recent_sort}
                    value={draft.default_most_recent_weight}
                    onChange={(e) => update('default_most_recent_weight', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent disabled:opacity-40"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Sort Allocation Mode</label>
                  <select
                    value={draft.sort_allocation_mode}
                    onChange={(e) =>
                      update(
                        'sort_allocation_mode',
                        e.target.value as CollectorSettings['sort_allocation_mode']
                      )
                    }
                    className="w-full px-2 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="round_rotation">Rotate Across Sessions</option>
                    <option value="page_budget_split">Split Target Page Budget</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium mb-1">Discovery Max Pages Cap</label>
                  <input
                    type="number"
                    min={1}
                    max={250}
                    disabled={!draft.adaptive_discovery_enabled}
                    value={draft.max_pages_cap}
                    onChange={(e) => update('max_pages_cap', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent disabled:opacity-40"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Min Sample Pages (Shrinkage K)</label>
                  <input
                    type="number"
                    min={2}
                    max={50}
                    disabled={!draft.adaptive_discovery_enabled}
                    value={draft.adaptive_min_sample_pages}
                    onChange={(e) => update('adaptive_min_sample_pages', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent disabled:opacity-40"
                  />
                </div>
              </div>
            </>
          )}

          {activeGroup === 'scheduling' && (
            <>
              <h3 className="text-sm font-semibold">Scheduling & Round Limits</h3>
              <p className="text-slate-500">
                Automatic Collection defaults to Manual Only (`manual`). Enable Scheduled Multi-Rounds only when ready for unattended alarms.
              </p>
              <div className="grid grid-cols-3 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Schedule Mode</label>
                  <select
                    value={draft.schedule_mode}
                    onChange={(e) =>
                      update('schedule_mode', e.target.value as CollectorSettings['schedule_mode'])
                    }
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="manual">Manual Only (Default)</option>
                    <option value="scheduled">Scheduled Multi-Rounds</option>
                    <option value="continuous">Continuous Within Budget</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium mb-1">Scheduled Rounds / Day</label>
                  <input
                    type="number"
                    min={1}
                    max={24}
                    value={draft.rounds_per_day}
                    onChange={(e) => update('rounds_per_day', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Interval Between Rounds (min)</label>
                  <input
                    type="number"
                    min={15}
                    value={draft.round_interval_minutes}
                    onChange={(e) => update('round_interval_minutes', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Allowed Start Hour (0-23)</label>
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={draft.allowed_start_hour}
                    onChange={(e) => update('allowed_start_hour', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Allowed End Hour (1-24)</label>
                  <input
                    type="number"
                    min={1}
                    max={24}
                    value={draft.allowed_end_hour}
                    onChange={(e) => update('allowed_end_hour', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  checked={draft.count_manual_runs_toward_schedule_limit}
                  onChange={(e) =>
                    update('count_manual_runs_toward_schedule_limit', e.target.checked)
                  }
                />
                <span>Count manual operator runs toward Scheduled Rounds / Day limit</span>
              </label>
            </>
          )}

          {activeGroup === 'browser' && (
            <>
              <h3 className="text-sm font-semibold">Browser & Tab Lifecycle</h3>
              <p className="text-slate-500">
                Controls scanner tab reuse, navigation commit timeout, and lazy-card DOM settle wait.
              </p>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Page Load Timeout (ms)</label>
                  <input
                    type="number"
                    min={5000}
                    value={draft.page_load_timeout_ms}
                    onChange={(e) => update('page_load_timeout_ms', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Render Settle Delay (ms)</label>
                  <input
                    type="number"
                    min={200}
                    value={draft.render_settle_delay_ms}
                    onChange={(e) => update('render_settle_delay_ms', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  checked={draft.reuse_scanner_tab}
                  onChange={(e) => update('reuse_scanner_tab', e.target.checked)}
                />
                <span>Reuse single dedicated background scanner tab (verified URL commit)</span>
              </label>
            </>
          )}

          {activeGroup === 'storage' && (
            <>
              <h3 className="text-sm font-semibold">IndexedDB v3 Storage & Retention</h3>
              <p className="text-slate-500">
                Listings: {storage.counts.master_listings.toLocaleString()} · Observations:{' '}
                {storage.counts.ad_observations.toLocaleString()} · Page Scans:{' '}
                {storage.counts.page_scans.toLocaleString()} · Sessions:{' '}
                {storage.counts.scan_runs.toLocaleString()}
              </p>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Retention Days</label>
                  <input
                    type="number"
                    min={3}
                    value={draft.retention_days}
                    onChange={(e) => update('retention_days', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Max Log Entries</label>
                  <input
                    type="number"
                    min={200}
                    value={draft.max_log_entries}
                    onChange={(e) => update('max_log_entries', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  checked={draft.protect_unsynced_data}
                  onChange={(e) => update('protect_unsynced_data', e.target.checked)}
                />
                <span>Never prune observations that have not been synced/archived</span>
              </label>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => void handleRunRetention()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700"
                >
                  <Trash2 size={12} /> Run Retention Cleanup Now
                </button>
              </div>
            </>
          )}

          {activeGroup === 'backend' && (
            <>
              <h3 className="text-sm font-semibold">Merch Research Collector Connection</h3>
              <p className="text-slate-500">
                Manual Sync is the default mode even when connected. Etsy Bulk API v3 keys stay strictly on Merch Research backend.
              </p>
              <div className="space-y-1.5 pt-1">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.backend_enabled}
                    onChange={(e) => update('backend_enabled', e.target.checked)}
                  />
                  <span>Enable Merch Research Backend Connection</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={!draft.backend_enabled}
                    checked={draft.auto_sync_enabled}
                    onChange={(e) => update('auto_sync_enabled', e.target.checked)}
                  />
                  <span>
                    Enable Automatic Background Sync (when unchecked, Manual Sync is used)
                  </span>
                </label>
              </div>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Backend Base URL</label>
                  <input
                    value={draft.backend_base_url}
                    onChange={(e) => update('backend_base_url', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Collector Bearer Token</label>
                  <input
                    type="password"
                    value={draft.backend_api_token}
                    onChange={(e) => update('backend_api_token', e.target.value)}
                    placeholder="Never included in exports or logs"
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Sync Batch Size (10-500)</label>
                  <input
                    type="number"
                    min={10}
                    max={500}
                    value={draft.sync_batch_size}
                    onChange={(e) => update('sync_batch_size', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Max Sync Retries</label>
                  <input
                    type="number"
                    min={1}
                    max={12}
                    value={draft.sync_max_retries}
                    onChange={(e) => update('sync_max_retries', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
              </div>
            </>
          )}

          {activeGroup === 'export' && (
            <>
              <h3 className="text-sm font-semibold">CSV / JSON / ZIP Export (Schema v2)</h3>
              <p className="text-slate-500">
                Exports include listings (with JSON-serialized image_urls), observations, page_scans, sessions, and manifest.json with zero secrets.
              </p>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Filename Prefix</label>
                  <input
                    value={draft.export_filename_prefix}
                    onChange={(e) => update('export_filename_prefix', e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Auto-Export Format</label>
                  <select
                    value={draft.auto_export_format}
                    onChange={(e) =>
                      update(
                        'auto_export_format',
                        e.target.value as CollectorSettings['auto_export_format']
                      )
                    }
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  >
                    <option value="zip">ZIP Bundle (Listings, Observations, Page Scans, Sessions, Manifest)</option>
                    <option value="csv">Listings CSV Only</option>
                    <option value="json">Full JSON</option>
                  </select>
                </div>
              </div>
              <label className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  checked={draft.auto_export_enabled}
                  onChange={(e) => update('auto_export_enabled', e.target.checked)}
                />
                <span>Automatically download export bundle at end of each completed session</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={draft.native_host_enabled}
                  onChange={(e) => update('native_host_enabled', e.target.checked)}
                />
                <span>Write directly to export folder via sandboxed Native Messaging Host if installed</span>
              </label>
            </>
          )}

          {activeGroup === 'safety' && (
            <>
              <h3 className="text-sm font-semibold">Safety & Access Restriction Guardrails</h3>
              <p className="text-slate-500">
                Enforces polite delays and locks out scheduled/automatic runs whenever CAPTCHA or HTTP 429/403 occurs.
              </p>
              <div className="grid grid-cols-3 gap-3 pt-1">
                <div>
                  <label className="block font-medium mb-1">Min Page Delay (ms)</label>
                  <input
                    type="number"
                    min={1000}
                    value={draft.min_delay_between_pages_ms}
                    onChange={(e) => update('min_delay_between_pages_ms', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Max Page Delay (ms)</label>
                  <input
                    type="number"
                    min={1500}
                    value={draft.max_delay_between_pages_ms}
                    onChange={(e) => update('max_delay_between_pages_ms', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
                <div>
                  <label className="block font-medium mb-1">Watchdog Timeout (ms)</label>
                  <input
                    type="number"
                    min={15000}
                    value={draft.watchdog_stale_task_ms}
                    onChange={(e) => update('watchdog_stale_task_ms', Number(e.target.value))}
                    className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  checked={draft.pause_on_captcha_or_rate_limit}
                  onChange={(e) => update('pause_on_captcha_or_rate_limit', e.target.checked)}
                />
                <span>Engage strict global Safety Lock on CAPTCHA, HTTP 429, HTTP 403, or Auth Wall</span>
              </label>
            </>
          )}

          {activeGroup === 'advanced' && (
            <div className="space-y-4">
              <div className="space-y-2">
                <h3 className="text-sm font-semibold">Advanced & Offline Simulation</h3>
                <p className="text-slate-500">
                  Use HTML Fixture Simulation Mode to verify end-to-end Deep Scan & UI behavior offline without contacting etsy.com.
                </p>
                <label className="flex items-center gap-2 pt-1">
                  <input
                    type="checkbox"
                    checked={draft.simulation_fixture_mode}
                    onChange={(e) => update('simulation_fixture_mode', e.target.checked)}
                  />
                  <span>Enable Safe HTML Fixture Simulation Mode (offline dry-run)</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={draft.debug_logging}
                    onChange={(e) => update('debug_logging', e.target.checked)}
                  />
                  <span>Enable verbose diagnostic logging</span>
                </label>
              </div>

              {/* Section 17 & 18: Reset & Maintenance */}
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                <div>
                  <h3 className="text-sm font-semibold">Reset & Maintenance</h3>
                  <p className="text-slate-500">
                    Three isolated reset tiers for testing and maintenance. Browser cookies, Etsy account sessions, and already-synced Merch Research server records are never modified.
                  </p>
                </div>

                {/* Tier A: Reset Settings + Restore Default Targets */}
                <div className="p-3 rounded border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
                  <div className="max-w-xl">
                    <div className="font-semibold">{RESET_TIER_LABELS.reset_settings.title}</div>
                    <div className="text-[11px] text-slate-500">
                      {RESET_TIER_LABELS.reset_settings.subtitle}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!restoreTargetsConfirm ? (
                      <button
                        type="button"
                        onClick={() => setRestoreTargetsConfirm(true)}
                        className="px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 font-medium"
                      >
                        Restore Default Targets
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRestoreDefaultTargets()}
                        className="px-2.5 py-1.5 rounded bg-amber-600 text-white font-medium"
                      >
                        Confirm Restore Targets
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={resetBusy}
                      onClick={() => void openResetModal('reset_settings')}
                      className="px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      Reset Settings...
                    </button>
                  </div>
                </div>

                {/* Tier B: Clear Collection Data */}
                <div className="p-3 rounded border border-amber-200 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20 flex flex-wrap items-center justify-between gap-2">
                  <div className="max-w-xl">
                    <div className="font-semibold text-amber-900 dark:text-amber-200">
                      {RESET_TIER_LABELS.clear_collection_data.title}
                    </div>
                    <div className="text-[11px] text-amber-800/80 dark:text-amber-300/80">
                      {RESET_TIER_LABELS.clear_collection_data.subtitle}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={resetBusy}
                    onClick={() => void openResetModal('clear_collection_data')}
                    className="px-3 py-1.5 rounded border border-amber-400 dark:border-amber-700 bg-white dark:bg-slate-900 text-amber-900 dark:text-amber-200 font-medium"
                  >
                    Clear Collection Data...
                  </button>
                </div>

                {/* Tier C: Factory Reset */}
                <div className="p-3 rounded border border-rose-200 dark:border-rose-900/70 bg-rose-50/50 dark:bg-rose-950/25 flex flex-wrap items-center justify-between gap-2">
                  <div className="max-w-xl">
                    <div className="font-semibold text-rose-900 dark:text-rose-200">
                      {RESET_TIER_LABELS.factory_reset.title}
                    </div>
                    <div className="text-[11px] text-rose-800/80 dark:text-rose-300/80">
                      {RESET_TIER_LABELS.factory_reset.subtitle}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={resetBusy}
                    onClick={() => void openResetModal('factory_reset')}
                    className="px-3 py-1.5 rounded bg-rose-600 text-white font-medium hover:bg-rose-500"
                  >
                    Factory Reset...
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Safe 14-Step Reset Pre-Flight Confirmation Modal (Section 18) */}
      {resetPreview && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded p-4 space-y-3 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
              <h3 className="text-sm font-semibold">
                Confirm {RESET_TIER_LABELS[resetPreview.tier].title}
              </h3>
              <button
                type="button"
                onClick={() => setResetPreview(null)}
                className="p-1 rounded border border-slate-200 dark:border-slate-700"
              >
                <X size={14} />
              </button>
            </div>

            <p className="text-slate-600 dark:text-slate-300">
              {RESET_TIER_LABELS[resetPreview.tier].subtitle}
            </p>

            {/* Unsynced Warning */}
            {resetPreview.unsynced_records_count > 0 && resetPreview.tier !== 'reset_settings' && (
              <div className="p-2.5 rounded border border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100 flex items-start gap-2">
                <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-600" />
                <div>
                  <b>Unsynced Data Warning:</b>{' '}
                  {resetPreview.unsynced_records_count.toLocaleString()} local observation(s) have
                  not been synced to Merch Research. Export a backup ZIP below before proceeding.
                </div>
              </div>
            )}

            {/* Safety Lock Preservation Notice */}
            {resetPreview.safety_lock_will_be_preserved && (
              <div className="p-2.5 rounded border border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-100 flex items-start gap-2">
                <ShieldAlert size={15} className="shrink-0 mt-0.5 text-rose-600" />
                <div>
                  <b>Active Safety Restriction Preserved:</b> An active access restriction / CAPTCHA
                  lock is currently engaged and will remain active after reset until Etsy access is
                  verified.
                </div>
              </div>
            )}

            {/* Deletion Breakdown */}
            <div className="p-2.5 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 space-y-1">
              <div className="font-semibold">Application-Owned Local Records to Remove:</div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] tabular-nums">
                <div>Listings: <b>{resetPreview.will_delete.listings.toLocaleString()}</b></div>
                <div>Observations: <b>{resetPreview.will_delete.observations.toLocaleString()}</b></div>
                <div>Page Scans: <b>{resetPreview.will_delete.page_scans.toLocaleString()}</b></div>
                <div>Sessions: <b>{resetPreview.will_delete.sessions.toLocaleString()}</b></div>
                <div>Queue Tasks/Jobs: <b>{resetPreview.will_delete.tasks_and_jobs.toLocaleString()}</b></div>
                <div>Sync Outbox: <b>{resetPreview.will_delete.sync_batches.toLocaleString()}</b></div>
                <div>Custom Targets: <b>{resetPreview.will_delete.custom_targets}</b></div>
                <div>
                  Credentials:{' '}
                  <b>{resetPreview.will_delete.credentials ? 'Cleared' : 'Preserved'}</b>
                </div>
              </div>
              <div className="text-[10px] text-slate-500 pt-1">
                Never touches browser cookies, Etsy login sessions, browser history, or synced Merch Research server data.
              </div>
            </div>

            {/* Backup Export Action */}
            <div className="flex items-center justify-between">
              <button
                type="button"
                disabled={resetBusy}
                onClick={() => void handleExportBackupZip()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 font-medium"
              >
                <Download size={12} /> Export Backup ZIP First
              </button>
              {resetPreview.has_active_scan_or_tasks && (
                <span className="text-[11px] text-amber-700 dark:text-amber-300">
                  Active runners & scan tab will be stopped safely
                </span>
              )}
            </div>

            <label className="flex items-center gap-2 pt-1 cursor-pointer font-medium">
              <input
                type="checkbox"
                checked={resetConfirmed}
                onChange={(e) => setResetConfirmed(e.target.checked)}
              />
              <span>I understand this local reset action cannot be undone</span>
            </label>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                disabled={resetBusy}
                onClick={() => setResetPreview(null)}
                className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={resetBusy || !resetConfirmed}
                onClick={() => void handleExecuteReset()}
                className="px-3.5 py-1.5 rounded bg-rose-600 text-white font-medium disabled:opacity-40"
              >
                {resetBusy ? 'Executing Safe Reset...' : 'Confirm & Execute Reset'}
              </button>
            </div>
          </div>
        </div>
      )}
    </form>
  );
}
