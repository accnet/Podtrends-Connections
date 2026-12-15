import { getBrowserAdapter } from '../adapters/browser-adapter';
import { ScanEngine } from '../engine/scan-engine';
import { createCommandDispatcher } from '../messaging/dispatcher';
import type { RuntimeCommand, RuntimeResponse } from '../messaging/protocol';
import { CollectorSyncClient } from '../sync/sync-client';

let fallbackDispatcher: ((msg: unknown) => Promise<RuntimeResponse | undefined>) | null = null;

function getFallbackDispatcher() {
  if (!fallbackDispatcher) {
    const adapter = getBrowserAdapter();
    const engine = new ScanEngine(adapter);
    const syncClient = new CollectorSyncClient({ isSessionBusy: (id) => engine.isWorkingOn(id) });
    fallbackDispatcher = createCommandDispatcher(engine, syncClient);
  }
  return fallbackDispatcher;
}

/**
 * Sends a typed command to the extension background service worker / event page.
 * When previewed outside a WebExtension runtime (e.g. standalone browser UI test harness),
 * falls back seamlessly to an in-page dispatcher backed by real IndexedDB.
 */
export async function sendCollectorCommand<T>(cmd: RuntimeCommand): Promise<T> {
  const adapter = getBrowserAdapter();

  if (adapter.kind !== 'mock') {
    try {
      const res = await adapter.sendRuntimeMessage<RuntimeCommand, RuntimeResponse<T>>(cmd);
      if (res && typeof res === 'object' && 'ok' in res) {
        if (!res.ok) throw new Error(res.error);
        return res.data;
      }
    } catch (err: unknown) {
      // If background worker is waking up or unavailable in standalone preview, use direct IndexedDB dispatcher
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('Receiving end does not exist') && !msg.includes('not available')) {
        throw err;
      }
    }
  }

  const dispatch = getFallbackDispatcher();
  const fallbackRes = (await dispatch(cmd)) as RuntimeResponse<T> | undefined;
  if (!fallbackRes) {
    throw new Error(`Unhandled command: ${cmd.type}`);
  }
  if (!fallbackRes.ok) {
    throw new Error(fallbackRes.error);
  }
  return fallbackRes.data;
}

export function applyThemePreference(theme: 'system' | 'light' | 'dark'): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const prefersDark =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const isDark = theme === 'dark' || (theme === 'system' && prefersDark);
  root.classList.toggle('dark', isDark);
}
