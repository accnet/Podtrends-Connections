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
  promoteLocalOnlyToReadyForSync,
  saveRuntimeState,
  saveScanRun,
} from '../storage/repositories';
import type { AdObservation, SyncBatch } from '../types/schemas';
import { generateId, getTodayReportDate, nowUtcIso } from '../utils/time';

export type FetchLike = typeof fetch;

/**
 * Section 15: V1.1 Offline-Resilient Batch Sync Client
 *
 * - Distinguishes `local_only`, `ready_to_sync`, `queued`, `uploading`, `synced`, `retry_scheduled`, and `failed`.
 * - Never marks `local_only` observations as failed sync backlog when Backend Sync is disabled.
 * - Supports Partial Batch Success (`ack.rejected_items`) without re-uploading already accepted items.
 * - Enforces bounded retry count (`settings.sync_max_retries`) with exponential backoff.
 */
export class BackendSyncClient {
  private isSyncing = false;
  private isPausedForReset = false;
  private activeSyncPromise: Promise<{
    syncedObservations: number;
    rejectedObservations: number;
    batchesProcessed: number;
    failedBatches: number;
  }> | null = null;

  constructor(private readonly fetchFn: FetchLike = globalThis.fetch.bind(globalThis)) {}

  async quiesceForReset(): Promise<void> {
    this.isPausedForReset = true;
    if (this.activeSyncPromise) {
      await this.activeSyncPromise.catch(() => undefined);
    }
  }

