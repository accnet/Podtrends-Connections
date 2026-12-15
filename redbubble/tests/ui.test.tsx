/** The pages: which message each button sends, and what must not get lost or be touched. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundRequest } from '../src/core/messaging';
import { Popup } from '../src/ui/Popup';
import { Shell } from '../src/ui/Shell';
import { pickTabId, resumeTabId, trendingUrlFor } from '../src/ui/tabs';
import { DEFAULT_SETTINGS, type CollectionSession } from '../src/types/models';
import { listSchedules, saveSettings } from '../src/storage/repositories';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const LISTING = 'https://www.redbubble.com/shop/t-shirts?iaCode=u-tees&sortOrder=trending';
const EXTENSION = 'chrome-extension://abc/';

let sent: BackgroundRequest[];
let order: string[];
let tabs: Array<Partial<chrome.tabs.Tab> & { lastAccessed?: number }>;
let session: CollectionSession | null;
let sync: Record<string, unknown>;
let granted: boolean;
let listeners: Set<(message: unknown) => void>;
let root: Root;
let place: HTMLElement;

const snapshot = (patch: Partial<CollectionSession> = {}): CollectionSession => ({
  snapshot_id: 'rb_1', source: 'redbubble', country: 'US', category: 't-shirts', query: '', sort_type: 'trending',
  capture_mode: 'multi_assisted', status: 'running', block_reason: null, started_at: '2026-12-15T01:00:00Z',
  updated_at: '2026-12-15T01:00:00Z', finished_at: null, start_page: 1, target_pages: 3, current_page: 1, last_url: LISTING,
  tab_id: 7, total_records: 30, unique_works: 30, duplicate_count: 0, extractor_version: '1.2.0',
  pages: { 1: { page: 1, status: 'completed', record_count: 30, captured_at: null }, 2: { page: 2, status: 'pending', record_count: 0, captured_at: null } },
  ...patch,
}) as unknown as CollectionSession;

function answer(message: BackgroundRequest): unknown {
  if (message.type === 'BG_GET_TAB_STATE') {
    // Like the background: the named tab, else the one in view.
    const tab = tabs.find(({ id }) => id === message.tabId) ?? tabs.find(({ active }) => active);
    const listing = tab?.url === LISTING;
    return {
      tabId: tab?.id ?? null, url: tab?.url ?? '', activeSession: session, error: listing ? undefined : 'Open a listing.',
      validation: listing ? { valid: true, blocked: false, isTrending: true, isCollectibleListing: true, message: 'Ready', context: { country: 'US', currency: 'USD', category: 't-shirts', sort_type: 'trending', page: 2 } } : null,
    };
  }
  if (message.type === 'MR_GET_STATE') return sync;
  if (message.type === 'MR_TEST_CONNECTION') return { ok: true, data_class: 'synthetic', manual_allowed: true, automatic_allowed: false, checked_at: '2026-12-15T01:00:00Z', problem: null };
  return null;
}

beforeEach(async () => {
  sent = []; order = []; session = null; granted = true; listeners = new Set();
  sync = { base_url: '', token_hint: null, automatic: false, connection: null, job: null, waiting: 0, blocked: 0, snapshots: [] };
  tabs = [{ id: 1, active: true, url: `${EXTENSION}dashboard.html` }, { id: 7, active: false, url: LISTING, windowId: 2 }];
  vi.stubGlobal('chrome', {
    runtime: {
      getManifest: () => ({ version: '1.3.0' }), getURL: (path: string) => EXTENSION + path,
      sendMessage: (message: BackgroundRequest, done?: (value: unknown) => void) => {
        if (!message.type.includes('GET_')) { sent.push(message); order.push(message.type); }
        const value = { ok: true, data: answer(message) };
        done?.(value);
        return Promise.resolve(value);
      },
      onMessage: { addListener: (fn: never) => listeners.add(fn), removeListener: (fn: never) => listeners.delete(fn) },
    },
    tabs: {
      query: async ({ url }: { url?: string[] }) => tabs.filter((tab) => !url || tab.url?.includes('redbubble.com')),
      get: async (id: number) => { const tab = tabs.find((item) => item.id === id); if (!tab) throw new Error('No tab'); return tab; },
      update: vi.fn(async () => undefined), create: vi.fn(async () => undefined),
    },
    permissions: { request: vi.fn(() => { order.push('permission'); return Promise.resolve(granted); }) },
  });
  window.history.replaceState(null, '', '/');
  await saveSettings(DEFAULT_SETTINGS);
  place = document.body.appendChild(document.createElement('div'));
  root = createRoot(place);
});
afterEach(() => { act(() => root.unmount()); place.remove(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 40)); });
const show = async (page: 'popup' | 'dashboard' | 'sidepanel') => { act(() => root.render(page === 'popup' ? <Popup /> : <Shell surface={page} />)); await settle(); };
const button = (name: string | RegExp): HTMLButtonElement => {
  const found = [...place.querySelectorAll('button')].find((item) => {
    const text = (item.textContent?.trim() || item.title);
    return typeof name === 'string' ? text === name : name.test(text);
  });
  if (!found) throw new Error(`No button ${name}`);
  return found;
};
const press = async (name: string | RegExp) => { await act(async () => { button(name).click(); }); await settle(); };
const type = (selector: string, value: string) => act(() => {
  const field = place.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

describe('collecting', () => {
  it('starts on the Redbubble tab, never on the dashboard tab', async () => {
    await show('dashboard');
    await press(/^Start 20-page snapshot$/);
    expect(sent).toEqual([{ type: 'BG_START_COLLECTION', tabId: 7, captureMode: 'multi_assisted', targetPages: 20 }]);
  });

  it('cannot start without a Redbubble tab', async () => {
    tabs = [tabs[0]!];
    await show('dashboard');
    expect(button(/^Start/).disabled).toBe(true);
  });

  it.each([
    ['popup', 'running', 'Pause', { type: 'BG_PAUSE_SESSION', snapshotId: 'rb_1' }],
    ['popup', 'running', 'Finish', { type: 'BG_FINISH_SESSION', snapshotId: 'rb_1' }],
    ['popup', 'paused', 'Resume', { type: 'BG_RESUME_SESSION', snapshotId: 'rb_1', tabId: 7 }],
    ['dashboard', 'paused_blocked', 'Resume', { type: 'BG_RESUME_SESSION', snapshotId: 'rb_1', tabId: 7 }],
    ['sidepanel', 'running', 'Finish', { type: 'BG_FINISH_SESSION', snapshotId: 'rb_1' }],
    ['dashboard', 'running', 'Capture page 2', { type: 'BG_CAPTURE_PAGE_NOW', snapshotId: 'rb_1', tabId: 7 }],
  ] as const)('%s, %s: %s', async (page, status, name, message) => {
    session = snapshot({ status });
    if (page !== 'dashboard') tabs[0]!.active = false, tabs[1]!.active = true;
    await show(page);
    await press(name);
    expect(sent).toEqual([message]);
  });

  it('does not resume on a tab of another site', async () => {
    session = snapshot({ status: 'paused_blocked', block_reason: 'cloudflare_challenge' });
    tabs = [tabs[0]!, { id: 7, active: false, url: 'https://example.com/' }];
    await show('dashboard');
    await press('Resume');
    expect(sent).toEqual([]);
    expect(place.textContent).toContain('Open the Redbubble page first');
    await press('Show page');
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: LISTING });
  });

  it('offers no controls for a finished snapshot', async () => {
    session = snapshot({ status: 'completed' });
    await show('popup');
    expect(() => button('Pause')).toThrow();
    expect(() => button('Resume')).toThrow();
  });
});

describe('connection', () => {
  it('saves and asks for the permission inside the click, then tests', async () => {
    window.history.replaceState(null, '', '/?tab=sync');
    await show('dashboard');
    type('[name=base_url]', 'http://localhost:8100/');
    type('[name=token]', ' ptc_test ');
    act(() => button('Test connection').click());
    // Nothing was waited for: both are already under way.
    expect(order).toEqual(['MR_SAVE', 'permission']);
    await settle();
    expect(sent).toEqual([{ type: 'MR_SAVE', baseUrl: 'http://localhost:8100', token: 'ptc_test' }, { type: 'MR_TEST_CONNECTION' }]);
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ['http://localhost/*'] });
  });

  it('does not test when the permission is refused', async () => {
    granted = false;
    window.history.replaceState(null, '', '/?tab=sync');
    await show('dashboard');
    type('[name=base_url]', 'http://localhost:8100');
    await press('Test connection');
    expect(order).toEqual(['MR_SAVE', 'permission']);
    expect(place.textContent).toContain('needs your permission');
  });

  it('keeps what is typed when the background reports news', async () => {
    window.history.replaceState(null, '', '/?tab=sync');
    await show('dashboard');
    type('[name=base_url]', 'https://half-ty');
    act(() => listeners.forEach((listener) => listener({ type: 'EVENT_SESSION_UPDATED' })));
    await settle();
    expect(place.querySelector<HTMLInputElement>('[name=base_url]')!.value).toBe('https://half-ty');
  });

  it('sends, retries and switches automatic sync', async () => {
    const problem = { code: 'x', message: 'Refused' };
    sync = { ...sync, base_url: 'https://m.example', token_hint: 'abcd', blocked: 1, connection: answer({ type: 'MR_TEST_CONNECTION' }),
      snapshots: [{ session: snapshot({ status: 'completed' }), state: { status: 'blocked', problem, batches: 0, batches_confirmed: 0 } }] };
    window.history.replaceState(null, '', '/?tab=sync');
    await show('dashboard');
    expect(place.querySelector<HTMLInputElement>('[name=token]')!.placeholder).toBe('Saved, ends with abcd');
    await press('Sync Now'); await press('Retry failed (1)'); await press('Try again'); await press('Send test snapshot');
    await act(async () => { place.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(); });
    expect(sent).toEqual([
      { type: 'MR_SYNC_NOW', snapshotIds: null }, { type: 'MR_RETRY', snapshotIds: null }, { type: 'MR_RETRY', snapshotIds: ['rb_1'] },
      { type: 'MR_SEND_TEST_SNAPSHOT' }, { type: 'MR_SET_AUTOMATIC', automatic: true },
    ]);
  });
});

describe('schedules', () => {
  it('needs the confirmation, then sends the whole schedule', async () => {
    window.history.replaceState(null, '', '/?tab=schedule');
    await show('dashboard');
    await press('Add schedule');
    await press('Add schedule');
    expect(sent).toEqual([]);
    act(() => place.querySelector<HTMLInputElement>('[name=source_permission_confirmed]')!.click());
    await press('Add schedule');
    expect(sent).toMatchObject([{ type: 'BG_SAVE_SCHEDULE', schedule: {
      enabled: true, source: 'redbubble', sort_type: 'trending', target_pages: 20, interval_type: 'interval_minutes', interval_minutes: 360,
      daily_time_utc: '02:00', auto_export_format: 'zip', retention_max_snapshots: 50, source_permission_confirmed: true, last_status: null, next_run_at: null,
    } }]);
    expect(await listSchedules()).toEqual([]); // the background writes it, not the page
  });

  it('starts the stability check', async () => {
    window.history.replaceState(null, '', '/?tab=schedule');
    await show('dashboard');
    await press('Run 5 snapshots');
    expect(sent).toMatchObject([{ type: 'BG_START_BATCH_TEST', totalSessions: 5, pagesPerSession: 5, cooldownSeconds: 15 }]);
  });
});

describe('tabs', () => {
  it('prefers the Redbubble tab in view, then the one used last', async () => {
    tabs = [{ id: 2, active: false, url: LISTING, lastAccessed: 5 }, { id: 3, active: false, url: LISTING, lastAccessed: 9 }];
    expect(await pickTabId('dashboard')).toBe(3);
    tabs[0]!.active = true;
    expect(await pickTabId('dashboard')).toBe(2);
    expect(await pickTabId('popup')).toBeUndefined();
  });

  it('goes back to the tab of the snapshot only while it shows Redbubble', async () => {
    expect(await resumeTabId(snapshot(), null)).toBe(7);
    tabs = [{ id: 7, url: 'https://notredbubble.com/' }];
    expect(await resumeTabId(snapshot(), null)).toBeNull();
  });

  it('keeps the listing and drops the page number', () => {
    expect(trendingUrlFor('https://www.redbubble.com/shop/stickers?sortOrder=recent&page=4')).toBe('https://www.redbubble.com/shop/stickers?sortOrder=trending');
    expect(trendingUrlFor('https://example.com/shop/x')).toContain('www.redbubble.com/shop');
  });
});
