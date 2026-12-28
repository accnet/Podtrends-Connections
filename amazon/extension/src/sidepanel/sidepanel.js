/**
 * Side Panel Reactive UI Controller for Amazon Collector V1 (Best Sale Contract).
 */

import { JOB_STATUS } from '../shared/constants.js';
import { renderBsrPanel } from './bsr-panel.js';
import { BSR_DEFAULT_WORKERS, BSR_REFRESH_KIND, PRESET_LABELS, requestLimitsForUrl, workerCapFor } from '../shared/presets.js';

const els = {
  contractProfileMeta: document.getElementById('contractProfileMeta'),
  jobStatusBadge: document.getElementById('jobStatusBadge'),
  backpressureBadge: document.getElementById('backpressureBadge'),
  alertBanner: document.getElementById('alertBanner'),
  concurrencyWarning: document.getElementById('concurrencyWarning'),
  stopReasonText: document.getElementById('stopReasonText'),

  btnStart: document.getElementById('btnStart'),
  btnPause: document.getElementById('btnPause'),
  btnResume: document.getElementById('btnResume'),
  btnShowBlocked: document.getElementById('btnShowBlocked'),
  btnContinueRun: document.getElementById('btnContinueRun'),
  btnStop: document.getElementById('btnStop'),
  btnExportCsv: document.getElementById('btnExportCsv'),
  btnExportJson: document.getElementById('btnExportJson'),
  btnExportBenchmark: document.getElementById('btnExportBenchmark'),
  btnClearSession: document.getElementById('btnClearSession'),

  inputWorkersRange: document.getElementById('inputWorkersRange'),
  inputWorkersNum: document.getElementById('inputWorkersNum'),
  workersLiveHint: document.getElementById('workersLiveHint'),
  selectCrawlProfile: document.getElementById('selectCrawlProfile'),
  inputZipcode: document.getElementById('inputZipcode'),
  inputMaxPages: document.getElementById('inputMaxPages'),
  inputMaxListings: document.getElementById('inputMaxListings'),
  selectCollectionMode: document.getElementById('selectCollectionMode'),
  toggleAutoPagination: document.getElementById('toggleAutoPagination'),
  inputStartPage: document.getElementById('inputStartPage'),
  inputTimeoutMs: document.getElementById('inputTimeoutMs'),
  inputQueueCapacity: document.getElementById('inputQueueCapacity'),
  inputMaxRequests: document.getElementById('inputMaxRequests'),
  selectDetailStrategy: document.getElementById('selectDetailStrategy'),

  progressPctText: document.getElementById('progressPctText'),
  progressBarFill: document.getElementById('progressBarFill'),
  statCurrentPage: document.getElementById('statCurrentPage'),
  statPagesCollected: document.getElementById('statPagesCollected'),
  statTotalListings: document.getElementById('statTotalListings'),
  statUniqueAsins: document.getElementById('statUniqueAsins'),
  statCompleted: document.getElementById('statCompleted'),
  statPending: document.getElementById('statPending'),
  statFailed: document.getElementById('statFailed'),
  statActiveWorkers: document.getElementById('statActiveWorkers'),

  dupRateLabel: document.getElementById('dupRateLabel'),
  perfAsinPerMin: document.getElementById('perfAsinPerMin'),
  perfReqPerSec: document.getElementById('perfReqPerSec'),
  perfElapsed: document.getElementById('perfElapsed'),
  perfAvgLatency: document.getElementById('perfAvgLatency'),
  perfP95Latency: document.getElementById('perfP95Latency'),
  perfSuccessRate: document.getElementById('perfSuccessRate'),
  perfBsrCoverage: document.getElementById('perfBsrCoverage'),
  perfArtworkCoverage: document.getElementById('perfArtworkCoverage'),
  perfNetworkUsage: document.getElementById('perfNetworkUsage'),

  toggleErrorsOnly: document.getElementById('toggleErrorsOnly'),
  logsTableBody: document.getElementById('logsTableBody'),

  extVersion: document.getElementById('extVersion'),
  selectPreset: document.getElementById('selectPreset'),
  presetSummary: document.getElementById('presetSummary'),
  presetOrigin: document.getElementById('presetOrigin'),
  zipWarning: document.getElementById('zipWarning'),
  workersRangeLabel: document.getElementById('workersRangeLabel'),
};

