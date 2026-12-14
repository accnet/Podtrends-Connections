import http from 'node:http';
import {
  HeartbeatRequestSchema,
  ObservationBatchUploadRequestSchema,
  RunReportUploadRequestSchema,
  type ObservationBatchUploadResponse,
} from '../../src/backend-contract/payloads';
import {
  normalizeEtsyBulkBatchResponse,
  planEtsyBulkRefreshBatches,
  type ExistingListingSnapshotMeta,
  type NormalizedListingSnapshot,
} from '../../src/backend-contract/bulk-refresh-planner';

/**
 * In-memory Reference Merch Research Backend Service
 * Used for both integration testing (`handleCollectorApiRequest`) and standalone HTTP mock server.
 */
export class MerchResearchCollectorBackend {
  public readonly processedIdempotencyKeys = new Map<
    string,
    ObservationBatchUploadResponse
  >();
  public readonly observationsByKey = new Map<string, unknown>();
  public readonly masterListingIds = new Set<string>();
  public readonly snapshotIndex = new Map<string, ExistingListingSnapshotMeta>();
  public readonly storedSnapshots = new Map<string, NormalizedListingSnapshot>();
  public readonly runs = new Map<string, unknown>();
  public readonly heartbeats: unknown[] = [];
  public bulkApiCallCount = 0;

  constructor(private readonly expectedToken?: string) {}

  seedExistingSnapshot(meta: ExistingListingSnapshotMeta): void {
    this.snapshotIndex.set(meta.listing_id, meta);
    this.masterListingIds.add(meta.listing_id);
  }

  private checkAuth(authHeader?: string): boolean {
    if (!this.expectedToken) return true;
    return authHeader === `Bearer ${this.expectedToken}`;
  }

  async handleRequest(
    method: string,
    pathname: string,
    headers: Record<string, string | undefined>,
    body: unknown
  ): Promise<{ status: number; json: unknown }> {
    if (!this.checkAuth(headers['authorization'] ?? headers['Authorization'])) {
      return { status: 401, json: { ok: false, error: 'Unauthorized collector token' } };
    }

    if (
      method === 'POST' &&
      (pathname === '/api/collectors/etsy/ads/observations/batch' ||
        pathname === '/api/v1/collectors/etsy/ads/observations/batch')
    ) {
      const parsed = ObservationBatchUploadRequestSchema.safeParse(body);
      if (!parsed.success) {
        return {
          status: 400,
          json: { ok: false, error: 'Validation failed', issues: parsed.error.issues },
        };
      }

      const req = parsed.data;
      const idemHeader =
        headers['idempotency-key'] ?? headers['Idempotency-Key'] ?? req.idempotency_key;

      // Idempotent replay protection
      const cached = this.processedIdempotencyKeys.get(idemHeader);
      if (cached) {
        return { status: 200, json: cached };
      }

      let acceptedCount = 0;
      let dedupedCount = 0;
      const incomingListingIds: string[] = [];
      const newListingsSet = new Set<string>();

      for (const obs of req.observations) {
        incomingListingIds.push(obs.listing_id);
        if (!this.masterListingIds.has(obs.listing_id)) {
          this.masterListingIds.add(obs.listing_id);
          newListingsSet.add(obs.listing_id);
        }

        if (this.observationsByKey.has(obs.idempotency_key)) {
          dedupedCount += 1;
        } else {
          this.observationsByKey.set(obs.idempotency_key, obs);
          acceptedCount += 1;
        }
      }

      // Plan Etsy Bulk API v3 refresh jobs (<= 100 IDs/batch, reusing fresh snapshots)
      const refreshPlan = planEtsyBulkRefreshBatches(
        incomingListingIds,
        this.snapshotIndex,
        { freshnessWindowHours: 12 }
      );

      const nowIso = new Date().toISOString();

      // Simulate Bulk API v3 worker execution per 100-ID batch
      for (const batchIds of refreshPlan.batches) {
        this.bulkApiCallCount += 1;
        const mockApiResponse = {
          count: batchIds.length,
          results: batchIds.map((id, idx) => ({
            listing_id: Number(id),
            state: 'active',
            shop_id: 50000 + (idx % 20),
            title: `Enriched Etsy Listing #${id}`,
            price: { amount: 2499, divisor: 100, currency_code: 'USD' },
            views: idx % 7 === 0 ? null : 350 + idx * 12, // Exercises nullable views rule!
            num_favorers: 18 + idx * 3,
            taxonomy_id: 482,
            creation_timestamp: 1730000000,
            tags: ['pod', 'graphic tee', 'gift'],
            images: [{ url_570xN: `https://i.etsystatic.com/mock/${id}_570xN.jpg` }],
          })),
        };

        const normalized = normalizeEtsyBulkBatchResponse(batchIds, mockApiResponse, {
          isNewListingMap: newListingsSet,
          fetchedAtIso: nowIso,
        });

        for (const snap of normalized.snapshots) {
          this.storedSnapshots.set(snap.listing_id, snap);
          this.snapshotIndex.set(snap.listing_id, {
            listing_id: snap.listing_id,
            last_snapshot_at: nowIso,
            source: 'ads_collector',
          });
        }
      }

      const response: ObservationBatchUploadResponse = {
        ok: true,
        batch_id: req.batch_id,
        idempotency_key: idemHeader,
        accepted_count: acceptedCount,
        deduped_count: dedupedCount,
        unique_listing_ids: refreshPlan.incomingUniqueIds.length,
        queued_for_bulk_refresh: refreshPlan.toRefreshIds.length,
        skipped_fresh_snapshots: refreshPlan.skippedFreshIds.length,
        server_timestamp: nowIso,
      };

      this.processedIdempotencyKeys.set(idemHeader, response);
      return { status: 200, json: response };
    }

    if (
      method === 'POST' &&
      (pathname === '/api/collectors/etsy/ads/runs' ||
        pathname === '/api/v1/collectors/etsy/ads/runs')
    ) {
      const parsed = RunReportUploadRequestSchema.safeParse(body);
      if (!parsed.success) {
        return { status: 400, json: { ok: false, error: 'Invalid run payload' } };
      }
      this.runs.set(parsed.data.run.run_id, parsed.data.run);
      return { status: 200, json: { ok: true, run_id: parsed.data.run.run_id } };
    }

    if (
      method === 'POST' &&
      (pathname === '/api/collectors/heartbeat' ||
        pathname === '/api/v1/collectors/heartbeat')
    ) {
      const parsed = HeartbeatRequestSchema.safeParse(body);
      if (!parsed.success) {
        return { status: 400, json: { ok: false, error: 'Invalid heartbeat payload' } };
      }
      this.heartbeats.push(parsed.data);
      return { status: 200, json: { ok: true, server_timestamp: new Date().toISOString() } };
    }

    return { status: 404, json: { ok: false, error: `Unknown endpoint ${pathname}` } };
  }
}

export function startMockBackendHttpServer(port = 8787, token?: string): http.Server {
  const service = new MerchResearchCollectorBackend(token);
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Version, X-Collector-Id, Idempotency-Key'
    );
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown = {};
      try {
        parsedBody = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        return;
      }

      const urlObj = new URL(req.url ?? '/', `http://localhost:${port}`);
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k] = Array.isArray(v) ? v[0] : v;
      }

      void service
        .handleRequest(req.method ?? 'GET', urlObj.pathname, headers, parsedBody)
        .then((result) => {
          res.writeHead(result.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result.json));
        });
    });
  });

  server.listen(port);
  return server;
}
