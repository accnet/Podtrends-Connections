/** The page in view, the next snapshot and the open one: shared by the popup and the Collector section. */
import { Check as CheckIcon, Download, ExternalLink, Pause, Play, RotateCcw, ScanLine, ShieldAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import type { TabInspectionState } from '../core/messaging';
import { downloadSessionCsv, downloadSessionZip } from '../exporters/download';
import type { CaptureMode, CollectionSession, CollectorSettings, PageCheckpointState } from '../types/models';
import { Badge, Button, Card, Field, Input, Kpi, ProgressBar, QualityBadge, Select, StatusBadge } from './components';
import { completedPages, describeBlock, describeMode, duplicatePercent, isOpen, sessionName } from './describe';
import { resumeTabId, showSessionPage, trendingUrlFor } from './tabs';
import { ask, type Act, type Collector, type CollectorData } from './use-collector';
import { formatDateTime } from './utils';

export interface SessionProps {
  data: CollectorData;
  act: Act;
  busy: boolean;
}

export const canCapture = (tab: TabInspectionState | null): boolean => {
  const seen = tab?.validation;
  return Boolean(tab?.tabId && seen && !seen.blocked && (seen.valid || seen.isCollectibleListing));
};

export async function resumeSession(session: CollectionSession, tab: TabInspectionState | null): Promise<void> {
  const tabId = await resumeTabId(session, tab);
  if (tabId === null) throw new Error('Open the Redbubble page first (Show page), then press Resume.');
  await ask({ type: 'BG_RESUME_SESSION', snapshotId: session.snapshot_id, tabId });
}

/** Only the buttons that fit the state. Nothing when no snapshot is open. */
export function SessionControls({ data, act, busy, wide = false }: SessionProps & { wide?: boolean }) {
  const { session, tab } = data;
  if (!isOpen(session)) return null;
  const size = wide ? 'md' : 'sm';
  const id = session.snapshot_id;
  return (
    <div className={wide ? 'grid grid-cols-[2fr_1fr] gap-1.5' : 'flex gap-1.5'}>
      {session.status === 'running' ? (
        <Button variant="warn" size={size} disabled={busy} onClick={() => void act(async () => { await ask({ type: 'BG_PAUSE_SESSION', snapshotId: id }); })}>
          <Pause size={13} aria-hidden /> Pause
        </Button>
      ) : (
        <Button variant="primary" size={size} disabled={busy} onClick={() => void act(() => resumeSession(session, tab))}>
          <RotateCcw size={13} aria-hidden /> Resume
        </Button>
      )}
      <Button size={size} disabled={busy} title="Close the snapshot with the pages it has"
        onClick={() => void act(async () => { await ask({ type: 'BG_FINISH_SESSION', snapshotId: id }); return 'Snapshot finished.'; })}>
        <CheckIcon size={13} aria-hidden /> Finish
      </Button>
    </div>
  );
}

/** A snapshot that met a CAPTCHA or a refusal. A person solves it on Redbubble; the extension only waits. */
export function BlockedPanel({ data, act, busy }: SessionProps) {
  const { session } = data;
  if (session?.status !== 'paused_blocked') return null;
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-rose-300 bg-rose-50 p-3 text-rose-900 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-100">
      <div className="flex min-w-0 flex-1 basis-60 items-start gap-2">
        <ShieldAlert size={16} className="mt-px shrink-0" aria-hidden />
        <div>
          <div className="font-semibold">Stopped by {describeBlock(session.block_reason)}</div>
          <div className="text-[11px]">{completedPages(session)} of {session.target_pages} pages are saved. Solve it on Redbubble yourself, then press Resume.</div>
        </div>
      </div>
      <Button disabled={busy} onClick={() => void act(() => showSessionPage(session))}><ExternalLink size={12} aria-hidden /> Show page</Button>
    </div>
  );
}

function SourceBadge({ tab }: { tab: TabInspectionState | null }) {
  const seen = tab?.validation;
  if (seen?.blocked) return <Badge tone="bad" title={seen.blockReason ?? undefined}>Blocked</Badge>;
  if (seen?.valid && seen.isTrending) return <Badge tone="good">Redbubble Trending</Badge>;
  if (seen?.valid) return <Badge tone="warn">Redbubble ({seen.context?.sort_type || 'listing'})</Badge>;
  return <Badge>No listing</Badge>;
}

