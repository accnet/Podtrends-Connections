/** The Sync screen: the connection to Merch Research, the snapshots and what happened to them. */
import { sendBackgroundRequest } from '../core/messaging';
import { hostPermissionPattern, normalizeBaseUrl, parseConnectionConfig } from '../sync/contract';
import type { SyncView } from '../sync/commands';
import type { SyncConnection, SyncState } from '../types/models';
import { escapeHtml, formatDateTime, formatShortTime } from './utils';

interface Host {
  root: HTMLElement;
  setBanner(type: 'error' | 'info' | 'success', text: string): void;
  reload(): Promise<void>;
}

const FIELD = 'w-full border border-slate-300 bg-white px-2 py-1 text-[12px] text-slate-900 rounded-sm';
const BUTTON = 'border border-slate-300 bg-white px-2 py-1 text-[12px] text-slate-800 hover:bg-slate-100 disabled:opacity-40 rounded-sm';
const PRIMARY = 'border border-slate-900 bg-slate-900 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-slate-800 disabled:opacity-40 rounded-sm';

function describeState(state: SyncState): { label: string; tone: string } {
  const good = 'border-emerald-300 bg-emerald-50 text-emerald-800';
  const calm = 'border-slate-300 bg-slate-100 text-slate-700';
  switch (state.status) {
    case 'synced':
      return { label: state.result === 'checked' ? 'CHECKED, NOT STORED' : state.result === 'imported' ? 'STORED' : 'ALREADY THERE', tone: good };
    case 'sending':
      return { label: 'SENDING', tone: 'border-blue-300 bg-blue-50 text-blue-800' };
    case 'waiting':
      return { label: 'TRYING AGAIN', tone: 'border-amber-300 bg-amber-50 text-amber-900' };
    case 'blocked':
      return { label: 'NEEDS ATTENTION', tone: 'border-red-300 bg-red-50 text-red-800' };
    case 'closed':
      return { label: 'NOT SENT', tone: calm };
    default:
      return { label: 'NOT SENT YET', tone: calm };
  }
}

