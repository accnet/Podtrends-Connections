import { beforeEach, describe, expect, it } from 'vitest';
import { MerchResearchCollectorBackend } from '../../server/merch-research-adapter/mock-server';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
import { computeEffectiveMaxPages } from '../../src/engine/adaptive-discovery';
import { ScanEngine } from '../../src/engine/scan-engine';
import { BackendSyncClient } from '../../src/pipeline/sync-client';
import { DB_VERSION, getDb, resetDatabaseForTesting } from '../../src/storage/db';
import {
  RESET_JOURNAL_STORAGE_KEY,
  executeSafeReset,
  getResetPreviewSummary,
  recoverInterruptedResetIfNeeded,
} from '../../src/storage/reset-manager';
import {
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getPageScans,
  getRecentScanRuns,
  getRuntimeState,
  getScanTasks,
  getSettings,
  getStorageDiagnostics,
  saveSettings,
  upsertScanTarget,
} from '../../src/storage/repositories';
import {
  buildCaptchaBlockFixtureHtml,
  buildMockEtsyPageHtml,
  buildStandardSearchFixtureHtml,
} from '../fixtures/etsy-fixtures';

describe('V1.2 Deep Scan (250 Pages), Checkpoints & 3-Tier Factory Reset Suite (Section 20)', () => {
  beforeEach(async () => {
    await resetDatabaseForTesting();
    globalThis.localStorage?.clear();
    globalThis.sessionStorage?.clear();
  });

  it('executes a full 250-page Deep Scan (4,000 raw observations) without Adaptive Discovery truncation and persists all 250 page_scans', async () => {
    // Enable Adaptive Discovery with cap=25 specifically to prove Deep Scan is NEVER truncated to 25!
    const settings = await saveSettings({
      collection_strategy: 'deep_scan',
      adaptive_discovery_enabled: true,
      max_pages_cap: 25,
      daily_page_budget: 300,
      daily_unique_ads_target: 10000,
    });

    const targets = await ensureSeedScanTargets();
    for (const t of targets) {
      await upsertScanTarget({
        ...t,
        enabled: t.id === 'clothing-tshirts',
        scan_mode: 'deep_scan',
        configured_max_pages: 250,
        max_pages: 250,
      });
    }

    const tshirtTarget = (await getAllScanTargets()).find((t) => t.id === 'clothing-tshirts')!;
    expect(computeEffectiveMaxPages(tshirtTarget, settings)).toBe(250);

    const adapter = new MockBrowserAdapter();
    const engine = new ScanEngine(adapter);

    // Synthetic 250-page search target: 16 ads + 8 organic cards per page (with realistic cross-page ad overlap)
    engine.setSimulationPageProvider((_url, task) => {
      const hasNext = task.page_number < 250;
      const cards = [
        ...Array.from({ length: 16 }, (_, slot) => {
          // Pool of 1,600 unique listings across 250 pages (4,000 raw observations)
          const lid = String(5000000000 + ((task.page_number * 7 + slot) % 1600) + 1);
          return {
            listingId: lid,
            title: `Deep Scan Tee #${lid}`,
            shopName: `PodShop${(slot % 10) + 1}`,
            price: '23.99',
            variant: 'ad_search_aria_hidden_with_sr' as const,
          };
        }),
        ...Array.from({ length: 8 }, (_, orgIdx) => ({
          listingId: String(5900000000 + task.page_number * 100 + orgIdx),
          title: `Organic Tee #${orgIdx}`,
          variant: 'organic' as const,
        })),
      ];

      return buildMockEtsyPageHtml({
        cards,
        currentPage: task.page_number,
        hasNextPage: hasNext,
        layoutVariant: 'search',
      });
    });

    const started = await engine.startScan({ trigger: 'manual' });
    expect(started.ok).toBe(true);
    await engine.processQueueLoop();

    const run = (await getRecentScanRuns(1))[0]!;
    expect(run.status).toBe('completed');
    expect(run.valid_pages).toBe(250);
    expect(run.raw_ads_found).toBe(4000);
    expect(run.round_unique_ads).toBe(1600);

    // Verify zero organic listings entered master_listings
    const db = await getDb();
    const allListings = await db.getAllKeys('master_listings');
    expect(allListings).toHaveLength(1600);
    expect(allListings.some((id) => Number(id) >= 5900000000)).toBe(false);

    // Verify all 250 PageScanRecords persisted and target checkpoint reset cleanly for next full cycle
    const pageScans = await getPageScans({ targetId: 'clothing-tshirts', limit: 300 });
    expect(pageScans).toHaveLength(250);

    const updatedTshirts = (await getAllScanTargets()).find((t) => t.id === 'clothing-tshirts')!;
    expect(updatedTshirts.valid_pages).toBe(250);
    expect(updatedTshirts.last_successful_page).toBe(250);
    expect(updatedTshirts.last_status).toBe('completed');
    expect(updatedTshirts.next_page).toBe(1);
    expect(updatedTshirts.image_coverage).toBe(1);
  }, 30000);

  it('traverses multiple targets sequentially (Category + Search), detects repeated page content, deduplicates Daily Unique Ads across categories, and resumes from exact page checkpoint', async () => {
    // Budget of 5 pages across 2 targets:
    // Target 1 (`home-mugs` category, sort_order=6): has 3 pages (page 2 has <16 ads, page 3 has 0 ads & ends pagination)
    // Target 2 (`clothing-sweatshirts` search, sort_order=3 -> ordered BEFORE mugs!): configured 6 pages -> scans pages 1..5, hits budget=5 at page 5 -> checkpoint next_page = 6!
    await saveSettings({
      collection_strategy: 'deep_scan',
      resume_unfinished_targets: true,
      daily_page_budget: 5,
      daily_unique_ads_target: 5000,
    });

    const targets = await ensureSeedScanTargets();
    for (const t of targets) {
      if (t.id === 'clothing-sweatshirts') {
        await upsertScanTarget({
          ...t,
          enabled: true,
          sort_order: 1,
          configured_max_pages: 7,
          max_pages: 7,
        });
      } else if (t.id === 'home-mugs') {
        await upsertScanTarget({
          ...t,
          enabled: true,
          sort_order: 2,
          configured_max_pages: 5,
          max_pages: 5,
        });
      } else {
        await upsertScanTarget({ ...t, enabled: false });
      }
    }

    const engine = new ScanEngine(new MockBrowserAdapter());
    engine.setSimulationPageProvider((_url, task) => {
      if (task.category_id === 'clothing-sweatshirts') {
        // Shared listing IDs 6100000001..6100000004 on every page + page-specific ads
        const adCount = task.page_number === 7 ? 6 : 16; // <16 ads on final page 7
        const cards = Array.from({ length: adCount }, (_, idx) => ({
          listingId:
            idx < 4
              ? String(6100000001 + idx) // Shared across pages AND shared with Mugs!
              : String(6200000000 + task.page_number * 100 + idx),
          title: `Sweatshirt Ad ${task.page_number}-${idx}`,
          variant: 'ad_search_aria_hidden_with_sr' as const,
        }));
        return buildMockEtsyPageHtml({
          cards,
          currentPage: task.page_number,
          hasNextPage: task.page_number < 7,
          layoutVariant: 'search',
        });
      }

      // `home-mugs` category DOM: page 1 has 8 ads (4 overlapping with Sweatshirts!), page 2 has 0 ads, page 3 repeats page 1 content!
      if (task.page_number === 1) {
        const cards = Array.from({ length: 8 }, (_, idx) => ({
          listingId: idx < 4 ? String(6100000001 + idx) : String(6300000001 + idx),
          title: `Mug Category Ad ${idx}`,
          variant: 'ad_visible_seller' as const,
        }));
        return buildMockEtsyPageHtml({
          cards,
          currentPage: 1,
          hasNextPage: true,
          layoutVariant: 'category',
        });
      }
      if (task.page_number === 2) {
        // Valid page with 0 ads (organic only)
        return buildStandardSearchFixtureHtml(2, 6390000000, 0, 12, true, 'category');
      }
      // Page 3 repeats exact same cards as Page 2 -> repeated page signature detection!
      return buildStandardSearchFixtureHtml(2, 6390000000, 0, 12, true, 'category').replace(
        /page=2/g,
        'page=3'
      ).replace('>2<', '>3<');
    });

    // Session 1: Budget = 5 pages -> Sweatshirts scans pages 1..5 and hits budget_reached with checkpoint next_page = 6!
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const afterS1 = await getAllScanTargets();
    const sweatAfterS1 = afterS1.find((t) => t.id === 'clothing-sweatshirts')!;
    const mugsAfterS1 = afterS1.find((t) => t.id === 'home-mugs')!;
    expect(sweatAfterS1.valid_pages).toBe(5);
    expect(sweatAfterS1.last_successful_page).toBe(5);
    expect(sweatAfterS1.next_page).toBe(6);
    expect(sweatAfterS1.last_status).toBe('budget_reached');
    expect(mugsAfterS1.valid_pages).toBe(0); // Sequential: Mugs not touched yet!

    // Session 2: Raise daily_page_budget to 20 -> Sweatshirts resumes at Page 6..7, THEN Mugs runs Page 1..3 (detecting repeated page at Page 3)!
    await saveSettings({ daily_page_budget: 20 });
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    const session2Tasks = (await getScanTasks()).filter((t) => t.round_number === 2);
    const sweatPagesInS2 = session2Tasks
      .filter((t) => t.category_id === 'clothing-sweatshirts')
      .map((t) => t.page_number)
      .sort((a, b) => a - b);
    expect(sweatPagesInS2).toEqual([6, 7]); // Resumed directly from checkpoint page 6!

    const mugsRepeatedTask = session2Tasks.find(
      (t) => t.category_id === 'home-mugs' && t.page_number === 3
    )!;
    expect(mugsRepeatedTask.outcome).toBe('INVALID_PAGE');
    expect(mugsRepeatedTask.diagnostics?.repeated_content_detected).toBe(true);

    // Verify Daily Unique Ads deduplicates the 4 shared listings across Sweatshirts and Mugs!
    const reportDate = (await getRecentScanRuns(1))[0]!.report_date;
    const daily = await getDailyStatsSummary(reportDate);
    // Unique listings:
    // Shared IDs: 4 (6100000001..4)
    // Sweatshirts unique non-shared: pages 1..6 have 12 each (72) + page 7 has 2 (74)
    // Mugs unique non-shared: page 1 has 4
    // Total true distinct across both categories = 4 + 74 + 4 = 82!
    expect(daily.daily_unique_ads).toBe(82);
  });

  it('verifies Reset Settings, Clear Collection Data, and Factory Reset (active tasks, unsynced warning, open DB connection, backend preservation, cookie safety, crash journal recovery, and active safety lock preservation)', async () => {
    const adapter = new MockBrowserAdapter();
    const backend = new MerchResearchCollectorBackend('tok_reset_test');
    const syncClient = new BackendSyncClient(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const out = await backend.handleRequest(
        'POST',
        '/api/collectors/etsy/ads/observations/batch',
        { authorization: 'Bearer tok_reset_test' },
        body
      );
      return new Response(JSON.stringify(out.json), { status: out.status });
    });
    const engine = new ScanEngine(adapter);
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 7100000000, 16, 16, false)
    );

    // Simulate non-extension browser cookie & third-party localStorage key that MUST NEVER be deleted
    document.cookie = 'etsy_user_session=keep_alive_123';
    globalThis.localStorage.setItem('third_party_unrelated_key', 'must_survive');
    globalThis.localStorage.setItem('etsy_ads_ui_cache', 'app_owned_should_clear_on_factory');
    globalThis.sessionStorage.setItem('etsy_session_tab_cache', 'temp_value');

    // Configure custom settings + backend connection + 1 custom target
    const initialSettings = await saveSettings({
      collector_name: 'Custom Operator Rig',
      daily_unique_ads_target: 20000,
      daily_page_budget: 1500,
      schedule_mode: 'scheduled',
      backend_enabled: true,
      auto_sync_enabled: true,
      backend_base_url: 'http://merch-research.local',
      backend_api_token: 'tok_reset_test',
    });

    const seeds = await ensureSeedScanTargets();
    for (const t of seeds) {
      await upsertScanTarget({ ...t, enabled: t.id === 'clothing-tshirts', max_pages: 1, configured_max_pages: 1 });
    }
    await upsertScanTarget({
      id: 'custom-dog-hoodie',
      name: 'Dog Hoodies Custom',
      parent_category: 'Custom Targets',
      is_custom: true,
      sort_order: 20,
      source_type: 'search',
      category_url: 'https://www.etsy.com/search?q=dog+hoodie',
      scan_mode: 'deep_scan',
      enabled: false,
      priority: 80,
      max_pages: 250,
      configured_max_pages: 250,
      sort_strategies: [{ mode: 'relevancy', weight: 100, enabled: true }],
    });

    // Run 1 scan session (16 observations) and sync them to Merch Research Backend!
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();
    const sync1 = await syncClient.syncPendingObservations();
    expect(sync1.syncedObservations).toBe(16);
    expect(backend.observationsByKey.size).toBe(16);

    // Run a 2nd scan session WITHOUT syncing so we also have 16 UNSYNCED local records!
    engine.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 7200000000, 16, 16, false)
    );
    await saveSettings({ auto_sync_enabled: false });
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();

    // =========================================================================
    // 1. Tier A: Reset Settings -> keeps collected data (32 obs), custom target, and backend credentials!
    // =========================================================================
    await expect(
      executeSafeReset({
        tier: 'reset_settings',
        confirmed: false,
        engine,
        syncClient,
        adapter,
      })
    ).rejects.toThrow(/confirmation/i);

    const tierARes = await executeSafeReset({
      tier: 'reset_settings',
      confirmed: true,
      engine,
      syncClient,
      adapter,
    });
    expect(tierARes.ok).toBe(true);
    const settingsAfterTierA = await getSettings();
    expect(settingsAfterTierA.daily_unique_ads_target).toBe(5000); // Restored default
    expect(settingsAfterTierA.schedule_mode).toBe('manual'); // Restored default
    expect(settingsAfterTierA.collector_id).toBe(initialSettings.collector_id); // Preserved identity
    expect(settingsAfterTierA.backend_api_token).toBe('tok_reset_test'); // Preserved credentials!
    expect((await getStorageDiagnostics()).counts.ad_observations).toBe(32); // Preserved collected data!
    expect((await getAllScanTargets()).some((t) => t.id === 'custom-dog-hoodie')).toBe(true);

    // =========================================================================
    // 2. Tier B: Clear Collection Data -> previews unsynced count, wipes local collection stores & checkpoints, keeps settings, custom target & credentials!
    // =========================================================================
    const previewB = await getResetPreviewSummary('clear_collection_data');
    expect(previewB.unsynced_records_count).toBe(16);
    expect(previewB.will_delete.observations).toBe(32);
    expect(previewB.will_delete.credentials).toBe(false);

    await saveSettings({ collector_name: 'Keep My Name After Clear Data' });
    const tierBRes = await executeSafeReset({
      tier: 'clear_collection_data',
      confirmed: true,
      engine,
      syncClient,
      adapter,
    });
    expect(tierBRes.ok).toBe(true);

    const diagAfterB = await getStorageDiagnostics();
    expect(diagAfterB.counts.master_listings).toBe(0);
    expect(diagAfterB.counts.ad_observations).toBe(0);
    expect(diagAfterB.counts.page_scans).toBe(0);
    expect(diagAfterB.counts.scan_runs).toBe(0);
    expect(diagAfterB.counts.scan_tasks).toBe(0);
    expect((await getSettings()).collector_name).toBe('Keep My Name After Clear Data');
    expect((await getSettings()).backend_api_token).toBe('tok_reset_test');
    const targetsAfterB = await getAllScanTargets();
    expect(targetsAfterB.some((t) => t.id === 'custom-dog-hoodie')).toBe(true);
    expect(targetsAfterB.find((t) => t.id === 'clothing-tshirts')?.valid_pages).toBe(0); // Checkpoints cleared!

    // =========================================================================
    // 3. Tier C: Factory Reset WHILE active scan task + alarm + open IndexedDB connection + active Safety Lock exist!
    // =========================================================================
    // Trigger CAPTCHA so safety_lock_active is true, AND create active alarm + queued sync batch + open DB handle
    engine.setSimulationPageProvider(() => buildCaptchaBlockFixtureHtml());
    await engine.startScan({ trigger: 'manual' });
    await engine.processQueueLoop();
    expect((await getRuntimeState()).safety_lock_active).toBe(true);

    await adapter.createAlarm('etsy-ads-scheduler-tick', { periodInMinutes: 5 });
    const extraOpenDbHandle = await getDb(); // Open IndexedDB handle before Factory Reset!
    expect(extraOpenDbHandle.version).toBe(DB_VERSION);

    const previewC = await getResetPreviewSummary('factory_reset');
    expect(previewC.will_delete.custom_targets).toBe(1);
    expect(previewC.will_delete.credentials).toBe(true);
    expect(previewC.safety_lock_will_be_preserved).toBe(true);

    const tierCRes = await executeSafeReset({
      tier: 'factory_reset',
      confirmed: true,
      engine,
      syncClient,
      adapter,
    });
    expect(tierCRes.ok).toBe(true);
    expect(tierCRes.preserved_safety_lock).toBe(true);
    expect(tierCRes.new_collector_id).not.toBe(initialSettings.collector_id);

    // Verify clean new-install state after Factory Reset:
    const postFactoryDb = await getDb();
    expect(postFactoryDb.version).toBe(3);
    const postFactorySettings = await getSettings();
    expect(postFactorySettings.backend_enabled).toBe(false); // Local Only
    expect(postFactorySettings.backend_api_token).toBe(''); // Credentials wiped locally
    expect(postFactorySettings.schedule_mode).toBe('manual'); // Auto Collection OFF
    expect(postFactorySettings.auto_sync_enabled).toBe(false); // Auto Sync OFF
    expect(postFactorySettings.first_run_pending).toBe(true);

    const postFactoryTargets = await getAllScanTargets();
    expect(postFactoryTargets).toHaveLength(19);
    expect(postFactoryTargets.filter((t) => t.enabled)).toHaveLength(10);
    expect(postFactoryTargets.some((t) => t.id === 'custom-dog-hoodie')).toBe(false);

    // Zero stale scheduler alarms & zero auto-started runs
    expect(adapter.alarms.size).toBe(0);
    expect(await getRecentScanRuns(10)).toHaveLength(0);

    // App-owned window storage wiped, while browser cookies & unrelated storage & backend server data remain 100% untouched!
    expect(globalThis.localStorage.getItem('etsy_ads_ui_cache')).toBeNull();
    expect(globalThis.sessionStorage.getItem('etsy_session_tab_cache')).toBeNull();
    expect(globalThis.localStorage.getItem('third_party_unrelated_key')).toBe('must_survive');
    expect(document.cookie).toContain('etsy_user_session=keep_alive_123');
    expect(backend.observationsByKey.size).toBe(16); // Already-synced Merch Research backend data untouched!

    // Safety restriction MUST still be active and block collection until explicitly acknowledged!
    const postFactoryRuntime = await getRuntimeState();
    expect(postFactoryRuntime.safety_lock_active).toBe(true);
    expect(postFactoryRuntime.status).toBe('safety_paused');
    const blockedPostResetStart = await engine.startScan({ trigger: 'manual' });
    expect(blockedPostResetStart.ok).toBe(false);

    // =========================================================================
    // 4. Interrupted Reset Recovery on Browser Restart (`RESET_JOURNAL_STORAGE_KEY`)
    // =========================================================================
    await adapter.setLocalStorage(RESET_JOURNAL_STORAGE_KEY, {
      tier: 'factory_reset',
      started_at: '2026-12-15T08:00:00.000Z',
      step: 'deleting_database',
      preserved_safety: {
        safety_lock_active: true,
        safety_lock_code: 'HTTP_429_RATE_LIMIT',
        safety_block_reason: 'Rate limit active before browser crash during reset',
        safety_locked_at: '2026-12-15T07:59:00.000Z',
      },
    });

    const recovered = await recoverInterruptedResetIfNeeded(adapter);
    expect(recovered).toBe(true);
    expect((await getRuntimeState()).safety_lock_active).toBe(true);
    expect(await adapter.getLocalStorage(RESET_JOURNAL_STORAGE_KEY)).toBeUndefined();
    expect((await getRuntimeState()).safety_lock_code).toBe('HTTP_429_RATE_LIMIT');
    expect(await getAllScanTargets()).toHaveLength(19);
  });
});
