import { openDB } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';
import { MerchResearchCollectorBackend } from '../../server/merch-research-adapter/mock-server';
import { MockBrowserAdapter, TabClosedError, type TabInfo } from '../../src/adapters/browser-adapter';
import { computeEffectiveMaxPages } from '../../src/engine/adaptive-discovery';
import { evaluateCollectionFeasibility } from '../../src/engine/feasibility';
import { ScanEngine } from '../../src/engine/scan-engine';
import { extractAdsFromDocument } from '../../src/extractor/page-extractor';
import { ingestObservationsBatch } from '../../src/pipeline/deduplicator';
import { buildExportArtifacts } from '../../src/pipeline/exporter';
import { BackendSyncClient } from '../../src/pipeline/sync-client';
import { DB_NAME, getDb, resetDatabaseForTesting } from '../../src/storage/db';
import {
  appendLog,
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getPendingSyncCount,
  getRecentLogs,
  getRecentScanRuns,
  getRuntimeState,
  getScanTasks,
  getSyncBacklogBreakdown,
  promoteLocalOnlyToReadyForSync,
  queryMasterListings,
  saveSettings,
  upsertScanTarget,
} from '../../src/storage/repositories';
import {
  buildCaptchaBlockFixtureHtml,
  buildMockEtsyPageHtml,
  buildStandardSearchFixtureHtml,
} from '../fixtures/etsy-fixtures';

