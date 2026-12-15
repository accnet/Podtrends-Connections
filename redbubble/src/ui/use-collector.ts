/** Reads what the pages show and runs what a person asks for. Collecting itself stays in the background. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBackgroundRequest, type BackgroundRequest, type TabInspectionState } from '../core/messaging';
import type { BatchTestState } from '../core/scheduler';
import {
  getSession, getSessionLogs, getSettings, getStorageDiagnostics, listSchedules, listSessions, type StorageDiagnostics,
} from '../storage/repositories';
import type { SyncView } from '../sync/commands';
import type { ActivityLogEntry, CaptureMode, CollectionSession, CollectorSettings, ScheduleJobConfig } from '../types/models';
import type { NoticeState } from './components';
import { isRedbubble, pickTabId, type Surface } from './tabs';

export interface CollectorData {
  tab: TabInspectionState | null;
  session: CollectionSession | null;
  settings: CollectorSettings;
  schedules: ScheduleJobConfig[];
  batch: BatchTestState | null;
  snapshots: CollectionSession[];
  diagnostics: StorageDiagnostics;
  sync: SyncView | null;
  logs: ActivityLogEntry[];
}

/** The answer of the background, or its error as an exception. */
export async function ask<T>(message: BackgroundRequest): Promise<T> {
  const answer = await sendBackgroundRequest<T>(message);
  if (!answer.ok) throw new Error(answer.error || 'The extension did not answer.');
  return answer.data as T;
}

const optional = async <T,>(message: BackgroundRequest): Promise<T | null> => {
  const answer = await sendBackgroundRequest<T>(message);
  return answer.ok ? (answer.data ?? null) : null;
};

async function readTab(surface: Surface): Promise<TabInspectionState | null> {
  const tab = await optional<TabInspectionState>({ type: 'BG_GET_TAB_STATE', tabId: await pickTabId(surface) });
  // Without a Redbubble tab the background looks at the visible one, which is the dashboard: never act on that.
  if (tab && surface === 'dashboard' && !isRedbubble(tab.url)) return { ...tab, tabId: null, url: '', error: undefined };
  return tab;
}

async function readAll(surface: Surface, logsOfSessionOnly: boolean): Promise<CollectorData> {
  const [tab, settings, schedules, batch, snapshots, diagnostics, sync] = await Promise.all([
    readTab(surface), getSettings(), listSchedules(), optional<BatchTestState>({ type: 'BG_GET_BATCH_STATE' }),
    listSessions(), getStorageDiagnostics(), optional<SyncView>({ type: 'MR_GET_STATE' }),
  ]);
  const active = tab ? tab.activeSession : (snapshots[0] ?? null);
  const session = active ? ((await getSession(active.snapshot_id)) ?? active) : null;
  const logs = await getSessionLogs(logsOfSessionOnly ? (session?.snapshot_id ?? null) : null, 200);
  return { tab, session, settings, schedules, batch, snapshots, diagnostics, sync, logs };
}

export type Act = (work: () => Promise<string | void>) => Promise<void>;

export interface Collector {
  data: CollectorData | null;
  notice: NoticeState | null;
  setNotice: (notice: NoticeState | null) => void;
  reload: () => Promise<void>;
  /** The choice of the next snapshot; null until the settings are read. */
  form: { mode: CaptureMode; pages: number } | null;
  setForm: (form: { mode: CaptureMode; pages: number }) => void;
  logsOfSessionOnly: boolean;
  setLogsOfSessionOnly: (only: boolean) => void;
}

export function useCollector(surface: Surface): Collector {
  const [data, setData] = useState<CollectorData | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [form, setForm] = useState<Collector['form']>(null);
  const [logsOfSessionOnly, setLogsOfSessionOnly] = useState(false);
  const started = useRef(0);
  const shown = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++started.current;
    try {
      const next = await readAll(surface, logsOfSessionOnly);
      // Updates can come faster than the reading ends: an older answer never replaces a newer one.
      if (mine < shown.current) return;
      shown.current = mine;
      setData(next);
      setForm((chosen) => chosen ?? { mode: next.settings.default_capture_mode, pages: next.settings.default_page_limit });
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [surface, logsOfSessionOnly]);

  useEffect(() => {
    void reload();
    const onMessage = (message: { type?: string }) => {
      if (message?.type === 'EVENT_SESSION_UPDATED') void reload();
    };
    const onVisible = () => document.visibilityState === 'visible' && void reload();
    chrome.runtime.onMessage.addListener(onMessage);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      chrome.runtime.onMessage.removeListener(onMessage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reload]);

  // A problem stays until it is read; good news goes by itself.
  useEffect(() => {
    if (!notice || notice.type === 'error') return undefined;
    const timer = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  return { data, notice, setNotice, reload, form, setForm, logsOfSessionOnly, setLogsOfSessionOnly };
}

/**
 * Runs one request at a time and reports how it ended. Each group of buttons has its own, so a long upload does not
 * lock Pause. The work starts inside the click: the browser shows a permission question only there.
 */
export function useAction({ setNotice, reload }: Pick<Collector, 'setNotice' | 'reload'>): [boolean, Act] {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const act: Act = async (work) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const text = await work();
      if (text) setNotice({ type: 'success', text });
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      running.current = false;
      setBusy(false);
      await reload();
    }
  };
  return [busy, act];
}
