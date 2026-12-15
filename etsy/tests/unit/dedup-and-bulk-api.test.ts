import { beforeEach, describe, expect, it } from 'vitest';
import {
  normalizeEtsyBulkBatchResponse,
  planEtsyBulkRefreshBatches,
  type ExistingListingSnapshotMeta,
} from '../../src/backend-contract/bulk-refresh-planner';
import { ingestObservationsBatch } from '../../src/pipeline/deduplicator';
import { resetDatabaseForTesting } from '../../src/storage/db';
import {
  getDailyStatsSummary,
  pruneRetentionData,
  queryMasterListings,
} from '../../src/storage/repositories';
import {
  AdObservationSchema,
  type AdObservation,
  type AdObservationInput,
} from '../../src/types/schemas';

function makeObs(overrides: Partial<AdObservationInput>): AdObservation {
  const runId = overrides.run_id ?? 'run_1';
  const taskId = overrides.task_id ?? 'task_1';
  const listingId = overrides.listing_id ?? '100000001';
  const position = overrides.position ?? 1;

  return AdObservationSchema.parse({
    schema_version: 1,
    idempotency_key: `${runId}:${taskId}:${listingId}:${position}`,
    listing_id: listingId,
    listing_url: `https://www.etsy.com/listing/${listingId}/sample`,
    source_type: 'search',
    category_id: 'clothing-tshirts',
    category_name: 'T-shirts',
    source_url: 'https://www.etsy.com/search?q=t-shirt',
    sort_mode: 'relevancy',
    page_number: 1,
    position,
    ad_position: 1,
    is_ad: true,
    ad_detection_evidence: 'visible_ad_label',
    observed_at: '2026-12-14T08:30:00.000Z',
    report_date: '2026-12-14',
    report_hour: 15,
    market: 'US',
    run_id: runId,
    task_id: taskId,
    collector_id: 'col_test',
    extractor_version: '1.0.0',
    title: 'Vintage Cat Tee',
    shop_id: '5511',
    shop_name: 'CatPrints',
    price_text: '$22.99',
    sync_status: 'pending',
    ...overrides,
  });
}