const PRESET_STORAGE_KEY = 'amz_ui_preset';
/** Fields a preset decides itself; they are locked while a preset is selected. */
const PRESET_LOCKED_CONTROLS = [
  'selectCrawlProfile',
  'inputZipcode',
  'inputMaxPages',
  'inputMaxListings',
  'toggleAutoPagination',
  'inputStartPage',
  'inputMaxRequests',
];

let presets = null;
let workerCap = 50;
/** Above this many workers the warning shows (5 on the local test server, the after-block level elsewhere). */
let warnAboveWorkers = 5;
/** True while the shown run met an access block: the slider then ends at the lower cap. */
let runBlocked = false;
/** `kind:zip` the person already confirmed to start despite a ZIP mismatch. */
let zipConfirmedFor = null;
/** What Merch Research says is due for a BSR update: null, `{ asking }`, `{ error }` or its answer. */
let bsrDue = null;
let bsrAsked = 0;
/** What the last count was made for. A new choice, connection, end of a run or end of its sync asks again. */
let bsrCountedFor = null;
let syncView = null;

let latestSnapshot = null;
let settingsLoadedOnce = false;
let pollTimer = null;

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function formatTimeShort(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toTimeString().slice(0, 8);
  } catch (_) {
    return '-';
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showAlert(msg) {
  if (!msg) {
    els.alertBanner.textContent = '';
    els.alertBanner.classList.remove('is-visible');
    return;
  }
  els.alertBanner.textContent = msg;
  els.alertBanner.classList.add('is-visible');
}

function updateConcurrencyWarning(workers) {
  if (Number(workers) > warnAboveWorkers) {
    els.concurrencyWarning.classList.add('is-visible');
  } else {
    els.concurrencyWarning.classList.remove('is-visible');
  }
}

function selectedPreset() {
  const kind = els.selectPreset.value;
  return kind && kind !== 'manual' && presets ? presets[kind] || null : null;
}

function isBsrRefresh() {
  return els.selectPreset.value === BSR_REFRESH_KIND;
}

function renderBsr() {
  const job = latestSnapshot?.job;
  if (latestSnapshot && syncView && isBsrRefresh() && !(job && !job.isFinished)) {
    const sent = syncView.sessions.find((s) => s.job_id === job?.jobId)?.status === 'finalized';
    const now = [job?.jobId, sent, syncView.base_url, syncView.token_hint, syncView.connection?.ok].join('|');
    if (now !== bsrCountedFor) {
      bsrCountedFor = now;
      countBsrDue();
      return;
    }
  }
  renderBsrPanel({
    selected: isBsrRefresh(),
    state: latestSnapshot,
    sync: syncView,
    due: bsrDue,
    workers: Number.parseInt(els.inputWorkersNum.value, 10) || 2,
  });
}

/** Asks how many products are due. Reads nothing from Amazon. */
async function countBsrDue() {
  const asked = ++bsrAsked;
  bsrDue = { asking: true };
  renderBsr();
  const resp = await sendSwMessage({ type: 'SW_COUNT_BSR_TARGETS' }).catch((error) => ({ ok: false, error: error?.message }));
  if (asked !== bsrAsked) return;
  bsrDue = resp?.ok ? resp : { error: resp?.error || 'Merch Research did not answer.' };
  renderBsr();
}

/** A BSR update has a worker count of its own: that of its run, or the slow default. It is not saved as a setting. */
function showWorkersOfMode() {
  const job = latestSnapshot?.job;
  const running = job && !job.isFinished ? job.settings?.concurrentWorkers : null;
  const wanted = running || (isBsrRefresh() ? BSR_DEFAULT_WORKERS : latestSnapshot?.settings?.concurrentWorkers);
  if (!wanted) return;
  const shown = Math.min(workerCap, wanted);
  els.inputWorkersRange.value = shown;
  els.inputWorkersNum.value = shown;
  els.workersLiveHint.textContent = `${shown} worker${shown > 1 ? 's' : ''}`;
  updateConcurrencyWarning(shown);
}

function readSettingsFromForm() {
  return {
    concurrentWorkers: Math.min(workerCap, Number.parseInt(els.inputWorkersNum.value, 10) || 2),
    crawlProfileKey: els.selectCrawlProfile.value || 'auto',
    zipcode: (els.inputZipcode.value || '93210').trim(),
    maxPages: Number.parseInt(els.inputMaxPages.value, 10) || 5,
    maxListings: Number.parseInt(els.inputMaxListings.value, 10) || 500,
    collectionMode: els.selectCollectionMode.value,
    autoPagination: els.toggleAutoPagination.checked,
    startPage: Number.parseInt(els.inputStartPage.value, 10) || 1,
    requestTimeoutMs: Number.parseInt(els.inputTimeoutMs.value, 10) || 15000,
    queueCapacity: Number.parseInt(els.inputQueueCapacity.value, 10) || 250,
    maxRequestsPerCollection: Number.parseInt(els.inputMaxRequests.value, 10) || 2000,
    detailStrategy: els.selectDetailStrategy.value,
  };
}

function populateFormFromSettings(settings) {
  if (!settings) return;
  const workers = Math.min(workerCap, settings.concurrentWorkers);
  els.inputWorkersRange.value = workers;
  els.inputWorkersNum.value = workers;
  els.workersLiveHint.textContent = `${workers} worker${workers > 1 ? 's' : ''}`;
  els.selectCrawlProfile.value = settings.crawlProfileKey || 'auto';
  els.inputZipcode.value = settings.zipcode || '93210';
  els.inputMaxPages.value = settings.maxPages;
  els.inputMaxListings.value = settings.maxListings;
  els.selectCollectionMode.value = settings.collectionMode;
  els.toggleAutoPagination.checked = Boolean(settings.autoPagination);
  els.inputStartPage.value = settings.startPage;
  els.inputTimeoutMs.value = settings.requestTimeoutMs;
  els.inputQueueCapacity.value = settings.queueCapacity;
  els.inputMaxRequests.value = settings.maxRequestsPerCollection;
  els.selectDetailStrategy.value = settings.detailStrategy;
  updateConcurrencyWarning(settings.concurrentWorkers);
}

function renderStatusBadge(status) {
  const s = status || JOB_STATUS.IDLE;
  els.jobStatusBadge.className = 'fly-badge';
  if (s === JOB_STATUS.RUNNING) {
    els.jobStatusBadge.classList.add('fly-badge-running');
    els.jobStatusBadge.textContent = 'RUNNING';
  } else if (s === JOB_STATUS.PAUSED) {
    els.jobStatusBadge.classList.add('fly-badge-paused');
    els.jobStatusBadge.textContent = 'PAUSED';
  } else if (s === JOB_STATUS.PAUSED_RATE_LIMIT) {
    els.jobStatusBadge.classList.add('fly-badge-danger');
    els.jobStatusBadge.textContent = 'RATE LIMITED';
  } else if (s === JOB_STATUS.COMPLETED) {
    els.jobStatusBadge.classList.add('fly-badge-completed');
    els.jobStatusBadge.textContent = 'COMPLETED';
  } else if (s === JOB_STATUS.STOPPED || s === JOB_STATUS.ERROR) {
    els.jobStatusBadge.classList.add('fly-badge-danger');
    els.jobStatusBadge.textContent = s.toUpperCase();
  } else {
    els.jobStatusBadge.classList.add('fly-badge-idle');
    els.jobStatusBadge.textContent = 'IDLE';
  }
}

function renderActionButtons(job) {
  const status = job?.status || JOB_STATUS.IDLE;
  const isRunning = status === JOB_STATUS.RUNNING && !job?.isFinished;
  const isPaused =
    (status === JOB_STATUS.PAUSED || status === JOB_STATUS.PAUSED_RATE_LIMIT) && !job?.isFinished;

  els.btnStart.disabled = isRunning || isPaused;
  els.btnPause.disabled = !isRunning;
  els.btnResume.disabled = !isPaused;
  els.btnStop.disabled = !(isRunning || isPaused);
  els.btnShowBlocked.style.display =
    status === JOB_STATUS.PAUSED_RATE_LIMIT && !job?.isFinished && job?.blocked ? 'inline-flex' : 'none';
  els.btnShowBlocked.textContent =
    job?.blocked?.signal === 'BSR_WITHHELD' ? 'Open a product page' : 'Open the CAPTCHA page';
}

function renderLogs(logs = []) {
  const errorsOnly = els.toggleErrorsOnly.checked;
  const filtered = errorsOnly ? logs.filter((l) => l.ok === false) : logs;

  if (filtered.length === 0) {
    els.logsTableBody.innerHTML =
      '<tr><td colspan="6" class="fly-empty">No matching log entries.</td></tr>';
    return;
  }

  const rowsHtml = filtered
    .slice(0, 100)
    .map((l) => {
      const rowClass = l.ok === false ? 'log-err' : 'log-ok';
      const timeStr = escapeHtml(formatTimeShort(l.timestamp));
      const asinStr = escapeHtml(l.asin || '-');
      const taskStr = escapeHtml(l.taskType || '-');
      const httpStr = escapeHtml(l.httpStatus ?? '-');
      const msStr = typeof l.responseTimeMs === 'number' ? Math.round(l.responseTimeMs) : '-';
      const detailText = l.errorReason
        ? `${l.result || 'ERR'}: ${l.errorReason}`
        : l.result || 'OK';
      return `<tr class="${rowClass}">
        <td>${timeStr}</td>
        <td>${asinStr}</td>
        <td>${taskStr}</td>
        <td><span class="status-pill">${httpStr}</span></td>
        <td>${msStr}</td>
        <td>${escapeHtml(detailText)}</td>
      </tr>`;
    })
    .join('');

  els.logsTableBody.innerHTML = rowsHtml;
}

function renderDashboard(snapshot) {
  if (!snapshot || !snapshot.ok) return;
  latestSnapshot = snapshot;

  if (!settingsLoadedOnce && snapshot.settings) {
    populateFormFromSettings(snapshot.settings);
    settingsLoadedOnce = true;
    showWorkersOfMode();
  }
  document.body.dataset.ready = 'true';

  const job = snapshot.job;
  const m = snapshot.metrics || {};

  const activeProfile = job?.crawlProfileKey || snapshot.settings?.crawlProfileKey || 'auto';
  const activeZip = job?.zipcode || snapshot.settings?.zipcode || '93210';
  const presetName = job?.kind ? `${PRESET_LABELS[job.kind] || job.kind} · ` : '';
  els.contractProfileMeta.textContent = `${presetName}Best Sale · ${activeProfile} · US ${activeZip}`;
  if (job?.kind && job.preset?.zipcode && job.zipcode && job.zipcode !== job.preset.zipcode && !job.isFinished) {
    showZipWarning(
      `The Amazon page shows delivery ZIP ${job.zipcode}; the preset needs ${job.preset.zipcode}. Merch Research will not accept this run as the day's snapshot.`
    );
  }

  renderStatusBadge(job?.status);
  renderActionButtons(job);
  // An ended preset run that stopped at a repeated page before its last page can be read on.
  const continueAt = snapshot.continueAtPage;
  els.btnContinueRun.style.display = continueAt ? 'inline-flex' : 'none';
  if (continueAt) els.btnContinueRun.textContent = `Continue at page ${continueAt} of ${job.preset.page_end}`;

  // A run that met an access block goes on with fewer workers: the slider follows it.
  const blockedNow = Boolean(job && !job.isFinished && (job.accessLimitCount || 0) > 0);
  if (blockedNow !== runBlocked) {
    runBlocked = blockedNow;
    updateWorkerCap(blockedNow ? job.settings?.concurrentWorkers : null);
  }

  els.backpressureBadge.style.display = snapshot.backpressureActive ? 'inline-flex' : 'none';
  els.stopReasonText.textContent = job?.stopReason ? `Stop: ${job.stopReason}` : '';
  showAlert(job?.lastAlert || null);

  const totalTasks =
    (m.completedTasks || 0) +
    (m.failedTasks || 0) +
    (m.pendingTasks || 0) +
    (m.activeWorkers || 0);
  const doneTasks = (m.completedTasks || 0) + (m.failedTasks || 0);
  let pct = 0;
  if (totalTasks > 0) {
    pct = Math.min(100, Math.round((doneTasks / totalTasks) * 100));
  } else if (job?.isFinished && (m.totalListings || 0) > 0) {
    pct = 100;
  }
  els.progressPctText.textContent = `${pct}%`;
  els.progressBarFill.style.width = `${pct}%`;

  els.statCurrentPage.textContent = m.currentPage ?? 0;
  els.statPagesCollected.textContent = m.pagesCollected ?? 0;
  els.statTotalListings.textContent = m.totalListings ?? 0;
  els.statUniqueAsins.textContent = m.uniqueAsins ?? 0;
  els.statCompleted.textContent = m.completedTasks ?? 0;
  els.statPending.textContent = m.pendingTasks ?? 0;
  els.statFailed.textContent = m.failedTasks ?? 0;
  els.statActiveWorkers.textContent = m.activeWorkers ?? 0;

  els.dupRateLabel.textContent = `Dup: ${m.duplicateAsinRate ?? 0}% | DFA: ${m.dfaCoverageRate ?? 0}% | Limits: ${m.accessLimitCount ?? 0}`;
  els.perfAsinPerMin.textContent = m.completedAsinsPerMin ?? 0;
  els.perfReqPerSec.textContent = m.requestsPerSec ?? 0;
  els.perfElapsed.textContent = formatDuration(m.elapsedMs ?? 0);
  els.perfAvgLatency.textContent = `${m.latencyAvgMs ?? 0} ms`;
  els.perfP95Latency.textContent = `${m.latencyP95Ms ?? 0} ms`;
  els.perfP95Latency.title = `P50: ${m.latencyP50Ms ?? 0} ms | P95: ${m.latencyP95Ms ?? 0} ms | P99: ${m.latencyP99Ms ?? 0} ms`;
  els.perfSuccessRate.textContent = `${m.successRate ?? 0}%`;
  els.perfBsrCoverage.textContent = `${m.bsrCoverageRate ?? 0}%`;
  els.perfArtworkCoverage.textContent = `${m.artworkCoverageRate ?? 0}%`;
  els.perfNetworkUsage.textContent = formatBytes(m.totalResponseBytes ?? 0);
  els.perfNetworkUsage.title = `Avg per ASIN: ${formatBytes(m.avgBytesPerAsin ?? 0)}`;

  renderBsr();
  renderLogs(snapshot.logs || []);
}

async function sendSwMessage(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function refreshState() {
  try {
    const snap = await sendSwMessage({ type: 'SW_GET_STATE', logLimit: 100 });
    renderDashboard(snap);
  } catch (_) {}
}

function triggerFileDownload(filename, mimeType, content) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function syncWorkersInputs(rawValue) {
  settingsLoadedOnce = true;
  const clamped = Math.min(workerCap, Math.max(1, Number.parseInt(rawValue, 10) || 1));
  els.inputWorkersRange.value = clamped;
  els.inputWorkersNum.value = clamped;
  els.workersLiveHint.textContent = `${clamped} worker${clamped > 1 ? 's' : ''}`;
  updateConcurrencyWarning(clamped);
  const job = latestSnapshot?.job;
  if (isBsrRefresh() && !(job && !job.isFinished)) {
    renderBsr(); // sent with Start, not saved for the other runs; the estimate follows it
    return;
  }
  sendSwMessage({
    type: 'SW_UPDATE_SETTINGS',
    settings: { concurrentWorkers: clamped },
  }).catch(() => {});
}

els.inputWorkersRange.addEventListener('input', (e) => syncWorkersInputs(e.target.value));
els.inputWorkersNum.addEventListener('change', (e) => syncWorkersInputs(e.target.value));

const liveSettingControls = [
  els.selectCrawlProfile,
  els.inputZipcode,
  els.inputMaxPages,
  els.inputMaxListings,
  els.selectCollectionMode,
  els.toggleAutoPagination,
  els.inputStartPage,
  els.inputTimeoutMs,
  els.inputQueueCapacity,
  els.inputMaxRequests,
  els.selectDetailStrategy,
];

for (const ctrl of liveSettingControls) {
  ctrl.addEventListener('change', () => {
    settingsLoadedOnce = true;
    const settings = readSettingsFromForm();
    sendSwMessage({ type: 'SW_UPDATE_SETTINGS', settings }).catch(() => {});
  });
}

els.toggleErrorsOnly.addEventListener('change', () => {
  if (latestSnapshot) renderLogs(latestSnapshot.logs || []);
});

// ---------- Presets, ZIP check and worker cap ----------

function showZipWarning(text) {
  if (!text) {
    els.zipWarning.textContent = '';
    els.zipWarning.classList.remove('is-visible');
    return;
  }
  els.zipWarning.textContent = text;
  els.zipWarning.classList.add('is-visible');
}

function renderPreset() {
  const preset = selectedPreset();
  const refresh = isBsrRefresh();
  const locked = Boolean(preset) || refresh;
  for (const id of PRESET_LOCKED_CONTROLS) {
    els[id].disabled = locked;
    // The preset decides these values, so the manual ones are not shown next to it.
    const holder = els[id].closest('.fly-field, .fly-switch');
    if (holder) holder.style.display = locked ? 'none' : '';
  }
  renderBsr();
  if (!preset) {
    els.presetSummary.style.display = 'none';
    els.presetOrigin.textContent = '';
    showZipWarning(null);
    return;
  }
  let where = preset.source_url;
  try {
    const u = new URL(preset.source_url);
    where = `${u.host}${u.pathname}`;
  } catch (_) {}
  els.presetSummary.style.display = 'block';
  els.presetSummary.textContent = `${where} · pages ${preset.page_start}–${preset.page_end} · ZIP ${preset.zipcode} · profile ${preset.crawl_profile_key}. Starts from the preset address in a tab of its own.`;
  els.presetSummary.title = preset.source_url;
  els.presetOrigin.textContent = preset.origin === 'server' ? 'From Merch Research' : 'Built-in (server not reached)';
}

/** Reads the delivery ZIP of the open Amazon page. Returns the warning text, or null when it fits (or is unknown). */
async function checkPresetZip(preset) {
  const resp = await sendSwMessage({ type: 'SW_READ_PAGE_ZIPCODE' }).catch(() => null);
  const zip = resp?.zipcode || null;
  if (!zip || zip === preset.zipcode) {
    showZipWarning(null);
    return { zip, warning: null };
  }
  const warning = `The Amazon page shows delivery ZIP ${zip}; the preset needs ${preset.zipcode}. Merch Research will not accept this run as the day's snapshot. Change the delivery address on Amazon, or press Start again to run anyway.`;
  showZipWarning(warning);
  return { zip, warning };
}

async function targetUrlForCap() {
  const preset = selectedPreset();
  const job = latestSnapshot?.job;
  if (job && !job.isFinished && job.initialUrl) return job.initialUrl;
  if (preset) return preset.source_url;
  if (isBsrRefresh() && presets) return presets.best_sellers_main.source_url;
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const supported = (u = '') =>
      /^https?:\/\/(?:www\.)?amazon\.com\//i.test(u) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(u);
    const tab = tabs.find((t) => t.active && supported(t.url)) || tabs.find((t) => supported(t.url));
    return tab?.url || 'https://www.amazon.com/';
  } catch (_) {
    return 'https://www.amazon.com/';
  }
}

/**
 * The slider shows the cap of the host the run reads: 10 on amazon.com, 50 on the local mock server, and the lower
 * after-block cap while the shown run met an access block. `runWorkers` = the worker count that run goes on with.
 */
async function updateWorkerCap(runWorkers = null) {
  const url = await targetUrlForCap();
  const active = latestSnapshot?.job && !latestSnapshot.job.isFinished ? latestSnapshot.job : null;
  const bsr = active ? active.kind === BSR_REFRESH_KIND : isBsrRefresh();
  const limits = requestLimitsForUrl(url, bsr ? BSR_REFRESH_KIND : null);
  workerCap = workerCapFor(url, { blocked: runBlocked });
  warnAboveWorkers = limits.local ? 5 : bsr ? BSR_DEFAULT_WORKERS : limits.workersAfterBlock;
  els.inputWorkersRange.max = String(workerCap);
  els.inputWorkersNum.max = String(workerCap);
  els.workersRangeLabel.textContent = limits.local
    ? `Concurrent Workers (1–${workerCap}, local test server)`
    : `Concurrent Workers (1–${workerCap}, ${limits.pauseMinMs / 1000}–${limits.pauseMaxMs / 1000} s pause)`;
  els.concurrencyWarning.textContent = limits.local
    ? 'High concurrency (>5 workers) is intended for Mock Server / authorized benchmark testing only.'
    : bsr
      ? 'Reading faster makes Amazon leave the BSR out: with 4 workers it did so after 3 to 5 minutes. 1 worker is safest.'
      : `More than ${limits.workersAfterBlock} workers raise the chance of a CAPTCHA. After the first block the run goes on with at most ${limits.workersAfterBlock}.`;
  const current = Number.parseInt(els.inputWorkersNum.value, 10) || 2;
  const shown = Math.min(workerCap, Number.isInteger(runWorkers) ? runWorkers : current);
  if (shown !== current) {
    els.inputWorkersRange.value = shown;
    els.inputWorkersNum.value = shown;
    els.workersLiveHint.textContent = `${shown} worker${shown > 1 ? 's' : ''}`;
  }
  updateConcurrencyWarning(shown);
}

async function loadPresets() {
  const resp = await sendSwMessage({ type: 'SYNC_GET_STATE' }).catch(() => null);
  if (resp?.ok) {
    presets = resp.view.presets;
    syncView = resp.view;
    renderPreset();
    await updateWorkerCap();
  }
}

els.selectPreset.addEventListener('change', async () => {
  try {
    localStorage.setItem(PRESET_STORAGE_KEY, els.selectPreset.value);
  } catch (_) {}
  zipConfirmedFor = null;
  bsrCountedFor = null;
  showWorkersOfMode();
  els.btnStart.textContent = 'Start';
  renderPreset();
  await updateWorkerCap();
  const preset = selectedPreset();
  if (preset) await checkPresetZip(preset);
});

els.btnStart.addEventListener('click', async () => {
  showAlert(null);
  const settings = readSettingsFromForm();
  const preset = selectedPreset();
  let resp;
  if (isBsrRefresh()) {
    els.btnStart.disabled = true;
    resp = await sendSwMessage({
      type: 'SW_START_BSR_REFRESH',
      settings: {
        concurrentWorkers: settings.concurrentWorkers,
        requestTimeoutMs: settings.requestTimeoutMs,
        detailStrategy: settings.detailStrategy,
      },
    }).catch((error) => ({ ok: false, error: error?.message }));
    els.btnStart.disabled = false;
    bsrAsked += 1; // an answer still under way is older than this one
    if (!resp?.ok) bsrDue = { error: `The BSR update did not start: ${resp?.error || 'no answer'}` };
    else if (resp.total === 0) bsrDue = resp;
    await refreshState();
    return;
  }
  if (preset) {
    const { zip, warning } = await checkPresetZip(preset);
    const key = `${preset.kind}:${zip}`;
    if (warning && zipConfirmedFor !== key) {
      zipConfirmedFor = key;
      els.btnStart.textContent = 'Start anyway';
      return;
    }
    els.btnStart.textContent = 'Start';
    resp = await sendSwMessage({
      type: 'SW_START_PRESET',
      kind: preset.kind,
      settings: {
        concurrentWorkers: settings.concurrentWorkers,
        collectionMode: settings.collectionMode,
        requestTimeoutMs: settings.requestTimeoutMs,
        queueCapacity: settings.queueCapacity,
        detailStrategy: settings.detailStrategy,
      },
    });
  } else {
    resp = await sendSwMessage({ type: 'SW_START_COLLECTION', settings });
  }
  if (!resp?.ok) {
    showAlert(resp?.error || 'Failed starting collection');
  } else {
    zipConfirmedFor = null;
    await refreshState();
  }
});

document.getElementById('btnBsrCheck').addEventListener('click', countBsrDue);

els.btnPause.addEventListener('click', async () => {
  const resp = await sendSwMessage({ type: 'SW_PAUSE_COLLECTION' });
  if (!resp?.ok) showAlert(resp?.error);
  await refreshState();
});

els.btnResume.addEventListener('click', async () => {
  const resp = await sendSwMessage({ type: 'SW_RESUME_COLLECTION' });
  if (!resp?.ok) showAlert(resp?.error);
  await refreshState();
});

els.btnContinueRun.addEventListener('click', async () => {
  const resp = await sendSwMessage({ type: 'SW_CONTINUE_RUN' });
  if (!resp?.ok) showAlert(resp?.error);
  await refreshState();
});

els.btnShowBlocked.addEventListener('click', async () => {
  const resp = await sendSwMessage({ type: 'SW_SHOW_BLOCKED_PAGE' });
  if (!resp?.ok) showAlert(resp?.error);
});

els.btnStop.addEventListener('click', async () => {
  await sendSwMessage({ type: 'SW_STOP_COLLECTION' });
  await refreshState();
});

let clearForceArmed = false;
els.btnClearSession.addEventListener('click', async () => {
  const resp = await sendSwMessage({
    type: 'SW_CLEAR_SESSION',
    keepProductsHistory: true,
    force: clearForceArmed,
  });
  if (resp && resp.ok === false && resp.code === 'unsent_runs') {
    clearForceArmed = true;
    showAlert(resp.error);
    return;
  }
  clearForceArmed = false;
  showAlert(null);
  await refreshState();
});

async function handleExport(format) {
  const resp = await sendSwMessage({ type: 'SW_EXPORT_DATA', format });
  if (!resp?.ok) {
    showAlert(resp?.error || `Export (${format}) failed`);
    return;
  }
  triggerFileDownload(resp.filename, resp.mimeType, resp.content);
}

els.btnExportCsv.addEventListener('click', () => handleExport('csv'));
els.btnExportJson.addEventListener('click', () => handleExport('json'));
els.btnExportBenchmark.addEventListener('click', () => handleExport('benchmark_md'));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'STATE_BROADCAST' && msg.payload) {
    renderDashboard(msg.payload);
  }
  if (msg?.type === 'SYNC_STATE_CHANGED') {
    loadPresets();
    // An ended run that was sent meanwhile can no longer be continued: read the state again.
    if (latestSnapshot?.job?.isFinished) refreshState();
  }
});

try {
  els.extVersion.textContent = chrome.runtime.getManifest().version;
  const storedPreset = localStorage.getItem(PRESET_STORAGE_KEY);
  if (storedPreset && els.selectPreset.querySelector(`option[value="${storedPreset}"]`)) {
    els.selectPreset.value = storedPreset;
  }
} catch (_) {}

loadPresets();
refreshState();
pollTimer = setInterval(() => {
  if (!latestSnapshot?.job || !latestSnapshot.job.isFinished) {
    refreshState();
  }
  updateWorkerCap();
}, 1000);

window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
});
