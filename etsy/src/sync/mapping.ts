/**
 * Stored records to contract bodies. Pure functions, no database and no clock.
 * The file import of Merch Research applies the same rules to the exported CSV files, so a page comes out the same by
 * both routes (integration guide, section 4).
 */
import type { AdObservation, MasterListing, PageScanRecord, ScanRun } from '../types/schemas';
import { EXTENSION_VERSION } from '../types/schemas';
import type {
  AdPayload,
  DataClass,
  FinalizePayload,
  PageOutcome,
  PagePayload,
  SessionPayload,
  SyncTrigger,
} from './contract';

const IMAGE_PREFIX = 'https://i.etsystatic.com/';
const BLOCKED_RESULTS = new Set([
  'captcha',
  'restricted',
  'blocked',
  'rate_limited',
  'access_restricted',
  'login_required',
  'forbidden',
]);

/** One line of text without control characters, or undefined when nothing is left. */
function short(text: string | null | undefined, limit: number): string | undefined {
  // eslint-disable-next-line no-control-regex
  const clean = (text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').split(/\s+/).filter(Boolean).join(' ');
  return Array.from(clean).slice(0, limit).join('') || undefined;
}

export function keywordFromUrl(url: string | null | undefined): string | null {
  try {
    return new URL(url ?? '').searchParams.get('q')?.trim() || null;
  } catch {
    return null;
  }
}

export function collectionStatus(status: ScanRun['status']): SessionPayload['collection_status'] {
  if (status === 'completed' || status === 'partially_completed') return 'completed';
  if (status === 'running' || status === 'paused') return 'running';
  return status === 'failed' ? 'failed' : 'stopped';
}

export function toSession(
  run: ScanRun,
  options: { market: string; timezone: string; dataClass: DataClass; trigger: SyncTrigger }
): SessionPayload {
  return {
    market: options.market,
    started_at: run.started_at,
    collection_status: collectionStatus(run.status),
    trigger: options.trigger,
    data_class: options.dataClass,
    planned_pages: run.planned_pages,
    round_no: run.round_number,
    scan_mode: run.scan_mode,
    reporting_timezone: options.timezone,
    extension_version: EXTENSION_VERSION,
  };
}

/** `ok` needs proof that every ad of the page was read and that it was the right page. */
export function pageOutcome(
  page: Pick<PageScanRecord, 'result' | 'outcome' | 'ads_count' | 'organic_count' | 'detected_page' | 'page_number'>,
  ads: number
): { outcome: PageOutcome; error_code?: string } {
  if (page.result === 'ok' || page.result === 'zero_ads') {
    if (page.ads_count > ads) return { outcome: 'incomplete', error_code: 'ads_missing' };
    if (page.ads_count < ads) return { outcome: 'incomplete', error_code: 'ads_count_mismatch' };
    if (page.detected_page !== null && page.detected_page !== page.page_number) {
      return { outcome: 'incomplete', error_code: 'page_mismatch' };
    }
    if (ads > 0) return { outcome: 'ok_with_ads' };
    return page.organic_count > 0
      ? { outcome: 'ok_no_ads' }
      : { outcome: 'incomplete', error_code: 'no_results_seen' };
  }
  const label = short(page.outcome, 64) ?? 'UNKNOWN';
  if (ads > 0) return { outcome: 'incomplete', error_code: label };
  return { outcome: BLOCKED_RESULTS.has(page.result) ? 'blocked' : 'extraction_error', error_code: label };
}

function toTarget(record: {
  source_type: string;
  category: string;
  keyword: string | null;
  sort_mode: string;
}): PagePayload['target'] {
  return {
    kind: record.source_type === 'search' ? 'keyword' : 'category',
    category: short(record.category, 200),
    keyword: short(record.keyword, 200),
    sort: record.sort_mode.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''),
  };
}

/** What the card showed. The currency is only kept on the listing, and only fits while the price is still the same. */
export function toAd(observation: AdObservation, listing?: MasterListing): AdPayload {
  const image = observation.image_url;
  const shopId = Number(observation.shop_id);
  const captured = {
    title: short(observation.title, 500),
    price_text: short(observation.price_text, 64),
    currency:
      listing?.currency && /^[A-Z]{3}$/.test(listing.currency) && observation.price_text &&
      listing.price_text === observation.price_text
        ? listing.currency
        : undefined,
    shop_name: short(observation.shop_name, 128),
    shop_id: Number.isSafeInteger(shopId) && shopId > 0 ? shopId : undefined,
    image_url: image && image.startsWith(IMAGE_PREFIX) && image.length <= 512 ? image : undefined,
  };
  return {
    position: observation.position,
    listing_id: Number(observation.listing_id),
    evidence: observation.evidence ?? observation.ad_detection_evidence,
    ...(Object.values(captured).some((value) => value !== undefined) ? { captured } : {}),
  };
}

/** One ad for each position, in page order. Keys are unique per listing and position, so a clash is only defensive. */
function adsInOrder(observations: AdObservation[], listings: Map<string, MasterListing>): AdPayload[] {
  const byPosition = new Map<number, AdPayload>();
  for (const observation of observations) {
    if (!byPosition.has(observation.position)) {
      byPosition.set(observation.position, toAd(observation, listings.get(observation.listing_id)));
    }
  }
  return [...byPosition.values()].sort((a, b) => a.position - b.position);
}

export function toPage(
  page: PageScanRecord,
  observations: AdObservation[],
  listings: Map<string, MasterListing> = new Map()
): PagePayload {
  const ads = adsInOrder(observations, listings);
  return {
    page_scan_id: page.page_scan_id,
    target: toTarget({ ...page, keyword: page.keyword || keywordFromUrl(page.expected_url) }),
    market: page.market,
    page_no: page.page_number,
    scanned_at: page.scanned_at,
    ...pageOutcome(page, ads.length),
    organic_count: page.organic_count,
    ads,
  };
}

/** Sightings whose page record is missing (data from version 1.1 and older): the page cannot count as fully read. */
export function toPageWithoutRecord(
  observations: AdObservation[],
  listings: Map<string, MasterListing> = new Map()
): PagePayload {
  const first = observations[0]!;
  return {
    page_scan_id: first.page_scan_id,
    target: toTarget({
      source_type: first.source_type,
      category: first.category_name,
      keyword: keywordFromUrl(first.source_url),
      sort_mode: first.sort_mode,
    }),
    market: first.market,
    page_no: first.page_number,
    scanned_at: observations.map((o) => o.observed_at).sort()[0]!,
    outcome: 'incomplete',
    error_code: 'page_scan_missing',
    ads: adsInOrder(observations, listings),
  };
}

export function toFinalize(
  run: ScanRun,
  expected: FinalizePayload['expected'],
  abandoned: FinalizePayload['abandoned']
): FinalizePayload {
  const status = collectionStatus(run.status);
  return {
    collection_status: status === 'running' ? 'stopped' : status,
    stop_reason: short(run.completion_reason, 64),
    finished_at: run.ended_at ?? run.started_at,
    expected,
    abandoned,
  };
}
