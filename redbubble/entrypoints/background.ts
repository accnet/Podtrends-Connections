import {
  broadcastSessionUpdate,
  type ActionResponse,
  type BackgroundRequest,
} from '../src/core/messaging';
import {
  executeScheduledJob,
  getBatchTestState,
  handleSessionCompletedForScheduler,
  initializeSchedulerListeners,
  removeAndSyncSchedule,
  startBatchConsecutiveTest,
  stopBatchConsecutiveTest,
  syncAllScheduleAlarms,
  upsertAndSyncSchedule,
  WATCHDOG_ALARM_NAME,
} from '../src/core/scheduler';
import {
  captureCurrentTabIntoSession,
  finishCollectionSession,
  handleContentPageReady,
  inspectTabState,
  pauseCollectionSession,
  registerSessionCompletionHook,
  resumeCollectionSession,
  startNewCollection,
} from '../src/core/session-manager';
import { recoverInterruptedSessions } from '../src/storage/repositories';
import { ALARM_SYNC_CONTINUE, CollectorSyncClient, browserPlatform } from '../src/sync/client';
import { handleSyncCommand } from '../src/sync/commands';
import { queueForAutomaticSync } from '../src/sync/store';

export default defineBackground(() => {
  initializeSchedulerListeners();

  const syncClient = new CollectorSyncClient(browserPlatform());

  registerSessionCompletionHook(async (session) => {
    // Queued before the scheduler cleans up old snapshots, so it cannot remove one that still has to be sent.
    await queueForAutomaticSync(session);
    try {
      await handleSessionCompletedForScheduler(session);
    } finally {
      await syncClient.start('automatic');
    }
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_SYNC_CONTINUE) void syncClient.resumeIfNeeded();
    // Every 15 minutes: sends what an unreachable server left behind. Does nothing when nothing waits.
    if (alarm.name === WATCHDOG_ALARM_NAME) void syncClient.start('automatic');
  });
  void syncClient.resumeIfNeeded();

  // Recover any interrupted session AND restore 24/7 schedule alarms on worker startup
  void (async () => {
    const count = await recoverInterruptedSessions();
    await syncAllScheduleAlarms();
    if (count > 0) {
      broadcastSessionUpdate(null);
    }
  })();

  chrome.runtime.onInstalled.addListener(() => {
    void recoverInterruptedSessions();
    void syncAllScheduleAlarms();
  });

  chrome.runtime.onStartup.addListener(() => {
    void recoverInterruptedSessions();
    void syncAllScheduleAlarms();
  });

  chrome.tabs.onActivated.addListener(() => {
    broadcastSessionUpdate(null);
  });

  chrome.runtime.onMessage.addListener(
    (
      message: BackgroundRequest,
      sender,
      sendResponse: (res: ActionResponse) => void,
    ) => {
      if (!message || typeof message !== 'object' || !('type' in message)) {
        return false;
      }

      (async () => {
        try {
          switch (message.type) {
            case 'BG_GET_TAB_STATE': {
              const state = await inspectTabState(message.tabId);
              sendResponse({ ok: true, data: state });
              return;
            }
            case 'BG_START_COLLECTION': {
              const res = await startNewCollection({
                tabId: message.tabId,
                captureMode: message.captureMode,
                targetPages: message.targetPages,
              });
              sendResponse(res);
              return;
            }
            case 'BG_CAPTURE_PAGE_NOW': {
              const res = await captureCurrentTabIntoSession({
                tabId: message.tabId,
                snapshotId: message.snapshotId,
              });
              sendResponse(res);
              return;
            }
            case 'BG_PAUSE_SESSION': {
              const res = await pauseCollectionSession(message.snapshotId);
              sendResponse(res);
              return;
            }
            case 'BG_RESUME_SESSION': {
              const res = await resumeCollectionSession(
                message.snapshotId,
                message.tabId,
              );
              sendResponse(res);
              return;
            }
            case 'BG_FINISH_SESSION': {
              const res = await finishCollectionSession(message.snapshotId);
              sendResponse(res);
              return;
            }
            case 'BG_SYNC_SCHEDULES': {
              await syncAllScheduleAlarms();
              sendResponse({ ok: true });
              return;
            }
            case 'BG_SAVE_SCHEDULE': {
              const saved = await upsertAndSyncSchedule(message.schedule);
              sendResponse({ ok: true, data: saved });
              return;
            }
            case 'BG_DELETE_SCHEDULE': {
              await removeAndSyncSchedule(message.scheduleId);
              sendResponse({ ok: true });
              return;
            }
            case 'BG_RUN_SCHEDULE_NOW': {
              const runRes = await executeScheduledJob(
                message.scheduleId,
                'manual_test',
              );
              sendResponse({
                ok: runRes.ok,
                data: runRes,
                error: runRes.error,
              });
              return;
            }
            case 'BG_START_BATCH_TEST': {
              const batchRes = await startBatchConsecutiveTest({
                targetUrl: message.targetUrl,
                totalSessions: message.totalSessions,
                pagesPerSession: message.pagesPerSession,
                cooldownSeconds: message.cooldownSeconds,
              });
              sendResponse({
                ok: batchRes.ok,
                data: batchRes.state,
                error: batchRes.error,
              });
              return;
            }
            case 'BG_STOP_BATCH_TEST': {
              const stopped = await stopBatchConsecutiveTest();
              sendResponse({ ok: true, data: stopped });
              return;
            }
            case 'BG_GET_BATCH_STATE': {
              const st = await getBatchTestState();
              sendResponse({ ok: true, data: st });
              return;
            }
            case 'BG_CONTENT_PAGE_READY': {
              if (typeof sender.tab?.id === 'number') {
                await handleContentPageReady({
                  tabId: sender.tab.id,
                  url: message.url,
                  validation: message.validation,
                });
              }
              sendResponse({ ok: true });
              return;
            }
            case 'MR_GET_STATE':
            case 'MR_SAVE':
            case 'MR_SET_AUTOMATIC':
            case 'MR_TEST_CONNECTION':
            case 'MR_SYNC_NOW':
            case 'MR_RETRY':
            case 'MR_SEND_TEST_SNAPSHOT': {
              sendResponse({ ok: true, data: await handleSyncCommand(syncClient, message) });
              return;
            }
            default: {
              sendResponse({ ok: false, error: 'Unknown message type' });
            }
          }
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();

      return true;
    },
  );
});
