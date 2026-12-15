import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { redbubbleAdapter } from '../src/adapters/redbubble/adapter';
import {
  getBatchTestState,
  initializeSchedulerListeners,
  startBatchConsecutiveTest,
} from '../src/core/scheduler';
import { handleContentPageReady } from '../src/core/session-manager';
import { resetDBForTests } from '../src/storage/db';
import {
  getSessionLogs,
  listSessions,
  saveSettings,
} from '../src/storage/repositories';
import type { ContentScriptRequest } from '../src/core/messaging';

function loadHtmlFixture(name: string): Document {
  const raw = readFileSync(
    join(process.cwd(), 'tests', 'fixtures', 'redbubble', name),
    'utf-8',
  );
  return new DOMParser().parseFromString(raw, 'text/html');
}

async function waitUntilBatchFinishes(timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await getBatchTestState();
    if (st && !st.active) return;
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe('5-Session Consecutive Endurance & Cloudflare Challenge Detection Test', () => {
  beforeEach(async () => {
    await resetDBForTests();
    await saveSettings({
      allow_auto_navigation: true,
      auto_nav_delay_ms: 50,
    });
  });

  it('completes 5 consecutive sessions (5/5) cleanly when no Cloudflare challenge occurs', async () => {
    let currentTabUrl =
      'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true&page=1';
    const trendingDoc = loadHtmlFixture('trending-shop.html');

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: null,
        sendMessage: (_msg: unknown, cb?: () => void) => cb?.(),
      },
      alarms: {
        onAlarm: { addListener: () => {} },
      },
      tabs: {
        query: async () => [{ id: 77, status: 'complete', url: currentTabUrl }],
        get: async () => ({ id: 77, status: 'complete', url: currentTabUrl }),
        update: async (_tabId: number, info: { url?: string }) => {
          if (info.url) {
            currentTabUrl = info.url;
            const parsedUrl = new URL(currentTabUrl);
            if (parsedUrl.searchParams.get('page') !== '1') {
              setTimeout(() => {
                const cloned = trendingDoc.cloneNode(true) as Document;
                const span = cloned.querySelector('[aria-current="page"]');
                if (span) {
                  span.textContent = parsedUrl.searchParams.get('page') || '2';
                }
                const val = redbubbleAdapter.validatePage(cloned, parsedUrl);
                void handleContentPageReady({
                  tabId: 77,
                  url: currentTabUrl,
                  validation: val,
                });
              }, 15);
            }
          }
          return { id: 77, status: 'complete', url: currentTabUrl };
        },
        onUpdated: {
          addListener: () => {},
          removeListener: () => {},
        },
        sendMessage: (
          _tabId: number,
          msg: ContentScriptRequest,
          cb: (res: unknown) => void,
        ) => {
          const u = new URL(currentTabUrl);
          const cloned = trendingDoc.cloneNode(true) as Document;
          const activeSpan = cloned.querySelector('[aria-current="page"]');
          if (activeSpan) {
            activeSpan.textContent = u.searchParams.get('page') || '1';
          }
          if (msg.type === 'CS_EXTRACT_PAGE') {
            cb({ ok: true, data: redbubbleAdapter.collectPage(cloned, u) });
          } else {
            cb({ ok: true, data: redbubbleAdapter.validatePage(cloned, u) });
          }
        },
      },
    };

    initializeSchedulerListeners();

    const startRes = await startBatchConsecutiveTest({
      targetUrl:
        'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true',
      totalSessions: 5,
      pagesPerSession: 2,
      cooldownSeconds: 0.05,
    });
    expect(startRes.ok).toBe(true);

    await waitUntilBatchFinishes(6000);

    const finalBatch = await getBatchTestState();
    expect(finalBatch?.active).toBe(false);
    expect(finalBatch?.haltedByChallenge).toBe(false);
    expect(finalBatch?.runs).toHaveLength(5);
    expect(finalBatch?.runs.every((r) => r.status === 'completed')).toBe(true);
    expect(finalBatch?.runs.every((r) => r.completedPages === 2)).toBe(true);

    const storedSessions = await listSessions();
    expect(storedSessions).toHaveLength(5);

    const logs = await getSessionLogs(null, 50);
    expect(
      logs.some((l) => l.message.includes('[BATCH TEST PASSED] Completed 5/5')),
    ).toBe(true);
  });

  it('immediately halts the 5-session batch when Cloudflare Managed Challenge triggers on Session 3 Page 2 without losing prior data', async () => {
    let currentTabUrl =
      'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true&page=1';
    let sessionCounter = 0;
    const trendingDoc = loadHtmlFixture('trending-shop.html');
    const cloudflareDoc = loadHtmlFixture('cloudflare-challenge.html');

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: null,
        sendMessage: (_msg: unknown, cb?: () => void) => cb?.(),
      },
      alarms: {
        onAlarm: { addListener: () => {} },
      },
      tabs: {
        query: async () => [{ id: 88, status: 'complete', url: currentTabUrl }],
        get: async () => ({ id: 88, status: 'complete', url: currentTabUrl }),
        update: async (_tabId: number, info: { url?: string }) => {
          if (info.url) {
            currentTabUrl = info.url;
            const parsedUrl = new URL(currentTabUrl);
            if (parsedUrl.searchParams.get('page') === '1') {
              sessionCounter += 1;
            } else {
              setTimeout(() => {
                const activeDoc =
                  sessionCounter >= 3 ? cloudflareDoc : trendingDoc;
                const cloned = activeDoc.cloneNode(true) as Document;
                const span = cloned.querySelector('[aria-current="page"]');
                if (span) {
                  span.textContent = parsedUrl.searchParams.get('page') || '2';
                }
                const val = redbubbleAdapter.validatePage(cloned, parsedUrl);
                void handleContentPageReady({
                  tabId: 88,
                  url: currentTabUrl,
                  validation: val,
                });
              }, 15);
            }
          }
          return { id: 88, status: 'complete', url: currentTabUrl };
        },
        onUpdated: {
          addListener: () => {},
          removeListener: () => {},
        },
        sendMessage: (
          _tabId: number,
          msg: ContentScriptRequest,
          cb: (res: unknown) => void,
        ) => {
          const u = new URL(currentTabUrl);
          const isCfBlocked =
            sessionCounter >= 3 && u.searchParams.get('page') === '2';
          const baseDoc = isCfBlocked ? cloudflareDoc : trendingDoc;
          const cloned = baseDoc.cloneNode(true) as Document;
          const span = cloned.querySelector('[aria-current="page"]');
          if (span) span.textContent = u.searchParams.get('page') || '1';

          if (msg.type === 'CS_EXTRACT_PAGE') {
            cb({ ok: true, data: redbubbleAdapter.collectPage(cloned, u) });
          } else {
            cb({ ok: true, data: redbubbleAdapter.validatePage(cloned, u) });
          }
        },
      },
    };

    initializeSchedulerListeners();

    await startBatchConsecutiveTest({
      targetUrl:
        'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true',
      totalSessions: 5,
      pagesPerSession: 2,
      cooldownSeconds: 0.05,
    });

    await waitUntilBatchFinishes(6000);

    const haltedState = await getBatchTestState();
    expect(haltedState?.active).toBe(false);
    expect(haltedState?.haltedByChallenge).toBe(true);
    expect(haltedState?.runs).toHaveLength(3);
    expect(haltedState?.runs[0]?.status).toBe('completed');
    expect(haltedState?.runs[1]?.status).toBe('completed');
    expect(haltedState?.runs[2]?.status).toBe('blocked');
    expect(haltedState?.runs[2]?.blockReason).toBe('cloudflare_challenge');
    expect(haltedState?.runs[2]?.completedPages).toBe(1);
    expect(haltedState?.runs[2]?.totalRecords).toBe(3);

    const sessions = await listSessions();
    expect(sessions).toHaveLength(3);
    const blockedSession = sessions.find(
      (s) => s.snapshot_id === haltedState?.runs[2]?.snapshotId,
    );
    expect(blockedSession?.status).toBe('paused_blocked');
  });

  it('proactively advances all 5 pages x 5 sessions (25 pages) with query-relative ?page=N links even when passive BG_CONTENT_PAGE_READY never fires', async () => {
    let currentTabUrl =
      'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true&page=1';
    const baseTrendingDoc = loadHtmlFixture('trending-shop.html');

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: null,
        sendMessage: (_msg: unknown, cb?: () => void) => cb?.(),
      },
      alarms: {
        create: () => {},
        clear: async () => true,
        onAlarm: { addListener: () => {} },
      },
      tabs: {
        query: async () => [{ id: 99, status: 'complete', url: currentTabUrl }],
        get: async () => ({ id: 99, status: 'complete', url: currentTabUrl }),
        update: async (_tabId: number, info: { url?: string }) => {
          if (info.url) {
            currentTabUrl = info.url;
          }
          // Deliberately do NOT fire passive handleContentPageReady!
          return { id: 99, status: 'complete', url: currentTabUrl };
        },
        onUpdated: {
          addListener: () => {},
          removeListener: () => {},
        },
        sendMessage: (
          _tabId: number,
          msg: ContentScriptRequest,
          cb: (res: unknown) => void,
        ) => {
          const u = new URL(currentTabUrl);
          const curPage = Number(u.searchParams.get('page') || '1');
          const cloned = baseTrendingDoc.cloneNode(true) as Document;
          const span = cloned.querySelector('[aria-current="page"]');
          if (span) span.textContent = String(curPage);

          // Simulate query-relative pagination link (?iaCode=u-tees&page=N+1) on /shop
          const nextLink = cloned.querySelector<HTMLAnchorElement>('a[rel="next"]');
          if (nextLink) {
            if (curPage < 20) {
              nextLink.setAttribute(
                'href',
                `?iaCode=u-tees&sortOrder=trending&page=${curPage + 1}`,
              );
            } else {
              nextLink.remove();
            }
          }

          if (msg.type === 'CS_EXTRACT_PAGE') {
            cb({ ok: true, data: redbubbleAdapter.collectPage(cloned, u) });
          } else {
            cb({ ok: true, data: redbubbleAdapter.validatePage(cloned, u) });
          }
        },
      },
    };

    initializeSchedulerListeners();

    const startRes = await startBatchConsecutiveTest({
      targetUrl:
        'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true',
      totalSessions: 5,
      pagesPerSession: 5,
      cooldownSeconds: 0.05,
    });
    expect(startRes.ok).toBe(true);

    await waitUntilBatchFinishes(12000);

    const finalBatch = await getBatchTestState();
    expect(finalBatch?.active).toBe(false);
    expect(finalBatch?.haltedByChallenge).toBe(false);
    expect(finalBatch?.runs).toHaveLength(5);
    expect(finalBatch?.runs.every((r) => r.status === 'completed')).toBe(true);
    expect(finalBatch?.runs.every((r) => r.completedPages === 5)).toBe(true);
  }, 15000);

  it('never fails with "Target tab failed or timed out loading" when 3rd-party tracking pixels keep tab.status === "loading" indefinitely after DOM is ready', async () => {
    let currentTabUrl =
      'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true&page=1';
    const baseTrendingDoc = loadHtmlFixture('trending-shop.html');

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: null,
        sendMessage: (_msg: unknown, cb?: () => void) => cb?.(),
      },
      alarms: {
        create: () => {},
        clear: async () => true,
        onAlarm: { addListener: () => {} },
      },
      tabs: {
        // Notice: status is stuck at 'loading' permanently!
        query: async () => [
          { id: 101, active: true, discarded: false, status: 'loading', url: currentTabUrl },
        ],
        get: async () => ({
          id: 101,
          active: true,
          discarded: false,
          status: 'loading',
          url: currentTabUrl,
        }),
        update: async (_tabId: number, info: { url?: string }) => {
          if (info.url) {
            currentTabUrl = info.url;
          }
          return { id: 101, status: 'loading', url: currentTabUrl };
        },
        onUpdated: {
          addListener: () => {},
          removeListener: () => {},
        },
        sendMessage: (
          _tabId: number,
          msg: ContentScriptRequest,
          cb: (res: unknown) => void,
        ) => {
          const u = new URL(currentTabUrl);
          const curPage = Number(u.searchParams.get('page') || '1');
          const cloned = baseTrendingDoc.cloneNode(true) as Document;
          const span = cloned.querySelector('[aria-current="page"]');
          if (span) span.textContent = String(curPage);

          const nextLink = cloned.querySelector<HTMLAnchorElement>('a[rel="next"]');
          if (nextLink) {
            nextLink.setAttribute(
              'href',
              `?iaCode=u-tees&sortOrder=trending&page=${curPage + 1}`,
            );
          }

          if (msg.type === 'CS_EXTRACT_PAGE') {
            cb({ ok: true, data: redbubbleAdapter.collectPage(cloned, u) });
          } else {
            cb({ ok: true, data: redbubbleAdapter.validatePage(cloned, u) });
          }
        },
      },
    };

    initializeSchedulerListeners();

    const startRes = await startBatchConsecutiveTest({
      targetUrl:
        'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true',
      totalSessions: 5,
      pagesPerSession: 3,
      cooldownSeconds: 0.05,
    });
    expect(startRes.ok).toBe(true);

    await waitUntilBatchFinishes(10000);

    const finalBatch = await getBatchTestState();
    expect(finalBatch?.active).toBe(false);
    expect(finalBatch?.haltReason).toBeNull();
    expect(finalBatch?.runs).toHaveLength(5);
    expect(finalBatch?.runs.every((r) => r.status === 'completed')).toBe(true);
    expect(finalBatch?.runs.every((r) => r.completedPages === 3)).toBe(true);
  }, 15000);
});
