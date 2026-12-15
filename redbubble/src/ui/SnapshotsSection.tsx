import { Clipboard, FolderOpen, RotateCcw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { applySnapshotRetention, deleteSession, getSessionLogs, setActiveSnapshotId } from '../storage/repositories';
import { EXTRACTOR_VERSION, SCHEMA_VERSION, type CollectionSession } from '../types/models';
import { Button, Card, ConfirmButton, Empty, Kpi, QualityBadge, StatusBadge } from './components';
import { completedPages, describeMode, duplicatePercent, sessionName } from './describe';
import { ExportButtons, resumeSession, type SessionProps } from './session';
import type { CollectorData } from './use-collector';
import { formatBytes, formatDateTime } from './utils';

const KEEP = 50;

async function copyDiagnostics({ diagnostics, settings, session, batch }: CollectorData): Promise<string> {
  const recent = await getSessionLogs(null, 20);
  await navigator.clipboard.writeText(JSON.stringify({
    schema_version: SCHEMA_VERSION,
    extractor_version: EXTRACTOR_VERSION,
    diagnostics,
    settings,
    active_snapshot: session?.snapshot_id ?? null,
    active_session_meta: session && {
      status: session.status,
      capture_mode: session.capture_mode,
      start_page: session.start_page,
      current_page: session.current_page,
      target_pages: session.target_pages,
      last_url: session.last_url,
      block_reason: session.block_reason,
      schedule_id: session.schedule_id ?? null,
      include_mature_content: session.include_mature_content ?? null,
    },
    active_quality: session?.quality_summary ?? null,
    batch_test_state: batch,
    recent_logs: recent.slice(0, 15).map((entry) => ({
      timestamp: entry.timestamp, level: entry.level, category: entry.category ?? null, snapshot_id: entry.snapshot_id,
      page: entry.page ?? null, message: entry.message,
    })),
    user_agent: navigator.userAgent,
    timestamp: new Date().toISOString(),
  }, null, 2));
  return 'Diagnostics copied.';
}

function Details({ session }: { session: CollectionSession }) {
  const quality = session.quality_summary;
  const missing = quality?.missing_fields_totals;
  const facts: Array<[string, string | number]> = [
    ['Extractor', session.extractor_version], ['Mode', describeMode(session.capture_mode)], ['Products per page', session.inferred_page_size ?? 'n/a'],
    ['Verified ranks', quality?.verified_rank_records ?? 'n/a'], ['Unverified ranks', quality?.unverified_rank_records ?? 0],
    ['Missing title', missing?.title ?? 0], ['Missing artist', missing?.artist ?? 0], ['Missing variant', missing?.product_variant ?? 0], ['Missing price', missing?.price ?? 0],
  ];
  return (
    <div className="space-y-2 rounded border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-slate-950/60 lg:col-span-full">
      <dl className="grid grid-cols-3 gap-2 lg:grid-cols-9">
        {facts.map(([label, value]) => <div key={label}><dt className="text-[11px] text-slate-500 dark:text-slate-400">{label}</dt><dd className="font-medium tabular-nums">{value}</dd></div>)}
      </dl>
      {quality && quality.warnings.length > 0 && <ul className="list-disc pl-4 text-amber-800 dark:text-amber-300">{quality.warnings.map((text) => <li key={text}>{text}</li>)}</ul>}
    </div>
  );
}

function SnapshotRow({ session, data, act, busy, onOpen }: SessionProps & { session: CollectionSession; onOpen: () => void }) {
  const [open, setOpen] = useState(false);
  const done = completedPages(session);
  const facts: Array<[string, string]> = [
    ['Pages', `${done} of ${session.target_pages}`], ['Products', session.total_records.toLocaleString()],
    ['Unique', session.unique_works.toLocaleString()], ['Duplicates', `${duplicatePercent(session).toFixed(1)}%`],
  ];
  const id = session.snapshot_id;
  return (
    <li data-snapshot={id} className="grid gap-x-4 gap-y-2 px-3.5 py-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_23.5rem] lg:items-center">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold">{sessionName(session)} <span className="font-normal text-slate-500 dark:text-slate-400">{session.sort_type}</span></span>
          <StatusBadge status={session.status} /><QualityBadge grade={session.quality_summary?.grade} />
        </div>
        <div className="truncate text-[11px] text-slate-500 dark:text-slate-400">{formatDateTime(session.started_at)} · <span className="font-mono">{id}</span></div>
      </div>
      <dl className="grid grid-cols-4 gap-2">
        {facts.map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-[11px] text-slate-500 dark:text-slate-400">{label}</dt><dd className="font-medium tabular-nums">{value}</dd></div>)}
      </dl>
      <div className="flex flex-wrap gap-1.5 lg:justify-end">
        {session.status !== 'completed' && session.status !== 'running' && done < session.target_pages && (
          <Button variant="primary" disabled={busy} onClick={() => void act(async () => { await resumeSession(session, data.tab); onOpen(); })}><RotateCcw size={12} aria-hidden /> Resume</Button>
        )}
        <Button disabled={busy} onClick={() => void act(async () => { await setActiveSnapshotId(id); onOpen(); })}><FolderOpen size={12} aria-hidden /> Open</Button>
        <ExportButtons session={session} settings={data.settings} act={act} busy={busy} />
        <Button aria-expanded={open} onClick={() => setOpen(!open)}>Details</Button>
        <ConfirmButton label={<Trash2 size={13} />} title={`Delete snapshot ${id}`} confirmLabel="Delete" disabled={busy}
          onConfirm={() => void act(async () => { await deleteSession(id); return `Deleted snapshot ${id}.`; })} />
      </div>
      {open && <Details session={session} />}
    </li>
  );
}

export function SnapshotsSection({ data, act, busy, onOpen }: SessionProps & { onOpen: () => void }) {
  const { snapshots, diagnostics } = data;
  return (
    <>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 md:gap-2.5">
        <Kpi label="Snapshots" value={diagnostics.sessionCount.toLocaleString()} />
        <Kpi label="Products" value={diagnostics.observationCount.toLocaleString()} />
        <Kpi label="Schedules" value={diagnostics.scheduleCount.toLocaleString()} />
        <Kpi label="Storage" value={formatBytes(diagnostics.usageBytes)} />
      </div>
      <Card flush title="Snapshots" aside={
        <div className="flex flex-wrap gap-1.5">
          <Button disabled={busy} onClick={() => void act(() => copyDiagnostics(data))}><Clipboard size={12} aria-hidden /> Copy diagnostics</Button>
          <ConfirmButton label={`Keep latest ${KEEP}`} confirmLabel="Delete older" disabled={busy}
            onConfirm={() => void act(async () => `${await applySnapshotRetention(KEEP)} old snapshot(s) deleted.`)} />
        </div>
      }>
        {snapshots.length === 0
          ? <Empty>No snapshot yet. Open a Redbubble Trending page and start one in Collector.</Empty>
          : <ul className="divide-y divide-slate-100 dark:divide-slate-800">{snapshots.map((session) => <SnapshotRow key={session.snapshot_id} session={session} data={data} act={act} busy={busy} onOpen={onOpen} />)}</ul>}
      </Card>
    </>
  );
}
