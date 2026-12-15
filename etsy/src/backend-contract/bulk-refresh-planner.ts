/**
 * Section 17: Merch Research Backend — Etsy Bulk API v3 Refresh Planner & Response Normalizer
 *
 * Verified Etsy Open API v3 Endpoint:
 *   GET https://openapi.etsy.com/v3/application/listings/batch?listing_ids=1,2,...
 *   Max batch size: 100 listing_ids per request.
 *
 * Key data integrity rules enforced here:
 * 1. Never call Etsy API directly from the browser extension (runs strictly on Backend).
 * 2. Reuse existing fresh snapshots from Shop Tracking / Listing Signal within `freshnessWindowHours`
 *    (or same UTC day) so duplicate API calls are eliminated.
 * 3. NEVER replace missing/null `views` or `num_favorers` with `0`.
 * 4. Listings omitted from `results` (inactive/expired/draft/removed competitor listings) are
 *    explicitly marked `state: 'unavailable_or_inactive'` with `views: null`, `num_favorers: null`.
 * 5. Supports `favorites_only` mode if an API tier/context omits `views`.
 */

export const ETSY_BULK_BATCH_MAX_IDS = 100 as const;

export type EnrichmentMode = 'full_with_views' | 'favorites_only';

export interface ExistingListingSnapshotMeta {
  listing_id: string;
  last_snapshot_at: string; // ISO UTC
  source: 'shop_tracking' | 'listing_signal' | 'ads_collector';
}

export interface BulkRefreshPlan {
  incomingUniqueIds: string[];
  skippedFreshIds: string[];
  toRefreshIds: string[];
  batches: string[][]; // Each chunk <= 100 IDs
}

/**
 * Filters out listings that already have a fresh snapshot today / within `freshnessWindowHours`,
 * and chunks the remaining IDs into batches of <= 100 for `GET /v3/application/listings/batch`.
 */
export function planEtsyBulkRefreshBatches(
  rawListingIds: string[],
  existingSnapshots: Map<string, ExistingListingSnapshotMeta>,
  options?: {
    freshnessWindowHours?: number;
    nowIso?: string;
  }
): BulkRefreshPlan {
  const freshnessMs = (options?.freshnessWindowHours ?? 12) * 3_600_000;
  const nowMs = options?.nowIso ? new Date(options.nowIso).getTime() : Date.now();
  const todayUtcDate = new Date(nowMs).toISOString().slice(0, 10);

  const uniqueSet = new Set<string>();
  for (const id of rawListingIds) {
    const clean = id.trim();
    if (/^\d+$/.test(clean)) {
      uniqueSet.add(clean);
    }
  }

  const incomingUniqueIds = Array.from(uniqueSet);
  const skippedFreshIds: string[] = [];
  const toRefreshIds: string[] = [];

  for (const id of incomingUniqueIds) {
    const snap = existingSnapshots.get(id);
    if (snap) {
      const snapMs = new Date(snap.last_snapshot_at).getTime();
      const snapUtcDate = snap.last_snapshot_at.slice(0, 10);
      const isFresh =
        nowMs - snapMs <= freshnessMs || snapUtcDate === todayUtcDate;
      if (isFresh) {
        skippedFreshIds.push(id);
        continue;
      }
    }
    toRefreshIds.push(id);
  }

  const batches: string[][] = [];
  for (let i = 0; i < toRefreshIds.length; i += ETSY_BULK_BATCH_MAX_IDS) {
    batches.push(toRefreshIds.slice(i, i + ETSY_BULK_BATCH_MAX_IDS));
  }

  return {
    incomingUniqueIds,
    skippedFreshIds,
    toRefreshIds,
    batches,
  };
}

export interface RawEtsyV3ListingItem {
  listing_id: number;
  state?: string;
  shop_id?: number | null;
  title?: string | null;
  price?: { amount: number; divisor: number; currency_code: string } | null;
  views?: number | null;
  num_favorers?: number | null;
  taxonomy_id?: number | null;
  creation_timestamp?: number | null;
  original_creation_timestamp?: number | null;
  tags?: string[] | null;
  images?: Array<{ url_570xN?: string; url_fullxfull?: string }> | null;
}

export interface RawEtsyV3BatchResponse {
  count: number;
  results: RawEtsyV3ListingItem[];
}

