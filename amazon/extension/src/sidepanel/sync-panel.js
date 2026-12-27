/**
 * Side panel: the connection to Merch Research and the sync of preset runs.
 */

import { BSR_REFRESH_KIND, PRESET_LABELS } from '../shared/presets.js';
import { hostPermissionPattern, normalizeBaseUrl, parseConnectionConfig } from '../shared/sync-contract.js';

const $ = (id) => document.getElementById(id);
const els = {
  headerNote: $('syncHeaderNote'),
  btnSyncNow: $('btnSyncNow'),
  btnSyncRetry: $('btnSyncRetry'),
  toggleAutoSync: $('toggleAutoSync'),
  jobLine: $('syncJobLine'),
  sessions: $('syncSessions'),
  connectionDetails: $('connectionDetails'),
  btnPasteConfig: $('btnPasteConfig'),
  inputConfig: $('inputConfig'),
  inputBaseUrl: $('inputBaseUrl'),
  inputToken: $('inputToken'),
  btnTestConnection: $('btnTestConnection'),
  connectionResult: $('connectionResult'),
};

let view = null;
let baseUrlDirty = false;

const STATUS_TEXT = {
  pending: 'Not sent yet',
  sending: 'Sending',
  waiting: 'Trying again',
  partial: 'Sent so far (run not ended)',
  blocked: 'Needs attention',
  finalized: 'Finalized',
  closed: 'Not sent',
};

const PRIMARY_TEXT = {
  pending: 'pending (decided at the cut-off)',
  accepted: 'accepted as the day’s snapshot',
  superseded: 'superseded by another session',
  late: 'late (the day was decided before)',
  not_eligible: 'not eligible',
};

function text(node, value) {
  node.textContent = value;
  return node;
}

function el(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function formatTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString();
}

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

function presetLine(presets) {
  if (!presets) return '';
  return Object.values(presets)
    .map((p) => `${PRESET_LABELS[p.kind] || p.kind}: pages ${p.page_start}–${p.page_end}, ZIP ${p.zipcode}`)
    .join(' · ');
}

function renderConnection() {
  const c = view.connection;
  const box = els.connectionResult;
  box.className = 'fly-note';
  box.dataset.state = c ? (c.ok ? 'ok' : 'error') : 'none';
  if (!c) {
    text(box, view.base_url ? 'Saved, not tested yet.' : 'Not tested yet.');
    return;
  }
  if (!c.ok) {
    box.classList.add('is-bad');
    const code = c.problem?.code ? `[${c.problem.code}] ` : '';
    text(box, `${code}${c.problem?.message || 'The connection does not work.'}${c.update_required ? ' Update required.' : ''}`);
    box.dataset.errorCode = c.problem?.code || '';
    return;
  }
  box.classList.add('is-ok');
  box.dataset.errorCode = '';
  const lines = [
    `Connected to Merch Research (platform amazon), checked ${formatTime(c.checked_at)}.`,
    `Server time ${formatTime(c.server_time)}.`,
    `Sync: manual ${c.manual_allowed ? 'on' : 'off'}, automatic ${c.automatic_allowed ? 'on' : 'off'}.`,
    `Data: ${c.data_class}. Extension snapshots used at the cut-off: ${c.primary_enabled ? 'yes' : 'no'} (primary_enabled).`,
    `Presets: ${presetLine(view.presets)}.`,
  ];
  if (c.cutoff?.local_time) lines.push(`Cut-off ${c.cutoff.local_time} ${c.cutoff.timezone || ''}.`);
  text(box, lines.join(' '));
}

function renderJobLine() {
  const job = view.job;
  const line = els.jobLine;
  line.className = 'fly-note';
  if (!job) {
    text(line, '');
    return;
  }
  if (job.active) {
    if (job.next_retry_at) {
      text(line, `${job.problem?.message || 'Waiting for the server.'} Next try at ${formatTime(job.next_retry_at)}.`);
    } else {
      text(line, `Sending… ${job.batches_sent || 0} batch(es) confirmed in this sync.`);
    }
    return;
  }
  if (job.problem) {
    line.classList.add('is-bad');
    text(line, `[${job.problem.code}] ${job.problem.message}`);
    return;
  }
  text(line, `Last sync ${formatTime(job.finished_at)}: ${job.batches_sent || 0} batch(es), ${job.sessions_finalized || 0} session(s) finalized.`);
}

