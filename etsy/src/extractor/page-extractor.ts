import { parseEtsyUrl } from '../categories/url-builder';
import {
  AdObservationSchema,
  EXTRACTOR_VERSION,
  PageScanRecordSchema,
  SCHEMA_VERSION,
  type AdObservation,
  type ExtractionOutcome,
  type PageDiagnostics,
  type PageScanRecord,
  type PageScanResultCode,
  type SortMode,
  type SourceType,
  type SyncStatus,
} from '../types/schemas';
import { getReportDateAndHour, nowUtcIso } from '../utils/time';
import { analyzePagination } from './pagination';
import { detectPageSafetySignal, type SafetyCheckResult } from './safety-detector';
import {
  evaluateListingCard,
  findListingCardElements,
  type ExtractedCardResult,
} from './strategies';

export interface ExtractionContext {
  pageUrl: string;
  actualUrl?: string;
  categoryId: string;
  categoryName: string;
  sourceType?: SourceType;
  sortMode?: SortMode;
  pageNumber?: number;
  previousPageSignature?: string | null;
  defaultSyncStatus?: SyncStatus;
  market: string;
  runId: string; // Also acts as `session_id`
  taskId: string;
  pageScanId?: string;
  collectorId: string;
  reportingTimezone: string;
  observedAt?: string;
}

