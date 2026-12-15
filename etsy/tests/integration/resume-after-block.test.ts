import { beforeEach, describe, expect, it } from 'vitest';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
import { CORE_POD_SETTINGS, CORE_POD_TARGETS } from '../../src/categories/core-pod-preset';
import { ScanEngine } from '../../src/engine/scan-engine';
import { currencyOf, foreignPrice } from '../../src/extractor/currency';
import { resetDatabaseForTesting } from '../../src/storage/db';
import {
  ensureSeedScanTargets, getJobsForRun, getPageScans, getRecentScanRuns, getRuntimeState, getScanTasks, saveRuntimeState, saveSettings,
  upsertScanTarget,
} from '../../src/storage/repositories';
import { buildCaptchaBlockFixtureHtml, buildMockEtsyPageHtml } from '../fixtures/etsy-fixtures';

const LAST_PAGE = 4;
const GROUPS = ['clothing-tshirts', 'clothing-sweatshirts', 'clothing-hoodies'];

let visits: string[];
let blocked: Set<string>;
let symbol: string;
let ended: string[];
let adapter: MockBrowserAdapter;
let engine: ScanEngine;

function newEngine(): ScanEngine {
  const made = new ScanEngine(adapter);
  made.setOnSessionEndHook(async (runId) => void ended.push(runId));
  made.setSimulationPageProvider((_url, task) => {
    const visit = `${task.category_id.replace('clothing-', '')}:${task.page_number}`;
    visits.push(visit);
    if (blocked.has(visit)) return buildCaptchaBlockFixtureHtml();
    const id = 9_900_000_000_000 + GROUPS.indexOf(task.category_id) * 10_000 + task.page_number * 10;
    return buildMockEtsyPageHtml({
      cards: [1, 2].map((n) => ({ listingId: String(id + n), title: `Ad ${id + n}`, variant: 'ad_search_aria_hidden_with_sr' as const })),
      currentPage: task.page_number, hasNextPage: task.page_number < LAST_PAGE, layoutVariant: 'search',
    }).replaceAll('<span class="currency-symbol">$</span>', `<span class="currency-symbol">${symbol}</span>`);
  });
  return made;
}

async function scan(): Promise<void> {
  await engine.startScan({ trigger: 'manual' });
  await engine.processQueueLoop();
}

async function confirm(): Promise<{ ok: boolean; message: string }> {
  const answer = await engine.acknowledgeSafetyLock(true);
  await engine.processQueueLoop();
  return answer;
}

const all = (group: string) => Array.from({ length: LAST_PAGE }, (_, i) => `${group}:${i + 1}`);

beforeEach(async () => {
  await resetDatabaseForTesting();
  [visits, blocked, symbol, ended] = [[], new Set(), '$', []];
  adapter = new MockBrowserAdapter();
  engine = newEngine();
  for (const t of await ensureSeedScanTargets()) {
    await upsertScanTarget({ ...t, enabled: GROUPS.includes(t.id), sort_order: GROUPS.includes(t.id) ? GROUPS.indexOf(t.id) + 1 : 100 });
  }
  await saveSettings({ daily_unique_ads_target: 50_000 });
});

