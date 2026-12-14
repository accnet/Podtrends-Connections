import React, { useState } from 'react';
import { Save, Trash2 } from 'lucide-react';
import type { StorageDiagnostics } from '../../storage/repositories';
import type { CollectorSettings, DailyTargetPreset } from '../../types/schemas';
import { applyThemePreference, sendCollectorCommand } from '../../ui/rpc-client';

const PRESET_MAP: Record<Exclude<DailyTargetPreset, 'custom'>, { target: number; budget: number }> = {
  '1000': { target: 1000, budget: 110 },
  '5000': { target: 5000, budget: 550 },
  '10000': { target: 10000, budget: 1100 },
  '20000': { target: 20000, budget: 2200 },
  '40000': { target: 40000, budget: 4400 },
};

export function SettingsPanel({
  initialSettings,
  storage,
  onSaved,
}: {
  initialSettings: CollectorSettings;
  storage: StorageDiagnostics;
  onSaved: () => Promise<void>;
}) {
  const [form, setForm] = useState<CollectorSettings>(initialSettings);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const update = <K extends keyof CollectorSettings>(key: K, val: CollectorSettings[K]) => {
    setForm((prev) => ({ ...prev, [key]: val }));
  };

  const selectPreset = (preset: DailyTargetPreset) => {
    if (preset === 'custom') {
      update('daily_target_preset', 'custom');
      return;
    }
    const cfg = PRESET_MAP[preset];
    setForm((prev) => ({
      ...prev,
      daily_target_preset: preset,
      daily_unique_ads_target: cfg.target,
      daily_page_budget: cfg.budget,
    }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      const saved = await sendCollectorCommand<CollectorSettings>({
        type: 'SAVE_SETTINGS',
        settings: form,
      });
      setForm(saved);
      applyThemePreference(saved.theme);
      setNotice('Settings saved successfully.');
      await onSaved();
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
      `Retention cleanup completed: removed ${res.deletedObservations} synced old observations, ${res.deletedTasks} old tasks, ${res.deletedLogs} logs.`
    );
    await onSaved();
  };

  const SectionCard = ({
    title,
    subtitle,
    children,
  }: {
    title: string;
    subtitle: string;
    children: React.ReactNode;
  }) => (
    <section className="p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-md space-y-3">
      <div className="border-b border-slate-100 dark:border-slate-800 pb-2">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
        <p className="text-xs text-slate-500 dark:text-slate-400">{subtitle}</p>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">{children}</div>
    </section>
  );

  return (
    <form onSubmit={(e) => void handleSave(e)} className="space-y-4 pb-10">
      <div className="flex items-center justify-between sticky top-0 z-10 py-2.5 px-4 bg-slate-50/95 dark:bg-slate-950/95 backdrop-blur border border-slate-200 dark:border-slate-800 rounded-md">
        <div className="text-xs text-slate-600 dark:text-slate-300">
          {notice ?? 'Configure all 10 operational groups for Etsy Ads Collector.'}
        </div>
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600 hover:opacity-90 disabled:opacity-50"
        >
          <Save size={13} /> {saving ? 'Saving...' : 'Save All Settings'}
        </button>
      </div>

      {/* 1. General */}
      <SectionCard
        title="1. General"
        subtitle="Collector identity, market context, reporting timezone, and UI theme"
      >
        <div>
          <label className="block font-medium mb-1">Collector ID</label>
          <input
            value={form.collector_id}
            onChange={(e) => update('collector_id', e.target.value)}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Collector Name</label>
          <input
            value={form.collector_name}
            onChange={(e) => update('collector_name', e.target.value)}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Reporting Timezone (UTC stored)</label>
          <input
            value={form.reporting_timezone}
            onChange={(e) => update('reporting_timezone', e.target.value)}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Market</label>
          <input
            value={form.market}
            onChange={(e) => update('market', e.target.value)}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Theme Mode</label>
          <select
            value={form.theme}
            onChange={(e) => update('theme', e.target.value as CollectorSettings['theme'])}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
          >
            <option value="system">System Default</option>
            <option value="light">Light Mode</option>
            <option value="dark">Dark Mode</option>
          </select>
        </div>
      </SectionCard>

      {/* 2. Collection Targets */}
      <SectionCard
        title="2. Collection Targets"
        subtitle="Daily unique advertised listings goal and page scan budget (40k/day requires benchmark verification)"
      >
        <div className="md:col-span-3 flex flex-wrap items-center gap-1.5">
          {(['1000', '5000', '10000', '20000', '40000', 'custom'] as DailyTargetPreset[]).map(
            (p) => (
              <button
                key={p}
                type="button"
                onClick={() => selectPreset(p)}
                className={`px-2.5 py-1 rounded border text-xs font-medium ${
                  form.daily_target_preset === p
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-emerald-600 dark:border-emerald-600'
                    : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {p === 'custom' ? 'Custom' : `${Number(p).toLocaleString()} ads/day`}
              </button>
            )
          )}
        </div>
        <div>
          <label className="block font-medium mb-1">Daily Unique Ads Target</label>
          <input
            type="number"
            min={10}
            value={form.daily_unique_ads_target}
            onChange={(e) => {
              update('daily_target_preset', 'custom');
              update('daily_unique_ads_target', Number(e.target.value));
            }}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Daily Page Budget</label>
          <input
            type="number"
            min={5}
            value={form.daily_page_budget}
            onChange={(e) => update('daily_page_budget', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div className="flex items-center gap-2 pt-5">
          <input
            type="checkbox"
            checked={form.stop_on_target_reached}
            onChange={(e) => update('stop_on_target_reached', e.target.checked)}
          />
          <span>Stop scanning automatically once daily target is met</span>
        </div>
      </SectionCard>

      {/* 3. Scan Strategies */}
      <SectionCard
        title="3. Scan Strategies & Adaptive Discovery"
        subtitle="Sort mode mix (default 70% Relevancy / 30% Most Recent) and Discovery optimization"
      >
        <div>
          <label className="block font-medium mb-1">Relevancy Weight (%)</label>
          <input
            type="number"
            value={form.default_relevancy_weight}
            onChange={(e) => update('default_relevancy_weight', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Most Recent Weight (%)</label>
          <input
            type="number"
            value={form.default_most_recent_weight}
            onChange={(e) => update('default_most_recent_weight', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Adaptive Max Pages Cap</label>
          <input
            type="number"
            value={form.max_pages_cap}
            onChange={(e) => update('max_pages_cap', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={form.adaptive_discovery_enabled}
            onChange={(e) => update('adaptive_discovery_enabled', e.target.checked)}
          />
          <span>Enable Adaptive Discovery (Tracking targets remain fixed)</span>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={form.enable_top_reviews}
            onChange={(e) => update('enable_top_reviews', e.target.checked)}
          />
          <span>Enable Top Customer Reviews sort</span>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={form.enable_lowest_price}
            onChange={(e) => update('enable_lowest_price', e.target.checked)}
          />
          <span>Enable Lowest Price sort</span>
        </label>
      </SectionCard>

      {/* 4. Scheduling */}
      <SectionCard
        title="4. Scheduling & Rounds"
        subtitle="Persistent Alarms-based multi-round daily execution"
      >
        <div>
          <label className="block font-medium mb-1">Schedule Mode</label>
          <select
            value={form.schedule_mode}
            onChange={(e) =>
              update('schedule_mode', e.target.value as CollectorSettings['schedule_mode'])
            }
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
          >
            <option value="manual">Manual Only</option>
            <option value="scheduled">Scheduled Multi-Rounds</option>
            <option value="continuous">Continuous Within Budget</option>
          </select>
        </div>
        <div>
          <label className="block font-medium mb-1">Rounds Per Day</label>
          <input
            type="number"
            min={1}
            max={24}
            value={form.rounds_per_day}
            onChange={(e) => update('rounds_per_day', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Interval Between Rounds (min)</label>
          <input
            type="number"
            min={15}
            value={form.round_interval_minutes}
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
            value={form.allowed_start_hour}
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
            value={form.allowed_end_hour}
            onChange={(e) => update('allowed_end_hour', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
      </SectionCard>

      {/* 5. Browser */}
      <SectionCard
        title="5. Browser & Tab Lifecycle"
        subtitle="Tab reuse, load timeouts, and lazy-render settling"
      >
        <div>
          <label className="block font-medium mb-1">Page Load Timeout (ms)</label>
          <input
            type="number"
            value={form.page_load_timeout_ms}
            onChange={(e) => update('page_load_timeout_ms', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Render Settle Delay (ms)</label>
          <input
            type="number"
            value={form.render_settle_delay_ms}
            onChange={(e) => update('render_settle_delay_ms', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <label className="flex items-center gap-2 pt-5">
          <input
            type="checkbox"
            checked={form.reuse_scanner_tab}
            onChange={(e) => update('reuse_scanner_tab', e.target.checked)}
          />
          <span>Reuse single dedicated background scanner tab</span>
        </label>
      </SectionCard>

      {/* 6. Storage */}
      <SectionCard
        title="6. Local Storage (IndexedDB)"
        subtitle="Retention policy and unsynced data protection"
      >
        <div>
          <label className="block font-medium mb-1">Retention Days</label>
          <input
            type="number"
            min={3}
            value={form.retention_days}
            onChange={(e) => update('retention_days', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <label className="flex items-center gap-2 pt-5">
          <input
            type="checkbox"
            checked={form.protect_unsynced_data}
            onChange={(e) => update('protect_unsynced_data', e.target.checked)}
          />
          <span>Never prune unsynced observations</span>
        </label>
        <div className="flex items-center justify-between pt-4">
          <span className="text-slate-500">
            Observations: {storage.counts.ad_observations.toLocaleString()} · Master:{' '}
            {storage.counts.master_listings.toLocaleString()}
          </span>
          <button
            type="button"
            onClick={() => void handleRunRetention()}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <Trash2 size={12} /> Prune Old Data
          </button>
        </div>
      </SectionCard>

      {/* 7. Backend Integration */}
      <SectionCard
        title="7. Backend Integration (Merch Research API)"
        subtitle="Batch observation ingestion; Etsy API secrets live strictly on backend"
      >
        <label className="flex items-center gap-2 pt-5">
          <input
            type="checkbox"
            checked={form.backend_enabled}
            onChange={(e) => update('backend_enabled', e.target.checked)}
          />
          <span>Enable Backend Batch Sync</span>
        </label>
        <div>
          <label className="block font-medium mb-1">Backend Base URL</label>
          <input
            value={form.backend_base_url}
            onChange={(e) => update('backend_base_url', e.target.value)}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Collector Bearer Token</label>
          <input
            type="password"
            value={form.backend_api_token}
            onChange={(e) => update('backend_api_token', e.target.value)}
            placeholder="Configured per collector node"
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
          />
        </div>
      </SectionCard>

      {/* 8. Export */}
      <SectionCard
        title="8. CSV / JSON / ZIP Export"
        subtitle="Browser Downloads API and optional sandboxed Native Messaging Host"
      >
        <label className="flex items-center gap-2 pt-5">
          <input
            type="checkbox"
            checked={form.auto_export_enabled}
            onChange={(e) => update('auto_export_enabled', e.target.checked)}
          />
          <span>Auto-export bundle on run completion</span>
        </label>
        <div>
          <label className="block font-medium mb-1">Export Filename Prefix</label>
          <input
            value={form.export_filename_prefix}
            onChange={(e) => update('export_filename_prefix', e.target.value)}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono"
          />
        </div>
        <label className="flex items-center gap-2 pt-5">
          <input
            type="checkbox"
            checked={form.native_host_enabled}
            onChange={(e) => update('native_host_enabled', e.target.checked)}
          />
          <span>Use Native Messaging Host if installed</span>
        </label>
      </SectionCard>

      {/* 9. Safety & Limits */}
      <SectionCard
        title="9. Safety & Compliance Limits"
        subtitle="Polite pacing, retry bounds, watchdog timeout, and immediate CAPTCHA/429 halt"
      >
        <div>
          <label className="block font-medium mb-1">Min Delay Between Pages (ms)</label>
          <input
            type="number"
            min={1000}
            value={form.min_delay_between_pages_ms}
            onChange={(e) => update('min_delay_between_pages_ms', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Max Delay Between Pages (ms)</label>
          <input
            type="number"
            min={1500}
            value={form.max_delay_between_pages_ms}
            onChange={(e) => update('max_delay_between_pages_ms', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <div>
          <label className="block font-medium mb-1">Watchdog Stale Task Timeout (ms)</label>
          <input
            type="number"
            min={15000}
            value={form.watchdog_stale_task_ms}
            onChange={(e) => update('watchdog_stale_task_ms', Number(e.target.value))}
            className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent"
          />
        </div>
        <label className="md:col-span-2 flex items-center gap-2">
          <input
            type="checkbox"
            checked={form.pause_on_captcha_or_rate_limit}
            onChange={(e) => update('pause_on_captcha_or_rate_limit', e.target.checked)}
          />
          <span>Immediately pause on CAPTCHA, HTTP 429, HTTP 403, or access restriction</span>
        </label>
      </SectionCard>

      {/* 10. Advanced */}
      <SectionCard
        title="10. Advanced & Dry-Run Fixtures"
        subtitle="Offline HTML fixture simulation for testing pipeline & UI without hitting live Etsy"
      >
        <label className="md:col-span-2 flex items-center gap-2">
          <input
            type="checkbox"
            checked={form.simulation_fixture_mode}
            onChange={(e) => update('simulation_fixture_mode', e.target.checked)}
          />
          <span>Enable Safe HTML Fixture Simulation Mode (offline dry-run)</span>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={form.debug_logging}
            onChange={(e) => update('debug_logging', e.target.checked)}
          />
          <span>Verbose debug logging</span>
        </label>
      </SectionCard>
    </form>
  );
}
