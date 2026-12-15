import { beforeEach, describe, expect, it } from 'vitest';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
import { CORE_POD_SETTINGS, CORE_POD_TARGETS } from '../../src/categories/core-pod-preset';
import { isInSeason } from '../../src/categories/season';
import { nextBudgetShare } from '../../src/engine/budget-share';
import { ScanEngine } from '../../src/engine/scan-engine';
import { buildRoundRunAndTasks } from '../../src/engine/scheduler';
import { resetDatabaseForTesting } from '../../src/storage/db';
import {
  applyCorePodPreset,
  deleteScanTarget,
  ensureSeedScanTargets,
  getAllScanTargets,
  getJobsForRun,
  getRecentScanRuns,
  getScanTasks,
  getSettings,
  saveRuntimeState,
  saveSettings,
  upsertScanTarget,
} from '../../src/storage/repositories';
import type { CollectorSettings, ScanTarget } from '../../src/types/schemas';
import { getTodayReportDate } from '../../src/utils/time';
import { buildMockEtsyPageHtml } from '../fixtures/etsy-fixtures';

const DAY = 24 * 3600_000;

/** Only these targets on, in this order, with these page limits. */
async function only(pages: Record<string, number>, extra: Partial<ScanTarget> = {}): Promise<void> {
  const ids = Object.keys(pages);
  for (const t of await ensureSeedScanTargets()) {
    const max = pages[t.id];
    await upsertScanTarget({
      ...t,
      ...(max ? extra : {}),
      enabled: max !== undefined,
      sort_order: max ? ids.indexOf(t.id) + 1 : 100,
      max_pages: max ?? t.max_pages,
      configured_max_pages: max ?? t.configured_max_pages,
    });
  }
}

/** `newAds(id, page)`: ads never seen before on that page; every page also repeats the same two ads. */
function engineWith(newAds: (id: string, page: number) => number, lastPage: (id: string) => number = () => 999) {
  const engine = new ScanEngine(new MockBrowserAdapter());
  const ids: string[] = [];
  engine.setSimulationPageProvider((_url, task) => {
    if (!ids.includes(task.category_id)) ids.push(task.category_id);
    const base = 9_900_000_000_000 + (ids.indexOf(task.category_id) + 1) * 1_000_000;
    const listing = (n: number) => ({
      listingId: String(n),
      title: `Ad ${n}`,
      variant: 'ad_search_aria_hidden_with_sr' as const,
    });
    return buildMockEtsyPageHtml({
      cards: [
        listing(base + 1),
        listing(base + 2),
        ...Array.from({ length: newAds(task.category_id, task.page_number) }, (_, i) =>
          listing(base + task.page_number * 100 + i)
        ),
        { listingId: String(base + 900_000 + task.page_number), title: 'Organic', variant: 'organic' as const },
      ],
      currentPage: task.page_number,
      hasNextPage: task.page_number < lastPage(task.category_id),
      layoutVariant: 'search',
    });
  });
  return async () => {
    const started = await engine.startScan({ trigger: 'manual' });
    expect(started.message).toContain('Started');
    await engine.processQueueLoop();
    const run = (await getRecentScanRuns(1))[0]!;
    const pages: Record<string, number[]> = {};
    for (const t of (await getScanTasks({ limit: 5000 })).filter((t) => t.run_id === run.run_id)) {
      if (t.status === 'completed') (pages[t.category_id] ??= []).push(t.page_number);
    }
    for (const list of Object.values(pages)) list.sort((a, b) => a - b);
    return { run, pages, jobs: await getJobsForRun(run.run_id) };
  };
}

const target = async (id: string) => (await getAllScanTargets()).find((t) => t.id === id)!;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

beforeEach(async () => {
  await resetDatabaseForTesting();
});

