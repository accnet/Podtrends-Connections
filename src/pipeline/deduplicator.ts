import { isSafeProductImageUrl } from '../extractor/image-extractor';
import type { ExtractedCardResult } from '../extractor/strategies';
import { createEmptyDailyRollup, getDb } from '../storage/db';
import type {
  AdObservation,
  AdObservationInput,
  DailyUniqueListing,
  ExtractionOutcome,
  ImageSource,
  MasterListing,
  PageScanRecord,
  SyncStatus,
} from '../types/schemas';
import { AdObservationSchema } from '../types/schemas';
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
  imagesCapturedInBatch: number;
  newUniqueWithImage: number;
}

const MAX_STORED_IMAGES_PER_LISTING = 12;

/**
 * Section 9 Image Merge Rules:
 * - Deduplicates image URLs preserving priority (`primary_image_url` first).
 * - Filters out any unsafe or placeholder URL via `isSafeProductImageUrl`.
 * - NEVER overwrites an existing valid `primary_image_url` with `null` or a placeholder.
 */
export function mergeListingImageMetadata(
  existing: MasterListing | undefined,
  card: ExtractedCardResult | undefined,
  obsImageFallback: string | null | undefined,
  observedAtIso: string
): {
  primary_image_url: string | null;
  image_url: string | null;
  image_urls: string[];
  image_width: number | null;
  image_height: number | null;
  image_source: ImageSource | null;
  image_observed_at: string | null;
} {
  const existingPrimary =
    existing?.primary_image_url && isSafeProductImageUrl(existing.primary_image_url)
      ? existing.primary_image_url
      : existing?.image_url && isSafeProductImageUrl(existing.image_url)
        ? existing.image_url
        : null;

  const existingUrls = (existing?.image_urls ?? []).filter((u) =>
    isSafeProductImageUrl(u)
  );

  const incomingCandidates: string[] = [];
  if (card?.primary_image_url && isSafeProductImageUrl(card.primary_image_url)) {
    incomingCandidates.push(card.primary_image_url);
  }
  if (card?.image_urls) {
    for (const u of card.image_urls) {
      if (isSafeProductImageUrl(u)) incomingCandidates.push(u);
    }
  }
  if (obsImageFallback && isSafeProductImageUrl(obsImageFallback)) {
    incomingCandidates.push(obsImageFallback);
  }

  // Deduplicate: incoming high-res primary takes lead if valid, otherwise keep existing valid primary!
  const mergedSet = new Set<string>();
  const incomingPrimary = incomingCandidates[0] ?? null;

  // Prefer higher-resolution incoming image if available, else keep existingPrimary (never null out!)
  const incomingWidth = card?.image_width ?? null;
  const existingWidth = existing?.image_width ?? null;

  let chosenPrimary: string | null;
  let chosenWidth: number | null;
  let chosenHeight: number | null;
  let chosenSource: ImageSource | null;
  let chosenObservedAt: string | null;

  if (
    incomingPrimary &&
    (!existingPrimary ||
      (incomingWidth !== null && (existingWidth === null || incomingWidth >= existingWidth)))
  ) {
    chosenPrimary = incomingPrimary;
    chosenWidth = incomingWidth ?? existingWidth;
    chosenHeight = card?.image_height ?? existing?.image_height ?? null;
    chosenSource = card?.image_source ?? (card ? null : 'img_src') ?? existing?.image_source ?? 'img_src';
    chosenObservedAt = card?.image_observed_at ?? observedAtIso;
  } else {
    chosenPrimary = existingPrimary;
    chosenWidth = existingWidth ?? incomingWidth;
    chosenHeight = existing?.image_height ?? card?.image_height ?? null;
    chosenSource = existing?.image_source ?? card?.image_source ?? null;
    chosenObservedAt =
      incomingCandidates.length > 0
        ? (card?.image_observed_at ?? observedAtIso)
        : (existing?.image_observed_at ?? null);
  }

  if (chosenPrimary) mergedSet.add(chosenPrimary);
  for (const u of incomingCandidates) mergedSet.add(u);
  if (existingPrimary) mergedSet.add(existingPrimary);
  for (const u of existingUrls) mergedSet.add(u);

  const mergedUrls = Array.from(mergedSet).slice(0, MAX_STORED_IMAGES_PER_LISTING);

  return {
    primary_image_url: chosenPrimary,
    image_url: chosenPrimary,
    image_urls: mergedUrls,
    image_width: chosenWidth,
    image_height: chosenHeight,
    image_source: chosenPrimary ? chosenSource : null,
    image_observed_at: chosenPrimary ? chosenObservedAt : null,
  };
}