function snapshotText(s) {
  if (!s) return '';
  const parts = [`Snapshot: ${s.eligible ? 'eligible' : 'not eligible'}`];
  if (s.reasons?.length) parts.push(`reasons ${s.reasons.join(', ')}`);
  if (s.business_day) parts.push(`day ${s.business_day}`);
  if (s.primary) parts.push(`primary ${PRIMARY_TEXT[s.primary] || s.primary}`);
  if (typeof s.detail_coverage === 'number') parts.push(`detail coverage ${(s.detail_coverage * 100).toFixed(1)}%`);
  return parts.join(' · ');
}

function renderSessions() {
  els.sessions.replaceChildren();
  if (view.sessions.length === 0) {
    els.sessions.append(el('li', 'fly-empty', 'No preset run yet. Only preset runs are sent to Merch Research.'));
    return;
  }
  for (const row of view.sessions) {
    const li = el('li');
    li.dataset.jobId = row.job_id;
    li.dataset.status = row.status;
    const head = el('div', 'row-head');
    head.append(el('strong', null, `${PRESET_LABELS[row.kind] || row.kind} · ${formatTime(row.run?.started_at || row.created_at)}`));
    const badge = el('span', `fly-badge ${row.status === 'finalized' ? 'fly-badge-completed' : row.status === 'blocked' ? 'fly-badge-danger' : 'fly-badge-idle'}`);
    badge.dataset.role = 'sync-status';
    text(badge, STATUS_TEXT[row.status] || row.status);
    head.append(badge);
    li.append(head);

    const c = row.counts || {};
    const run = row.run
      ? `run ${row.run.collection_status || row.run.status} · ${row.run.pages_collected ?? 0} pages · ${row.run.unique_asins ?? 0} ASINs · ZIP ${row.run.zipcode || '-'}`
      : 'local run data removed';
    li.append(el('div', 'row-meta', `${run}`));
    li.append(
      el('div', 'row-meta', `batches ${c.confirmed ?? 0}/${c.batches ?? 0} · pages ${c.pages ?? 0} · items ${c.items ?? 0} · details ${c.details ?? 0}`)
    );
    // A BSR update is never a snapshot, so "not eligible" would read like a fault.
    if (row.snapshot && row.kind !== BSR_REFRESH_KIND) {
      const snap = el('div', 'row-snapshot', snapshotText(row.snapshot));
      snap.dataset.role = 'snapshot';
      li.append(snap);
    }
    if (row.problem) {
      const p = el('div', 'row-problem', `[${row.problem.code}] ${row.problem.message}`);
      p.dataset.role = 'problem';
      p.dataset.code = row.problem.code;
      if (row.problem.details) p.title = JSON.stringify(row.problem.details);
      li.append(p);
      if (row.problem.details) li.append(el('div', 'row-meta', JSON.stringify(row.problem.details)));
    }
    const buttons = el('div', 'fly-btn-row');
    if (row.registered) {
      const refresh = el('button', 'fly-btn fly-btn-xs', 'Refresh');
      refresh.type = 'button';
      refresh.dataset.action = 'refresh';
      refresh.addEventListener('click', () => act(() => send({ type: 'SYNC_REFRESH_SESSION', jobId: row.job_id })));
      buttons.append(refresh);
    }
    if (row.status === 'blocked') {
      const retry = el('button', 'fly-btn fly-btn-xs', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', () => act(() => send({ type: 'SYNC_RETRY', jobIds: [row.job_id] })));
      buttons.append(retry);
    }
    if (buttons.childElementCount > 0) li.append(buttons);
    els.sessions.append(li);
  }
}

function render() {
  if (!view) return;
  const saved = Boolean(view.base_url && view.token_hint);
  const sending = Boolean(view.running || (view.job?.active && !view.job.next_retry_at));
  els.headerNote.textContent = saved
    ? `${view.connection?.ok ? 'Connected' : 'Saved'} · ${view.automatic ? 'automatic on' : 'manual'}`
    : 'Not connected (local only)';
  els.btnSyncNow.disabled = !saved || sending;
  els.btnSyncNow.textContent = sending ? 'Syncing…' : 'Sync now';
  els.btnSyncRetry.style.display = view.blocked > 0 ? '' : 'none';
  els.btnSyncRetry.textContent = `Retry blocked (${view.blocked})`;
  els.toggleAutoSync.checked = view.automatic;
  els.toggleAutoSync.disabled = !saved;
  if (!baseUrlDirty) els.inputBaseUrl.value = view.base_url || '';
  els.inputToken.placeholder = view.token_hint ? `Saved, ends with ${view.token_hint}` : 'ptc_live_…';
  if (!saved) els.connectionDetails.open = true;
  document.body.dataset.syncReady = 'true';
  renderConnection();
  renderJobLine();
  renderSessions();
}

async function refresh() {
  const resp = await send({ type: 'SYNC_GET_STATE' }).catch(() => null);
  if (resp?.ok) {
    view = resp.view;
    render();
  }
}

async function act(work) {
  try {
    const resp = await work();
    if (resp && resp.ok === false) throw new Error(resp.error || 'Failed');
  } catch (error) {
    els.connectionResult.className = 'fly-note is-bad';
    text(els.connectionResult, error.message || String(error));
  }
  await refresh();
}

els.btnPasteConfig.addEventListener('click', () => {
  const open = els.inputConfig.style.display === 'none';
  els.inputConfig.style.display = open ? 'block' : 'none';
  els.btnPasteConfig.setAttribute('aria-expanded', String(open));
  if (open) els.inputConfig.focus();
});

els.inputConfig.addEventListener('input', () => {
  const raw = els.inputConfig.value;
  if (!raw.trim()) return;
  try {
    const config = parseConnectionConfig(raw);
    els.inputBaseUrl.value = config.baseUrl;
    baseUrlDirty = true;
    els.inputToken.value = config.token || '';
    els.inputConfig.value = '';
    els.inputConfig.style.display = 'none';
    els.connectionResult.className = 'fly-note';
    text(
      els.connectionResult,
      config.token ? 'Configuration read. Press Test connection.' : 'Address read. The configuration holds no token, so enter it below.'
    );
  } catch (error) {
    els.connectionResult.className = 'fly-note is-bad';
    text(els.connectionResult, error.message);
  }
});

els.inputBaseUrl.addEventListener('input', () => {
  baseUrlDirty = true;
});

els.btnTestConnection.addEventListener('click', async () => {
  els.btnTestConnection.disabled = true;
  try {
    const address = normalizeBaseUrl(els.inputBaseUrl.value);
    const pattern = hostPermissionPattern(address);
    // Asked right in the click: the browser shows its question only as a direct result of a person's action.
    // An origin that is already allowed answers true without asking.
    const asking = chrome.permissions.request({ origins: [pattern] });
    const saving = send({ type: 'SYNC_SAVE_CONNECTION', baseUrl: address, token: els.inputToken.value.trim() });
    const [allowed, saved] = await Promise.all([asking, saving]);
    if (!saved?.ok) throw new Error(saved?.error || 'Could not save the connection');
    els.inputToken.value = '';
    baseUrlDirty = false;
    if (!allowed) throw new Error('The browser needs your permission to reach this address.');
    await send({ type: 'SYNC_TEST_CONNECTION' });
    await refresh();
  } catch (error) {
    els.connectionResult.className = 'fly-note is-bad';
    text(els.connectionResult, error.message || String(error));
  } finally {
    els.btnTestConnection.disabled = false;
  }
});

els.btnSyncNow.addEventListener('click', () => act(() => send({ type: 'SYNC_NOW' })));
els.btnSyncRetry.addEventListener('click', () => act(() => send({ type: 'SYNC_RETRY' })));
els.toggleAutoSync.addEventListener('change', () =>
  act(() => send({ type: 'SYNC_SET_AUTOMATIC', automatic: els.toggleAutoSync.checked }))
);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'SYNC_STATE_CHANGED' || (msg?.type === 'STATE_BROADCAST' && msg.payload?.job?.isFinished)) {
    refresh();
  }
});

refresh();
setInterval(() => {
  if (view?.job?.active || view?.running) refresh();
}, 1500);
