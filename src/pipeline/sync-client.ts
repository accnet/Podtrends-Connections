import {
  API_CONTRACT_VERSION,
  ObservationBatchUploadResponseSchema,
  type HeartbeatRequest,
  type ObservationBatchUploadRequest,
  type RunReportUploadRequest,
} from '../backend-contract/payloads';
import { getBrowserAdapter } from '../adapters/browser-adapter';
import { getDb } from '../storage/db';
import {
  appendLog,
  getDailyStatsSummary,
  getPendingSyncCount,
  getRuntimeState,
  getScanRun,
  getSettings,
  saveRuntimeState,
  saveScanRun,
} from '../storage/repositories';
import type { AdObservation, SyncBatch } from '../types/schemas';
import { generateId, getTodayReportDate, nowUtcIso } from '../utils/time';

export type FetchLike = typeof fetch;

/**
 * Section 16: Offline-Resilient Batch Sync Client
 *
 * - Chunks unsynced observations respecting BOTH `sync_batch_size` and `sync_max_payload_kb`.
 * - Persists `SyncBatch` checkpoints in IndexedDB before network transmission.
 * - Uses deterministic `Idempotency-Key` headers so retries after network drops never duplicate backend data.
 * - Marks observations as `synced` ONLY after validated 2xx acknowledgement from backend.
 */
export class BackendSyncClient {
  private isSyncing = false;

  constructor(private readonly fetchFn: FetchLike = globalThis.fetch.bind(globalThis)) {}