export interface NormalizedListingSnapshot {
  listing_id: string;
  state: string;
  shop_id: string | null;
  title: string | null;
  price_decimal: number | null;
  currency_code: string | null;
  views: number | null; // Strictly null when missing or in favorites_only mode; NEVER coerced to 0
  num_favorers: number | null; // Strictly null when missing; NEVER coerced to 0
  taxonomy_id: number | null;
  created_at: string | null;
  tags: string[];
  primary_image_url: string | null;
  enrichment_mode: EnrichmentMode;
  fetched_at: string;
}

/**
 * Normalizes a `GET /v3/application/listings/batch` response against the requested batch of IDs.
 * Preserves `null` for any missing field rather than substituting `0`.
 */
export function normalizeEtsyBulkBatchResponse(
  requestedIds: string[],
  apiResponse: RawEtsyV3BatchResponse,
  options?: {
    isNewListingMap?: Set<string>;
    fetchedAtIso?: string;
    forceFavoritesOnly?: boolean;
  }
): {
  snapshots: NormalizedListingSnapshot[];
  viewsAvailableCount: number;
  omittedIds: string[];
} {
  const fetchedAt = options?.fetchedAtIso ?? new Date().toISOString();
  const byId = new Map<string, RawEtsyV3ListingItem>();

  for (const item of apiResponse.results ?? []) {
    if (typeof item.listing_id === 'number') {
      byId.set(String(item.listing_id), item);
    }
  }

  const snapshots: NormalizedListingSnapshot[] = [];
  const omittedIds: string[] = [];
  let viewsAvailableCount = 0;

  for (const id of requestedIds) {
    const raw = byId.get(id);

    if (!raw) {
      // Omitted by Etsy API v3 (inactive, expired, sold out, removed, or private draft)
      omittedIds.push(id);
      snapshots.push({
        listing_id: id,
        state: 'unavailable_or_inactive',
        shop_id: null,
        title: null,
        price_decimal: null,
        currency_code: null,
        views: null,
        num_favorers: null,
        taxonomy_id: null,
        created_at: null,
        tags: [],
        primary_image_url: null,
        enrichment_mode: options?.forceFavoritesOnly ? 'favorites_only' : 'full_with_views',
        fetched_at: fetchedAt,
      });
      continue;
    }

    const hasNumericViews =
      !options?.forceFavoritesOnly &&
      typeof raw.views === 'number' &&
      Number.isFinite(raw.views);

    if (hasNumericViews) {
      viewsAvailableCount += 1;
    }

    const hasNumericFavorers =
      typeof raw.num_favorers === 'number' && Number.isFinite(raw.num_favorers);

    const priceDecimal =
      raw.price &&
      typeof raw.price.amount === 'number' &&
      typeof raw.price.divisor === 'number' &&
      raw.price.divisor > 0
        ? Number((raw.price.amount / raw.price.divisor).toFixed(2))
        : null;

    const creationTs = raw.original_creation_timestamp ?? raw.creation_timestamp ?? null;
    const createdAt =
      typeof creationTs === 'number' && creationTs > 0
        ? new Date(creationTs * 1000).toISOString()
        : null;

    const isNew = options?.isNewListingMap ? options.isNewListingMap.has(id) : true;
    const firstImg = isNew ? raw.images?.[0] : undefined;

    snapshots.push({
      listing_id: id,
      state: raw.state ?? 'active',
      shop_id: typeof raw.shop_id === 'number' ? String(raw.shop_id) : null,
      title: raw.title ?? null,
      price_decimal: priceDecimal,
      currency_code: raw.price?.currency_code ?? null,
      views: hasNumericViews ? raw.views! : null,
      num_favorers: hasNumericFavorers ? raw.num_favorers! : null,
      taxonomy_id: typeof raw.taxonomy_id === 'number' ? raw.taxonomy_id : null,
      created_at: createdAt,
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      primary_image_url: firstImg?.url_570xN ?? firstImg?.url_fullxfull ?? null,
      enrichment_mode: hasNumericViews ? 'full_with_views' : 'favorites_only',
      fetched_at: fetchedAt,
    });
  }

  return {
    snapshots,
    viewsAvailableCount,
    omittedIds,
  };
}
