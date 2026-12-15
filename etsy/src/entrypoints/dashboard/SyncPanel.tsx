import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, RefreshCw, RotateCcw } from 'lucide-react';
import type { SyncStateSnapshot } from '../../messaging/protocol';
import type { CollectorSettings, ScanRun, SyncJob, SyncSession } from '../../types/schemas';
import { KpiCard, StatusBadge, formatShortTime } from '../../ui/components';
import { sendCollectorCommand } from '../../ui/rpc-client';

const CARD = 'p-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded space-y-3';
const PRIMARY =
  'inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-slate-900 text-white dark:bg-emerald-600 disabled:opacity-50';
const SMALL =
  'inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded border border-slate-200 dark:border-slate-700 disabled:opacity-50';

/** Sync & Export: what was collected in each session, and whether Merch Research has it. */
export function SyncPanel({
  settings,
  onNotice,
  onOpenSettings,
}: {
  settings: CollectorSettings;
  onNotice: (message: string) => void;
  onOpenSettings: () => void;
}) {
  const [state, setState] = useState<SyncStateSnapshot | null>(null);
  const wasActive = useRef(false);
  const active = state?.job?.active ?? false;
  // While the job only waits for the server, a person may start it at once.
  const waiting = active && Boolean(state?.job?.next_retry_at);

  const load = useCallback(async () => {
    setState(await sendCollectorCommand<SyncStateSnapshot>({ type: 'GET_SYNC_STATE' }));
  }, []);

  useEffect(() => {
    void load().catch(() => undefined);
    const timer = setInterval(() => void load().catch(() => undefined), active ? 1000 : 5000);
    return () => clearInterval(timer);
  }, [load, active]);

  useEffect(() => {
    const job = state?.job;
    if (wasActive.current && job && !job.active) {
      onNotice(
        job.problem?.message ??
          `Sync finished: ${job.sessions_synced} session(s), ${job.observations_synced.toLocaleString()} ad sightings.`
      );
    }
    wasActive.current = active;
  }, [active, state, onNotice]);

  const act = async (work: () => Promise<unknown>) => {
    try {
      await work();
      await load();
    } catch (err: unknown) {
      onNotice(`Sync error: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const sync = (sessionIds?: string[]) => act(() => sendCollectorCommand({ type: 'TRIGGER_SYNC_NOW', sessionIds }));
  const retry = () => act(() => sendCollectorCommand({ type: 'RETRY_FAILED_SYNC' }));
  const exportSession = (sessionId: string) =>
    act(async () => {
      const result = await sendCollectorCommand<{ filename: string }>({ type: 'TRIGGER_EXPORT', sessionId, format: 'zip' });
      onNotice(`Exported ${result.filename}`);
    });

  const connected = settings.backend_enabled;
  return (
    <>
      <div className={CARD}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">{connected ? 'Sync to Merch Research' : 'Local only'}</h3>
            <p className="text-xs text-slate-500">
              {connected
                ? `${settings.backend_base_url} · ${settings.auto_sync_enabled ? 'Automatic sync on' : 'Manual sync'}`
                : 'Everything stays on this computer. Export a file, or connect to Merch Research.'}
            </p>
          </div>
          {connected ? (
            <div className="flex gap-2">
              {(state?.blockedSessions ?? 0) > 0 && (
                <button type="button" disabled={active} onClick={() => void retry()} className={SMALL}>
                  <RotateCcw size={12} /> Retry failed ({state?.blockedSessions})
                </button>
              )}
              <button
                type="button"
                disabled={(active && !waiting) || !state || state.unsyncedSessions === state.blockedSessions}
                onClick={() => void sync()}
                className={PRIMARY}
              >
                <RefreshCw size={12} className={active && !waiting ? 'animate-spin' : ''} />{' '}
                {waiting ? 'Try now' : active ? 'Syncing…' : 'Sync Now'}
              </button>
            </div>
          ) : (
            <button type="button" onClick={onOpenSettings} className={SMALL}>
              Connect
            </button>
          )}
        </div>

        {connected && state && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <KpiCard label="Sessions to sync" value={state.unsyncedSessions.toLocaleString()} />
            <KpiCard label="Ad sightings to sync" value={state.unsyncedObservations.toLocaleString()} />
            <KpiCard label="Ad sightings synced" value={state.syncedObservations.toLocaleString()} tone="emerald" />
            <KpiCard label="Sessions with a problem" value={state.blockedSessions.toLocaleString()} tone={state.blockedSessions ? 'rose' : 'default'} />
          </div>
        )}
        {connected && state?.job && <JobLine job={state.job} sessions={state.sessions} />}
      </div>

      <div className={CARD}>
        <h3 className="text-sm font-semibold">Sessions</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 dark:bg-slate-800/70 text-[11px] text-slate-500 border-b border-slate-200 dark:border-slate-800">
              <tr>
                {['Session', 'Collection', 'Pages', 'Ad sightings', 'Sync', ''].map((title) => (
                  <th key={title} className="py-2 px-3 font-medium">
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {state?.sessions.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-500">
                    No session yet.
                  </td>
                </tr>
              )}
              {state?.sessions.map(({ run, sync: item }) => (
                <tr key={run.run_id} data-session={run.run_id}>
                  <td className="py-1.5 px-3">
                    <div className="font-medium">
                      Round {run.round_number} · {formatShortTime(run.started_at)}
                    </div>
                    <div className="font-mono text-[10px] text-slate-500">{run.run_id}</div>
                  </td>
                  <td className="py-1.5 px-3">
                    <StatusBadge status={run.status} />
                  </td>
                  <td className="py-1.5 px-3 tabular-nums">
                    {run.valid_pages.toLocaleString()} read
                    {run.attempted_pages > run.valid_pages && `, ${(run.attempted_pages - run.valid_pages).toLocaleString()} failed`}
                  </td>
                  <td className="py-1.5 px-3 tabular-nums">{run.raw_ads_found.toLocaleString()}</td>
                  <td className="py-1.5 px-3 max-w-md">
                    <SyncCell run={run} sync={item} connected={connected} />
                  </td>
                  <td className="py-1.5 px-3">
                    <div className="flex justify-end gap-1.5">
                      {connected && run.ended_at && item.status !== 'synced' && item.status !== 'closed' && (
                        <button type="button" disabled={active} onClick={() => void sync([run.run_id])} className={SMALL}>
                          {item.status === 'blocked' ? 'Retry' : 'Sync'}
                        </button>
                      )}
                      <button type="button" onClick={() => void exportSession(run.run_id)} className={SMALL}>
                        <Download size={11} /> ZIP
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

const SYNC_LABEL: Record<SyncSession['status'], string> = {
  pending: 'not synced',
  sending: 'uploading',
  waiting: 'retry scheduled',
  synced: 'synced',
  blocked: 'failed',
  closed: 'closed',
};

function SyncCell({ run, sync, connected }: { run: ScanRun; sync: SyncSession; connected: boolean }) {
  if (!run.ended_at) return <span className="text-slate-500">Still collecting</span>;
  if (!connected && sync.status === 'pending') return <StatusBadge status="local_only" />;
  const details = sync.problem?.details;
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1.5">
        <StatusBadge status={SYNC_LABEL[sync.status]} />
        {sync.status === 'synced' ? (
          <span className="text-slate-500">{formatShortTime(sync.synced_at)}</span>
        ) : (
          sync.batches > 0 && (
            <span className="text-slate-500 tabular-nums">
              {sync.batches_confirmed} of {sync.batches} batches
            </span>
          )
        )}
      </div>
      {sync.problem && <div className="text-rose-700 dark:text-rose-400">{sync.problem.message}</div>}
      {details && sync.status === 'blocked' && (
        <div className="font-mono text-[10px] text-slate-500 break-all">{JSON.stringify(details).slice(0, 400)}</div>
      )}
    </div>
  );
}

function JobLine({ job, sessions }: { job: SyncJob; sessions: SyncStateSnapshot['sessions'] }) {
  const current = sessions.find(({ run }) => run.run_id === job.current_session_id)?.sync;
  if (!job.active) {
    return (
      <p className={`text-xs ${job.problem ? 'text-rose-700 dark:text-rose-400' : 'text-slate-500'}`}>
        Last sync {formatShortTime(job.finished_at)}: {job.problem?.message ?? `${job.sessions_synced} session(s) synced`}
      </p>
    );
  }
  const percent = current && current.batches > 0 ? Math.round((current.batches_confirmed / current.batches) * 100) : 0;
  return (
    <div className="space-y-1">
      <div className="h-1.5 rounded bg-slate-100 dark:bg-slate-800 overflow-hidden" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="Upload of the current session">
        <div className="h-full bg-emerald-600 transition-all" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-xs text-slate-500">
        {job.next_retry_at
          ? `${job.problem?.message ?? 'Waiting.'} Next try ${formatShortTime(job.next_retry_at)}.`
          : `Sending ${current ? `${current.batches_confirmed} of ${current.batches} batches` : 'sessions'} · ${job.sessions_synced} session(s) done`}
      </p>
    </div>
  );
}