export interface PageExtractionResult {
  extractor_version: string;
  outcome: ExtractionOutcome;
  page_scan: PageScanRecord;
  safety: SafetyCheckResult;
  diagnostics: PageDiagnostics;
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

export function mapOutcomeToPageScanResult(outcome: ExtractionOutcome): PageScanResultCode {
  switch (outcome) {
    case 'SUCCESS_WITH_ADS':
      return 'ok';
    case 'SUCCESS_ZERO_ADS':
      return 'zero_ads';
    case 'INCOMPLETE_RENDER':
      return 'incomplete';
    case 'INVALID_PAGE':
      return 'invalid_page';
    case 'NETWORK_ERROR':
      return 'network_error';
    case 'ACCESS_RESTRICTED':
      return 'restricted';
    case 'CAPTCHA_DETECTED':
      return 'captcha';
    case 'EXTRACTOR_ERROR':
    default:
      return 'error';
  }
}

/**
 * Extracts verified advertised listings, product card Image URLs, and a stable PageScanRecord
 * from an Etsy Search, Category, Subcategory, or Market Document.
 */
export function extractAdsFromDocument(
  doc: Document,
  ctx: ExtractionContext
): PageExtractionResult {
  const t0 = performance.now();
  const expectedUrl = ctx.pageUrl;
  const actualUrl = ctx.actualUrl ?? ctx.pageUrl;
  const parsedExpected = parseEtsyUrl(expectedUrl);
  const expectedPage = ctx.pageNumber ?? parsedExpected.pageNumber;
  const sourceType = ctx.sourceType ?? parsedExpected.sourceType;
  const sortMode = ctx.sortMode ?? parsedExpected.sortMode;
  const keyword = sourceType === 'search' ? parsedExpected.slugOrQuery : null;
  const observedAt = ctx.observedAt ?? nowUtcIso();
  const { reportDate, reportHour } = getReportDateAndHour(
    observedAt,
    ctx.reportingTimezone
  );
  const pageScanId = ctx.pageScanId ?? `${ctx.runId}:${ctx.taskId}`;

  try {
    const safety = detectPageSafetySignal(doc);

    if (safety.blocked) {
      const outcome: ExtractionOutcome = safety.isCaptcha
        ? 'CAPTCHA_DETECTED'
        : 'ACCESS_RESTRICTED';
      const durationMs = Math.max(0, performance.now() - t0);

      const diagnostics: PageDiagnostics = {
        expected_url: expectedUrl,
        actual_url: actualUrl,
        expected_page: expectedPage,
        detected_page: null,
        page_identity_verified: false,
        redirected_to_page_one: false,
        repeated_content_detected: false,
        page_signature: '',
        total_cards: 0,
        confirmed_ads: 0,
        organic_cards: 0,
        unknown_cards: 0,
        has_next_page: false,
        max_detected_page: null,
        extractor_version: EXTRACTOR_VERSION,
        outcome,
        error_reason: safety.message,
      };

      const pageScan = PageScanRecordSchema.parse({
        page_scan_id: pageScanId,
        session_id: ctx.runId,
        task_id: ctx.taskId,
        target_id: ctx.categoryId,
        category: ctx.categoryName,
        source_type: sourceType,
        keyword,
        sort_mode: sortMode,
        market: ctx.market,
        page_number: expectedPage,
        detected_page: null,
        expected_url: expectedUrl,
        actual_url: actualUrl,
        scanned_at: observedAt,
        report_date: reportDate,
        result: mapOutcomeToPageScanResult(outcome),
        outcome,
        ads_count: 0,
        organic_count: 0,
        unknown_count: 0,
        has_next_page: false,
        duration_ms: durationMs,
        extractor_version: EXTRACTOR_VERSION,
        error_reason: safety.message,
      });

      return {
        extractor_version: EXTRACTOR_VERSION,
        outcome,
        page_scan: pageScan,
        safety,
        diagnostics,
        total_cards: 0,
        ads_count: 0,
        organic_count: 0,
        unknown_count: 0,
        has_next_page: false,
        is_empty_results: false,
        observations: [],
        cards: [],
        duration_ms: durationMs,
      };
    }

    const syncStatus: SyncStatus = ctx.defaultSyncStatus ?? 'local_only';
    const cardElements = findListingCardElements(doc);
    const cards: ExtractedCardResult[] = [];
    const candidateObservations: AdObservation[] = [];

    let adPosition = 0;
    let organicCount = 0;
    let unknownCount = 0;

    const seenSlotSignature = new Set<string>();

    cardElements.forEach((el, index) => {
      const position = index + 1;
      const evaluated = evaluateListingCard(el, position, observedAt);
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
          observation_id: idempotencyKey,
          page_scan_id: pageScanId,
          session_id: ctx.runId,
          listing_id: evaluated.listing_id,
          listing_url: evaluated.listing_url!,
          source_type: sourceType,
          category_id: ctx.categoryId,
          category_name: ctx.categoryName,
          source_url: actualUrl,
          sort_mode: sortMode,
          page_number: expectedPage,
          position,
          ad_position: adPosition,
          is_ad: true,
          ad_detection_evidence: evaluated.evidence,
          evidence: evaluated.evidence,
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
          image_url: evaluated.primary_image_url,
          sync_status: syncStatus,
        });

        candidateObservations.push(obs);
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
        bodyText.includes('0 results') ||
        Boolean(doc.querySelector('[data-empty-results], [data-search-empty-results]')));

    const cardListingIds = cards
      .map((c) => c.listing_id)
      .filter((id): id is string => Boolean(id));

    const pagination = analyzePagination({
      doc,
      expectedPage,
      actualUrl,
      cardListingIds,
      previousPageSignature: ctx.previousPageSignature,
    });

    let outcome: ExtractionOutcome;
    let errorReason: string | null = null;
    let committedObservations: AdObservation[] = [];

    if (!pagination.pageIdentityVerified) {
      outcome = 'INVALID_PAGE';
      errorReason = pagination.mismatchReason ?? 'Page identity verification failed';
      committedObservations = [];
    } else if (cardElements.length === 0 && !isEmptyResults) {
      outcome = 'INCOMPLETE_RENDER';
      errorReason = 'No listing cards or empty-results marker found in rendered DOM';
      committedObservations = [];
    } else if (candidateObservations.length > 0) {
      outcome = 'SUCCESS_WITH_ADS';
      committedObservations = candidateObservations;
    } else {
      outcome = 'SUCCESS_ZERO_ADS';
      committedObservations = [];
    }

    const durationMs = Math.max(0, performance.now() - t0);

    const diagnostics: PageDiagnostics = {
      expected_url: expectedUrl,
      actual_url: actualUrl,
      expected_page: expectedPage,
      detected_page: pagination.detectedPage,
      page_identity_verified: pagination.pageIdentityVerified,
      redirected_to_page_one: pagination.redirectedToPageOne,
      repeated_content_detected: pagination.repeatedContentDetected,
      page_signature: pagination.pageSignature,
      total_cards: cardElements.length,
      confirmed_ads: committedObservations.length,
      organic_cards: organicCount,
      unknown_cards: unknownCount,
      has_next_page: pagination.hasNextPage,
      max_detected_page: pagination.maxDetectedPage,
      extractor_version: EXTRACTOR_VERSION,
      outcome,
      error_reason: errorReason,
    };

    const pageScan = PageScanRecordSchema.parse({
      page_scan_id: pageScanId,
      session_id: ctx.runId,
      task_id: ctx.taskId,
      target_id: ctx.categoryId,
      category: ctx.categoryName,
      source_type: sourceType,
      keyword,
      sort_mode: sortMode,
      market: ctx.market,
      page_number: expectedPage,
      detected_page: pagination.detectedPage,
      expected_url: expectedUrl,
      actual_url: actualUrl,
      scanned_at: observedAt,
      report_date: reportDate,
      result: mapOutcomeToPageScanResult(outcome),
      outcome,
      ads_count: committedObservations.length,
      organic_count: organicCount,
      unknown_count: unknownCount,
      has_next_page: pagination.hasNextPage,
      duration_ms: durationMs,
      extractor_version: EXTRACTOR_VERSION,
      error_reason: errorReason,
    });

    return {
      extractor_version: EXTRACTOR_VERSION,
      outcome,
      page_scan: pageScan,
      safety,
      diagnostics,
      total_cards: cardElements.length,
      ads_count: committedObservations.length,
      organic_count: organicCount,
      unknown_count: unknownCount,
      has_next_page: pagination.hasNextPage,
      is_empty_results: isEmptyResults,
      observations: committedObservations,
      cards,
      duration_ms: durationMs,
    };
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const durationMs = Math.max(0, performance.now() - t0);

    const diagnostics: PageDiagnostics = {
      expected_url: expectedUrl,
      actual_url: actualUrl,
      expected_page: expectedPage,
      detected_page: null,
      page_identity_verified: false,
      redirected_to_page_one: false,
      repeated_content_detected: false,
      page_signature: '',
      total_cards: 0,
      confirmed_ads: 0,
      organic_cards: 0,
      unknown_cards: 0,
      has_next_page: false,
      max_detected_page: null,
      extractor_version: EXTRACTOR_VERSION,
      outcome: 'EXTRACTOR_ERROR',
      error_reason: errMsg,
    };

    const pageScan = PageScanRecordSchema.parse({
      page_scan_id: pageScanId,
      session_id: ctx.runId,
      task_id: ctx.taskId,
      target_id: ctx.categoryId,
      category: ctx.categoryName,
      source_type: sourceType,
      keyword,
      sort_mode: sortMode,
      market: ctx.market,
      page_number: expectedPage,
      detected_page: null,
      expected_url: expectedUrl,
      actual_url: actualUrl,
      scanned_at: observedAt,
      report_date: reportDate,
      result: 'error',
      outcome: 'EXTRACTOR_ERROR',
      ads_count: 0,
      organic_count: 0,
      unknown_count: 0,
      has_next_page: false,
      duration_ms: durationMs,
      extractor_version: EXTRACTOR_VERSION,
      error_reason: errMsg,
    });

    return {
      extractor_version: EXTRACTOR_VERSION,
      outcome: 'EXTRACTOR_ERROR',
      page_scan: pageScan,
      safety: {
        blocked: false,
        isCaptcha: false,
        code: null,
        message: null,
      },
      diagnostics,
      total_cards: 0,
      ads_count: 0,
      organic_count: 0,
      unknown_count: 0,
      has_next_page: false,
      is_empty_results: false,
      observations: [],
      cards: [],
      duration_ms: durationMs,
    };
  }
}
