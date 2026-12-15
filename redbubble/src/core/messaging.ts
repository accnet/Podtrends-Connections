import type {
  CaptureMode,
  CollectionSession,
  PageExtractionPayload,
  PageValidationResult,
  ScheduleJobConfig,
} from '../types/models';

export type ContentScriptRequest =
  | { type: 'CS_INSPECT_PAGE' }
  | {
      type: 'CS_EXTRACT_PAGE';
      expectedPage?: number;
      disallowFingerprint?: string;
    };

/** Sync with Merch Research (src/sync/commands.ts). */
export type SyncCommand =
  | { type: 'MR_GET_STATE' }
  | { type: 'MR_SAVE'; baseUrl: string; token: string }
  | { type: 'MR_SET_AUTOMATIC'; automatic: boolean }
  | { type: 'MR_TEST_CONNECTION' }
  | { type: 'MR_SYNC_NOW'; snapshotIds: string[] | null }
  | { type: 'MR_RETRY'; snapshotIds: string[] | null }
  | { type: 'MR_SEND_TEST_SNAPSHOT' };

export type BackgroundRequest =
  | { type: 'BG_GET_TAB_STATE'; tabId?: number }
  | {
      type: 'BG_START_COLLECTION';
      tabId: number;
      captureMode: CaptureMode;
      targetPages: number;
    }
  | {
      type: 'BG_CAPTURE_PAGE_NOW';
      tabId: number;
      snapshotId?: string;
    }
  | { type: 'BG_PAUSE_SESSION'; snapshotId: string }
  | { type: 'BG_RESUME_SESSION'; snapshotId: string; tabId?: number }
  | { type: 'BG_FINISH_SESSION'; snapshotId: string }
  | { type: 'BG_SYNC_SCHEDULES' }
  | { type: 'BG_RUN_SCHEDULE_NOW'; scheduleId: string }
  | {
      type: 'BG_SAVE_SCHEDULE';
      schedule: ScheduleJobConfig;
    }
  | { type: 'BG_DELETE_SCHEDULE'; scheduleId: string }
  | {
      type: 'BG_START_BATCH_TEST';
      targetUrl: string;
      totalSessions: number;
      pagesPerSession: number;
      cooldownSeconds: number;
    }
  | { type: 'BG_STOP_BATCH_TEST' }
  | { type: 'BG_GET_BATCH_STATE' }
  | SyncCommand
  | {
      type: 'BG_CONTENT_PAGE_READY';
      url: string;
      validation: PageValidationResult;
    };

export interface TabInspectionState {
  tabId: number | null;
  url: string;
  validation: PageValidationResult | null;
  activeSession: CollectionSession | null;
  error?: string;
}

export interface ActionResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

export type RuntimeEventMessage = {
  type: 'EVENT_SESSION_UPDATED';
  snapshotId: string | null;
};

export function sendBackgroundRequest<T = unknown>(
  message: BackgroundRequest,
): Promise<ActionResponse<T>> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response: ActionResponse<T> | undefined) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          resolve({
            ok: false,
            error: lastErr.message || 'Background communication failed',
          });
          return;
        }
        resolve(response ?? { ok: false, error: 'Empty response from background worker' });
      });
    } catch (err) {
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export function requestTabContent<T = PageValidationResult | PageExtractionPayload>(
  tabId: number,
  message: ContentScriptRequest,
): Promise<ActionResponse<T>> {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, (response: ActionResponse<T> | undefined) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          resolve({
            ok: false,
            error:
              'Cannot connect to Redbubble tab. Refresh the Redbubble page once after installing/reloading the extension.',
          });
          return;
        }
        resolve(response ?? { ok: false, error: 'No response from content script' });
      });
    } catch (err) {
      resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export function broadcastSessionUpdate(snapshotId: string | null): void {
  try {
    const msg: RuntimeEventMessage = {
      type: 'EVENT_SESSION_UPDATED',
      snapshotId,
    };
    chrome.runtime.sendMessage(msg, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // Ignore when no listeners exist
  }
}
