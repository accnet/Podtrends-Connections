/**
 * Chrome Manifest V3 Background Service Worker Entrypoint for Amazon Collector.
 */

import { JobController } from './job-controller.js';

const controller = new JobController();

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
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === 'amz_collector_keepalive') {
    controller.init().catch(() => {});
  }
});

// Trigger eager recovery check whenever service worker boots
controller.init().catch(() => {});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen-parser') {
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

        case 'SW_PAUSE_COLLECTION': {
          sendResponse(await controller.pauseCollection());
          return;
        }

        case 'SW_RESUME_COLLECTION': {
          sendResponse(await controller.resumeCollection());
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
