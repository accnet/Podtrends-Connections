import { getDb } from '../storage/db';
import type {
  AdObservation,
  DailyUniqueListing,
  MasterListing,
} from '../types/schemas';

export interface BatchIngestionResult {
  insertedObservations: number;
  skippedIdempotent: number;
  uniqueInBatch: number;
  newlyAddedToDailyUnique: number;
  newListingsToSystem: number;
  existingListings: number;
  duplicateObservationsToday: number;
}

/**
 * Atomically ingests a batch of AdObservations into IndexedDB across:
 * 1. `ad_observations` (full observation history, idempotent by `idempotency_key`)
 * 2. `master_listings` (global listing deduplication)
 * 3. `daily_unique_listings` (daily unique ads deduplication per report_date)
 */
export async function ingestObservationsBatch(
  observations: AdObservation[]
): Promise<BatchIngestionResult> {
  if (observations.length === 0) {
    return {
      insertedObservations: 0,
      skippedIdempotent: 0,
      uniqueInBatch: 0,
      newlyAddedToDailyUnique: 0,
      newListingsToSystem: 0,
      existingListings: 0,
      duplicateObservationsToday: 0,
    };
  }

  const db = await getDb();
  const tx = db.transaction(
    ['ad_observations', 'master_listings', 'daily_unique_listings'],
    'readwrite'
  );

  const obsStore = tx.objectStore('ad_observations');
  const masterStore = tx.objectStore('master_listings');
  const dailyStore = tx.objectStore('daily_unique_listings');

  let insertedObservations = 0;
  let skippedIdempotent = 0;
  let newlyAddedToDailyUnique = 0;
  let newListingsToSystem = 0;
  let existingListings = 0;
  let duplicateObservationsToday = 0;
  const batchUniqueIds = new Set<string>();

  for (const obs of observations) {
    // 1. Idempotency check on observation history
    const existingObs = await obsStore.get(obs.idempotency_key);
    if (existingObs) {
      skippedIdempotent += 1;
      continue;
    }

    await obsStore.put(obs);
    insertedObservations += 1;
    batchUniqueIds.add(obs.listing_id);

    // 2. Master listing deduplication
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
        first_seen_at: obs.observed_at,
        last_seen_at: obs.observed_at,
        first_report_date: obs.report_date,
        last_report_date: obs.report_date,
        observed_count: 1,
        categories: [obs.category_id],
        category_names: [obs.category_name],
        sort_modes: [obs.sort_mode],
        sync_status: 'pending',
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

      const updated: MasterListing = {
        ...existingMaster,
        listing_url: obs.listing_url || existingMaster.listing_url,
        title: obs.title ?? existingMaster.title,
        shop_id: obs.shop_id ?? existingMaster.shop_id,
        shop_name: obs.shop_name ?? existingMaster.shop_name,
        price_text: obs.price_text ?? existingMaster.price_text,
        last_seen_at:
          obs.observed_at > existingMaster.last_seen_at
            ? obs.observed_at
            : existingMaster.last_seen_at,
        last_report_date:
          obs.report_date > existingMaster.last_report_date
            ? obs.report_date
            : existingMaster.last_report_date,
        observed_count: existingMaster.observed_count + 1,
        categories,
        category_names: categoryNames,
        sort_modes: sortModes,
      };
      await masterStore.put(updated);
    }

    // 3. Daily unique deduplication
    const dailyKey = `${obs.report_date}:${obs.listing_id}`;
    const existingDaily = await dailyStore.get(dailyKey);

    if (!existingDaily) {
      const dailyEntry: DailyUniqueListing = {
        key: dailyKey,
        report_date: obs.report_date,
        listing_id: obs.listing_id,
        is_new_to_system: isNewToSystem,
        first_observed_at: obs.observed_at,
        last_observed_at: obs.observed_at,
        observations_today: 1,
        category_id: obs.category_id,
        category_name: obs.category_name,
        sort_mode: obs.sort_mode,
      };
      await dailyStore.put(dailyEntry);
      newlyAddedToDailyUnique += 1;
      if (isNewToSystem) {
        newListingsToSystem += 1;
      } else {
        existingListings += 1;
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

  await tx.done;

  return {
    insertedObservations,
    skippedIdempotent,
    uniqueInBatch: batchUniqueIds.size,
    newlyAddedToDailyUnique,
    newListingsToSystem,
    existingListings,
    duplicateObservationsToday,
  };
}