export function TargetCard({ data, act, busy }: SessionProps) {
  const { tab } = data;
  const seen = tab?.validation;
  const page = seen?.context;
  const note = tab?.error || seen?.message || 'Open a Redbubble Trending listing page to collect ranking observations.';
  const facts: Array<[string, ReactNode]> = [
    ['Market', page ? `${page.country} (${page.currency})` : '—'],
    ['Category', page?.category || '—'],
    ['Sort', page?.sort_type || '—'],
    ['Page', page ? page.page : '—'],
  ];
  const openTrending = async () => {
    const url = trendingUrlFor(tab?.url);
    if (tab?.tabId) await chrome.tabs.update(tab.tabId, { url });
    else await chrome.tabs.create({ url });
  };
  return (
    <Card title="Page in view" aside={<SourceBadge tab={tab} />}>
      <dl className="grid grid-cols-4 gap-2">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-[11px] text-slate-500 dark:text-slate-400">{label}</dt>
            <dd className="truncate font-semibold tabular-nums" title={typeof value === 'string' ? value : undefined}>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex items-center justify-between gap-2">
        <p className={seen?.blocked ? 'font-medium text-rose-700 dark:text-rose-400' : 'text-slate-600 dark:text-slate-300'}>{note}</p>
        {!seen?.blocked && (!seen?.valid || !seen.isTrending) && (
          <Button disabled={busy} onClick={() => void act(openTrending)}><ExternalLink size={12} aria-hidden /> Open Trending</Button>
        )}
      </div>
    </Card>
  );
}

const MODE_LABELS: Array<[CaptureMode, string]> = [
  ['current_page', 'This page only'],
  ['multi_assisted', 'Several pages, I turn them'],
  ['multi_auto', 'Several pages, turned automatically'],
];

export function NewSnapshot({ data, act, busy, form, setForm, onOpenSettings }: SessionProps & Pick<Collector, 'setForm'> & {
  form: NonNullable<Collector['form']>; onOpenSettings: () => void;
}) {
  const { tab, session, settings } = data;
  const single = form.mode === 'current_page';
  const pages = single ? 1 : form.pages;
  const automaticOff = form.mode === 'multi_auto' && !settings.allow_auto_navigation;
  const start = () => act(async () => {
    if (!tab?.tabId) throw new Error('No active Redbubble tab found.');
    await ask({ type: 'BG_START_COLLECTION', tabId: tab.tabId, captureMode: form.mode, targetPages: pages });
    return 'Page checked and saved.';
  });
  return (
    <form className="space-y-2.5" onSubmit={(event) => { event.preventDefault(); void start(); }}>
      <div className="grid grid-cols-[1fr_88px] gap-2">
        <Field label="Capture mode">
          <Select value={form.mode} onChange={(event) => setForm({ ...form, mode: event.target.value as CaptureMode })}>
            {MODE_LABELS.map(([mode, label]) => (
              <option key={mode} value={mode}>{label}{mode === 'multi_auto' && !settings.allow_auto_navigation ? ' (off)' : ''}</option>
            ))}
          </Select>
        </Field>
        <Field label="Pages">
          <Input type="number" min={1} max={200} required disabled={single} value={pages || ''}
            onChange={(event) => setForm({ ...form, pages: Math.min(200, Math.max(0, Number.parseInt(event.target.value, 10) || 0)) })} />
        </Field>
      </div>
      {automaticOff && (
        <p className="text-[11px] text-amber-800 dark:text-amber-300">
          Automatic page turning is off. <button type="button" onClick={onOpenSettings} className="underline">Turn it on in Settings</button> only when the source permits it.
        </p>
      )}
      <Button type="submit" variant="primary" size="md" className="w-full" disabled={busy || automaticOff || !canCapture(tab)}>
        <Play size={13} aria-hidden /> {busy ? 'Working…' : single ? 'Capture this page' : `Start ${pages}-page snapshot`}
      </Button>
      {session?.status === 'running' && <p className="text-[11px] text-slate-500 dark:text-slate-400">Starting a new snapshot pauses the running one.</p>}
    </form>
  );
}

export function SessionSummary({ session }: { session: CollectionSession }) {
  const duplicates = duplicatePercent(session);
  const size = session.inferred_page_size ?? session.quality_summary?.inferred_page_size;
  return (
    <div className="space-y-2.5">
      <ProgressBar label={describeMode(session.capture_mode)} current={completedPages(session)} target={session.target_pages} />
      <div className="grid grid-cols-4 gap-1.5">
        <Kpi label="Products" value={session.total_records.toLocaleString()} />
        <Kpi label="Unique" value={session.unique_works.toLocaleString()} />
        <Kpi label="Dup rate" value={`${duplicates.toFixed(1)}%`} tone={duplicates >= 10 ? 'warn' : 'default'} />
        <Kpi label="Per page" value={size ?? '—'} />
      </div>
    </div>
  );
}

export function ExportButtons({ session, settings, act, busy }: { session: CollectionSession; settings: CollectorSettings; act: Act; busy: boolean }) {
  const none = busy || session.total_records === 0 || Boolean(session.synthetic);
  return (
    <>
      <Button disabled={none} title={`Products as CSV (schema v${settings.csv_schema_version})`}
        onClick={() => void act(async () => `Downloaded ${await downloadSessionCsv(session.snapshot_id)}`)}>
        <Download size={12} aria-hidden /> CSV
      </Button>
      <Button disabled={none} title="Products, pages and manifest in one ZIP"
        onClick={() => void act(async () => `Downloaded ${await downloadSessionZip(session.snapshot_id)}`)}>
        <Download size={12} aria-hidden /> ZIP
      </Button>
    </>
  );
}

