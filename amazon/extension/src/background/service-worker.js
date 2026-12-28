/**
 * Chrome Manifest V3 Background Service Worker Entrypoint for Amazon Collector.
 */

import { JobController } from './job-controller.js';
import { ALARM_SYNC_CONTINUE, CollectorSyncClient, browserPlatform } from './sync-client.js';
import { readSyncView, saveConnectionSettings } from './sync-view.js';
import { getJob, getPageMessagesByJob, getSessionDetailsByJob } from '../shared/db.js';
import { DONE_STATUSES, getOutboxSession } from '../shared/outbox.js';
import { saveSyncSettings } from '../shared/sync-store.js';

const controller = new JobController();
/** Changes at every start of the worker; shows (and lets tests check) that a restarted worker took over. */
const WORKER_STARTED_AT = new Date().toISOString();

function broadcastSyncState() {
  chrome.runtime.sendMessage({ type: 'SYNC_STATE_CHANGED' }).catch(() => {});
}

const syncClient = new CollectorSyncClient(
  browserPlatform(),
  {
    getJob: (jobId) => getJob(jobId),
    getPages: (jobId) => getPageMessagesByJob(jobId),
    getDetails: (jobId) => getSessionDetailsByJob(jobId),
  },
  broadcastSyncState
);

// Automatic sync after a preset run ended: only when switched on here and allowed by the last hello.
controller.onPresetRunEnded = async (job) => {
  // A BSR update syncs while it runs: that sync may still be busy, and may already have sent the end too.
  await syncClient.idle();
  if (DONE_STATUSES.includes((await getOutboxSession(job.jobId))?.status)) return;
  await syncClient.start('automatic', [job.jobId]);
};
controller.onBsrReadings = (job) => syncClient.start('automatic', [job.jobId], { duringRun: true });

// Open Side Panel automatically when user clicks the extension toolbar icon
if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
  controller.init().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  controller.init().catch(() => {});
  syncClient.resumeIfNeeded().catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === 'amz_collector_keepalive') {
    controller.init().catch(() => {});
  }
  if (alarm?.name === ALARM_SYNC_CONTINUE) {
    syncClient.resumeIfNeeded().catch(() => {});
  }
});

