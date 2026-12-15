/** The connection to Merch Research, the snapshots and what happened to them. */
import { ClipboardPaste, PlugZap, RefreshCw, RotateCcw } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { hostPermissionPattern, normalizeBaseUrl, parseConnectionConfig } from '../sync/contract';
import type { SyncView } from '../sync/commands';
import type { SyncConnection, SyncState } from '../types/models';
import { Badge, Button, Card, Check, Empty, Field, Input, Kpi, TEXTAREA } from './components';
import { sessionName } from './describe';
import { ask, useAction, type Collector } from './use-collector';
import { formatDateTime, formatShortTime } from './utils';

function SyncBadge({ state }: { state: SyncState }) {
  switch (state.status) {
    case 'synced': return <Badge tone="good">{state.result === 'checked' ? 'Checked, not stored' : state.result === 'imported' ? 'Stored' : 'Already there'}</Badge>;
    case 'sending': return <Badge tone="info">Sending</Badge>;
    case 'waiting': return <Badge tone="warn">Trying again</Badge>;
    case 'blocked': return <Badge tone="bad">Needs attention</Badge>;
    case 'closed': return <Badge>Not sent</Badge>;
    default: return <Badge>Not sent yet</Badge>;
  }
}

function ConnectionResult({ connection }: { connection: SyncConnection | null }) {
  if (!connection) return <p className="text-slate-500 dark:text-slate-400">Not tested yet.</p>;
  const box = (tone: string, title: string, note?: ReactNode) => (
    <div role="status" className={`rounded border p-2.5 ${tone}`}>
      <div className="break-words font-medium">{title}</div>
      {note && <div className="mt-0.5 text-slate-600 dark:text-slate-300">{note}</div>}
    </div>
  );
  if (!connection.ok) return box('border-rose-200 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/40', connection.problem?.message ?? 'The connection does not work.');
  return box('border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40', `Connected, checked ${formatDateTime(connection.checked_at)}.`, <>
    {connection.data_class === 'synthetic'
      ? 'Test data only: Merch Research checks it and stores nothing. Real snapshots stay here.'
      : 'Real snapshots are stored in Merch Research.'}
    {!connection.manual_allowed && ' Sync is off in Merch Research at the moment.'}
    {!connection.automatic_allowed && ' Automatic sync is off in Merch Research.'}
  </>);
}

function JobLine({ view }: { view: SyncView }) {
  const { job } = view;
  if (!job) return null;
  if (!job.active) {
    return job.problem
      ? <p className="text-rose-700 dark:text-rose-400">{job.problem.message}</p>
      : <p className="text-slate-600 dark:text-slate-300">Last sync {formatDateTime(job.finished_at)}: {job.snapshots_synced} snapshot(s), {job.observations_synced} products.</p>;
  }
  if (job.next_retry_at) return <p className="text-amber-800 dark:text-amber-300">{job.problem?.message ?? 'Waiting for the server.'} Next try at {formatShortTime(job.next_retry_at)}.</p>;
  const current = view.snapshots.find(({ session }) => session.snapshot_id === job.current_snapshot_id)?.state;
  const percent = current && current.batches > 0 ? Math.round((current.batches_confirmed / current.batches) * 100) : 0;
  return (
    <div className="space-y-1">
      <div role="progressbar" aria-label="Upload of the current snapshot" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 overflow-hidden rounded bg-slate-200 dark:bg-slate-800">
        <div className="h-full bg-emerald-600 transition-all" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-slate-600 dark:text-slate-300">Sending{current ? ` ${current.batches_confirmed} of ${current.batches} parts` : ''}…</p>
    </div>
  );
}

