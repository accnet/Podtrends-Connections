import { createEmptyDailyRollup, getDb } from '../storage/db';
import type {
  AdObservation,
  DailyUniqueListing,
  ExtractionOutcome,
  MasterListing,
  SyncStatus,
} from '../types/schemas';
import { nowUtcIso } from '../utils/time';

export interface BatchIngestionResult {
  insertedObservations: number;
  skippedIdempotent: number;
  uniqueInBatch: number;
  newlyAddedToRoundUnique: number;
  newlyAddedToDailyUnique: number;
  newListingsToSystem: number;
  existingListings: number;
  duplicateObservationsToday: number;
  uniqueShopsInBatch: number;
}

/**
 * Atomically ingests a batch of AdObservations into IndexedDB across 5 stores:
 * 1. `ad_observations` (full observation history, idempotent by `idempotency_key`)
 * 2. `master_listings` (global listing deduplication + `observed_days_count` + passive `image_url`)
 * 3. `daily_unique_listings` (daily unique ads deduplication per `report_date`)
 * 4. `run_unique_index` (exact `Round Unique Ads` deduplication per `run_id`)
 * 5. `daily_rollups` (O(1) pre-aggregated daily & hourly statistics)
 */
export async function ingestObservationsBatch(
  observations: AdObservation[],
  options?: { defaultSyncStatus?: SyncStatus }
): Promise<BatchIngestionResult> {
  if (observations.length === 0) {
    return {
      insertedObservations: 0,
      skippedIdempotent: 0,
      uniqueInBatch: 0,
      newlyAddedToRoundUnique: 0,
      newlyAddedToDailyUnique: 0,
      newListingsToSystem: 0,
      existingListings: 0,
      duplicateObservationsToday: 0,
      uniqueShopsInBatch: 0,
    };
  }

  const db = await getDb();
  const tx = db.transaction(
    [
      'ad_observations',
      'master_listings',
      'daily_unique_listings',
      'run_unique_index',
      'daily_rollups',
    ],
    'readwrite'
  );

  const obsStore = tx.objectStore('ad_observations');
  const masterStore = tx.objectStore('master_listings');
  const dailyStore = tx.objectStore('daily_unique_listings');
  const runUniqStore = tx.objectStore('run_unique_index');
  const rollupStore = tx.objectStore('daily_rollups');

  let insertedObservations = 0;
  let skippedIdempotent = 0;
  let newlyAddedToRoundUnique = 0;
  let newlyAddedToDailyUnique = 0;
  let newListingsToSystem = 0;
  let existingListings = 0;
  let duplicateObservationsToday = 0;
  const batchUniqueIds = new Set<string>();
  const batchShops = new Set<string>();

  const rollupCache = new Map<string, Awaited<ReturnType<typeof rollupStore.get>>>();

  for (const rawObs of observations) {
    const effectiveSync: SyncStatus =
      options?.defaultSyncStatus ?? rawObs.sync_status ?? 'local_only';
    const obs: AdObservation = { ...rawObs, sync_status: effectiveSync };

    // 1. Idempotency check on observation history
    const existingObs = await obsStore.get(obs.idempotency_key);
    if (existingObs) {
      skippedIdempotent += 1;
      continue;
    }

    await obsStore.put(obs);
    insertedObservations += 1;
    batchUniqueIds.add(obs.listing_id);
    if (obs.shop_id || obs.shop_name) {
      batchShops.add(obs.shop_id ?? obs.shop_name!);
    }

    // Load or initialize daily_rollup for obs.report_date
    let rollup = rollupCache.get(obs.report_date);
    if (!rollup) {
      rollup =
        (await rollupStore.get(obs.report_date)) ??
        createEmptyDailyRollup(obs.report_date);
      rollupCache.set(obs.report_date, rollup);
    }

    rollup.raw_observations += 1;
    const h = obs.report_hour >= 0 && obs.report_hour < 24 ? obs.report_hour : 0;
    rollup.hourly_observations[h] = (rollup.hourly_observations[h] ?? 0) + 1;

    // 2. Round Unique check (`run_id:listing_id`)
    const runUniqKey = `${obs.run_id}:${obs.listing_id}`;
    const existingRunUniq = await runUniqStore.get(runUniqKey);
    if (!existingRunUniq) {
      await runUniqStore.put({
        key: runUniqKey,
        run_id: obs.run_id,
        listing_id: obs.listing_id,
        first_observed_at: obs.observed_at,
      });
      newlyAddedToRoundUnique += 1;
    }

    // 3. Daily Unique check (`report_date:listing_id`)
    const dailyKey = `${obs.report_date}:${obs.listing_id}`;
    const existingDaily = await dailyStore.get(dailyKey);
    const isFirstSeenToday = !existingDaily;

    // 4. Master Listing deduplication
    const existingMaster = await masterStore.get(obs.listing_id);
    const isNewToSystem = !existingMaster;

    if (!existingMaster) {
      const created: MasterListing = {
        listing_id: obs.listing_id,
        listing_url: obs.listing_url,
        title: obs.title ?? null,
        shop_id: obs.shop_id ?? null,
        shop_name: obs.shop_name ?? null,
        price_text: obs.price_text ?? null,
        image_url: obs.image_url ?? null,
        first_seen_at: obs.observed_at,
        last_seen_at: obs.observed_at,
        first_report_date: obs.report_date,
        last_report_date: obs.report_date,
        observed_count: 1,
        observed_days_count: 1,
        categories: [obs.category_id],
        category_names: [obs.category_name],
        sort_modes: [obs.sort_mode],
        sync_status: effectiveSync,
      };
      await masterStore.put(created);
    } else {
      const categories = existingMaster.categories.includes(obs.category_id)
        ? existingMaster.categories
        : [...existingMaster.categories, obs.category_id];
      const categoryNames = existingMaster.category_names.includes(obs.category_name)
        ? existingMaster.category_names
        : [...existingMaster.category_names, obs.category_name];
      const sortModes = existingMaster.sort_modes.includes(obs.sort_mode)
        ? existingMaster.sort_modes
        : [...existingMaster.sort_modes, obs.sort_mode];

      const prevDays = existingMaster.observed_days_count ?? 1;
      const nextDays = isFirstSeenToday ? prevDays + 1 : prevDays;

      const updated: MasterListing = {
        ...existingMaster,
        listing_url: obs.listing_url || existingMaster.listing_url,
        title: obs.title ?? existingMaster.title,
        shop_id: obs.shop_id ?? existingMaster.shop_id,
        shop_name: obs.shop_name ?? existingMaster.shop_name,
        price_text: obs.price_text ?? existingMaster.price_text,
        image_url: obs.image_url ?? existingMaster.image_url ?? null,
        last_seen_at:
          obs.observed_at > existingMaster.last_seen_at
            ? obs.observed_at
            : existingMaster.last_seen_at,
        last_report_date:
          obs.report_date > existingMaster.last_report_date
            ? obs.report_date
            : existingMaster.last_report_date,
        observed_count: existingMaster.observed_count + 1,
        observed_days_count: nextDays,
        categories,
        category_names: categoryNames,
        sort_modes: sortModes,
        sync_status:
          existingMaster.sync_status === 'synced' && effectiveSync === 'ready_to_sync'
            ? 'ready_to_sync'
            : existingMaster.sync_status,
      };
      await masterStore.put(updated);
    }

    if (isFirstSeenToday) {
      const dailyEntry: DailyUniqueListing = {
        key: dailyKey,
        report_date: obs.report_date,
        listing_id: obs.listing_id,
        is_new_to_system: isNewToSystem,
        first_observed_at: obs.observed_at,
        last_observed_at: obs.observed_at,
        observations_today: 1,
        first_run_id: obs.run_id,
        category_id: obs.category_id,
        category_name: obs.category_name,
        sort_mode: obs.sort_mode,
      };
      await dailyStore.put(dailyEntry);
      newlyAddedToDailyUnique += 1;

      rollup.daily_unique_ads += 1;
      rollup.hourly_unique_ads[h] = (rollup.hourly_unique_ads[h] ?? 0) + 1;

      if (isNewToSystem) {
        newListingsToSystem += 1;
        rollup.new_master_listings += 1;
      } else {
        existingListings += 1;
        rollup.existing_master_listings += 1;
      }
    } else {
      await dailyStore.put({
        ...existingDaily,
        last_observed_at: obs.observed_at,
        observations_today: existingDaily.observations_today + 1,
      });
      duplicateObservationsToday += 1;
    }
  }

  // Persist updated daily rollups
  const now = nowUtcIso();
  for (const rollup of rollupCache.values()) {
    if (!rollup) continue;
    rollup.duplicate_observations = Math.max(
      0,
      rollup.raw_observations - rollup.daily_unique_ads
    );
    rollup.updated_at = now;
    await rollupStore.put(rollup);
  }

  await tx.done;

  return {
    insertedObservations,
    skippedIdempotent,
    uniqueInBatch: batchUniqueIds.size,
    newlyAddedToRoundUnique,
    newlyAddedToDailyUnique,
    newListingsToSystem,
    existingListings,
    duplicateObservationsToday,
    uniqueShopsInBatch: batchShops.size,
  };
}

