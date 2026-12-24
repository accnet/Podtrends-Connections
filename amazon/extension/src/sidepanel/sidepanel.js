/**
 * Side Panel Reactive UI Controller for Amazon Collector V1 (Best Sale Contract).
 */

import { JOB_STATUS } from '../shared/constants.js';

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
};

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
  if (Number(workers) > 5) {
    els.concurrencyWarning.classList.add('is-visible');
  } else {
    els.concurrencyWarning.classList.remove('is-visible');
  }
}

function readSettingsFromForm() {
  return {
    concurrentWorkers: Number.parseInt(els.inputWorkersNum.value, 10) || 2,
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
  els.inputWorkersRange.value = settings.concurrentWorkers;
  els.inputWorkersNum.value = settings.concurrentWorkers;
  els.workersLiveHint.textContent = `${settings.concurrentWorkers} worker${settings.concurrentWorkers > 1 ? 's' : ''}`;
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
  }
  document.body.dataset.ready = 'true';

  const job = snapshot.job;
  const m = snapshot.metrics || {};

  const activeProfile = job?.crawlProfileKey || snapshot.settings?.crawlProfileKey || 'auto';
  const activeZip = job?.zipcode || snapshot.settings?.zipcode || '93210';
  els.contractProfileMeta.textContent = `Best Sale · ${activeProfile} · US ${activeZip}`;

  renderStatusBadge(job?.status);
  renderActionButtons(job);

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
  const clamped = Math.min(50, Math.max(1, Number.parseInt(rawValue, 10) || 1));
  els.inputWorkersRange.value = clamped;
  els.inputWorkersNum.value = clamped;
  els.workersLiveHint.textContent = `${clamped} worker${clamped > 1 ? 's' : ''}`;
  updateConcurrencyWarning(clamped);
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

els.btnStart.addEventListener('click', async () => {
  showAlert(null);
  const settings = readSettingsFromForm();
  const resp = await sendSwMessage({ type: 'SW_START_COLLECTION', settings });
  if (!resp?.ok) {
    showAlert(resp?.error || 'Failed starting collection');
  } else {
    await refreshState();
  }
});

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

els.btnStop.addEventListener('click', async () => {
  await sendSwMessage({ type: 'SW_STOP_COLLECTION' });
  await refreshState();
});

els.btnClearSession.addEventListener('click', async () => {
  await sendSwMessage({ type: 'SW_CLEAR_SESSION', keepProductsHistory: true });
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
});

refreshState();
pollTimer = setInterval(() => {
  if (!latestSnapshot?.job || !latestSnapshot.job.isFinished) {
    refreshState();
  }
}, 1000);

window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
});
