import JSZip from 'jszip';
import { beforeEach, describe, expect, it } from 'vitest';
import { MerchResearchCollectorBackend } from '../../server/merch-research-adapter/mock-server';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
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
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getPendingSyncCount,
  getRuntimeState,
  getTaskQueueCounts,
  saveRuntimeState,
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

  it('runs multiple rounds (Relevancy + Most Recent), protects fixed Tracking targets, exports ZIP, and syncs idempotently to Backend', async () => {
    const mockAdapter = new MockBrowserAdapter();
    const backend = new MerchResearchCollectorBackend('secret_collector_token_123');

    // Pre-seed 1 fresh snapshot in backend to verify Bulk API v3 skip-fresh logic
    backend.seedExistingSnapshot({
      listing_id: '1400001001',
      last_snapshot_at: new Date().toISOString(),
      source: 'shop_tracking',
    });

    await saveSettings({
      backend_enabled: true,
      backend_base_url: 'http://merch-research.local',
      backend_api_token: 'secret_collector_token_123',
      daily_unique_ads_target: 5000,
      daily_page_budget: 20,
      sync_batch_size: 20,
    });

    // Enable just 2 targets (1 Tracking + 1 Discovery, 2 pages each) for fast deterministic E2E verification
    const targets = await ensureSeedScanTargets();
    for (const t of targets) {
      if (t.id === 'clothing-tshirts') {
        await upsertScanTarget({ ...t, enabled: true, scan_mode: 'tracking', max_pages: 2, priority: 95 });
      } else if (t.id === 'acc-tote-bags') {
        await upsertScanTarget({ ...t, enabled: true, scan_mode: 'discovery', max_pages: 2, priority: 79 });
      } else {
        await upsertScanTarget({ ...t, enabled: false });
      }
    }

    const engine = new ScanEngine(mockAdapter);
    engine.setSimulationPageProvider((_url, task) => {
      const baseSeed = task.category_id === 'clothing-tshirts' ? 1400000000 : 1500000000;
      const sortSeed = task.sort_mode === 'most_recent' ? 50000 : 0;
      return buildStandardSearchFixtureHtml(task.page_number, baseSeed + sortSeed, 16, 20, true);
    });

    // === Round 1 (Relevancy) ===
    const start1 = await engine.startScan({ trigger: 'manual' });
    expect(start1.ok).toBe(true);
    await engine.processQueueLoop();

    // === Round 2 (Most Recent) ===
    const start2 = await engine.startScan({ trigger: 'scheduled' });
    expect(start2.ok).toBe(true);
    await engine.processQueueLoop();

    // Verify Fixed Tracking target config was NOT altered by Adaptive Discovery
    const updatedTargets = await getAllScanTargets();
    const trackingTarget = updatedTargets.find((t) => t.id === 'clothing-tshirts')!;
    const discoveryTarget = updatedTargets.find((t) => t.id === 'acc-tote-bags')!;
    expect(trackingTarget.max_pages).toBe(2);
    expect(trackingTarget.priority).toBe(95);
    expect(trackingTarget.pages_scanned).toBe(4);
    expect(discoveryTarget.max_pages).toBeGreaterThanOrEqual(3); // Expanded adaptively due to high new yield!

    // Round 1: 2 (tracking) + 2 (discovery, expands max_pages 2 -> 4) = 4 pages
    // Round 2: 2 (tracking, stays 2) + 4 (discovery, using expanded max_pages=4) = 6 pages
    // Total = 10 pages * 16 ads/page = 160 unique ads
    const reportDate = (await getAllScanTargets())[0]
      ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date())
      : '2026-12-14';
    const stats = await getDailyStatsSummary(reportDate);
    expect(stats.pages_scanned).toBe(10);
    expect(stats.raw_ads).toBe(160);
    expect(stats.daily_unique_ads).toBe(160);

    // === CSV / JSON / ZIP Export Verification ===
    const artifacts = await buildExportArtifacts(reportDate);
    expect(Object.keys(artifacts.files)).toHaveLength(6);
    const zipBytes = await buildZipExportBytes(artifacts);
    const zipBlob = await buildZipExportBlob(artifacts);
    expect(zipBlob.size).toBeGreaterThan(200);
    const loadedZip = await JSZip.loadAsync(zipBytes);
    expect(Object.keys(loadedZip.files)).toContain(`etsy_ads_${reportDate}_listings.csv`);
    expect(Object.keys(loadedZip.files)).toContain(`etsy_ads_${reportDate}_manifest.json`);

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

    // Attempt 1 while offline -> 0 synced, all 160 remain protected in pending state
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

    // Flush remaining <100 tail IDs in backend Bulk Refresh Worker queue
    backend.flushBulkRefreshQueue(false);

    // 160 unique IDs minus 1 fresh Shop Tracking snapshot (`1400001001`) = 159 refreshed across 2 batches (100 + 59)!
    expect(backend.storedSnapshots.size).toBe(159);
    expect(backend.bulkApiCallCount).toBe(2);
  });

  it('recovers orphaned running tasks after browser/service-worker crash and halts safely on CAPTCHA', async () => {
    const mockAdapter = new MockBrowserAdapter();
    const targets = await ensureSeedScanTargets();
    for (const t of targets) {
      await upsertScanTarget({
        ...t,
        enabled: t.id === 'home-mugs',
        max_pages: 3,
      });
    }

    // Simulate mid-run crash: persist an active run + 3 tasks where task #1 was stuck `running` when browser terminated
    const settings = await (await import('../../src/storage/repositories')).getSettings();
    const { buildRoundRunAndTasks } = await import('../../src/engine/scheduler');
    const { enqueueScanTasks, saveScanRun } = await import('../../src/storage/repositories');
    const activeTargets = await getAllScanTargets();

    const { run, tasks } = buildRoundRunAndTasks({
      targets: activeTargets,
      settings,
      roundNumber: 1,
      reportDate: '2026-12-14',
      trigger: 'manual',
      remainingPageBudget: 50,
    });
    await saveScanRun(run);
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

    // New ScanEngine boots after browser restart
    const engine2 = new ScanEngine(mockAdapter);
    engine2.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 1600000000, 16, 16, true)
    );

    await engine2.initializeAndRecover();
    await engine2.processQueueLoop();

    const countsAfterRecovery = await getTaskQueueCounts();
    expect(countsAfterRecovery.completed).toBe(3);
    expect(countsAfterRecovery.running).toBe(0);

    // Now simulate CAPTCHA page on next round -> must enter `paused_safety` and reject unconfirmed resume
    engine2.setSimulationPageProvider(() => buildCaptchaBlockFixtureHtml());
    await engine2.startScan({ trigger: 'manual' });
    await engine2.processQueueLoop();

    const safetyState = await getRuntimeState();
    expect(safetyState.status).toBe('paused_safety');
    expect(safetyState.safety_block_reason).toContain('CAPTCHA_DETECTED');

    const unconfirmedResume = await engine2.resumeScan(false);
    expect(unconfirmedResume.ok).toBe(false);

    // Operator confirms access & switches back to clean page -> resumes cleanly
    engine2.setSimulationPageProvider((_url, task) =>
      buildStandardSearchFixtureHtml(task.page_number, 1700000000, 16, 16, true)
    );
    const confirmedResume = await engine2.resumeScan(true);
    expect(confirmedResume.ok).toBe(true);
    await engine2.processQueueLoop();
    expect((await getRuntimeState()).status).toBe('idle');
  });
});
