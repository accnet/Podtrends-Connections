/**
 * Side panel card of the BSR update (1.3.0): how many products are due before Start, then how many were read from
 * Amazon and how many of those Merch Research has taken. Only draws; sidepanel.js asks and decides.
 */

import { BSR_REFRESH_KIND, BSR_SYNC_EVERY, estimateReadMs } from '../shared/presets.js';

const $ = (id) => document.getElementById(id);
const number = (n) => Number(n || 0).toLocaleString('en-US');
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function durationText(ms) {
  const min = Math.max(1, Math.round((Number(ms) || 0) / 60000));
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
}

function setBar(name, done, total) {
  const pct = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0;
  $(`${name}Count`).textContent = `${number(done)} / ${number(total)} · ${pct}%`;
  $(`${name}Bar`).style.width = `${pct}%`;
  $(`${name}Track`).setAttribute('aria-valuenow', String(pct));
}

/** `due`: null (not asked yet), `{ asking }`, `{ error }` or the answer of the server. */
function renderDue(due, workers, today) {
  const known = due && !due.asking && !due.error;
  $('bsrDueCount').textContent = known ? number(due.total) : '–';
  const lines = [];
  if (!due || due.asking) lines.push('Asking Merch Research which products need a new BSR…');
  else if (due.error) lines.push(due.error);
  else if (due.total === 0) lines.push(`Nothing to update: every listed product was read in the last ${due.max_age_hours} hours.`);
  else {
    if (due.main !== null) lines.push(`Best Sellers MAIN ${number(due.main)} · New Arrivals ${number(due.new_arrivals)}`);
    lines.push(`Not read for ${due.max_age_hours} hours. About ${durationText(estimateReadMs(due.total, workers))} with ${workers} worker${workers > 1 ? 's' : ''}.`);
  }
  $('bsrDueText').textContent = lines.join('\n');
  $('bsrDueText').classList.toggle('is-bad', Boolean(due?.error));
  $('btnBsrCheck').disabled = Boolean(due?.asking);

  const listed = known && due.snapshot_captured_at ? new Date(due.snapshot_captured_at) : null;
  const old = listed && listed.toDateString() !== today.toDateString();
  $('bsrListAge').textContent = !listed
    ? ''
    : old
      ? `The list is from ${listed.toLocaleDateString()} ${clock(listed)}; today's list is not ready yet. You can wait and check again, or start with this one.`
      : `List of today, ${clock(listed)}.`;
  $('bsrListAge').classList.toggle('is-warn', Boolean(old));
}

function readText(job, p, elapsedMs) {
  if (job.isFinished) {
    const how = job.status === 'completed' ? 'Finished' : job.status === 'stopped' ? 'Stopped' : 'Ended with an error';
    return `${how} after ${durationText(elapsedMs)}.`;
  }
  if (job.blocked?.signal === 'BSR_WITHHELD') return 'Paused: Amazon sends product pages without a BSR. See the message at the top.';
  if (job.status === 'paused_rate_limit') return 'Waiting for you: solve the CAPTCHA, then press Resume.';
  if (job.status === 'paused') return 'Paused.';
  if (!p.perMin) return 'Reading…';
  return `${Math.round(p.perMin)} products a minute · about ${durationText(p.remainingMs)} left`;
}

function sentText(job, row, sync, read) {
  const sent = row?.counts?.details_confirmed || 0;
  if (row?.problem) return { text: row.problem.message, bad: true };
  if (sync?.job?.problem && !sync.job.active) return { text: sync.job.problem.message, bad: true };
  if (row?.status === 'finalized') return { text: `All readings are in Merch Research (${clock(row.last_sent_at || row.created_at)}).` };
  if (row?.status === 'sending') return { text: 'Sending…' };
  if (!sync?.automatic || !sync?.connection?.automatic_allowed) {
    return { text: sent < read ? 'Automatic sync is off: press Sync now to update Merch Research.' : 'Automatic sync is off.' };
  }
  const last = row?.last_sent_at ? ` Last sent ${clock(row.last_sent_at)}.` : '';
  return { text: `Sent by itself every ${BSR_SYNC_EVERY} products.${last}` };
}

function renderProgress(state, sync) {
  const job = state.job;
  const p = state.bsr;
  const row = sync?.sessions?.find((s) => s.job_id === job.jobId);
  setBar('bsrRead', p.read, p.total);
  setBar('bsrSent', row?.counts?.details_confirmed || 0, p.total);
  $('bsrReadText').textContent = readText(job, p, state.metrics?.elapsedMs);
  const sent = sentText(job, row, sync, p.read);
  $('bsrSentText').textContent = sent.text;
  $('bsrSentText').classList.toggle('is-bad', Boolean(sent.bad));
  $('bsrWithBsr').textContent = number(p.withBsr);
  $('bsrWithout').textContent = number(p.withoutBsr);
  $('bsrNotFound').textContent = number(p.notFound);
  $('bsrFailed').textContent = number(p.failed);
  $('bsrFailedHint').textContent = p.failed ? 'Products that could not be read are named again at the next check.' : '';
}

/** Draws the card. Returns whether the panel is in BSR mode (a BSR run goes on, or is selected while nothing runs). */
export function renderBsrPanel({ selected, state, sync, due, workers, today = new Date() }) {
  const job = state?.job;
  const isBsrJob = job?.kind === BSR_REFRESH_KIND && Boolean(state.bsr);
  const running = Boolean(job && !job.isFinished);
  const mode = running ? isBsrJob : selected;
  document.body.dataset.mode = mode ? 'bsr' : 'list';
  if (!mode) return false;
  $('bsrDue').hidden = running;
  $('bsrProgress').hidden = !isBsrJob;
  $('bsrProgressTitle').textContent = running ? 'This update' : 'Last update';
  if (!running) renderDue(due, workers, today);
  if (isBsrJob) renderProgress(state, sync);
  return true;
}