// Trigger eager recovery check whenever service worker boots; an unfinished sync continues from the outbox.
controller.init().catch(() => {});
syncClient.resumeIfNeeded().catch(() => {});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen-parser' || message.type === 'SYNC_STATE_CHANGED' || message.type === 'STATE_BROADCAST') {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'SW_GET_STATE': {
          const state = await controller.getFullDashboardState({
            logLimit: message.logLimit ?? 100,
          });
          sendResponse(state);
          return;
        }

        case 'SW_UPDATE_SETTINGS': {
          const res = await controller.updateSettingsLive(message.settings || {});
          sendResponse(res);
          return;
        }

        case 'SW_START_COLLECTION': {
          const res = await controller.startCollection({
            settingsOverride: message.settings || null,
            tabId: message.tabId || null,
            startUrl: message.startUrl || null,
            label: message.label || null,
          });
          sendResponse(res);
          return;
        }

        case 'SW_START_PRESET': {
          const view = await readSyncView();
          const preset = view.presets[message.kind];
          if (!preset) throw new Error(`Unknown preset: ${message.kind}`);
          const res = await controller.startPreset({ preset, settingsOverride: message.settings || {} });
          sendResponse(res);
          return;
        }

        case 'SW_COUNT_BSR_TARGETS': {
          const { asins, ...about } = await syncClient.bsrTargets();
          sendResponse({ ok: true, total: asins.length, ...about });
          return;
        }

        case 'SW_START_BSR_REFRESH': {
          await controller.init();
          if (controller.job && !controller.job.isFinished) {
            throw new Error('A collection session is already running. Resume or Stop it first.');
          }
          const { asins, max_age_hours: hours, main } = await syncClient.bsrTargets();
          if (asins.length === 0) {
            sendResponse({ ok: true, total: 0, max_age_hours: hours });
            return;
          }
          const preset = (await readSyncView()).presets.best_sellers_main;
          sendResponse(await controller.startBsrRefresh({ asins, main, preset, settingsOverride: message.settings || {} }));
          return;
        }

        case 'SW_READ_PAGE_ZIPCODE': {
          sendResponse(await controller.readPageZipcode());
          return;
        }

        case 'SYNC_GET_STATE': {
          const view = await readSyncView({ running: Boolean(syncClient.running) });
          sendResponse({ ok: true, view: { ...view, worker_started_at: WORKER_STARTED_AT } });
          return;
        }

        case 'SYNC_SAVE_CONNECTION': {
          await saveConnectionSettings(message.baseUrl, message.token || '');
          sendResponse({ ok: true, view: await readSyncView() });
          return;
        }

        case 'SYNC_TEST_CONNECTION': {
          const connection = await syncClient.testConnection();
          sendResponse({ ok: true, connection });
          return;
        }

        case 'SYNC_SET_AUTOMATIC': {
          await saveSyncSettings({ automatic: Boolean(message.automatic) });
          // The panel shows at once whether the server allows it now, not what it said at the last check.
          if (message.automatic) await syncClient.testConnection();
          broadcastSyncState();
          sendResponse({ ok: true, view: await readSyncView() });
          return;
        }

        case 'SYNC_NOW': {
          sendResponse({ ok: true, ...(await syncClient.start('manual', message.jobIds || null)) });
          return;
        }

        case 'SYNC_RETRY': {
          sendResponse({ ok: true, ...(await syncClient.retry(message.jobIds || null)) });
          return;
        }

        case 'SYNC_REFRESH_SESSION': {
          sendResponse({ ok: true, session: await syncClient.refreshSession(message.jobId) });
          return;
        }

        case 'SYNC_WAIT_IDLE': {
          await syncClient.idle();
          sendResponse({ ok: true, view: await readSyncView() });
          return;
        }

        case 'SW_PAUSE_COLLECTION': {
          sendResponse(await controller.pauseCollection());
          return;
        }

        case 'SW_RESUME_COLLECTION': {
          sendResponse(await controller.resumeCollection());
          return;
        }

        case 'SW_CONTINUE_RUN': {
          sendResponse(await controller.continueEndedRun());
          return;
        }

        case 'SW_SHOW_BLOCKED_PAGE': {
          sendResponse(await controller.showBlockedPage());
          return;
        }

        case 'SW_STOP_COLLECTION': {
          sendResponse(await controller.stopCollection());
          return;
        }

        case 'SW_CLEAR_SESSION': {
          sendResponse(
            await controller.clearSession({
              keepProductsHistory: Boolean(message.keepProductsHistory),
              keepBenchmarks: message.keepBenchmarks !== false,
              force: Boolean(message.force),
            })
          );
          return;
        }

        case 'SW_EXPORT_DATA': {
          sendResponse(await controller.buildExportPayload(message.format || 'csv'));
          return;
        }

        case 'SW_RUN_SINGLE_BENCHMARK': {
          const record = await controller.runSingleBenchmark({
            label: message.label || 'Benchmark',
            startUrl: message.startUrl,
            tabId: message.tabId || null,
            settings: message.settings || {},
            isolated: message.isolated !== false,
            timeoutMs: message.timeoutMs || 300000,
          });
          sendResponse({ ok: true, benchmark: record });
          return;
        }

        case 'SW_WAIT_FOR_COMPLETION': {
          const job = await controller.waitForCurrentJobCompletion(message.timeoutMs || 300000);
          const state = await controller.getFullDashboardState({ logLimit: 0 });
          sendResponse({ ok: true, job, state });
          return;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err?.message || String(err),
      });
    }
  })();

  return true;
});