describe('After a CAPTCHA', () => {
  it('goes on at the blocked page in the same session and reads no finished page again', async () => {
    blocked.add('sweatshirts:3');
    await scan();
    expect(visits.at(-1)).toBe('sweatshirts:3');
    expect(await getRuntimeState()).toMatchObject({ status: 'safety_paused', safety_lock_active: true, current_page: 3 });
    expect((await engine.resumeScan(false)).ok).toBe(false);

    blocked.clear();
    visits = [];
    expect(await confirm()).toEqual({ ok: true, message: 'Scan goes on at page 3' });
    expect(visits).toEqual(['sweatshirts:3', 'sweatshirts:4', ...all('hoodies')]);

    const runs = await getRecentScanRuns(5);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'completed', completion_reason: 'COMPLETED_PAGINATION_END', valid_pages: 12, attempted_pages: 13, restricted_pages: 1,
      completed_targets: 3, raw_ads_found: 24, tasks_total: 13,
    });
    expect((await getJobsForRun(runs[0]!.run_id)).map((j) => [j.status, j.valid_pages, j.skip_reason])).toEqual(
      GROUPS.map(() => ['completed', 4, null])
    );
    const scans = await getPageScans({ sessionId: runs[0]!.run_id });
    expect([scans.length, new Set(scans.map((p) => p.page_scan_id)).size]).toEqual([13, 13]);
    expect(ended).toEqual([runs[0]!.run_id]);
    expect(await getRuntimeState()).toMatchObject({ status: 'idle', safety_lock_active: false, active_run_id: null });
  });

  it('stops again when the page is still blocked, and later when another one is', async () => {
    blocked.add('tshirts:2');
    await scan();
    await confirm();
    expect(visits).toEqual(['tshirts:1', 'tshirts:2', 'tshirts:2']);
    expect((await getRuntimeState()).safety_lock_active).toBe(true);

    blocked = new Set(['hoodies:1']);
    await confirm();
    expect(visits.at(-1)).toBe('hoodies:1');
    blocked.clear();
    visits = [];
    await confirm();
    expect(visits).toEqual(all('hoodies'));
    expect((await getRecentScanRuns(5)).map((r) => [r.status, r.valid_pages, r.restricted_pages])).toEqual([['completed', 12, 3]]);
  });

  it('goes on after the browser was restarted', async () => {
    blocked.add('tshirts:3');
    await scan();
    engine = newEngine();
    await engine.initializeAndRecover();
    expect(visits).toHaveLength(3);
    blocked.clear();
    visits = [];
    await confirm();
    expect(visits[0]).toBe('tshirts:3');
    expect(visits).toHaveLength(10);
  });

  it('Unlock to Idle ends the session and scans nothing', async () => {
    blocked.add('tshirts:2');
    await scan();
    await engine.acknowledgeSafetyLock(false);
    expect(visits).toHaveLength(2);
    expect((await getRecentScanRuns(1))[0]).toMatchObject({ status: 'stopped', completion_reason: 'STOPPED_ACCESS_RESTRICTED' });
    expect(ended).toHaveLength(1);
  });

  it('starts a new round when the halted one was stopped', async () => {
    blocked.add('tshirts:2');
    await scan();
    await engine.stopScan();
    expect((await getRuntimeState()).safety_lock_active).toBe(true);
    blocked.clear();
    expect((await confirm()).message).toMatch(/^Started Round/);
    expect((await getRecentScanRuns(5)).map((r) => r.status).sort()).toEqual(['completed', 'stopped']);
  });

  it('keeps the tab of the CAPTCHA open and shows it, or opens the page again', async () => {
    const tab = await adapter.createTab('https://www.etsy.com/search?q=x', false);
    await saveRuntimeState({ scanner_tab_id: tab.id });
    blocked.add('tshirts:2');
    await scan();
    expect((await getRuntimeState()).scanner_tab_id).toBe(tab.id);
    await engine.showBlockedPage();
    expect((await adapter.getTab(tab.id))?.active).toBe(true);

    await adapter.closeTab(tab.id);
    await engine.showBlockedPage();
    const opened = (await getRuntimeState()).scanner_tab_id!;
    const task = (await getScanTasks()).find((t) => t.status === 'safety_paused')!;
    expect(await adapter.getTab(opened)).toMatchObject({ active: true, url: task.target_url });
    await engine.acknowledgeSafetyLock(false);
    expect(await adapter.getTab(opened)).toBeNull();
  });
});

describe('Prices of another region', () => {
  it('pause the round before anything is kept, and the same page is read after Resume', async () => {
    symbol = '₫';
    await scan();
    expect(visits).toEqual(['tshirts:1']);
    const state = await getRuntimeState();
    expect(state).toMatchObject({ status: 'paused', safety_lock_active: false });
    expect(state.last_error).toContain('₫24.99');
    expect(await getPageScans()).toHaveLength(0);

    symbol = '$';
    await engine.resumeScan();
    await engine.processQueueLoop();
    expect(visits.slice(1)).toEqual([...all('tshirts'), ...all('sweatshirts'), ...all('hoodies')]);
    expect((await getRuntimeState()).last_error).toBeNull();
    expect((await getRecentScanRuns(1))[0]).toMatchObject({ status: 'completed', valid_pages: 12, attempted_pages: 12 });
  });

  it('do not matter for another market', async () => {
    symbol = '€';
    await saveSettings({ market: 'DE' });
    await scan();
    expect(visits).toHaveLength(12);
  });

  it.each([
    ['US', ['$12.00', 'US$9', 'USD 9'], null],
    ['US', ['₫1212121', '₫370102', '$5'], '₫1212121'],
    ['us', ['VND370102'], 'VND370102'],
    ['US', ['CA$12.00'], 'CA$12.00'],
    ['US', ['€12,50', '$4', '$5'], null],
    ['US', [null, undefined], null],
    ['US', [], null],
    ['DE', ['€12.00'], null],
  ])('market %s, %j: %s', (market, prices, expected) => {
    expect(foreignPrice(market, prices)).toBe(expected);
  });

  it.each([['$', 'USD'], ['₫', 'VND'], ['đ', 'VND'], ['CA$', 'CAD'], ['chf', 'CHF'], ['¤', null], ['', null]])('%s is %s', (text, code) => {
    expect(currencyOf(text)).toBe(code);
  });
});

it('Core POD gives each group the deepest range and a day that holds all of them', () => {
  expect(CORE_POD_TARGETS.map((t) => t.pages)).toEqual(Array(6).fill(250));
  expect(CORE_POD_SETTINGS.daily_page_budget).toBe(1500);
});