describe('3-Level Deduplication, Retention Safety & Etsy Bulk API v3 Planner', () => {
  beforeEach(async () => {
    await resetDatabaseForTesting();
  });

  it('enforces Master Listing, Daily Unique, and Observation History deduplication with idempotency', async () => {
    const obsDay1Round1 = [
      makeObs({ listing_id: '100001', run_id: 'r1', task_id: 't1', position: 1 }),
      makeObs({ listing_id: '100002', run_id: 'r1', task_id: 't1', position: 2 }),
    ];

    const res1 = await ingestObservationsBatch(obsDay1Round1);
    expect(res1.insertedObservations).toBe(2);
    expect(res1.newlyAddedToDailyUnique).toBe(2);
    expect(res1.newListingsToSystem).toBe(2);

    // Exact idempotent replay of r1/t1 -> must skip without inflating counts
    const replay = await ingestObservationsBatch(obsDay1Round1);
    expect(replay.insertedObservations).toBe(0);
    expect(replay.skippedIdempotent).toBe(2);

    // Round 2 same day with `most_recent`: 100001 seen again + 100003 brand new
    const obsDay1Round2 = [
      makeObs({
        listing_id: '100001',
        run_id: 'r2',
        task_id: 't2',
        position: 3,
        sort_mode: 'most_recent',
        observed_at: '2026-12-14T11:30:00.000Z',
        report_hour: 18,
      }),
      makeObs({
        listing_id: '100003',
        run_id: 'r2',
        task_id: 't2',
        position: 4,
        sort_mode: 'most_recent',
        observed_at: '2026-12-14T11:30:00.000Z',
        report_hour: 18,
      }),
    ];

    const res2 = await ingestObservationsBatch(obsDay1Round2);
    expect(res2.insertedObservations).toBe(2); // Full observation history preserved!
    expect(res2.newlyAddedToDailyUnique).toBe(1); // Only 100003 is new today
    expect(res2.duplicateObservationsToday).toBe(1); // 100001 was already counted today

    const statsDay1 = await getDailyStatsSummary('2026-12-14');
    expect(statsDay1.raw_ads).toBe(4);
    expect(statsDay1.daily_unique_ads).toBe(3);
    expect(statsDay1.new_listings).toBe(3);
    expect(statsDay1.existing_listings).toBe(0);
    expect(statsDay1.duplicate_ads).toBe(1);
    expect(statsDay1.hourly_observations[15]).toBe(2);
    expect(statsDay1.hourly_observations[18]).toBe(2);

    // Next day (2026-12-15): 100001 appears again -> counts toward Day 2 Daily Unique as Existing Listing!
    await ingestObservationsBatch([
      makeObs({
        listing_id: '100001',
        run_id: 'r3',
        task_id: 't3',
        observed_at: '2026-12-15T02:00:00.000Z',
        report_date: '2026-12-15',
        report_hour: 9,
      }),
    ]);

    const statsDay2 = await getDailyStatsSummary('2026-12-15');
    expect(statsDay2.daily_unique_ads).toBe(1);
    expect(statsDay2.new_listings).toBe(0);
    expect(statsDay2.existing_listings).toBe(1);

    const master = await queryMasterListings({ search: '100001' });
    expect(master.total).toBe(1);
    expect(master.items[0]?.observed_count).toBe(3);
    expect(master.items[0]?.sort_modes).toEqual(['relevancy', 'most_recent']);
  });

  it('never deletes unsynced observations during retention cleanup', async () => {
    const oldPending = makeObs({
      listing_id: '200001',
      run_id: 'old_pending',
      observed_at: '2025-01-01T00:00:00.000Z',
      report_date: '2025-01-01',
      sync_status: 'pending',
    });
    const oldSynced = makeObs({
      listing_id: '200002',
      run_id: 'old_synced',
      observed_at: '2025-01-01T00:00:00.000Z',
      report_date: '2025-01-01',
      sync_status: 'synced',
    });

    await ingestObservationsBatch([oldPending, oldSynced]);
    const pruned = await pruneRetentionData(30, 5000, true);

    expect(pruned.deletedObservations).toBe(1); // Only the synced old record was deleted!
    const remainingOld = await getDailyStatsSummary('2025-01-01');
    expect(remainingOld.raw_ads).toBe(1);
  });

  it('chunks Etsy Bulk API v3 requests to <= 100 IDs, reuses fresh snapshots, and preserves null views', () => {
    const nowIso = '2026-12-14T12:00:00.000Z';
    const existing = new Map<string, ExistingListingSnapshotMeta>([
      [
        '900001',
        {
          listing_id: '900001',
          last_snapshot_at: '2026-12-14T06:00:00.000Z', // Fresh today from Shop Tracking!
          source: 'shop_tracking',
        },
      ],
      [
        '900002',
        {
          listing_id: '900002',
          last_snapshot_at: '2026-12-12T06:00:00.000Z', // Stale (2 days old) -> needs refresh
          source: 'listing_signal',
        },
      ],
    ]);

    const incomingIds = ['900001', '900002'];
    for (let i = 1; i <= 145; i++) {
      incomingIds.push(String(800000 + i));
    }

    const plan = planEtsyBulkRefreshBatches(incomingIds, existing, {
      freshnessWindowHours: 12,
      nowIso,
    });

    expect(plan.skippedFreshIds).toEqual(['900001']);
    expect(plan.toRefreshIds).toHaveLength(146); // 900002 + 145 new IDs
    expect(plan.batches).toHaveLength(2);
    expect(plan.batches[0]).toHaveLength(100);
    expect(plan.batches[1]).toHaveLength(46);

    // Normalize batch response where one listing has views=null and one listing is omitted (inactive)
    const normalized = normalizeEtsyBulkBatchResponse(
      ['900002', '800001', '800002'],
      {
        count: 2,
        results: [
          {
            listing_id: 900002,
            state: 'active',
            views: 1520,
            num_favorers: 94,
            price: { amount: 2599, divisor: 100, currency_code: 'USD' },
          },
          {
            listing_id: 800001,
            state: 'active',
            views: null, // Views omitted/null -> MUST stay null, NOT 0!
            num_favorers: 12,
          },
        ],
      },
      { fetchedAtIso: nowIso }
    );

    expect(normalized.viewsAvailableCount).toBe(1);
    expect(normalized.omittedIds).toEqual(['800002']);

    const snapWithViews = normalized.snapshots.find((s) => s.listing_id === '900002')!;
    expect(snapWithViews.views).toBe(1520);
    expect(snapWithViews.price_decimal).toBe(25.99);

    const snapNullViews = normalized.snapshots.find((s) => s.listing_id === '800001')!;
    expect(snapNullViews.views).toBeNull();
    expect(snapNullViews.num_favorers).toBe(12);
    expect(snapNullViews.enrichment_mode).toBe('favorites_only');

    const snapInactive = normalized.snapshots.find((s) => s.listing_id === '800002')!;
    expect(snapInactive.state).toBe('unavailable_or_inactive');
    expect(snapInactive.views).toBeNull();
    expect(snapInactive.num_favorers).toBeNull();
  });
});