/**
 * Atomically ingests a batch of AdObservations (and optional `PageScanRecord` + rich `capturedCards`)
 * into IndexedDB across `ad_observations`, `master_listings`, `daily_unique_listings`, `run_unique_index`,
 * `daily_rollups`, and `page_scans`.
 */
export async function ingestObservationsBatch(
  observations: AdObservationInput[],
  options?: {
    defaultSyncStatus?: SyncStatus;
    capturedCards?: ExtractedCardResult[];
    pageScan?: PageScanRecord;
  }
): Promise<BatchIngestionResult> {
  const db = await getDb();

  if (observations.length === 0) {
    if (options?.pageScan) {
      await db.put('page_scans', options.pageScan);
    }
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
      imagesCapturedInBatch: 0,
      newUniqueWithImage: 0,
    };
  }

  const cardByListingId = new Map<string, ExtractedCardResult>();
  if (options?.capturedCards) {
    for (const c of options.capturedCards) {
      if (c.classification === 'ad' && c.listing_id && !cardByListingId.has(c.listing_id)) {
        cardByListingId.set(c.listing_id, c);
      }
    }
  }

  const tx = db.transaction(
    [
      'ad_observations',
      'master_listings',
      'daily_unique_listings',
      'run_unique_index',
      'daily_rollups',
      'page_scans',
    ],
    'readwrite'
  );

  const obsStore = tx.objectStore('ad_observations');
  const masterStore = tx.objectStore('master_listings');
  const dailyStore = tx.objectStore('daily_unique_listings');
  const runUniqStore = tx.objectStore('run_unique_index');
  const rollupStore = tx.objectStore('daily_rollups');

  if (options?.pageScan) {
    await tx.objectStore('page_scans').put(options.pageScan);
  }

  let insertedObservations = 0;
  let skippedIdempotent = 0;
  let newlyAddedToRoundUnique = 0;
  let newlyAddedToDailyUnique = 0;
  let newListingsToSystem = 0;
  let existingListings = 0;
  let duplicateObservationsToday = 0;
  let imagesCapturedInBatch = 0;
  let newUniqueWithImage = 0;
  const batchUniqueIds = new Set<string>();
  const batchShops = new Set<string>();

  const rollupCache = new Map<string, Awaited<ReturnType<typeof rollupStore.get>>>();

  for (const rawInput of observations) {
    const parsedObs = AdObservationSchema.parse(rawInput);
    const effectiveSync: SyncStatus =
      options?.defaultSyncStatus ?? rawInput.sync_status ?? 'local_only';
    const obs: AdObservation = { ...parsedObs, sync_status: effectiveSync };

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

    // 2. Round / Session Unique check (`run_id:listing_id`)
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

    // 4. Master Listing deduplication + Non-Destructive Image & Card Metadata Merge
    const existingMaster = await masterStore.get(obs.listing_id);
    const isNewToSystem = !existingMaster;
    const card = cardByListingId.get(obs.listing_id);

    const imgMeta = mergeListingImageMetadata(
      existingMaster,
      card,
      obs.image_url,
      obs.observed_at
    );
    const hasValidImage = Boolean(imgMeta.primary_image_url);
    if (card?.primary_image_url || (obs.image_url && isSafeProductImageUrl(obs.image_url))) {
      imagesCapturedInBatch += 1;
    }

    // Section 10: Do not overwrite official_api metadata if backend enrichment was stored, only update observation counters/timestamps
    const preserveOfficial = existingMaster?.metadata_source === 'official_api';

    if (!existingMaster) {
      const created: MasterListing = {
        listing_id: obs.listing_id,
        listing_url: obs.listing_url,
        title: card?.title ?? obs.title ?? null,
        shop_id: card?.shop_id ?? obs.shop_id ?? null,
        shop_name: card?.shop_name ?? obs.shop_name ?? null,
        price: card?.price ?? null,
        original_price: card?.original_price ?? null,
        currency: card?.currency ?? null,
        discount: card?.discount ?? null,
        price_text: card?.price_text ?? obs.price_text ?? null,
        ...imgMeta,
        last_evidence: obs.ad_detection_evidence,
        metadata_source: 'captured_card',
        first_seen_at: obs.observed_at,
        last_seen_at: obs.observed_at,
        first_report_date: obs.report_date,
        last_report_date: obs.report_date,
        first_session_id: obs.session_id,
        last_session_id: obs.session_id,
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
        title: preserveOfficial
          ? existingMaster.title
          : (card?.title ?? obs.title ?? existingMaster.title),
        shop_id: preserveOfficial
          ? existingMaster.shop_id
          : (card?.shop_id ?? obs.shop_id ?? existingMaster.shop_id),
        shop_name: preserveOfficial
          ? existingMaster.shop_name
          : (card?.shop_name ?? obs.shop_name ?? existingMaster.shop_name),
        price: preserveOfficial
          ? existingMaster.price
          : (card?.price ?? existingMaster.price ?? null),
        original_price: preserveOfficial
          ? existingMaster.original_price
          : (card?.original_price ?? existingMaster.original_price ?? null),
        currency: preserveOfficial
          ? existingMaster.currency
          : (card?.currency ?? existingMaster.currency ?? null),
        discount: preserveOfficial
          ? existingMaster.discount
          : (card?.discount ?? existingMaster.discount ?? null),
        price_text: preserveOfficial
          ? existingMaster.price_text
          : (card?.price_text ?? obs.price_text ?? existingMaster.price_text),
        ...(preserveOfficial && existingMaster.primary_image_url
          ? {
              primary_image_url: existingMaster.primary_image_url,
              image_url: existingMaster.primary_image_url,
              image_urls: existingMaster.image_urls,
              image_width: existingMaster.image_width,
              image_height: existingMaster.image_height,
              image_source: existingMaster.image_source,
              image_observed_at: existingMaster.image_observed_at,
            }
          : imgMeta),
        last_evidence: obs.ad_detection_evidence,
        last_seen_at:
          obs.observed_at > existingMaster.last_seen_at
            ? obs.observed_at
            : existingMaster.last_seen_at,
        last_report_date:
          obs.report_date > existingMaster.last_report_date
            ? obs.report_date
            : existingMaster.last_report_date,
        first_session_id: existingMaster.first_session_id ?? obs.session_id,
        last_session_id: obs.session_id,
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
        has_image: hasValidImage,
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
      if (hasValidImage) {
        rollup.daily_unique_with_image = (rollup.daily_unique_with_image ?? 0) + 1;
        newUniqueWithImage += 1;
      }
      rollup.hourly_unique_ads[h] = (rollup.hourly_unique_ads[h] ?? 0) + 1;

      if (isNewToSystem) {
        newListingsToSystem += 1;
        rollup.new_master_listings += 1;
      } else {
        existingListings += 1;
        rollup.existing_master_listings += 1;
      }
    } else {
      const gainedImageToday = !existingDaily.has_image && hasValidImage;
      await dailyStore.put({
        ...existingDaily,
        has_image: existingDaily.has_image || hasValidImage,
        last_observed_at: obs.observed_at,
        observations_today: existingDaily.observations_today + 1,
      });
      if (gainedImageToday) {
        rollup.daily_unique_with_image = (rollup.daily_unique_with_image ?? 0) + 1;
        newUniqueWithImage += 1;
      }
      duplicateObservationsToday += 1;
    }
  }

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
    imagesCapturedInBatch,
    newUniqueWithImage,
  };
}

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