describe('Core POD preset', () => {
  it('turns on the six core groups in order, keeps every other target but off, and sets the smaller day', async () => {
    const seeds = await ensureSeedScanTargets();
    await upsertScanTarget({ ...seeds.find((t) => t.id === 'clothing-tshirts')!, unique_ads_collected: 40, next_page: 31, last_status: 'budget_reached' });
    await upsertScanTarget({ ...seeds.find((t) => t.id === 'home-mugs')!, unique_ads_collected: 70, next_page: 12 });
    await upsertScanTarget({ ...seeds[0]!, id: 'custom-dog', name: 'Dog', is_custom: true, enabled: true });
    await deleteScanTarget('home-blankets');
    await saveSettings({ market: 'CA', min_delay_between_pages_ms: 5000 });

    await applyCorePodPreset();

    const all = await getAllScanTargets();
    expect(all).toHaveLength(20);
    expect(all.filter((t) => t.enabled).map((t) => [t.id, t.configured_max_pages, t.max_pages, t.sort_order])).toEqual(
      CORE_POD_TARGETS.map((t, i) => [t.id, t.pages, t.pages, i + 1])
    );
    expect(new Set(all.map((t) => t.sort_order)).size).toBe(20);
    expect((await target('home-mugs')).category_url).toBe('https://www.etsy.com/search?q=custom+mug&explicit=1');
    expect((await target('home-mugs')).source_type).toBe('search');
    expect((await target('home-ornaments')).season_end).toBe('12-15');
    // Same search: the counters stay. Another search: its old yield says nothing about the new one.
    expect([(await target('clothing-tshirts')).unique_ads_collected, (await target('clothing-tshirts')).next_page]).toEqual([40, 1]);
    expect((await target('home-mugs')).unique_ads_collected).toBe(0);

    const settings = await getSettings();
    expect(settings).toMatchObject({ ...CORE_POD_SETTINGS, market: 'CA', min_delay_between_pages_ms: 5000 });
    expect([settings.schedule_mode, settings.backend_enabled, settings.auto_sync_enabled]).toEqual(['manual', false, false]);
  });

  it('fits in its own day and gives the same result when applied twice', async () => {
    expect(CORE_POD_TARGETS.reduce((sum, t) => sum + t.pages, 0)).toBeLessThanOrEqual(CORE_POD_SETTINGS.daily_page_budget);
    const first = await applyCorePodPreset();
    const second = await applyCorePodPreset();
    expect(second.targets).toEqual(first.targets);
    expect(second.settings).toEqual(first.settings);
  });

  it('is refused while a scan is open, and then changes nothing', async () => {
    const before = await ensureSeedScanTargets();
    await saveRuntimeState({ status: 'paused', active_run_id: 'ses_x' });
    await expect(applyCorePodPreset()).rejects.toThrow(/running or paused/);
    expect(await getAllScanTargets()).toEqual(before);
    expect((await getSettings()).daily_page_budget).toBe(650);
  });
});

describe('Season', () => {
  const window = (season_start: string | null, season_end: string | null) => ({ season_start, season_end });

  it.each([
    [window('08-01', '12-15'), '2026-07-31', false],
    [window('08-01', '12-15'), '2026-08-01', true],
    [window('08-01', '12-15'), '2026-12-15', true],
    [window('08-01', '12-15'), '2026-12-16', false],
    [window('11-15', '01-10'), '2026-12-31', true],
    [window('11-15', '01-10'), '2027-01-10', true],
    [window('11-15', '01-10'), '2027-01-11', false],
    [window(null, null), '2026-03-01', true],
  ])('%j on %s: %s', (season, day, expected) => {
    expect(isInSeason(season, day)).toBe(expected);
  });

  it('leaves a target out of the round off season, unless it was started by hand', async () => {
    const { targets, settings } = await applyCorePodPreset();
    const plan = (reportDate: string, targetIds?: string[]) =>
      buildRoundRunAndTasks({
        targets, settings, reportDate, targetIds, roundNumber: 1, trigger: 'manual', remainingPageBudget: 250,
      }).jobs.map((j) => j.category_id);
    expect(plan('2026-12-15')).toContain('home-ornaments');
    expect(plan('2026-12-16')).toEqual(CORE_POD_TARGETS.map((t) => t.id).filter((id) => id !== 'home-ornaments'));
    expect(plan('2026-12-16', ['home-ornaments'])).toEqual(['home-ornaments']);
  });
});