  private buildHeaders(token: string, collectorId: string, idempotencyKey?: string): HeadersInit {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-API-Version': API_CONTRACT_VERSION,
      'X-Collector-Id': collectorId,
    };
    if (token.trim()) {
      headers['Authorization'] = `Bearer ${token.trim()}`;
    }
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    return headers;
  }

  async syncPendingObservations(): Promise<{
    syncedObservations: number;
    batchesProcessed: number;
    failedBatches: number;
  }> {
    if (this.isSyncing) {
      return { syncedObservations: 0, batchesProcessed: 0, failedBatches: 0 };
    }

    const settings = await getSettings();
    if (!settings.backend_enabled || !settings.backend_base_url.trim()) {
      return { syncedObservations: 0, batchesProcessed: 0, failedBatches: 0 };
    }

    this.isSyncing = true;
    let syncedObservations = 0;
    let batchesProcessed = 0;
    let failedBatches = 0;

    try {
      await this.enqueueUnbatchedObservations(
        settings.sync_batch_size,
        settings.sync_max_payload_kb * 1024
      );

      const db = await getDb();
      const allBatches = await db.getAll('sync_queue');
      const now = nowUtcIso();
      const readyBatches = allBatches
        .filter(
          (b) =>
            (b.status === 'pending' || b.status === 'failed') && b.next_retry_at <= now
        )
        .sort((a, b) => a.created_at.localeCompare(b.created_at));

      const baseUrl = settings.backend_base_url.replace(/\/+$/, '');

      for (const batch of readyBatches) {
        const observations: AdObservation[] = [];
        for (const key of batch.observation_keys) {
          const obs = await db.get('ad_observations', key);
          if (obs && obs.sync_status !== 'synced') {
            observations.push(obs);
          }
        }

        if (observations.length === 0) {
          await db.put('sync_queue', { ...batch, status: 'synced', last_error: null });
          continue;
        }

        await db.put('sync_queue', {
          ...batch,
          status: 'in_flight',
          attempt_count: batch.attempt_count + 1,
        });

        const payload: ObservationBatchUploadRequest = {
          api_version: API_CONTRACT_VERSION,
          batch_id: batch.batch_id,
          idempotency_key: batch.idempotency_key,
          collector_id: settings.collector_id,
          sent_at: nowUtcIso(),
          observations,
        };

        try {
          const resp = await this.fetchFn(
            `${baseUrl}/api/collectors/etsy/ads/observations/batch`,
            {
              method: 'POST',
              headers: this.buildHeaders(
                settings.backend_api_token,
                settings.collector_id,
                batch.idempotency_key
              ),
              body: JSON.stringify(payload),
            }
          );

          if (!resp.ok) {
            throw new Error(`Backend HTTP ${resp.status}`);
          }

          const rawJson = await resp.json();
          const ack = ObservationBatchUploadResponseSchema.parse(rawJson);
          if (!ack.ok) {
            throw new Error('Backend returned ok=false');
          }

          // Atomically mark observations, master listings, and sync batch as synced
          const tx = db.transaction(
            ['ad_observations', 'master_listings', 'sync_queue'],
            'readwrite'
          );
          for (const obs of observations) {
            await tx.objectStore('ad_observations').put({
              ...obs,
              sync_status: 'synced',
            });
            const master = await tx.objectStore('master_listings').get(obs.listing_id);
            if (master) {
              await tx.objectStore('master_listings').put({
                ...master,
                sync_status: 'synced',
              });
            }
          }
          await tx.objectStore('sync_queue').put({
            ...batch,
            status: 'synced',
            attempt_count: batch.attempt_count + 1,
            last_error: null,
          });
          await tx.done;

          syncedObservations += observations.length;
          batchesProcessed += 1;
          await saveRuntimeState({ last_sync_at: nowUtcIso() });
        } catch (err: unknown) {
          failedBatches += 1;
          const errMsg = err instanceof Error ? err.message : String(err);
          const backoffSeconds = Math.min(1800, Math.pow(2, batch.attempt_count + 1) * 15);
          const nextRetry = new Date(Date.now() + backoffSeconds * 1000).toISOString();

          await db.put('sync_queue', {
            ...batch,
            status: 'failed',
            attempt_count: batch.attempt_count + 1,
            next_retry_at: nextRetry,
            last_error: errMsg,
          });

          await appendLog(
            'warn',
            'sync',
            'BATCH_SYNC_RETRY',
            `Batch ${batch.batch_id} sync failed (${errMsg}); retry scheduled at ${nextRetry}`
          );
          // Break early on network/backend outage so remaining batches stay queued cleanly
          break;
        }
      }
    } finally {
      this.isSyncing = false;
    }

    return { syncedObservations, batchesProcessed, failedBatches };
  }

  async syncCompletedRun(runId: string): Promise<boolean> {
    const settings = await getSettings();
    if (!settings.backend_enabled || !settings.backend_base_url.trim()) return false;

    const run = await getScanRun(runId);
    if (!run) return false;

    const baseUrl = settings.backend_base_url.replace(/\/+$/, '');
    const payload: RunReportUploadRequest = {
      api_version: API_CONTRACT_VERSION,
      collector_id: settings.collector_id,
      run,
    };

    try {
      const resp = await this.fetchFn(`${baseUrl}/api/collectors/etsy/ads/runs`, {
        method: 'POST',
        headers: this.buildHeaders(
          settings.backend_api_token,
          settings.collector_id,
          `run_${run.run_id}`
        ),
        body: JSON.stringify(payload),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      await saveScanRun({ ...run, sync_status: 'synced' });
      return true;
    } catch (err: unknown) {
      await appendLog(
        'warn',
        'sync',
        'RUN_SYNC_FAILED',
        `Failed to sync run ${runId}: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  async sendHeartbeat(): Promise<boolean> {
    const settings = await getSettings();
    if (!settings.backend_enabled || !settings.backend_base_url.trim()) return false;

    const state = await getRuntimeState();
    const reportDate = getTodayReportDate(settings.reporting_timezone);
    const [dailyStats, pendingSync] = await Promise.all([
      getDailyStatsSummary(reportDate),
      getPendingSyncCount(),
    ]);

    const payload: HeartbeatRequest = {
      api_version: API_CONTRACT_VERSION,
      collector_id: settings.collector_id,
      collector_name: settings.collector_name,
      browser: getBrowserAdapter().kind,
      engine_status: state.status,
      active_run_id: state.active_run_id,
      pending_sync_count: pendingSync,
      daily_unique_ads: dailyStats.daily_unique_ads,
      pages_scanned_today: dailyStats.pages_scanned,
      sent_at: nowUtcIso(),
    };

    try {
      const baseUrl = settings.backend_base_url.replace(/\/+$/, '');
      const resp = await this.fetchFn(`${baseUrl}/api/collectors/heartbeat`, {
        method: 'POST',
        headers: this.buildHeaders(settings.backend_api_token, settings.collector_id),
        body: JSON.stringify(payload),
      });
      if (!resp.ok) return false;
      await saveRuntimeState({ last_heartbeat_at: nowUtcIso() });
      return true;
    } catch {
      return false;
    }
  }

  private async enqueueUnbatchedObservations(
    maxBatchItems: number,
    maxPayloadBytes: number
  ): Promise<void> {
    const db = await getDb();
    const existingBatches = await db.getAll('sync_queue');
    const alreadyQueuedKeys = new Set<string>();

    for (const b of existingBatches) {
      if (b.status !== 'synced') {
        for (const k of b.observation_keys) {
          alreadyQueuedKeys.add(k);
        }
      }
    }

    const pendingObs = await db.getAllFromIndex(
      'ad_observations',
      'by_sync_status',
      'pending'
    );
    const unbatched = pendingObs.filter((o) => !alreadyQueuedKeys.has(o.idempotency_key));
    if (unbatched.length === 0) return;

    const tx = db.transaction('sync_queue', 'readwrite');
    let currentKeys: string[] = [];
    let currentBytes = 256;

    const flushBatch = async () => {
      if (currentKeys.length === 0) return;
      const firstKey = currentKeys[0]!;
      const lastKey = currentKeys[currentKeys.length - 1]!;
      const deterministicIdem = `idem_${currentKeys.length}_${firstKey}_${lastKey}`;
      const now = nowUtcIso();
      const batch: SyncBatch = {
        batch_id: generateId('bat'),
        idempotency_key: deterministicIdem,
        payload_type: 'observations',
        observation_keys: currentKeys,
        run_id: null,
        status: 'pending',
        attempt_count: 0,
        created_at: now,
        next_retry_at: now,
        last_error: null,
      };
      await tx.store.put(batch);
      currentKeys = [];
      currentBytes = 256;
    };

    for (const obs of unbatched) {
      const approxSize = JSON.stringify(obs).length + 2;
      if (
        currentKeys.length >= maxBatchItems ||
        (currentKeys.length > 0 && currentBytes + approxSize > maxPayloadBytes)
      ) {
        await flushBatch();
      }
      currentKeys.push(obs.idempotency_key);
      currentBytes += approxSize;
    }

    await flushBatch();
    await tx.done;
  }
}