export function createSyncScreen({ root, setBanner, reload }: Host) {
  let view: SyncView | null = null;
  /** What a person is typing. Null: show what is saved. */
  let draft: { baseUrl: string; token: string } | null = null;
  let pasteOpen = false;
  let busy = false;

  async function load(): Promise<void> {
    const answer = await sendBackgroundRequest<SyncView>({ type: 'MR_GET_STATE' });
    if (answer.ok && answer.data) view = answer.data;
  }

  /** True while a person types here; redrawing would take the cursor away. */
  function isEditing(): boolean {
    const active = document.activeElement;
    return active instanceof HTMLElement && root.contains(active) && active.closest('#sync-connection-form') !== null &&
      (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement);
  }

  function renderConnection(connection: SyncConnection | null): string {
    if (!connection) return '<p class="text-[12px] text-slate-500">Not tested yet.</p>';
    if (!connection.ok) {
      return `<p class="text-[12px] text-red-800">${escapeHtml(connection.problem?.message ?? 'The connection does not work.')}</p>`;
    }
    const kind = connection.data_class === 'synthetic'
      ? 'Test data only: Merch Research checks it and stores nothing. Real snapshots stay here.'
      : 'Real snapshots are stored in Merch Research.';
    const paused = connection.manual_allowed ? '' : ' Sync is off in Merch Research at the moment.';
    const automatic = connection.automatic_allowed ? '' : ' Automatic sync is off in Merch Research.';
    return `<p class="text-[12px] text-emerald-800">Connected, checked ${escapeHtml(formatDateTime(connection.checked_at))}.</p>
      <p class="text-[12px] text-slate-600">${kind}${paused}${automatic}</p>`;
  }

  function renderJob(current: SyncView): string {
    const { job } = current;
    if (!job) return '';
    if (job.active) {
      return job.next_retry_at
        ? `<p class="text-[12px] text-amber-900">${escapeHtml(job.problem?.message ?? 'Waiting for the server.')} Next try at ${escapeHtml(formatShortTime(job.next_retry_at))}.</p>`
        : '<p class="text-[12px] text-blue-800">Sending…</p>';
    }
    if (job.problem) return `<p class="text-[12px] text-red-800">${escapeHtml(job.problem.message)}</p>`;
    return `<p class="text-[12px] text-slate-600">Last sync ${escapeHtml(formatDateTime(job.finished_at))}: ${job.snapshots_synced} snapshot(s), ${job.observations_synced} products.</p>`;
  }

  function renderSnapshot({ session, state }: SyncView['snapshots'][number]): string {
    const { label, tone } = describeState(state);
    const fields = state.problem?.details
      ? `<div class="font-mono text-[11px] text-slate-500 break-all">${escapeHtml(JSON.stringify(state.problem.details))}</div>` : '';
    const again = state.status === 'blocked' || state.status === 'closed';
    return `
      <li class="border border-slate-200 p-2 rounded space-y-1">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[12px] font-medium text-slate-900">${session.synthetic ? 'Test snapshot' : `${escapeHtml(session.country)} · ${escapeHtml(session.category)} [${escapeHtml(session.sort_type)}]`}</span>
          <span class="whitespace-nowrap border px-1.5 py-0.5 text-[11px] font-semibold rounded-sm ${tone}">${label}</span>
        </div>
        <div class="flex items-center justify-between gap-2 text-[11px] text-slate-500">
          <span class="tabular-nums">${escapeHtml(formatDateTime(session.started_at))} · ${session.total_records} products</span>
          ${again ? `<button type="button" data-action="mr-retry-one" data-snapshot-id="${escapeHtml(session.snapshot_id)}" ${busy ? 'disabled' : ''} class="${BUTTON}">Try again</button>` : ''}
        </div>
        ${state.problem ? `<div class="text-[12px] ${state.status === 'blocked' ? 'text-red-800' : 'text-slate-600'}">${escapeHtml(state.problem.message)}</div>${fields}` : ''}
      </li>`;
  }

  function render(): string {
    if (!view) return '<div class="p-3 text-[12px] text-slate-500">Loading…</div>';
    const saved = Boolean(view.base_url && view.token_hint);
    const sending = Boolean(view.job?.active && !view.job.next_retry_at);
    return `
      <div class="p-3 space-y-3">
        <form id="sync-connection-form" class="border border-slate-200 p-2.5 rounded-md space-y-2">
          <h2 class="text-[13px] font-semibold text-slate-900">Merch Research connection</h2>
          <p class="text-[12px] text-slate-500">Create a connection in Merch Research under Settings › Connections › Redbubble, press Copy configuration there and paste it here. Collecting and CSV/ZIP export work without a connection.</p>
          <button type="button" data-action="mr-toggle-paste" class="${BUTTON}">Paste configuration</button>
          ${pasteOpen ? `<textarea name="config" rows="3" aria-label="Configuration from Merch Research" placeholder="Paste here" class="${FIELD}"></textarea>` : ''}
          <label class="block space-y-0.5"><span class="text-[12px] text-slate-600">Address</span>
            <input name="base_url" type="text" autocomplete="off" placeholder="https://example.com/api" value="${escapeHtml(draft?.baseUrl ?? view.base_url)}" class="${FIELD}" /></label>
          <label class="block space-y-0.5"><span class="text-[12px] text-slate-600">Token</span>
            <input name="token" type="password" autocomplete="off" placeholder="${view.token_hint ? `Saved, ends with ${escapeHtml(view.token_hint)}` : 'ptc_live_…'}" value="${escapeHtml(draft?.token ?? '')}" class="${FIELD}" /></label>
          <button type="submit" ${busy ? 'disabled' : ''} class="${PRIMARY}">${busy ? 'Working…' : 'Test connection'}</button>
          ${renderConnection(view.connection)}
        </form>

        <section class="border border-slate-200 p-2.5 rounded-md space-y-2">
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-[13px] font-semibold text-slate-900">Sync</h2>
            <span class="text-[12px] text-slate-600 tabular-nums">${view.waiting} not sent yet</span>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button type="button" data-action="mr-sync-now" ${!saved || busy || sending ? 'disabled' : ''} class="${PRIMARY}">Sync Now</button>
            ${view.blocked ? `<button type="button" data-action="mr-retry" ${!saved || busy || sending ? 'disabled' : ''} class="${BUTTON}">Retry failed (${view.blocked})</button>` : ''}
            ${view.connection?.ok && view.connection.data_class === 'synthetic' ? `<button type="button" data-action="mr-test-snapshot" ${busy || sending ? 'disabled' : ''} class="${BUTTON}">Send test snapshot</button>` : ''}
          </div>
          <label class="flex items-start gap-2 text-[12px] text-slate-800">
            <input id="mr-automatic" type="checkbox" class="mt-0.5" ${view.automatic ? 'checked' : ''} ${saved ? '' : 'disabled'} />
            <span>Send every completed collection by itself. Works only while Merch Research allows automatic sync.</span>
          </label>
          ${renderJob(view)}
        </section>

        <section class="space-y-1.5">
          <h2 class="text-[13px] font-semibold text-slate-900">Snapshots</h2>
          <p class="text-[12px] text-slate-500">Artist names and links to their shops are left out; the link to the product is sent as it is. A snapshot that was sent can no longer be resumed.</p>
          ${view.snapshots.length
            ? `<ul class="space-y-1.5">${view.snapshots.map(renderSnapshot).join('')}</ul>`
            : '<p class="text-[12px] text-slate-500">No finished snapshot yet.</p>'}
        </section>
      </div>`;
  }

  async function run(work: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await work();
    } catch (error) {
      setBanner('error', error instanceof Error ? error.message : String(error));
    } finally {
      busy = false;
      await reload();
    }
  }

  async function ask<T>(message: Parameters<typeof sendBackgroundRequest>[0]): Promise<T> {
    const answer = await sendBackgroundRequest<T>(message);
    if (!answer.ok) throw new Error(answer.error || 'The extension did not answer.');
    return answer.data as T;
  }

  function test(): Promise<void> {
    return run(async () => {
      const baseUrl = normalizeBaseUrl(draft?.baseUrl ?? view?.base_url ?? '');
      // Both start before the first wait: the browser shows its question only as a direct result of the click, and the
      // question can close the popup, which must not lose what was entered.
      const saving = ask({ type: 'MR_SAVE', baseUrl, token: draft?.token.trim() ?? '' });
      const asking = chrome.permissions.request({ origins: [hostPermissionPattern(baseUrl)] });
      const [, allowed] = await Promise.all([saving, asking]);
      draft = null;
      pasteOpen = false;
      if (!allowed) throw new Error('The browser needs your permission to reach this address.');
      const connection = await ask<SyncConnection>({ type: 'MR_TEST_CONNECTION' });
      if (connection.ok) setBanner('success', 'Connected to Merch Research.');
    });
  }

  function handleInput(target: HTMLElement): void {
    const form = target.closest<HTMLFormElement>('#sync-connection-form');
    if (!form) return;
    if (target instanceof HTMLTextAreaElement && target.name === 'config') {
      if (!target.value.trim()) return;
      try {
        const config = parseConnectionConfig(target.value);
        draft = { baseUrl: config.baseUrl, token: config.token ?? '' };
        pasteOpen = false;
        target.blur();
        setBanner('info', config.token
          ? 'Configuration read. Press Test connection.'
          : 'Address read. The configuration holds no token, so enter it below.');
      } catch (error) {
        setBanner('error', (error as Error).message);
      }
      return;
    }
    const value = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value ?? '';
    draft = { baseUrl: value('base_url'), token: value('token') };
  }

  /** True when the action belonged to this screen. */
  function handleAction(action: string | null, snapshotId: string): boolean {
    switch (action) {
      case 'mr-toggle-paste':
        pasteOpen = !pasteOpen;
        void reload().then(() => root.querySelector<HTMLTextAreaElement>('[name="config"]')?.focus());
        return true;
      case 'mr-sync-now':
        void run(() => ask({ type: 'MR_SYNC_NOW', snapshotIds: null }));
        return true;
      case 'mr-retry':
        void run(() => ask({ type: 'MR_RETRY', snapshotIds: null }));
        return true;
      case 'mr-retry-one':
        void run(() => ask({ type: 'MR_RETRY', snapshotIds: [snapshotId] }));
        return true;
      case 'mr-test-snapshot':
        void run(() => ask({ type: 'MR_SEND_TEST_SNAPSHOT' }));
        return true;
      default:
        return false;
    }
  }

  function setAutomatic(automatic: boolean): void {
    void run(() => ask({ type: 'MR_SET_AUTOMATIC', automatic }));
  }

  return { load, render, isEditing, test, handleInput, handleAction, setAutomatic };
}