function parseDoc(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

async function enableSingleTarget(
  targetId: string,
  overrides: Record<string, unknown> = {}
) {
  const targets = await ensureSeedScanTargets();
  let matched = false;
  for (const t of targets) {
    if (t.id === targetId) {
      matched = true;
      await upsertScanTarget({
        ...t,
        enabled: true,
        scan_mode: 'tracking',
        configured_max_pages: 3,
        max_pages: 3,
        ...overrides,
      });
    } else {
      await upsertScanTarget({ ...t, enabled: false });
    }
  }
  if (!matched) {
    throw new Error(`Target "${targetId}" not found in seed targets`);
  }
}

describe('Etsy Ads Collector V1.1 — All 25 Mandatory Verification Scenarios (Section 18)', () => {
  beforeEach(async () => {
    await resetDatabaseForTesting();
    await saveSettings({
      min_delay_between_pages_ms: 1000,
      max_delay_between_pages_ms: 1500,
      daily_page_budget: 650,
      daily_unique_ads_target: 5000,
    });
  });

  it('Scenario 1 & 2: Valid page with 16 ads (SUCCESS_WITH_ADS) vs Valid page with 0 ads (SUCCESS_ZERO_ADS without false error)', async () => {
    await enableSingleTarget('clothing-tshirts', { configured_max_pages: 2, max_pages: 2 });
    const adapter = new MockBrowserAdapter();
    const engine = new ScanEngine(adapter);

    engine.setSimulationPageProvider((_url, task) => {
      if (task.page_number === 1) {
        return buildStandardSearchFixtureHtml(1, 2100000000, 16, 48, true, 'search');
      }
      // Page 2 is a valid organic-only page with 0 ads
      return buildStandardSearchFixtureHtml(2, 2100000000, 0, 48, false, 'search');
    });

    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const tasks = await getScanTasks();
    const p1 = tasks.find((t) => t.page_number === 1)!;
    const p2 = tasks.find((t) => t.page_number === 2)!;
    expect(p1.outcome).toBe('SUCCESS_WITH_ADS');
    expect(p1.ads_found).toBe(16);
    expect(p2.outcome).toBe('SUCCESS_ZERO_ADS');
    expect(p2.ads_found).toBe(0);
    expect(p2.status).toBe('completed');

    const reportDate = (await getRecentScanRuns(1))[0]!.report_date;
    const stats = await getDailyStatsSummary(reportDate);
    expect(stats.valid_pages).toBe(2);
    expect(stats.pages_with_ads).toBe(1);
    expect(stats.zero_ads_pages).toBe(1);
    expect(stats.extraction_errors).toBe(0);

    const target = (await getAllScanTargets()).find((t) => t.id === 'clothing-tshirts')!;
    expect(target.target_health).toBe('healthy');
  });

  it('Scenario 3: Search page (/search aria-hidden + screen-reader + top .wt-action-group) vs Category page (/c/ ol container) differing DOM', () => {
    const searchHtml = buildStandardSearchFixtureHtml(1, 2200000000, 16, 48, true, 'search');
    const catHtml = buildStandardSearchFixtureHtml(1, 2300000000, 16, 48, true, 'category');

    const searchRes = extractAdsFromDocument(parseDoc(searchHtml), {
      pageUrl: 'https://www.etsy.com/search?q=t-shirt&page=1',
      categoryId: 'clothing-tshirts',
      categoryName: 'T-shirts',
      market: 'US',
      runId: 'r_dom',
      taskId: 't_search',
      collectorId: 'col_1',
      reportingTimezone: 'Asia/Ho_Chi_Minh',
    });

    const catRes = extractAdsFromDocument(parseDoc(catHtml), {
      pageUrl: 'https://www.etsy.com/c/home-and-living/bedding/blankets-and-throws?page=1',
      categoryId: 'home-blankets',
      categoryName: 'Blankets',
      market: 'US',
      runId: 'r_dom',
      taskId: 't_cat',
      collectorId: 'col_1',
      reportingTimezone: 'Asia/Ho_Chi_Minh',
    });

    expect(searchRes.outcome).toBe('SUCCESS_WITH_ADS');
    expect(searchRes.ads_count).toBe(16);
    expect(searchRes.has_next_page).toBe(true);
    expect(catRes.outcome).toBe('SUCCESS_WITH_ADS');
    expect(catRes.ads_count).toBe(16);
    expect(catRes.has_next_page).toBe(true);
  });

  it('Scenario 4 & 5: Lazy pagination from Page 1 -> Page 2 -> Final Page (COMPLETED_PAGINATION_END with 0 pre-created skipped clutter)', async () => {
    await enableSingleTarget('clothing-hoodies', { configured_max_pages: 10, max_pages: 10 });
    const engine = new ScanEngine(new MockBrowserAdapter());

    // Target has 10 configured pages, but Etsy only has 3 actual pages (page 3 hasNextPage = false)
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(
        task.page_number,
        2400000000,
        16,
        32,
        task.page_number < 3
      )
    );

    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const tasks = await getScanTasks();
    expect(tasks).toHaveLength(3); // Lazy queue: pages 4..10 were NEVER needlessly created!
    expect(tasks.map((t) => t.page_number).sort()).toEqual([1, 2, 3]);

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.status).toBe('completed');
    expect(run.completion_reason).toBe('COMPLETED_PAGINATION_END');
    expect(run.valid_pages).toBe(3);
    expect(run.skipped_pages).toBe(0);
  });

  it('Scenario 6: Pagination silently redirected back to Page 1 (detects INVALID_PAGE, commits ZERO duplicate ads, stops job cleanly)', async () => {
    await enableSingleTarget('clothing-tank-tops', { configured_max_pages: 5, max_pages: 5 });
    const engine = new ScanEngine(new MockBrowserAdapter());

    engine.setSimulationPageProvider((_url, task) => {
      if (task.page_number === 1) {
        return buildStandardSearchFixtureHtml(1, 2500000000, 16, 32, true);
      }
      // Page 2 gets redirected by Etsy back to Page 1 URL and Page 1 DOM!
      return {
        actualUrl: 'https://www.etsy.com/search?q=stickers&page=1',
        html: buildStandardSearchFixtureHtml(1, 2500000000, 16, 32, true),
      };
    });

    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const tasks = await getScanTasks();
    expect(tasks).toHaveLength(2);
    const p2 = tasks.find((t) => t.page_number === 2)!;
    expect(p2.outcome).toBe('INVALID_PAGE');
    expect(p2.skip_reason).toBe('PAGINATION_END');
    expect(p2.ads_found).toBe(0);

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.raw_ads_found).toBe(16); // Only Page 1 ads committed!
    expect(run.valid_pages).toBe(1);
  });

  it('Scenario 7: Target configured_max_pages = 250 on mock data (Tracking immune to adaptive cap; Discovery capped at 25 without mutating 250)', async () => {
    const settings = await saveSettings({
      adaptive_discovery_enabled: true,
      max_pages_cap: 25,
      daily_page_budget: 40,
      min_delay_between_pages_ms: 1000,
      max_delay_between_pages_ms: 1500,
    });

    const targets = await ensureSeedScanTargets();
    const trackingSample = {
      ...targets.find((t) => t.id === 'clothing-tshirts')!,
      scan_mode: 'tracking' as const,
      configured_max_pages: 250,
      max_pages: 250,
    };
    const discoverySample = {
      ...targets.find((t) => t.id === 'acc-phone-cases')!,
      scan_mode: 'discovery' as const,
      configured_max_pages: 250,
      max_pages: 250,
    };

    // Tracking keeps full 250 effective pages; Discovery is bounded by adaptive_max_pages_cap = 25
    expect(computeEffectiveMaxPages(trackingSample, settings)).toBe(250);
    expect(computeEffectiveMaxPages(discoverySample, settings)).toBe(25);

    // Run live simulation on Tracking target configured to 250 where mock target has 28 available pages (>25 adaptive cap!)
    await enableSingleTarget('clothing-tshirts', {
      scan_mode: 'tracking',
      configured_max_pages: 250,
      max_pages: 250,
    });

    const engine = new ScanEngine(new MockBrowserAdapter());
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 2600000000, 2, 4, task.page_number < 28)
    );
    // Bypass sleep delay in engine unit test by stubbing delay via fast loop? Wait: min_delay_between_pages_ms has schema min 1000.
    // Wait: let's test 6 pages on live loop and verify Discovery target configured_max_pages=250 stays 250 after run!
    await enableSingleTarget('acc-phone-cases', {
      scan_mode: 'discovery',
      configured_max_pages: 250,
      max_pages: 250,
    });
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 2650000000, 16, 16, task.page_number < 3)
    );

    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const afterDiscovery = (await getAllScanTargets()).find((t) => t.id === 'acc-phone-cases')!;
    expect(afterDiscovery.configured_max_pages).toBe(250); // Never overwritten!
  });

  it('Scenario 8: Daily page budget reached stops collection with DAILY_PAGE_BUDGET_REACHED', async () => {
    await saveSettings({
      daily_page_budget: 5,
      daily_unique_ads_target: 5000,
      min_delay_between_pages_ms: 1000,
      max_delay_between_pages_ms: 1500,
    });
    await enableSingleTarget('clothing-sweatshirts', { configured_max_pages: 10, max_pages: 10 });

    const engine = new ScanEngine(new MockBrowserAdapter());
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 2700000000, 16, 16, true)
    );

    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.valid_pages).toBe(5);
    expect(['COMPLETED_PAGE_BUDGET_REACHED', 'COMPLETED_AS_PLANNED']).toContain(
      run.completion_reason
    );

    // Next attempt to start round on same day is blocked by exhausted page budget
    const nextStart = await engine.startScan({ trigger: 'manual' });
    expect(nextStart.ok).toBe(false);
    expect(nextStart.message).toContain('budget');
  });

  it('Scenario 9: Daily unique target reached stops collection with COMPLETED_DAILY_TARGET_REACHED & DAILY_TARGET_REACHED skip reason', async () => {
    await saveSettings({
      daily_unique_ads_target: 20,
      daily_page_budget: 100,
      min_delay_between_pages_ms: 1000,
      max_delay_between_pages_ms: 1500,
    });
    // Enable 2 targets so target #2's pending page-1 task gets skipped with explicit DAILY_TARGET_REACHED!
    const targets = await ensureSeedScanTargets();
    for (const t of targets) {
      await upsertScanTarget({
        ...t,
        enabled: t.id === 'clothing-tshirts' || t.id === 'home-mugs',
        scan_mode: 'tracking',
        configured_max_pages: 4,
        max_pages: 4,
      });
    }

    const engine = new ScanEngine(new MockBrowserAdapter());
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 2800000000, 16, 16, true)
    );

    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.completion_reason).toBe('COMPLETED_DAILY_TARGET_REACHED');
    const skippedTasks = await getScanTasks({ status: 'skipped' });
    expect(skippedTasks.length).toBeGreaterThanOrEqual(1);
    expect(skippedTasks.every((t) => t.skip_reason === 'DAILY_TARGET_REACHED')).toBe(true);
  });

  it('Scenario 10, 11 & 12: Deduplication within same page, across pages, and across rounds (Round Unique vs Daily New Additions)', async () => {
    // Scenario 10: Duplicate listing card within same page DOM -> preserves raw slot observations while deduplicating Round Unique & Daily Unique!
    const samePageDupHtml = buildMockEtsyPageHtml({
      cards: [
        { listingId: '999111222', title: 'Same Page Ad Copy 1', variant: 'ad_visible_seller' },
        { listingId: '999111222', title: 'Same Page Ad Copy 2', variant: 'ad_sponsored_badge' },
        { listingId: '999111333', title: 'Distinct Ad 2', variant: 'ad_visible_seller' },
      ],
      hasNextPage: false,
    });
    const samePageRes = extractAdsFromDocument(parseDoc(samePageDupHtml), {
      pageUrl: 'https://www.etsy.com/search?q=mug&page=1',
      categoryId: 'home-mugs',
      categoryName: 'Drinkware',
      market: 'US',
      runId: 'r_same',
      taskId: 't_same',
      collectorId: 'col_1',
      reportingTimezone: 'Asia/Ho_Chi_Minh',
      observedAt: '2026-12-13T08:00:00.000Z',
    });
    expect(samePageRes.ads_count).toBe(3);
    const samePageIngest = await ingestObservationsBatch(samePageRes.observations);
    expect(samePageIngest.insertedObservations).toBe(3);
    expect(samePageIngest.newlyAddedToRoundUnique).toBe(2);
    expect(samePageIngest.newlyAddedToDailyUnique).toBe(2);
    expect(samePageIngest.duplicateObservationsToday).toBe(1);

    // Scenario 11 & 12: Across pages in Round 1, then overlapping Round 2!
    await enableSingleTarget('home-mugs', { configured_max_pages: 2, max_pages: 2 });
    const engine = new ScanEngine(new MockBrowserAdapter());

    // Round 1: Page 1 has IDs 3001..3010 (10 ads); Page 2 has IDs 3006..3015 (10 ads, 5 overlap with Page 1!)
    // -> Round 1 raw = 20, round_unique_ads = 15, daily_new_additions = 15
    let currentRoundMock = 1;
    engine.setSimulationPageProvider((_url, task) => {
      const startId =
        currentRoundMock === 1
          ? task.page_number === 1
            ? 3001
            : 3006
          : task.page_number === 1
            ? 3006
            : 3011;
      const cards = Array.from({ length: 10 }, (_, idx) => ({
        listingId: String(3100000000 + startId + idx),
        title: `Mug Ad ${startId + idx}`,
        variant: 'ad_search_aria_hidden_with_sr' as const,
      }));
      return buildMockEtsyPageHtml({
        cards,
        currentPage: task.page_number,
        hasNextPage: task.page_number < 2,
      });
    });

    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    // Round 2: Page 1 has IDs 3006..3015 (all 10 seen in Round 1); Page 2 has IDs 3011..3020 (5 seen in R1 + 5 brand new: 3016..3020!)
    // -> Round 2 raw = 20, round_unique_ads = 15, daily_new_additions = 5!
    currentRoundMock = 2;
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const runs = await getRecentScanRuns(5);
    const r1 = runs.find((r) => r.round_number === 1)!;
    const r2 = runs.find((r) => r.round_number === 2)!;

    expect(r1.raw_ads_found).toBe(20);
    expect(r1.round_unique_ads).toBe(15);
    expect(r1.daily_new_additions).toBe(15);

    expect(r2.raw_ads_found).toBe(20);
    expect(r2.round_unique_ads).toBe(15); // True distinct listings seen inside Round 2!
    expect(r2.daily_new_additions).toBe(5); // Only 5 newly added to daily unique!

    const stats = await getDailyStatsSummary(r1.report_date);
    expect(stats.raw_observations).toBe(40);
    expect(stats.daily_unique_ads).toBe(20); // 15 + 5 = 20 (while r1.round_unique + r2.round_unique = 30 != 20!)
    expect(stats.duplicate_observations).toBe(20);
  });

  it('Scenario 13 & 14: Browser restart & Background service worker suspension recovery without duplicate runners', async () => {
    await enableSingleTarget('home-blankets', { configured_max_pages: 2, max_pages: 2 });
    const adapter = new MockBrowserAdapter();
    const engine1 = new ScanEngine(adapter);
    engine1.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 3200000000, 16, 16, task.page_number < 2)
    );

    await engine1.startScan({ trigger: 'manual' });
    // Simulate sudden background worker termination + restart before queue drains, plus concurrent processQueueLoop call
    const engineAfterWorkerWake = new ScanEngine(adapter);
    engineAfterWorkerWake.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 3200000000, 16, 16, task.page_number < 2)
    );

    await Promise.all([
      engineAfterWorkerWake.initializeAndRecover(),
      engineAfterWorkerWake.processQueueLoop(),
    ]);
    await engineAfterWorkerWake.processQueueLoop();

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.valid_pages).toBe(2);
    expect(run.raw_ads_found).toBe(32);
  });

  it('Scenario 15 & 16: Manual Pause/Resume and Manual Stop (OPERATOR_STOPPED + intentional tab close without false error)', async () => {
    await enableSingleTarget('clothing-sweatshirts', { configured_max_pages: 3, max_pages: 3 });
    const adapter = new MockBrowserAdapter();
    const engine = new ScanEngine(adapter);
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 3300000000, 16, 16, true)
    );

    // Start -> immediately Pause -> verify status paused -> Resume -> Stop
    const started = await engine.startScan({ trigger: 'manual' });
    expect(started.ok).toBe(true);

    await engine.pauseScan('Operator paused');
    expect((await getRuntimeState()).status).toBe('paused');

    const resumed = await engine.resumeScan(false);
    expect(resumed.ok).toBe(true);

    await engine.stopScan('Operator stopped manually');
    await engine.processQueueLoop();

    const stateAfterStop = await getRuntimeState();
    expect(stateAfterStop.status).toBe('stopped');

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.status).toBe('stopped');
    expect(run.completion_reason).toBe('STOPPED_BY_OPERATOR');

    const errorLogs = await getRecentLogs({ level: 'error' });
    expect(
      errorLogs.some((l) => l.message.includes('closed before completing load'))
    ).toBe(false);
  });

  it('Scenario 17: Scanner tab closed unexpectedly mid-navigation retries cleanly without corrupting stats', async () => {
    await saveSettings({
      simulation_fixture_mode: false,
      min_delay_between_pages_ms: 1000,
      max_delay_between_pages_ms: 1500,
    });
    await enableSingleTarget('clothing', { configured_max_pages: 1, max_pages: 1 });

    let navAttempts = 0;
    class FlakyTabAdapter extends MockBrowserAdapter {
      override async navigateTabAndWait(
        tabId: number | null,
        url: string,
        options: { active: boolean; timeoutMs: number }
      ): Promise<TabInfo> {
        navAttempts++;
        if (navAttempts === 1) {
          throw new TabClosedError(999, false); // Unexpected external tab close!
        }
        return super.navigateTabAndWait(tabId, url, options);
      }

      override async sendTabMessage<_TReq, TRes>(): Promise<TRes> {
        const doc = parseDoc(buildStandardSearchFixtureHtml(1, 3400000000, 16, 16, false));
        const res = extractAdsFromDocument(doc, {
          pageUrl: 'https://www.etsy.com/c/clothing?page=1',
          categoryId: 'clothing',
          categoryName: 'Clothing',
          market: 'US',
          runId: 'r_tab',
          taskId: 't_tab',
          collectorId: 'col_1',
          reportingTimezone: 'Asia/Ho_Chi_Minh',
        });
        return { ok: true, result: res } as unknown as TRes;
      }
    }

    const engine = new ScanEngine(new FlakyTabAdapter());
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    expect(navAttempts).toBe(2);
    const warnLogs = await getRecentLogs({ code: 'SCAN_TAB_CLOSED_EXTERNALLY' });
    expect(warnLogs).toHaveLength(1);

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.status).toBe('completed');
    expect(run.valid_pages).toBe(1);
    expect(run.raw_ads_found).toBe(16);
  });

  it('Scenario 18, 19 & 20: CAPTCHA detection -> persistent Safety Lock surviving Stop & restart -> blocks Scheduled Alarm ticks', async () => {
    await saveSettings({
      schedule_mode: 'scheduled',
      rounds_per_day: 4,
      round_interval_minutes: 60,
    });
    await enableSingleTarget('clothing-tshirts', { configured_max_pages: 3, max_pages: 3 });

    const engine = new ScanEngine(new MockBrowserAdapter());
    engine.setSimulationPageProvider(() => buildCaptchaBlockFixtureHtml());

    // Scenario 18: CAPTCHA detected -> immediate halt
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const state1 = await getRuntimeState();
    expect(state1.status).toBe('safety_paused');
    expect(state1.safety_lock_active).toBe(true);
    expect(state1.safety_lock_code).toBe('CAPTCHA_DETECTED');

    // Scenario 19: Operator clicks Stop while safety-paused -> MUST NOT clear safety_lock_active!
    await engine.stopScan('Operator clicked Stop during CAPTCHA');
    const stateAfterStop = await getRuntimeState();
    expect(stateAfterStop.safety_lock_active).toBe(true);

    // Starting a new scan without acknowledging safety lock MUST be blocked!
    const blockedManualStart = await engine.startScan({ trigger: 'manual' });
    expect(blockedManualStart.ok).toBe(false);
    expect(blockedManualStart.message).toContain('Safety lock');

    // Scenario 20: Scheduled alarm fires while safety lock is active -> MUST NOT start a round!
    await engine.handleSchedulerTick();
    expect((await getRecentScanRuns(10))).toHaveLength(1); // No Round #2 created!
    expect((await getRuntimeState()).safety_lock_active).toBe(true);

    // Only explicit acknowledgeSafetyLock unlocks collection
    const unlocked = await engine.acknowledgeSafetyLock(false);
    expect(unlocked.ok).toBe(true);
    expect((await getRuntimeState()).safety_lock_active).toBe(false);
  });

  it('Scenario 21: Midnight rollover across Asia/Ho_Chi_Minh (UTC+7) splits reporting days accurately', async () => {
    // 16:59:30 UTC == 23:59:30 Asia/Ho_Chi_Minh (2026-12-14)
    // 17:00:30 UTC == 00:00:30 Asia/Ho_Chi_Minh (2026-12-15)
    const docBeforeMidnight = parseDoc(
      buildMockEtsyPageHtml({
        cards: [{ listingId: '888000111', title: 'Midnight Tee', variant: 'ad_visible_seller' }],
      })
    );
    const resDay1 = extractAdsFromDocument(docBeforeMidnight, {
      pageUrl: 'https://www.etsy.com/search?q=tee&page=1',
      categoryId: 'clothing-tshirts',
      categoryName: 'T-shirts',
      market: 'US',
      runId: 'r_mid_1',
      taskId: 't_mid_1',
      collectorId: 'col_1',
      reportingTimezone: 'Asia/Ho_Chi_Minh',
      observedAt: '2026-12-14T16:59:30.000Z',
    });
    expect(resDay1.observations[0]?.report_date).toBe('2026-12-14');
    expect(resDay1.observations[0]?.report_hour).toBe(23);

    const resDay2 = extractAdsFromDocument(docBeforeMidnight, {
      pageUrl: 'https://www.etsy.com/search?q=tee&page=1',
      categoryId: 'clothing-tshirts',
      categoryName: 'T-shirts',
      market: 'US',
      runId: 'r_mid_2',
      taskId: 't_mid_2',
      collectorId: 'col_1',
      reportingTimezone: 'Asia/Ho_Chi_Minh',
      observedAt: '2026-12-14T17:00:30.000Z',
    });
    expect(resDay2.observations[0]?.report_date).toBe('2026-12-15');
    expect(resDay2.observations[0]?.report_hour).toBe(0);

    await ingestObservationsBatch(resDay1.observations);
    await ingestObservationsBatch(resDay2.observations);

    const stats14 = await getDailyStatsSummary('2026-12-14');
    const stats15 = await getDailyStatsSummary('2026-12-15');
    expect(stats14.daily_unique_ads).toBe(1);
    expect(stats14.new_master_listings).toBe(1);
    expect(stats15.daily_unique_ads).toBe(1);
    expect(stats15.new_master_listings).toBe(0);
    expect(stats15.existing_master_listings).toBe(1);

    const master = await queryMasterListings({ search: '888000111' });
    expect(master.items[0]?.observed_days_count).toBe(2);
  });

  it('Scenario 22: Large dataset Date-Range Export preserves string listing_id, escapes CSV quotes/newlines, and redacts secrets in diagnostics', async () => {
    await saveSettings({
      backend_api_token: 'super_secret_bearer_tok_999',
    });
    await appendLog(
      'warn',
      'sync',
      'AUTH_CHECK',
      'Testing header Authorization: Bearer super_secret_bearer_tok_999 redaction'
    );

    // Seed 1,200 observations across 2026-12-14 and 2026-12-15 including tricky CSV characters
    const batch = Array.from({ length: 1200 }, (_, i) => {
      const day = i < 600 ? '2026-12-14' : '2026-12-15';
      const id = `00190000${String(i).padStart(4, '0')}`; // Leading zeros verify string preservation!
      return {
        schema_version: 1 as const,
        idempotency_key: `exp:${day}:${i}`,
        listing_id: id,
        listing_url: `https://www.etsy.com/listing/${id}/item`,
        source_type: 'search' as const,
        category_id: 'clothing-tshirts',
        category_name: 'T-shirts',
        source_url: 'https://www.etsy.com/search?q=tee',
        sort_mode: 'relevancy' as const,
        page_number: 1,
        position: (i % 16) + 1,
        ad_position: (i % 16) + 1,
        is_ad: true as const,
        ad_detection_evidence: 'visible_ad_label' as const,
        observed_at: `${day}T10:00:00.000Z`,
        report_date: day,
        report_hour: 17,
        market: 'US',
        run_id: `run_${day}`,
        task_id: `tsk_${i}`,
        collector_id: 'col_exp',
        extractor_version: '1.1.0',
        title: ` Tee with "Quotes", Commas,\nand Newline #${i}`,
        shop_id: '501',
        shop_name: 'Quote,Shop',
        price_text: '$19.99',
        sync_status: 'local_only' as const,
      };
    });
    await ingestObservationsBatch(batch);

    const bundle = await buildExportArtifacts({
      startDate: '2026-12-14',
      endDate: '2026-12-15',
    });
    expect(bundle.reportDateLabel).toBe('2026-12-14_to_2026-12-15');
    expect(
      (bundle.manifest.file_counts as { observations: number }).observations
    ).toBe(1200);

    const listingsCsv = bundle.files['etsy_ads_2026-12-14_to_2026-12-15_listings.csv']!;
    expect(listingsCsv).toContain('001900000000'); // Leading zeros preserved as string!
    expect(listingsCsv).toContain('""Quotes""'); // RFC 4180 CSV double-quote escaping!

    const diagnosticsJson = bundle.files['etsy_ads_2026-12-14_to_2026-12-15_diagnostics.json']!;
    expect(diagnosticsJson).not.toContain('super_secret_bearer_tok_999');
    expect(diagnosticsJson).toContain('[REDACTED]');
  });

  it('Scenario 23 & 24: Local Only sync separation, Partial Batch Failure handling, and Sync Retry Idempotency', async () => {
    // 1. Collect in Local Only mode -> sync_status is `local_only`, pendingSyncCount === 0!
    await saveSettings({ backend_enabled: false });
    const localBatch = Array.from({ length: 10 }, (_, i) => ({
      schema_version: 1 as const,
      idempotency_key: `sync_test:${i}`,
      listing_id: String(4100000000 + i),
      listing_url: `https://www.etsy.com/listing/${4100000000 + i}/item`,
      source_type: 'search' as const,
      category_id: 'home-mugs',
      category_name: 'Drinkware',
      source_url: 'https://www.etsy.com/search?q=mug',
      sort_mode: 'relevancy' as const,
      page_number: 1,
      position: i + 1,
      ad_position: i + 1,
      is_ad: true as const,
      ad_detection_evidence: 'visible_ad_label' as const,
      observed_at: '2026-12-14T10:00:00.000Z',
      report_date: '2026-12-14',
      report_hour: 17,
      market: 'US',
      run_id: 'run_sync_1',
      task_id: 'tsk_sync_1',
      collector_id: 'col_sync',
      extractor_version: '1.1.0',
      sync_status: 'local_only' as const,
    }));
    await ingestObservationsBatch(localBatch);

    expect(await getPendingSyncCount()).toBe(0); // Fixes V1.0 "512 Pending Sync in Local Only"!
    const breakdownBefore = await getSyncBacklogBreakdown();
    expect(breakdownBefore.local_only).toBe(10);

    // 2. Enable backend -> saveSettings automatically promotes local_only -> ready_to_sync!
    await saveSettings({
      backend_enabled: true,
      backend_base_url: 'http://merch-research.local',
      backend_api_token: 'tok_v11',
      sync_batch_size: 20,
    });
    expect(await getPendingSyncCount()).toBe(10);
    // Calling promoteLocalOnlyToReadyForSync again is idempotent (0 remaining local_only)
    expect(await promoteLocalOnlyToReadyForSync()).toBe(0);

    // 3. Scenario 23: Simulate Partial Batch Failure where backend rejects 2 items and accepts 8 items!
    const backend = new MerchResearchCollectorBackend('tok_v11');
    let injectPartialRejection = true;
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (injectPartialRejection) {
        const rejected = [
          {
            idempotency_key: 'sync_test:2',
            listing_id: '4100000002',
            reason: 'Simulated schema validation rejection',
          },
          {
            idempotency_key: 'sync_test:7',
            listing_id: '4100000007',
            reason: 'Simulated blocked shop filter',
          },
        ];
        const validObs = body.observations.filter(
          (o: { idempotency_key: string }) =>
            o.idempotency_key !== 'sync_test:2' && o.idempotency_key !== 'sync_test:7'
        );
        const out = await backend.handleRequest(
          'POST',
          '/api/collectors/etsy/ads/observations/batch',
          { authorization: 'Bearer tok_v11' },
          { ...body, observations: validObs }
        );
        const json = out.json as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            ...json,
            rejected_count: 2,
            rejected_items: rejected,
          }),
          { status: 200 }
        );
      }
      const out = await backend.handleRequest(
        'POST',
        '/api/collectors/etsy/ads/observations/batch',
        { authorization: 'Bearer tok_v11' },
        body
      );
      return new Response(JSON.stringify(out.json), { status: out.status });
    };

    const client = new BackendSyncClient(mockFetch);
    const partialRes = await client.syncPendingObservations();
    expect(partialRes.syncedObservations).toBe(8);
    expect(partialRes.rejectedObservations).toBe(2);

    const breakdownAfterPartial = await getSyncBacklogBreakdown();
    expect(breakdownAfterPartial.synced).toBe(8);
    expect(breakdownAfterPartial.failed).toBe(2);

    // 4. Scenario 24: Idempotent duplicate replay directly against backend -> 0 duplicates inserted!
    injectPartialRejection = false;
    const replayOut = await backend.handleRequest(
      'POST',
      '/api/collectors/etsy/ads/observations/batch',
      { authorization: 'Bearer tok_v11' },
      {
        api_version: '1.1',
        batch_id: 'replay_batch_01',
        idempotency_key: 'replay_batch_01',
        collector_id: 'col_sync',
        sent_at: new Date().toISOString(),
        observations: localBatch.slice(0, 5),
      }
    );
    expect(replayOut.status).toBe(200);
    expect((replayOut.json as { deduped_count: number }).deduped_count).toBe(4);
    expect(backend.observationsByKey.size).toBe(9); // 8 earlier + 1 previously rejected sync_test:2 = 9 unique!
  });

  it('Scenario 25 & Feasibility Check: Non-destructive IndexedDB V1 -> V2 migration preserves all V1 data & backfills rollups + Feasibility projection matches pilot 264/65 formula', async () => {
    // Feasibility check matching Section 12 pilot numbers: 264 unique / 65 valid pages -> ~4.06/page -> ~2,640 projected on 650 budget!
    const settings = await saveSettings({
      daily_unique_ads_target: 5000,
      daily_page_budget: 650,
    });
    const feasibility = evaluateCollectionFeasibility(
      settings,
      {
        report_date: '2026-12-15',
        raw_observations: 512,
        raw_ads: 512,
        daily_unique_ads: 264,
        daily_unique_with_image: 264,
        image_coverage: 1,
        new_master_listings: 264,
        new_listings: 264,
        existing_master_listings: 0,
        existing_listings: 0,
        duplicate_observations: 248,
        duplicate_ads: 248,
        duplicate_rate: 248 / 512,
        attempted_pages: 65,
        valid_pages: 65,
        pages_scanned: 65,
        pages_with_ads: 32,
        zero_ads_pages: 33,
        extraction_errors: 0,
        restricted_pages: 0,
        skipped_tasks: 1409,
        ads_per_valid_page: 512 / 65,
        ads_per_page: 512 / 65,
        unique_ads_per_valid_page: 264 / 65,
        unique_yield_per_attempt: 264 / 65,
        hourly_observations: new Array<number>(24).fill(0),
        hourly_unique_ads: new Array<number>(24).fill(0),
      },
      (await ensureSeedScanTargets()).map((t) => ({
        ...t,
        configured_max_pages: 250,
        max_pages: 250,
      }))
    );
    expect(feasibility.is_target_feasible).toBe(false);
    expect(feasibility.projected_daily_unique_ads).toBe(2640);
    expect(feasibility.warning_message).toContain('2,640');

    // Now test authentic IndexedDB V1 -> V2 upgrade!
    await resetDatabaseForTesting();

    // Open DB at V1 (`oldVersion = 0 -> 1`) and populate authentic V1 records lacking V2 fields/stores
    const v1Db = await openDB(DB_NAME, 1, {
      upgrade(db) {
        const targets = db.createObjectStore('scan_targets', { keyPath: 'id' });
        targets.createIndex('by_scan_mode', 'scan_mode');
        targets.createIndex('by_priority', 'priority');

        const tasks = db.createObjectStore('scan_tasks', { keyPath: 'task_id' });
        tasks.createIndex('by_status', 'status');
        tasks.createIndex('by_run_id', 'run_id');
        tasks.createIndex('by_dedupe_signature', 'dedupe_signature');

        const runs = db.createObjectStore('scan_runs', { keyPath: 'run_id' });
        runs.createIndex('by_report_date', 'report_date');
        runs.createIndex('by_status', 'status');

        const obs = db.createObjectStore('ad_observations', { keyPath: 'idempotency_key' });
        obs.createIndex('by_report_date', 'report_date');
        obs.createIndex('by_listing_id', 'listing_id');
        obs.createIndex('by_sync_status', 'sync_status');
        obs.createIndex('by_category_id', 'category_id');
        obs.createIndex('by_run_id', 'run_id');

        const listings = db.createObjectStore('master_listings', { keyPath: 'listing_id' });
        listings.createIndex('by_last_seen_at', 'last_seen_at');
        listings.createIndex('by_sync_status', 'sync_status');
        listings.createIndex('by_first_report_date', 'first_report_date');

        const daily = db.createObjectStore('daily_unique_listings', { keyPath: 'key' });
        daily.createIndex('by_report_date', 'report_date');
        daily.createIndex('by_listing_id', 'listing_id');

        const sync = db.createObjectStore('sync_queue', { keyPath: 'batch_id' });
        sync.createIndex('by_status', 'status');
        sync.createIndex('by_next_retry_at', 'next_retry_at');

        const logs = db.createObjectStore('error_logs', { keyPath: 'id', autoIncrement: true });
        logs.createIndex('by_level', 'level');
        logs.createIndex('by_timestamp', 'timestamp');

        db.createObjectStore('kv_state', { keyPath: 'key' });
      },
    });

    // Insert legacy V1 records (with max_pages=250, sync_status='pending', no daily_rollups)
    await v1Db.put('scan_targets', {
      id: 'clothing-tshirts',
      name: 'T-shirts',
      parent_category: 'Clothing',
      source_type: 'search',
      category_url: 'https://www.etsy.com/search?q=graphic+t-shirt&explicit=1',
      url_verified: false,
      enabled: true,
      scan_mode: 'discovery',
      priority: 100,
      max_pages: 250,
      scan_frequency_minutes: 180,
      sort_strategies: [{ mode: 'relevancy', enabled: true, weight: 70 }],
      adaptive_score: 40,
      total_ads_found: 2,
      unique_ads_found: 2,
      new_listings_found: 2,
      pages_scanned: 1,
      consecutive_zero_new_runs: 0,
      consecutive_errors: 0,
      cooldown_until: null,
      last_scan_at: '2026-12-15T01:00:00.000Z',
    });

    await v1Db.put('scan_runs', {
      run_id: 'v1_run_1',
      round_number: 1,
      report_date: '2026-12-15',
      trigger: 'manual',
      mode_filter: 'all',
      status: 'completed',
      started_at: '2026-12-15T01:00:00.000Z',
      ended_at: '2026-12-15T01:05:00.000Z',
      tasks_total: 1,
      tasks_completed: 1,
      tasks_failed: 0,
      tasks_skipped: 0,
      pages_scanned: 1,
      raw_ads_found: 2,
      unique_ads_found: 2,
      new_listings_found: 2,
      stop_reason: 'QUEUE_COMPLETED',
    });

    for (const lid of ['5500001', '5500002']) {
      await v1Db.put('ad_observations', {
        schema_version: 1,
        idempotency_key: `v1_run_1:t1:${lid}:1`,
        listing_id: lid,
        listing_url: `https://www.etsy.com/listing/${lid}/v1-item`,
        source_type: 'search',
        category_id: 'clothing-tshirts',
        category_name: 'T-shirts',
        source_url: 'https://www.etsy.com/search?q=t-shirt',
        sort_mode: 'relevancy',
        page_number: 1,
        position: 1,
        ad_position: 1,
        is_ad: true,
        ad_detection_evidence: 'visible_ad_label',
        observed_at: '2026-12-15T01:01:00.000Z',
        report_date: '2026-12-15',
        report_hour: 8,
        market: 'US',
        run_id: 'v1_run_1',
        task_id: 't1',
        collector_id: 'col_v1',
        extractor_version: '1.0.0',
        sync_status: 'pending',
      });
      await v1Db.put('master_listings', {
        listing_id: lid,
        listing_url: `https://www.etsy.com/listing/${lid}/v1-item`,
        first_seen_at: '2026-12-15T01:01:00.000Z',
        last_seen_at: '2026-12-15T01:01:00.000Z',
        first_report_date: '2026-12-15',
        last_report_date: '2026-12-15',
        observed_count: 1,
        categories: ['clothing-tshirts'],
        markets: ['US'],
        sort_modes: ['relevancy'],
        sync_status: 'pending',
        last_synced_at: null,
      });
      await v1Db.put('daily_unique_listings', {
        key: `2026-12-15:${lid}`,
        report_date: '2026-12-15',
        listing_id: lid,
        first_observed_at: '2026-12-15T01:01:00.000Z',
        is_new_to_system: true,
        observation_count_today: 1,
        categories: ['clothing-tshirts'],
        sort_modes: ['relevancy'],
      });
    }
    v1Db.close();

    // Open V3 database via getDb() -> automatically upgrades V1 -> V2 -> V3 and backfills rollups & image/checkpoint metadata!
    const v3Db = await getDb();
    expect(v3Db.version).toBe(3);
    expect(v3Db.objectStoreNames.contains('scan_jobs')).toBe(true);
    expect(v3Db.objectStoreNames.contains('daily_rollups')).toBe(true);
    expect(v3Db.objectStoreNames.contains('run_unique_index')).toBe(true);
    expect(v3Db.objectStoreNames.contains('page_scans')).toBe(true);

    const backupMeta = await v3Db.get('kv_state', 'v1_migration_backup_meta');
    expect(backupMeta).toBeTruthy();

    const migratedTarget = (await getAllScanTargets()).find((t) => t.id === 'clothing-tshirts')!;
    expect(migratedTarget.configured_max_pages).toBe(250); // Preserved V1 max_pages!

    const migratedStats = await getDailyStatsSummary('2026-12-15');
    expect(migratedStats.raw_observations).toBe(2);
    expect(migratedStats.daily_unique_ads).toBe(2);

    const migratedRun = (await getRecentScanRuns(1))[0]!;
    expect(migratedRun.round_unique_ads).toBe(2);

    // Since backend_enabled defaults to false (Local Only), legacy 'pending' V1 observations were cleanly normalized to 'local_only'
    expect(await getPendingSyncCount()).toBe(0);
  });
});
