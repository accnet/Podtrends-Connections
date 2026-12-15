/** Which browser tab the page works on. */
import type { CollectionSession } from '../types/models';
import { DEFAULT_TRENDING_URL } from './presets';

export type Surface = 'popup' | 'sidepanel' | 'dashboard';

export function isRedbubble(url: string | undefined): boolean {
  try {
    return /(^|\.)redbubble\.com$/.test(new URL(url ?? '').hostname);
  } catch {
    return false;
  }
}

/**
 * The popup and the side panel stand beside the tab they work on, so the background finds it. The dashboard is a tab
 * itself: it names the Redbubble tab, the visible one first, then the one used last.
 */
export async function pickTabId(surface: Surface): Promise<number | undefined> {
  if (surface !== 'dashboard') return undefined;
  const tabs = await chrome.tabs.query({ url: ['*://*.redbubble.com/*'] });
  const used = (tab: chrome.tabs.Tab) => (tab as { lastAccessed?: number }).lastAccessed ?? 0;
  return [...tabs].sort((a, b) => Number(b.active) - Number(a.active) || used(b) - used(a))[0]?.id;
}

async function openTab(tabId: number | null): Promise<chrome.tabs.Tab | null> {
  if (tabId === null) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    return isRedbubble(tab.url) ? tab : null;
  } catch {
    return null;
  }
}

/** The tab a snapshot goes on in: the Redbubble tab in view, else the tab it used before. Never another site's tab. */
export async function resumeTabId(session: CollectionSession, viewed: { tabId: number | null; url: string } | null): Promise<number | null> {
  if (viewed?.tabId != null && isRedbubble(viewed.url)) return viewed.tabId;
  return (await openTab(session.tab_id))?.id ?? null;
}

/** Brings the page of a snapshot to the front, or opens it again. */
export async function showSessionPage(session: CollectionSession): Promise<void> {
  const tab = await openTab(session.tab_id);
  if (tab?.id !== undefined) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId !== undefined) await chrome.windows?.update(tab.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url: session.last_url || DEFAULT_TRENDING_URL });
}

/** The same listing sorted by Trending, else the T-shirts list. */
export function trendingUrlFor(current: string | undefined): string {
  if (!isRedbubble(current)) return DEFAULT_TRENDING_URL;
  const url = new URL(current!);
  if (!url.pathname.startsWith('/shop/') || url.pathname.startsWith('/shop/trends') || url.pathname.startsWith('/shop/ap/')) return DEFAULT_TRENDING_URL;
  url.searchParams.set('sortOrder', 'trending');
  url.searchParams.delete('page');
  return url.href;
}

export async function openDashboard(section?: string): Promise<void> {
  const base = chrome.runtime.getURL('dashboard.html');
  const url = section ? `${base}?tab=${section}` : base;
  const open = (await chrome.tabs.query({})).find((tab) => tab.url?.startsWith(base));
  if (open?.id !== undefined) {
    await chrome.tabs.update(open.id, section ? { active: true, url } : { active: true });
    if (open.windowId !== undefined) await chrome.windows?.update(open.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

export function supportsSidePanel(): boolean {
  return Boolean((chrome as unknown as { sidePanel?: { open?: unknown } }).sidePanel?.open);
}

export async function openSidePanel(): Promise<void> {
  const current = await chrome.windows.getCurrent();
  if (current.id === undefined) throw new Error('Unable to open the side panel.');
  await chrome.sidePanel.open({ windowId: current.id });
  window.close();
}