describe('Shared page budget', () => {
  it.each([
    [100, [60, 30], 60],
    [60, [60, 30, 30], 30],
    [30, [30, 30], 15],
    [2, [60, 1, 1], 1],
    [5, [60], 5],
    [0, [60], 0],
  ])('%i pages for %j: %i', (remaining, wanted, expected) => {
    expect(nextBudgetShare(remaining, wanted)).toBe(expected);
  });

  const base: Partial<CollectorSettings> = { daily_unique_ads_target: 50_000, daily_page_budget: 12 };
  const three = { 'clothing-tshirts': 12, 'home-mugs': 6, 'home-blankets': 6 };

  it('without it the first target uses the whole day', async () => {
    await only(three);
    await saveSettings(base);
    expect((await engineWith(() => 5)()).pages).toEqual({ 'clothing-tshirts': range(1, 12) });
  });

  it('gives every target its part and never more than the budget', async () => {
    await only(three);
    await saveSettings({ ...base, budget_allocation: 'fair_share' });
    const { pages, run } = await engineWith(() => 5)();
    expect(pages).toEqual({ 'clothing-tshirts': range(1, 6), 'home-mugs': range(1, 3), 'home-blankets': range(1, 3) });
    expect([run.valid_pages, run.planned_pages, run.status]).toEqual([12, 12, 'completed']);
    expect((await target('clothing-tshirts')).last_stop_reason).toBe('BUDGET_SHARE_REACHED');
  });

  it('hands pages that a target did not need to the later ones', async () => {
    await only(three);
    await saveSettings({ ...base, budget_allocation: 'fair_share' });
    const { pages } = await engineWith(() => 5, (id) => (id === 'clothing-tshirts' ? 2 : 999))();
    expect(pages).toEqual({ 'clothing-tshirts': [1, 2], 'home-mugs': range(1, 5), 'home-blankets': range(1, 5) });
  });

  it('goes on where it stopped on the same day, and starts at page 1 on the next day', async () => {
    await only({ 'clothing-tshirts': 12, 'home-mugs': 12 });
    await saveSettings({ ...base, daily_page_budget: 6, budget_allocation: 'fair_share' });
    await engineWith(() => 5)();
    const settings = await saveSettings({ daily_page_budget: 12 });
    const plan = async (when: number) =>
      buildRoundRunAndTasks({
        targets: await getAllScanTargets(), settings, roundNumber: 2, trigger: 'manual', remainingPageBudget: 6,
        reportDate: new Date(when).toLocaleDateString('en-CA', { timeZone: settings.reporting_timezone }),
      }).jobs.map((j) => j.start_page);
    expect(getTodayReportDate(settings.reporting_timezone)).toBe(
      new Date().toLocaleDateString('en-CA', { timeZone: settings.reporting_timezone })
    );
    expect(await plan(Date.now())).toEqual([4, 4]);
    expect(await plan(Date.now() + DAY)).toEqual([1, 1]);
  });
});

describe('Early stop', () => {
  const on: Partial<CollectorSettings> = {
    daily_unique_ads_target: 50_000, early_stop_enabled: true, early_stop_min_pages: 4, early_stop_low_pages: 3, early_stop_min_new_ads: 2,
  };

  it('leaves a target after enough poor pages in a row and goes to the next one', async () => {
    await only({ 'clothing-tshirts': 30, 'home-mugs': 5 });
    await saveSettings(on);
    // Page 4 is good again, so the poor pages 2-3 do not count: 5, 6 and 7 do.
    const { pages, jobs, run } = await engineWith((id, page) => (id === 'home-mugs' || page === 1 || page === 4 ? 5 : 1))();
    expect(pages).toEqual({ 'clothing-tshirts': range(1, 7), 'home-mugs': range(1, 5) });
    expect(jobs.find((j) => j.category_id === 'clothing-tshirts')).toMatchObject({
      status: 'completed', stop_reason: 'LOW_YIELD_STOP', skipped_remaining_pages: 23,
    });
    expect(await target('clothing-tshirts')).toMatchObject({ last_status: 'completed', last_stop_reason: 'LOW_YIELD_STOP', next_page: 1 });
    expect([run.status, run.completed_targets]).toEqual(['completed', 2]);
  });

  it('never stops before the minimum page', async () => {
    await only({ 'clothing-tshirts': 30 });
    await saveSettings({ ...on, early_stop_min_pages: 9 });
    expect((await engineWith(() => 0)()).pages).toEqual({ 'clothing-tshirts': range(1, 9) });
  });

  it('does not cut a tracking target, and does nothing while it is off', async () => {
    await only({ 'clothing-tshirts': 12 }, { scan_mode: 'tracking' });
    await saveSettings(on);
    expect((await engineWith(() => 0)()).pages).toEqual({ 'clothing-tshirts': range(1, 12) });

    await resetDatabaseForTesting();
    await only({ 'clothing-tshirts': 12 });
    await saveSettings({ ...on, early_stop_enabled: false });
    expect((await engineWith(() => 0)()).pages).toEqual({ 'clothing-tshirts': range(1, 12) });
  });
});

it('a Core POD day: every group is scanned, within the budget, poor groups end early', async () => {
  await applyCorePodPreset();
  const day = getTodayReportDate((await getSettings()).reporting_timezone);
  const { pages, run } = await engineWith((id, page) => (id === 'home-mugs' && page > 3 ? 0 : 4))();
  const expected = CORE_POD_TARGETS.filter((t) => !t.season || isInSeason({ season_start: t.season.start, season_end: t.season.end }, day));
  expect(Object.fromEntries(Object.entries(pages).map(([id, list]) => [id, list.length]))).toEqual(
    Object.fromEntries(expected.map((t) => [t.id, t.id === 'home-mugs' ? 10 : t.pages]))
  );
  expect(run.valid_pages).toBeLessThanOrEqual(CORE_POD_SETTINGS.daily_page_budget);
  expect(run.completion_reason).toBe('COMPLETED_AS_PLANNED');
}, 30_000);