  resumeAfterReset(): void {
    this.isPausedForReset = false;
  }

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
    rejectedObservations: number;
    batchesProcessed: number;
    failedBatches: number;
  }> {
    if (this.isSyncing || this.isPausedForReset) {
      return {
        syncedObservations: 0,
        rejectedObservations: 0,
        batchesProcessed: 0,
        failedBatches: 0,
      };
    }

    this.activeSyncPromise = this.runSyncPendingInternal().finally(() => {
      this.activeSyncPromise = null;
    });
    return this.activeSyncPromise;
  }

  private async runSyncPendingInternal(): Promise<{
    syncedObservations: number;
    rejectedObservations: number;
    batchesProcessed: number;
    failedBatches: number;
  }> {

    const settings = await getSettings();
    if (!settings.backend_enabled || !settings.backend_base_url.trim()) {
      return {
        syncedObservations: 0,
        rejectedObservations: 0,
        batchesProcessed: 0,
        failedBatches: 0,
      };
    }

    this.isSyncing = true;
    let syncedObservations = 0;
    let rejectedObservations = 0;
    let batchesProcessed = 0;
    let failedBatches = 0;

    try {
      // Promote any local_only / legacy pending observations now that backend is enabled
      await promoteLocalOnlyToReadyForSync();

      await this.enqueueUnbatchedObservations(
        settings.sync_batch_size,
        settings.sync_max_payload_kb * 1024,
        settings.sync_max_retries
      );

      const db = await getDb();
      const allBatches = await db.getAll('sync_queue');
      const now = nowUtcIso();
      const readyBatches = allBatches
        .filter(
          (b) =>
            (b.status === 'pending' ||
              b.status === 'queued' ||
              b.status === 'retry_scheduled' ||
              b.status === 'failed') &&
            b.attempt_count < (b.max_attempts ?? settings.sync_max_retries) &&
            b.next_retry_at <= now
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

        // Transition batch & items to `uploading`
        const nextAttempt = batch.attempt_count + 1;
        const preTx = db.transaction(['ad_observations', 'sync_queue'], 'readwrite');
        for (const obs of observations) {
          await preTx.objectStore('ad_observations').put({
            ...obs,
            sync_status: 'uploading',
          });
        }
        await preTx.objectStore('sync_queue').put({
          ...batch,
          status: 'uploading',
          attempt_count: nextAttempt,
        });
        await preTx.done;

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

          const rejectedMap = new Map(
            ack.rejected_items.map((r) => [r.idempotency_key, r.reason])
          );

          const acceptedKeys: string[] = [];
          const rejectedKeys: string[] = [];

          const tx = db.transaction(
            ['ad_observations', 'master_listings', 'sync_queue'],
            'readwrite'
          );
          for (const obs of observations) {
            const rejectReason = rejectedMap.get(obs.idempotency_key);
            if (rejectReason) {
              rejectedKeys.push(obs.idempotency_key);
              await tx.objectStore('ad_observations').put({
                ...obs,
                sync_status: 'failed',
              });
            } else {
              acceptedKeys.push(obs.idempotency_key);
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
          }

          const batchFinalStatus =
            rejectedKeys.length === 0
              ? 'synced'
              : acceptedKeys.length > 0
                ? 'partial'
                : 'failed';

          await tx.objectStore('sync_queue').put({
            ...batch,
            status: batchFinalStatus,
            attempt_count: nextAttempt,
            accepted_keys: [...(batch.accepted_keys ?? []), ...acceptedKeys],
            rejected_keys: rejectedKeys,
            last_error:
              rejectedKeys.length > 0
                ? `${rejectedKeys.length} item(s) rejected by backend validation`
                : null,
          });
          await tx.done;

          syncedObservations += acceptedKeys.length;
          rejectedObservations += rejectedKeys.length;
          batchesProcessed += 1;
          await saveRuntimeState({ last_sync_at: nowUtcIso() });
        } catch (err: unknown) {
          failedBatches += 1;
          const errMsg = err instanceof Error ? err.message : String(err);
          const maxAttempts = batch.max_attempts ?? settings.sync_max_retries;
          const exhausted = nextAttempt >= maxAttempts;

          const backoffSeconds = Math.min(1800, Math.pow(2, nextAttempt) * 15);
          const nextRetry = new Date(Date.now() + backoffSeconds * 1000).toISOString();
          const nextObsStatus = exhausted ? 'failed' : 'retry_scheduled';
          const nextBatchStatus = exhausted ? 'failed' : 'retry_scheduled';

          const errTx = db.transaction(['ad_observations', 'sync_queue'], 'readwrite');
          for (const obs of observations) {
            await errTx.objectStore('ad_observations').put({
              ...obs,
              sync_status: nextObsStatus,
            });
          }
          await errTx.objectStore('sync_queue').put({
            ...batch,
            status: nextBatchStatus,
            attempt_count: nextAttempt,
            next_retry_at: nextRetry,
            last_error: errMsg,
          });
          await errTx.done;

          await appendLog(
            exhausted ? 'error' : 'warn',
            'sync',
            exhausted ? 'BATCH_SYNC_FAILED' : 'BATCH_SYNC_RETRY',
            `Batch ${batch.batch_id} sync ${exhausted ? 'exhausted retries' : 'scheduled retry'} (${errMsg})`
          );
          break;
        }
      }
    } finally {
      this.isSyncing = false;
    }

    return {
      syncedObservations,
      rejectedObservations,
      batchesProcessed,
      failedBatches,
    };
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
      pages_scanned_today: dailyStats.valid_pages,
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
    maxPayloadBytes: number,
    maxRetries: number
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

    const readyObs = await db.getAllFromIndex(
      'ad_observations',
      'by_sync_status',
      'ready_to_sync'
    );
    const unbatched = readyObs.filter((o) => !alreadyQueuedKeys.has(o.idempotency_key));
    if (unbatched.length === 0) return;

    const tx = db.transaction(['sync_queue', 'ad_observations'], 'readwrite');
    let currentObs: AdObservation[] = [];
    let currentBytes = 256;

    const flushBatch = async () => {
      if (currentObs.length === 0) return;
      const keys = currentObs.map((o) => o.idempotency_key);
      const firstKey = keys[0]!;
      const lastKey = keys[keys.length - 1]!;
      const deterministicIdem = `idem_${keys.length}_${firstKey}_${lastKey}`;
      const now = nowUtcIso();
      const batch: SyncBatch = {
        batch_id: generateId('bat'),
        idempotency_key: deterministicIdem,
        payload_type: 'observations',
        observation_keys: keys,
        accepted_keys: [],
        rejected_keys: [],
        run_id: null,
        status: 'queued',
        attempt_count: 0,
        max_attempts: maxRetries,
        created_at: now,
        next_retry_at: now,
        last_error: null,
      };
      await tx.objectStore('sync_queue').put(batch);
      for (const o of currentObs) {
        await tx.objectStore('ad_observations').put({
          ...o,
          sync_status: 'queued',
        });
      }
      currentObs = [];
      currentBytes = 256;
    };

    for (const obs of unbatched) {
      const approxSize = JSON.stringify(obs).length + 2;
      if (
        currentObs.length >= maxBatchItems ||
        (currentObs.length > 0 && currentBytes + approxSize > maxPayloadBytes)
      ) {
        await flushBatch();
      }
      currentObs.push(obs);
      currentBytes += approxSize;
    }

    await flushBatch();
    await tx.done;
  }
}
