import JSZip from 'jszip';
import { beforeEach, describe, expect, it } from 'vitest';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
import { computeEffectiveMaxPages } from '../../src/engine/adaptive-discovery';
import { ScanEngine } from '../../src/engine/scan-engine';
import {
  buildExportArtifacts,
  buildZipExportBlob,
  buildZipExportBytes,
  triggerExportDownload,
} from '../../src/pipeline/exporter';
import { resetDatabaseForTesting } from '../../src/storage/db';
import {
  enqueueScanTasks,
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getPendingSyncCount,
  getRuntimeState,
  getTaskQueueCounts,
  saveRuntimeState,
  saveScanJobs,
  saveScanRun,
  saveSettings,
  upsertScanTarget,
} from '../../src/storage/repositories';
import {
  buildCaptchaBlockFixtureHtml,
  buildStandardSearchFixtureHtml,
} from '../fixtures/etsy-fixtures';
import { CollectorSyncClient } from '../../src/sync/sync-client';
import { getSyncJob } from '../../src/sync/sync-store';
import { BASE_URL, FakeMerchResearch, TOKEN } from '../support/fake-merch-research';

describe('End-to-End Integration: Scan Engine, Crash Recovery, Export & Backend Sync', () => {
  beforeEach(async () => {
    await resetDatabaseForTesting();
  });

  it('runs multiple rounds (Relevancy + Most Recent), protects fixed Tracking targets & configured_max_pages, exports 7-file ZIP, and syncs idempotently to Backend', async () => {
    const mockAdapter = new MockBrowserAdapter();
    const backend = new FakeMerchResearch();
    const settings = await saveSettings({
      backend_enabled: true,
      backend_base_url: BASE_URL,
      backend_api_token: TOKEN,
      daily_unique_ads_target: 5000,
      daily_page_budget: 25,
      adaptive_discovery_enabled: true,
      enable_most_recent_sort: true,
      default_relevancy_weight: 70,
      default_most_recent_weight: 30,
      sort_allocation_mode: 'page_budget_split',
      adaptive_min_sample_pages: 4,
    });

    // Enable 1 Tracking target (fixed 2 pages) + 1 Discovery target (configured 3 pages -> reaches >=4 valid pages across 2 rounds)
    const targets = await ensureSeedScanTargets();
    for (const t of targets) {
      if (t.id === 'clothing-tshirts') {
        await upsertScanTarget({
          ...t,
          enabled: true,
          scan_mode: 'tracking',
          configured_max_pages: 2,
          max_pages: 2,
          priority: 95,
        });
      } else if (t.id === 'acc-tote-bags') {
        await upsertScanTarget({
          ...t,
          enabled: true,
          scan_mode: 'discovery',
          configured_max_pages: 6,
          max_pages: 6,
          adaptive_allocated_pages: 3,
          priority: 79,
        });
      } else {
        await upsertScanTarget({ ...t, enabled: false });
      }
    }

    const engine = new ScanEngine(mockAdapter);
    engine.setSimulationPageProvider((_url, task) => {
      const baseSeed = task.category_id === 'clothing-tshirts' ? 9_900_100_000_000 : 9_900_200_000_000;
      const sortSeed = task.sort_mode === 'most_recent' ? 50000 : 0;
      const roundDiscoverySeed =
        task.category_id === 'acc-tote-bags' && task.round_number > 1 ? 200000 : 0;
      return buildStandardSearchFixtureHtml(
        task.page_number,
        baseSeed + sortSeed + roundDiscoverySeed,
        16,
        20,
        true
      );
    });

    // === Round 1 ===
    const start1 = await engine.startScan({ trigger: 'manual' });
    expect(start1.ok).toBe(true);
    await engine.processQueueLoop();

    // === Round 2 ===
    const start2 = await engine.startScan({ trigger: 'scheduled' });
    expect(start2.ok).toBe(true);
    await engine.processQueueLoop();

    // Verify Fixed Tracking target config AND Discovery configured_max_pages were NOT overwritten!
    const updatedTargets = await getAllScanTargets();
    const trackingTarget = updatedTargets.find((t) => t.id === 'clothing-tshirts')!;
    const discoveryTarget = updatedTargets.find((t) => t.id === 'acc-tote-bags')!;
    expect(trackingTarget.configured_max_pages).toBe(2);
    expect(trackingTarget.priority).toBe(95);
    expect(trackingTarget.valid_pages).toBe(4);
    expect(discoveryTarget.configured_max_pages).toBe(6); // Preserved user config!
    expect(computeEffectiveMaxPages(discoveryTarget, settings)).toBeGreaterThanOrEqual(4); // Dynamic expansion from 3 -> 4+ after sample size >= 4!

    const reportDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
    }).format(new Date());
    const stats = await getDailyStatsSummary(reportDate);
    expect(stats.valid_pages).toBe(10); // Round 1: 2 + 3 = 5; Round 2: 2 + 3 = 5 -> 10 valid pages
    expect(stats.raw_observations).toBe(160);
    expect(stats.daily_unique_ads).toBeGreaterThanOrEqual(112);

    // === CSV / JSON / Diagnostics / ZIP Export Verification (9 files in V1.2) ===
    const artifacts = await buildExportArtifacts(reportDate);
    expect(Object.keys(artifacts.files)).toHaveLength(9);
    const zipBytes = await buildZipExportBytes(artifacts);
    const zipBlob = await buildZipExportBlob(artifacts);
    expect(zipBlob.size).toBeGreaterThan(200);
    const loadedZip = await JSZip.loadAsync(zipBytes);
    expect(Object.keys(loadedZip.files)).toContain(`etsy_ads_${reportDate}_listings.csv`);
    expect(Object.keys(loadedZip.files)).toContain(`etsy_ads_${reportDate}_manifest.json`);
    expect(Object.keys(loadedZip.files)).toContain(`etsy_ads_${reportDate}_diagnostics.json`);

    const dl = await triggerExportDownload({ reportDate, format: 'zip' }, mockAdapter);
    expect(dl.filename).toBe(`etsy_ads_${reportDate}_bundle.zip`);
    expect(mockAdapter.downloads).toHaveLength(1);

    // === Offline Failure -> Recovery -> Idempotent Backend Sync ===
    let now = Date.now();
    const syncClient = new CollectorSyncClient({
      fetch: backend.fetch,
      adapter: mockAdapter,
      now: () => now,
      sleep: async () => undefined,
    });
    backend.fault = () => ({ status: 503, code: 'store_unavailable' });
    await syncClient.start('manual');
    await syncClient.idle();
    expect(await getSyncJob()).toMatchObject({ active: true, sessions_synced: 0 });
    expect(await getPendingSyncCount()).toBe(160);

    backend.fault = () => undefined;
    now = Date.parse((await getSyncJob())!.next_retry_at!) + 1;
    await syncClient.resumeIfNeeded();
    await syncClient.idle();
    expect(await getSyncJob()).toMatchObject({ active: false, sessions_synced: 2, observations_synced: 160, problem: null });
    expect(await getPendingSyncCount()).toBe(0);
    expect(backend.observations).toBe(160);
    expect(backend.pages.size).toBe(10);
    expect(new Set([...backend.pages.values()].flatMap((page) => page.ads.map((ad) => ad.listing_id))).size).toBe(stats.daily_unique_ads);
  });

  it('recovers orphaned running tasks after browser/service-worker crash, spawns lazy pages, and enforces persistent safety lock on CAPTCHA', async () => {
    const mockAdapter = new MockBrowserAdapter();
    const targets = await ensureSeedScanTargets();
    for (const t of targets) {
      await upsertScanTarget({
        ...t,
        enabled: t.id === 'home-mugs',
        scan_mode: 'tracking',
        configured_max_pages: 3,
        max_pages: 3,
      });
    }

    // Simulate mid-run crash: persist an active run + parent job + initial page-1 task stuck `running`
    const settings = await (await import('../../src/storage/repositories')).getSettings();
    const { buildRoundRunAndTasks } = await import('../../src/engine/scheduler');
    const activeTargets = await getAllScanTargets();

    const { run, jobs, tasks } = buildRoundRunAndTasks({
      targets: activeTargets,
      settings,
      roundNumber: 1,
      reportDate: '2026-12-14',
      trigger: 'manual',
      remainingPageBudget: 50,
    });
    expect(tasks).toHaveLength(1); // Lazy queue: only Page 1 initially!
    await saveScanRun(run);
    await saveScanJobs(jobs);
    tasks[0] = {
      ...tasks[0]!,
      status: 'running',
      attempt_count: 1,
      started_at: new Date(Date.now() - 120_000).toISOString(),
    };
    await enqueueScanTasks(tasks);
    await saveRuntimeState({
      status: 'running',
      active_run_id: run.run_id,
      current_round: 1,
    });

    // New ScanEngine boots after browser restart -> recovers Page 1 and lazily scans Pages 2 & 3!
    const engine2 = new ScanEngine(mockAdapter);
    engine2.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 1600000000, 16, 16, true)
    );

    await engine2.initializeAndRecover();
    await engine2.processQueueLoop();

    const countsAfterRecovery = await getTaskQueueCounts();
    expect(countsAfterRecovery.completed).toBe(3);
    expect(countsAfterRecovery.running).toBe(0);

    // Simulate CAPTCHA page on next round -> enters `safety_paused` with `safety_lock_active = true`
    engine2.setSimulationPageProvider(() => buildCaptchaBlockFixtureHtml());
    await engine2.startScan({ trigger: 'manual' });
    await engine2.processQueueLoop();

    const safetyState = await getRuntimeState();
    expect(safetyState.status).toBe('safety_paused');
    expect(safetyState.safety_lock_active).toBe(true);
    expect(safetyState.safety_block_reason).toContain('CAPTCHA_DETECTED');

    const unconfirmedResume = await engine2.resumeScan(false);
    expect(unconfirmedResume.ok).toBe(false);

    // Operator explicitly acknowledges safety lock & resumes -> the halted round goes on
    engine2.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 1700000000, 16, 16, true)
    );
    const ack = await engine2.acknowledgeSafetyLock(true);
    expect(ack.ok).toBe(true);
    await engine2.processQueueLoop();
    expect((await getRuntimeState()).status).toBe('idle');
    expect((await getRuntimeState()).safety_lock_active).toBe(false);
  });
});