export function SyncSection({ collector }: { collector: Collector }) {
  const { data, setNotice } = collector;
  const [busy, act] = useAction(collector);
  /** What a person is typing. Null: show what is saved. */
  const [draft, setDraft] = useState<{ baseUrl: string; token: string } | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const view = data?.sync;
  if (!view) return <Empty>Loading…</Empty>;

  const saved = Boolean(view.base_url && view.token_hint);
  const sending = Boolean(view.job?.active && !view.job.next_retry_at);
  const locked = !saved || busy || sending;
  const baseUrl = draft?.baseUrl ?? view.base_url;
  const token = draft?.token ?? '';

  const applyConfig = (text: string) => {
    if (!text.trim()) return;
    try {
      const config = parseConnectionConfig(text);
      setDraft({ baseUrl: config.baseUrl, token: config.token ?? '' });
      setPasteOpen(false);
      setNotice({ type: 'info', text: config.token ? 'Configuration read. Press Test connection.' : 'Address read. The configuration holds no token, so enter it below.' });
    } catch (error) {
      setNotice({ type: 'error', text: (error as Error).message });
    }
  };

  const test = () => act(async () => {
    const address = normalizeBaseUrl(baseUrl);
    // Both start before the first wait: the browser shows its question only as a direct result of the click, and the
    // question can close the page, which must not lose what was entered.
    const saving = ask({ type: 'MR_SAVE', baseUrl: address, token: token.trim() });
    const asking = chrome.permissions.request({ origins: [hostPermissionPattern(address)] });
    const [, allowed] = await Promise.all([saving, asking]);
    setDraft(null);
    setPasteOpen(false);
    if (!allowed) throw new Error('The browser needs your permission to reach this address.');
    const connection = await ask<SyncConnection>({ type: 'MR_TEST_CONNECTION' });
    return connection.ok ? 'Connected to Merch Research.' : undefined;
  });
  const run = (message: Parameters<typeof ask>[0]) => void act(async () => { await ask(message); });

  const connectionCard = (
    <Card title="Merch Research connection" note="Create a connection in Merch Research under Settings › Connections › Redbubble, press Copy configuration there and paste it here. Collecting and CSV/ZIP export work without a connection.">
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void test(); }}>
        <div className="space-y-2">
          <Button aria-expanded={pasteOpen} onClick={() => setPasteOpen(!pasteOpen)}><ClipboardPaste size={12} aria-hidden /> Paste configuration</Button>
          {pasteOpen && <textarea autoFocus name="config" rows={3} aria-label="Configuration from Merch Research" placeholder="Paste here" onChange={(event) => applyConfig(event.target.value)} className={TEXTAREA} />}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Address"><Input mono name="base_url" autoComplete="off" placeholder="https://example.com/api" value={baseUrl} onChange={(event) => setDraft({ baseUrl: event.target.value, token })} /></Field>
          <Field label="Token"><Input mono type="password" name="token" autoComplete="off" placeholder={view.token_hint ? `Saved, ends with ${view.token_hint}` : 'ptc_live_…'} value={token} onChange={(event) => setDraft({ baseUrl, token: event.target.value })} /></Field>
        </div>
        <Button type="submit" variant={saved && !draft ? 'secondary' : 'primary'} size="md" disabled={busy}><PlugZap size={13} aria-hidden /> {busy ? 'Working…' : 'Test connection'}</Button>
        <ConnectionResult connection={view.connection} />
      </form>
    </Card>
  );

  const syncCard = (
    <Card title={saved ? 'Sync to Merch Research' : 'Local only'} note={saved ? `${view.base_url} · ${view.automatic ? 'Automatic sync on' : 'Manual sync'}` : 'Everything stays on this computer until a connection is saved.'}
      aside={
        <div className="flex flex-wrap gap-1.5">
          {view.blocked > 0 && <Button disabled={locked} onClick={() => run({ type: 'MR_RETRY', snapshotIds: null })}><RotateCcw size={12} aria-hidden /> Retry failed ({view.blocked})</Button>}
          {view.connection?.ok && view.connection.data_class === 'synthetic' && <Button disabled={busy || sending} onClick={() => run({ type: 'MR_SEND_TEST_SNAPSHOT' })}>Send test snapshot</Button>}
          <Button variant="primary" disabled={locked} onClick={() => run({ type: 'MR_SYNC_NOW', snapshotIds: null })}><RefreshCw size={12} className={sending ? 'animate-spin' : ''} aria-hidden /> Sync Now</Button>
        </div>
      }>
      <div className="grid grid-cols-2 gap-1.5 md:gap-2.5">
        <Kpi label="Not sent yet" value={view.waiting} />
        <Kpi label="Need attention" value={view.blocked} tone={view.blocked ? 'bad' : 'default'} />
      </div>
      <JobLine view={view} />
      <Check checked={view.automatic} disabled={!saved || busy} onChange={(event) => run({ type: 'MR_SET_AUTOMATIC', automatic: event.target.checked })}>
        Send every completed snapshot by itself. Works only while Merch Research allows automatic sync.
      </Check>
    </Card>
  );

  return (
    <>
      {/* Until it works, connecting comes first. */}
      {view.connection?.ok ? <>{syncCard}{connectionCard}</> : <>{connectionCard}{syncCard}</>}
      <Card flush title="Finished snapshots" note="Artist names and links to their shops are left out; the link to the product is sent as it is. A snapshot that was sent can no longer be resumed.">
        {view.snapshots.length === 0 ? <Empty>No finished snapshot yet.</Empty> : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {view.snapshots.map(({ session, state }) => (
              <li key={session.snapshot_id} data-snapshot={session.snapshot_id} className="space-y-1 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-medium">{session.synthetic ? 'Test snapshot' : sessionName(session)}</span>
                    <span className="ml-2 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">{formatDateTime(session.started_at)} · {session.total_records.toLocaleString()} products</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <SyncBadge state={state} />
                    {(state.status === 'blocked' || state.status === 'closed') && <Button disabled={busy} onClick={() => run({ type: 'MR_RETRY', snapshotIds: [session.snapshot_id] })}>Try again</Button>}
                  </div>
                </div>
                {state.problem && <div className={state.status === 'blocked' ? 'text-rose-700 dark:text-rose-400' : 'text-slate-600 dark:text-slate-300'}>{state.problem.message}</div>}
                {state.problem?.details && <div className="break-all font-mono text-[11px] text-slate-500 dark:text-slate-400">{JSON.stringify(state.problem.details)}</div>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
