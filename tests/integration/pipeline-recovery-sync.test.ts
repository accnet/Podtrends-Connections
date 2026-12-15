import JSZip from 'jszip';
import { beforeEach, describe, expect, it } from 'vitest';
import { MerchResearchCollectorBackend } from '../../server/merch-research-adapter/mock-server';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
import { computeEffectiveMaxPages } from '../../src/engine/adaptive-discovery';
import { ScanEngine } from '../../src/engine/scan-engine';
import {
  buildExportArtifacts,
  buildZipExportBlob,
  buildZipExportBytes,
  triggerExportDownload,
} from '../../src/pipeline/exporter';
import { BackendSyncClient } from '../../src/pipeline/sync-client';
import { getDb, resetDatabaseForTesting } from '../../src/storage/db';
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

describe('End-to-End Integration: Scan Engine, Crash Recovery, Export & Backend Sync', () => {
  beforeEach(async () => {
    await resetDatabaseForTesting();
  });

  it('runs multiple rounds (Relevancy + Most Recent), protects fixed Tracking targets & configured_max_pages, exports 7-file ZIP, and syncs idempotently to Backend', async () => {
    const mockAdapter = new MockBrowserAdapter();
    const backend = new MerchResearchCollectorBackend('secret_collector_token_123');

    // Pre-seed 1 fresh snapshot in backend to verify Bulk API v3 skip-fresh logic
    backend.seedExistingSnapshot({
      listing_id: '1400001001',
      last_snapshot_at: new Date().toISOString(),
      source: 'shop_tracking',
    });

    const settings = await saveSettings({
      backend_enabled: true,
      backend_base_url: 'http://merch-research.local',
      backend_api_token: 'secret_collector_token_123',
      daily_unique_ads_target: 5000,
      daily_page_budget: 25,
      adaptive_discovery_enabled: true,
      enable_most_recent_sort: true,
      default_relevancy_weight: 70,
      default_most_recent_weight: 30,
      sort_allocation_mode: 'page_budget_split',
      adaptive_min_sample_pages: 4,
      sync_batch_size: 20,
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
      const baseSeed = task.category_id === 'clothing-tshirts' ? 1400000000 : 1500000000;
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
    let isBackendOffline = true;
    const customFetch: typeof fetch = async (input, init) => {
      if (isBackendOffline) {
        return new Response(JSON.stringify({ error: 'Service Unavailable' }), { status: 503 });
      }
      const urlObj = new URL(String(input));
      const headersRecord: Record<string, string> = {};
      if (init?.headers) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersRecord[k] = v;
        }
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const out = await backend.handleRequest(
        init?.method ?? 'POST',
        urlObj.pathname,
        headersRecord,
        body
      );
      return new Response(JSON.stringify(out.json), { status: out.status });
    };

    const syncClient = new BackendSyncClient(customFetch);

    // Attempt 1 while offline -> 0 synced, all 160 remain protected in retry_scheduled/queued backlog
    const offlineAttempt = await syncClient.syncPendingObservations();
    expect(offlineAttempt.syncedObservations).toBe(0);
    expect(offlineAttempt.failedBatches).toBe(1);
    expect(await getPendingSyncCount()).toBe(160);

    // Reset next_retry_at so retry runs immediately once backend comes back online
    const db = await getDb();
    const batches = await db.getAll('sync_queue');
    for (const b of batches) {
      await db.put('sync_queue', { ...b, next_retry_at: new Date(0).toISOString() });
    }

    isBackendOffline = false;
    const onlineAttempt = await syncClient.syncPendingObservations();
    expect(onlineAttempt.syncedObservations).toBe(160);
    expect(await getPendingSyncCount()).toBe(0);
    expect(backend.observationsByKey.size).toBe(160);

    backend.flushBulkRefreshQueue(false);
    expect(backend.storedSnapshots.size).toBe(stats.daily_unique_ads - 1);
    expect(backend.bulkApiCallCount).toBeGreaterThanOrEqual(2);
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

    // Operator explicitly acknowledges safety lock & resumes -> starts clean round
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
