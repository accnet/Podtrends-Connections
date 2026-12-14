import { parseEtsyUrl } from '../categories/url-builder';
import {
  AdObservationSchema,
  EXTRACTOR_VERSION,
  SCHEMA_VERSION,
  type AdObservation,
  type SortMode,
  type SourceType,
} from '../types/schemas';
import { getReportDateAndHour, nowUtcIso } from '../utils/time';
import { detectPageSafetySignal, type SafetyCheckResult } from './safety-detector';
import {
  evaluateListingCard,
  findListingCardElements,
  type ExtractedCardResult,
} from './strategies';

export interface ExtractionContext {
  pageUrl: string;
  categoryId: string;
  categoryName: string;
  sourceType?: SourceType;
  sortMode?: SortMode;
  pageNumber?: number;
  market: string;
  runId: string;
  taskId: string;
  collectorId: string;
  reportingTimezone: string;
  observedAt?: string;
}

export interface PageExtractionResult {
  extractor_version: string;
  safety: SafetyCheckResult;
  total_cards: number;
  ads_count: number;
  organic_count: number;
  unknown_count: number;
  has_next_page: boolean;
  is_empty_results: boolean;
  observations: AdObservation[];
  cards: ExtractedCardResult[];
  duration_ms: number;
}

function detectNextPage(doc: Document, currentPage: number): boolean {
  const paginationNav = doc.querySelector(
    'nav[aria-label*="Pagination" i], [data-clg-id="WtPagination"], .wt-action-group'
  );
  if (!paginationNav) {
    // Fallback: look for any anchor explicitly pointing to page = currentPage + 1
    return Boolean(doc.querySelector(`a[href*="page=${currentPage + 1}"]`));
  }

  const nextPageLink = paginationNav.querySelector(`a[href*="page=${currentPage + 1}"]`);
  if (nextPageLink && !nextPageLink.classList.contains('wt-is-disabled')) {
    return true;
  }

  const nextButtons = Array.from(paginationNav.querySelectorAll('a[href]'));
  for (const btn of nextButtons) {
    const text = (btn.textContent ?? '').trim().toLowerCase();
    const aria = (btn.getAttribute('aria-label') ?? '').toLowerCase();
    if (
      (text.includes('next') || aria.includes('next')) &&
      !btn.classList.contains('wt-is-disabled') &&
      btn.getAttribute('aria-disabled') !== 'true'
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Extracts verified advertised listings from an Etsy search/category/market Document.
 */
export function extractAdsFromDocument(
  doc: Document,
  ctx: ExtractionContext
): PageExtractionResult {
  const t0 = performance.now();
  const safety = detectPageSafetySignal(doc);

  if (safety.blocked) {
    return {
      extractor_version: EXTRACTOR_VERSION,
      safety,
      total_cards: 0,
      ads_count: 0,
      organic_count: 0,
      unknown_count: 0,
      has_next_page: false,
      is_empty_results: false,
      observations: [],
      cards: [],
      duration_ms: Math.max(0, performance.now() - t0),
    };
  }

  const parsedUrl = parseEtsyUrl(ctx.pageUrl);
  const sourceType = ctx.sourceType ?? parsedUrl.sourceType;
  const sortMode = ctx.sortMode ?? parsedUrl.sortMode;
  const pageNumber = ctx.pageNumber ?? parsedUrl.pageNumber;
  const observedAt = ctx.observedAt ?? nowUtcIso();
  const { reportDate, reportHour } = getReportDateAndHour(
    observedAt,
    ctx.reportingTimezone
  );

  const cardElements = findListingCardElements(doc);
  const cards: ExtractedCardResult[] = [];
  const observations: AdObservation[] = [];

  let adPosition = 0;
  let organicCount = 0;
  let unknownCount = 0;

  // Deduplicate identical card slots rendered twice in responsive mobile/desktop wrappers on same DOM
  const seenSlotSignature = new Set<string>();

  cardElements.forEach((el, index) => {
    const position = index + 1;
    const evaluated = evaluateListingCard(el, position);
    cards.push(evaluated);

    if (evaluated.classification === 'ad' && evaluated.listing_id && evaluated.evidence) {
      const slotKey = `${evaluated.listing_id}:${evaluated.evidence}:${position}`;
      if (seenSlotSignature.has(slotKey)) return;
      seenSlotSignature.add(slotKey);

      adPosition += 1;
      const idempotencyKey = `${ctx.runId}:${ctx.taskId}:${evaluated.listing_id}:${position}`;

      const obs = AdObservationSchema.parse({
        schema_version: SCHEMA_VERSION,
        idempotency_key: idempotencyKey,
        listing_id: evaluated.listing_id,
        listing_url: evaluated.listing_url!,
        source_type: sourceType,
        category_id: ctx.categoryId,
        category_name: ctx.categoryName,
        source_url: ctx.pageUrl,
        sort_mode: sortMode,
        page_number: pageNumber,
        position,
        ad_position: adPosition,
        is_ad: true,
        ad_detection_evidence: evaluated.evidence,
        observed_at: observedAt,
        report_date: reportDate,
        report_hour: reportHour,
        market: ctx.market,
        run_id: ctx.runId,
        task_id: ctx.taskId,
        collector_id: ctx.collectorId,
        extractor_version: EXTRACTOR_VERSION,
        title: evaluated.title,
        shop_id: evaluated.shop_id,
        shop_name: evaluated.shop_name,
        price_text: evaluated.price_text,
        sync_status: 'pending',
      });

      observations.push(obs);
    } else if (evaluated.classification === 'organic') {
      organicCount += 1;
    } else {
      unknownCount += 1;
    }
  });

  const bodyText = (doc.body?.textContent ?? '').toLowerCase();
  const isEmptyResults =
    cardElements.length === 0 &&
    (bodyText.includes("we couldn't find any results") ||
      bodyText.includes('no results found') ||
      Boolean(doc.querySelector('[data-empty-results]')));

  const hasNextPage = cardElements.length > 0 && detectNextPage(doc, pageNumber);

  return {
    extractor_version: EXTRACTOR_VERSION,
    safety,
    total_cards: cardElements.length,
    ads_count: observations.length,
    organic_count: organicCount,
    unknown_count: unknownCount,
    has_next_page: hasNextPage,
    is_empty_results: isEmptyResults,
    observations,
    cards,
    duration_ms: Math.max(0, performance.now() - t0),
  };
}
