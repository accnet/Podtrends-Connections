import { Save } from 'lucide-react';
import { useState } from 'react';
import { saveSettings } from '../storage/repositories';
import { DEFAULT_PAGE_LIMIT, type CaptureMode, type CollectorSettings, type SupportedSchemaVersion } from '../types/models';
import { Button, Card, Check, Field, Input, Select } from './components';
import type { SessionProps } from './session';
import type { Collector } from './use-collector';

/** Numbers stay text while they are typed. */
type Draft = Omit<CollectorSettings, 'default_page_limit' | 'auto_nav_delay_ms'> & { default_page_limit: string; auto_nav_delay_ms: string };
const toDraft = (saved: CollectorSettings): Draft => ({
  ...saved, default_page_limit: String(saved.default_page_limit), auto_nav_delay_ms: String(saved.auto_nav_delay_ms),
});

export interface SettingsDraft { value: Draft; dirty: boolean; change: (patch: Partial<Draft>) => void; reset: () => void }

/** Lives in the frame, so a half-finished change survives a look at another section. */
export function useSettingsDraft(saved: CollectorSettings | null): SettingsDraft {
  const [patch, setPatch] = useState<Partial<Draft>>({});
  const base = saved ? toDraft(saved) : ({} as Draft);
  const value = { ...base, ...patch };
  const dirty = (Object.keys(patch) as Array<keyof Draft>).some((key) => patch[key] !== base[key]);
  return { value, dirty, change: (next) => setPatch((old) => ({ ...old, ...next })), reset: () => setPatch({}) };
}

export function SettingsSection({ act, busy, draft, setForm }: SessionProps & { draft: SettingsDraft } & Pick<Collector, 'setForm'>) {
  const { value, dirty, change, reset } = draft;
  const save = () => act(async () => {
    const saved = await saveSettings({
      csv_schema_version: value.csv_schema_version,
      default_page_limit: Number(value.default_page_limit) || DEFAULT_PAGE_LIMIT,
      default_capture_mode: value.default_capture_mode,
      allow_auto_navigation: value.allow_auto_navigation,
      auto_nav_delay_ms: Number(value.auto_nav_delay_ms) || 3200,
      filename_prefix: value.filename_prefix.trim() || 'merch_collector',
      csv_include_utf8_bom: value.csv_include_utf8_bom,
    });
    setForm({ mode: saved.default_capture_mode, pages: saved.default_page_limit });
    reset();
    return 'Settings saved.';
  });
  return (
    <form className="space-y-3 md:space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-white px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-900">
        <span role="status" className={dirty ? 'font-medium text-amber-800 dark:text-amber-300' : 'text-slate-500 dark:text-slate-400'}>{dirty ? 'Unsaved changes' : 'All changes saved'}</span>
        <div className="flex gap-1.5">
          {dirty && <Button size="md" onClick={reset}>Undo</Button>}
          <Button type="submit" variant="primary" size="md" disabled={busy || !dirty}><Save size={13} aria-hidden /> Save settings</Button>
        </div>
      </div>
      <div className="grid items-start gap-3 md:gap-4 lg:grid-cols-2">
        <Card title="Collecting">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Default capture mode" className="col-span-2">
              <Select value={value.default_capture_mode} onChange={(event) => change({ default_capture_mode: event.target.value as CaptureMode })}>
                <option value="multi_assisted">Several pages, I turn them</option>
                <option value="current_page">This page only</option>
                <option value="multi_auto">Several pages, turned automatically</option>
              </Select>
            </Field>
            <Field label="Default pages"><Input type="number" min={1} max={200} required value={value.default_page_limit} onChange={(event) => change({ default_page_limit: event.target.value })} /></Field>
            <Field label="Wait between pages (ms)"><Input type="number" min={1500} step={100} required value={value.auto_nav_delay_ms} onChange={(event) => change({ auto_nav_delay_ms: event.target.value })} /></Field>
          </div>
          <Check checked={value.allow_auto_navigation} onChange={(event) => change({ allow_auto_navigation: event.target.checked })}>Allow automatic page turning. Only when the source permits it.</Check>
        </Card>
        <Card title="Export">
          <div className="grid grid-cols-2 gap-3">
            <Field label="CSV schema">
              <Select value={value.csv_schema_version} onChange={(event) => change({ csv_schema_version: event.target.value as SupportedSchemaVersion })}>
                <option value="1.1">v1.1 (default)</option><option value="1.0">v1.0 (legacy)</option>
              </Select>
            </Field>
            <Field label="File name starts with"><Input value={value.filename_prefix} onChange={(event) => change({ filename_prefix: event.target.value })} /></Field>
          </div>
          <Check checked={value.csv_include_utf8_bom} onChange={(event) => change({ csv_include_utf8_bom: event.target.checked })}>Add a UTF-8 mark to CSV files, so Excel shows special characters correctly</Check>
        </Card>
      </div>
    </form>
  );
}
