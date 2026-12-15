import { Play, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { BatchTestState } from '../core/scheduler';
import type { ScheduleIntervalType, ScheduleJobConfig } from '../types/models';
import { Badge, Button, Card, Check, ConfirmButton, Empty, Field, Input, Select } from './components';
import { CATEGORY_PRESETS, DEFAULT_CHECK_URL } from './presets';
import type { SessionProps } from './session';
import { isRedbubble } from './tabs';
import { ask, type Act } from './use-collector';
import { formatDateTime } from './utils';

function redbubbleUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new Error('Invalid Redbubble target URL.');
  }
  if (!isRedbubble(url.href)) throw new Error('Target URL must be on redbubble.com.');
  return url;
}

function AddSchedule({ act, busy, onClose }: { act: Act; busy: boolean; onClose: () => void }) {
  const [url, setUrl] = useState(CATEGORY_PRESETS[0]!.url);
  const [interval, setInterval] = useState<ScheduleIntervalType>('interval_minutes');
  const preset = CATEGORY_PRESETS.find((item) => item.url === url);

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? '').trim();
    void act(async () => {
      if (fields.get('source_permission_confirmed') !== 'on') throw new Error('Confirm that the source allows automated runs before you add a schedule.');
      const target = redbubbleUrl(url);
      const label = preset?.label ?? (target.pathname.replace(/^\/shop\/?/, '') || 'Redbubble Trending');
      const now = new Date().toISOString();
      const schedule: ScheduleJobConfig = {
        id: `sched_${Date.now().toString(36)}`, name: label, enabled: true, source: 'redbubble', target_url: target.href,
        category_label: label, sort_type: target.searchParams.get('sortOrder') || 'trending',
        target_pages: Math.min(100, Math.max(1, Number(text('target_pages')) || 20)),
        interval_type: interval,
        interval_minutes: interval === 'interval_minutes' ? Math.max(5, Number.parseInt(text('every_minutes'), 10) || 360) : 1440,
        daily_time_utc: interval === 'daily_time' ? text('daily_time') || '02:00' : '02:00',
        auto_export_format: text('auto_export_format') as ScheduleJobConfig['auto_export_format'],
        retention_max_snapshots: Math.max(1, Number(text('retention_max_snapshots')) || 50),
        source_permission_confirmed: true, created_at: now, updated_at: now,
        last_run_at: null, last_snapshot_id: null, last_status: null, next_run_at: null,
      };
      await ask({ type: 'BG_SAVE_SCHEDULE', schedule });
      onClose();
      return `Schedule "${label}" added.`;
    });
  };

  return (
    <form onSubmit={save} className="space-y-3 border-b border-slate-200 bg-slate-50 p-3.5 dark:border-slate-800 dark:bg-slate-950/60">
      <div className="grid gap-3 sm:grid-cols-[1fr_2fr]">
        <Field label="Category">
          <Select value={preset?.url ?? ''} onChange={(event) => event.target.value && setUrl(event.target.value)}>
            {CATEGORY_PRESETS.map((item) => <option key={item.url} value={item.url}>{item.label}</option>)}
            {!preset && <option value="">Custom address</option>}
          </Select>
        </Field>
        <Field label="Listing address"><Input mono type="url" name="target_url" required value={url} onChange={(event) => setUrl(event.target.value)} /></Field>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Field label="Repeat">
          <Select value={interval} onChange={(event) => setInterval(event.target.value as ScheduleIntervalType)}>
            <option value="interval_minutes">Every N minutes</option><option value="daily_time">Daily (UTC)</option>
          </Select>
        </Field>
        {interval === 'interval_minutes'
          ? <Field label="Minutes"><Input key="every" type="number" name="every_minutes" min={5} required defaultValue={360} /></Field>
          : <Field label="Time (UTC)"><Input key="daily" type="time" name="daily_time" required defaultValue="02:00" /></Field>}
        <Field label="Pages"><Input type="number" name="target_pages" min={1} max={100} required defaultValue={20} /></Field>
        <Field label="Export after each run">
          <Select name="auto_export_format" defaultValue="zip"><option value="zip">ZIP (full)</option><option value="csv">CSV only</option><option value="none">None</option></Select>
        </Field>
        <Field label="Snapshots to keep"><Input type="number" name="retention_max_snapshots" min={1} max={500} required defaultValue={50} /></Field>
      </div>
      <Check name="source_permission_confirmed">The source allows automated runs. A run stops at a CAPTCHA, a Cloudflare check or HTTP 403/429.</Check>
      <div className="flex gap-1.5">
        <Button type="submit" variant="primary" size="md" disabled={busy}>Add schedule</Button>
        <Button size="md" onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

const everyText = (minutes: number) => (minutes % 60 === 0 ? `Every ${minutes / 60} h` : `Every ${minutes} min`);
const lastTone = (status: string | null) =>
  !status ? '' : status.startsWith('completed') ? 'text-emerald-700 dark:text-emerald-400' : /^(blocked|failed)/.test(status) ? 'text-rose-700 dark:text-rose-400' : '';

function ScheduleRow({ job, act, busy, onStarted }: { job: ScheduleJobConfig; act: Act; busy: boolean; onStarted: () => void }) {
  const facts: Array<[string, string, string?]> = [
    ['Runs', job.interval_type === 'daily_time' ? `Daily ${job.daily_time_utc} UTC` : everyText(job.interval_minutes)],
    ['Next', job.enabled ? formatDateTime(job.next_run_at) : '—'],
    ['Last', job.last_status || 'never', lastTone(job.last_status)],
    ['Pages', String(job.target_pages)],
    ['Export', job.auto_export_format === 'none' ? 'None' : job.auto_export_format.toUpperCase()],
    ['Keeps', String(job.retention_max_snapshots)],
  ];
  return (
    <li className={`grid gap-x-4 gap-y-2 px-3.5 py-3 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,2fr)_auto] lg:items-center ${job.enabled ? '' : 'bg-slate-50 dark:bg-slate-950/40'}`}>
      <div className="flex min-w-0 items-center gap-2.5">
        <button type="button" role="switch" aria-checked={job.enabled} aria-label={`Schedule ${job.name}`} disabled={busy} title={job.enabled ? 'Turn off' : 'Turn on'}
          onClick={() => void act(async () => { await ask({ type: 'BG_SAVE_SCHEDULE', schedule: { ...job, enabled: !job.enabled } }); })}>
          <Badge tone={job.enabled ? 'good' : 'neutral'}>{job.enabled ? 'On' : 'Off'}</Badge>
        </button>
        <div className="min-w-0">
          <div className="truncate font-semibold">{job.name}</div>
          <div className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400" title={job.target_url}>{job.target_url.replace('https://www.', '')}</div>
        </div>
      </div>
      <dl className="grid grid-cols-3 gap-x-3 gap-y-1.5 lg:grid-cols-6">
        {facts.map(([label, value, tone = '']) => (
          <div key={label} className="min-w-0">
            <dt className="text-[11px] text-slate-500 dark:text-slate-400">{label}</dt>
            <dd className={`break-words tabular-nums ${tone}`}>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex justify-end gap-1.5">
        <Button disabled={busy} onClick={() => void act(async () => { await ask({ type: 'BG_RUN_SCHEDULE_NOW', scheduleId: job.id }); onStarted(); return 'Scheduled snapshot started.'; })}>
          <Play size={12} aria-hidden /> Run now
        </Button>
        <ConfirmButton label={<Trash2 size={13} />} title={`Delete schedule ${job.name}`} confirmLabel="Delete" disabled={busy}
          onConfirm={() => void act(async () => { await ask({ type: 'BG_DELETE_SCHEDULE', scheduleId: job.id }); return 'Schedule deleted.'; })} />
      </div>
    </li>
  );
}

function BatchBadge({ batch }: { batch: BatchTestState | null }) {
  if (batch?.active) return <Badge tone="info">Running {batch.currentRunIndex}/{batch.totalSessions}</Badge>;
  if (batch?.haltedByChallenge) return <Badge tone="bad">Blocked</Badge>;
  if (batch?.finishedAt) return <Badge tone="good">Finished {batch.runs.length}/{batch.totalSessions}</Badge>;
  return null;
}

function StabilityCheck({ data, act, busy }: SessionProps) {
  const { batch, tab } = data;
  const [sessions, setSessions] = useState(String(batch?.totalSessions ?? 5));
  const start = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const number = (name: string, least: number, usual: number) => Math.max(least, Number(fields.get(name)) || usual);
    const totalSessions = number('batch_sessions', 1, 5);
    void act(async () => {
      await ask({
        type: 'BG_START_BATCH_TEST', targetUrl: String(fields.get('batch_target_url') ?? '').trim(), totalSessions,
        pagesPerSession: number('batch_pages', 1, 5), cooldownSeconds: number('batch_cooldown', 3, 15),
      });
      return `Started a check of ${totalSessions} snapshots in a row.`;
    });
  };
  return (
    <Card title="Stability check" note="Takes several snapshots in a row and stops at the first CAPTCHA, Cloudflare check or refusal." aside={<BatchBadge batch={batch} />}>
      <form onSubmit={start} className="space-y-3">
        <Field label="Listing address">
          <Input mono type="url" name="batch_target_url" required defaultValue={batch?.targetUrl || (tab?.url.includes('redbubble.com/shop') ? tab.url : DEFAULT_CHECK_URL)} />
        </Field>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Snapshots"><Input type="number" name="batch_sessions" min={1} max={20} required value={sessions} onChange={(event) => setSessions(event.target.value)} /></Field>
          <Field label="Pages each"><Input type="number" name="batch_pages" min={1} max={50} required defaultValue={batch?.pagesPerSession ?? 5} /></Field>
          <Field label="Pause (s)"><Input type="number" name="batch_cooldown" min={3} max={300} required defaultValue={batch?.cooldownSeconds ?? 15} /></Field>
        </div>
        {batch?.active
          ? <Button variant="dangerSolid" size="md" onClick={() => void act(async () => { await ask({ type: 'BG_STOP_BATCH_TEST' }); return 'Check stopped.'; })}>Stop check</Button>
          : <Button type="submit" size="md" disabled={busy}><Play size={13} aria-hidden /> Run {sessions || '…'} snapshots</Button>}
      </form>
      {batch && batch.runs.length > 0 && (
        <ol className="divide-y divide-slate-100 rounded border border-slate-200 tabular-nums dark:divide-slate-800 dark:border-slate-800">
          {batch.runs.map((run) => (
            <li key={run.runIndex} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
              <span className="w-6 text-slate-500 dark:text-slate-400">#{run.runIndex}</span>
              <Badge tone={run.status === 'blocked' ? 'bad' : run.status === 'completed' ? 'good' : 'neutral'}>{run.status}</Badge>
              <span>{run.completedPages} pages · {run.totalRecords} products</span>
              {run.blockReason && <span className="text-rose-700 dark:text-rose-400">{run.blockReason}</span>}
            </li>
          ))}
        </ol>
      )}
      {batch?.haltReason && <p className="text-rose-700 dark:text-rose-400">{batch.haltReason}</p>}
    </Card>
  );
}

export function SchedulesSection({ data, act, busy, onStarted }: SessionProps & { onStarted: () => void }) {
  const [adding, setAdding] = useState(false);
  const { schedules } = data;
  return (
    <>
      <Card flush title={`Schedules (${schedules.length})`} note="Run while the browser is open. Two runs never overlap."
        aside={!adding && <Button variant="primary" onClick={() => setAdding(true)}><Plus size={12} aria-hidden /> Add schedule</Button>}>
        {adding && <AddSchedule act={act} busy={busy} onClose={() => setAdding(false)} />}
        {schedules.length === 0
          ? !adding && <Empty>No schedule yet.</Empty>
          : <ul className="divide-y divide-slate-100 dark:divide-slate-800">{schedules.map((job) => <ScheduleRow key={job.id} job={job} act={act} busy={busy} onStarted={onStarted} />)}</ul>}
      </Card>
      <StabilityCheck data={data} act={act} busy={busy} />
    </>
  );
}