export function QualityDetails({ session }: { session: CollectionSession }) {
  const quality = session.quality_summary;
  if (!quality) return null;
  const missing = quality.missing_fields_totals;
  const facts: Array<[string, ReactNode]> = [
    ['Verified ranks', `${quality.verified_rank_records} of ${quality.total_records}`],
    ['Missing title', missing.title], ['Missing artist', missing.artist], ['Missing price', missing.price],
  ];
  return (
    <div className="space-y-2 rounded border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-slate-950/60">
      <div className="font-medium">Data quality</div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {facts.map(([label, value]) => (
          <div key={label}><dt className="text-[11px] text-slate-500 dark:text-slate-400">{label}</dt><dd className="font-semibold tabular-nums">{value}</dd></div>
        ))}
      </dl>
      {quality.warnings.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-4 text-amber-800 dark:text-amber-300">{quality.warnings.map((text) => <li key={text}>{text}</li>)}</ul>
      ) : (
        <p className="text-emerald-700 dark:text-emerald-400">All saved pages passed the fingerprint, overlap and field checks.</p>
      )}
    </div>
  );
}

type Cell = 'good' | 'check' | 'bad' | 'empty';
const CELLS: Record<Cell, [string, string]> = {
  good: ['Good', 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'],
  check: ['Needs a look', 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300'],
  bad: ['Failed or repeated', 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-300'],
  empty: ['Not read yet', 'border-slate-200 bg-white text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400'],
};
function cellOf(page: PageCheckpointState): Cell {
  if (page.status === 'failed' || page.status === 'blocked') return 'bad';
  if (page.status !== 'completed') return 'empty';
  if (page.quality_grade === 'invalid' || page.is_duplicate_page) return 'bad';
  return page.quality_grade === 'degraded' ? 'check' : 'good';
}
function describePage(page: PageCheckpointState): string {
  const overlap = page.max_overlap_ratio ? `, ${(page.max_overlap_ratio * 100).toFixed(0)}% overlap with page ${page.max_overlap_page}` : '';
  return [`Page ${page.page}: ${page.status}, ${page.record_count} products${overlap}`, ...(page.warnings ?? []), page.error].filter(Boolean).join(' | ');
}

export function PageGrid({ data, act, busy }: SessionProps) {
  const { session, tab } = data;
  if (!session) return null;
  const inView = tab?.validation?.context?.page ?? null;
  const pages = Object.values(session.pages).sort((a, b) => a.page - b.page);
  const capture = () => act(async () => {
    await ask({ type: 'BG_CAPTURE_PAGE_NOW', tabId: tab!.tabId!, snapshotId: session.snapshot_id });
    return 'Saved the page in view.';
  });
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">Pages</span>
        {canCapture(tab) && isOpen(session) && (
          <Button disabled={busy} title="Reads the page in view into this snapshot and replaces what it had" onClick={() => void capture()}>
            <ScanLine size={12} aria-hidden /> Capture page{inView ? ` ${inView}` : ''}
          </Button>
        )}
      </div>
      <ol className="grid grid-cols-[repeat(auto-fill,minmax(30px,1fr))] gap-1">
        {pages.map((page) => (
          <li key={page.page} title={describePage(page)} aria-label={describePage(page)} aria-current={page.page === inView ? 'page' : undefined}
            className={`rounded border py-1 text-center text-[11px] tabular-nums ${CELLS[cellOf(page)][1]} ${page.page === inView ? 'ring-2 ring-slate-900 dark:ring-emerald-400' : ''}`}>
            {page.page}
          </li>
        ))}
      </ol>
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
        {Object.values(CELLS).map(([label, tone]) => (
          <li key={label} className="flex items-center gap-1"><span className={`h-2.5 w-2.5 rounded-sm border ${tone}`} />{label}</li>
        ))}
      </ul>
    </div>
  );
}

export function SessionCard({ data, act, busy }: SessionProps) {
  const { session, settings } = data;
  if (!session) return null;
  return (
    <Card
      title={<>{sessionName(session)} <span className="font-normal text-slate-500 dark:text-slate-400">{session.sort_type}</span></>}
      note={<><span className="font-mono">{session.snapshot_id}</span> · {session.finished_at ? `finished ${formatDateTime(session.finished_at)}` : `started ${formatDateTime(session.started_at)}`}</>}
      aside={<div className="flex flex-wrap items-center gap-1.5"><QualityBadge grade={session.quality_summary?.grade} /><StatusBadge status={session.status} /></div>}
    >
      <SessionSummary session={session} />
      <PageGrid data={data} act={act} busy={busy} />
      <QualityDetails session={session} />
      <div className="flex justify-end gap-1.5"><ExportButtons session={session} settings={settings} act={act} busy={busy} /></div>
    </Card>
  );
}