/**
 * Records a page attempt outcome into the O(1) `daily_rollups` store so
 * `attempted_pages`, `valid_pages`, `pages_with_ads`, `zero_ads_pages`,
 * `restricted_pages`, and `extraction_errors` stay 100% consistent across all screens.
 */
export async function recordPageOutcomeInDailyRollup(
  reportDate: string,
  outcome: ExtractionOutcome,
  skippedDelta = 0
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('daily_rollups', 'readwrite');
  const rollup =
    (await tx.store.get(reportDate)) ?? createEmptyDailyRollup(reportDate);

  if (skippedDelta > 0) {
    rollup.skipped_tasks += skippedDelta;
  } else {
    rollup.attempted_pages += 1;
    if (outcome === 'SUCCESS_WITH_ADS') {
      rollup.valid_pages += 1;
      rollup.pages_with_ads += 1;
    } else if (outcome === 'SUCCESS_ZERO_ADS') {
      rollup.valid_pages += 1;
      rollup.zero_ads_pages += 1;
    } else if (outcome === 'CAPTCHA_DETECTED' || outcome === 'ACCESS_RESTRICTED') {
      rollup.restricted_pages += 1;
    } else {
      rollup.extraction_errors += 1;
    }
  }

  rollup.updated_at = nowUtcIso();
  await tx.store.put(rollup);
  await tx.done;
}
