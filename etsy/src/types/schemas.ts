import { z } from 'zod';

export const SCHEMA_VERSION = 2 as const;
export const EXTENSION_VERSION = '1.4.0' as const;
export const EXTRACTOR_VERSION = '1.2.0' as const;

export const SortModeSchema = z.enum([
  'relevancy',
  'most_recent',
  'top_reviews',
  'lowest_price',
  'highest_price',
]);
export type SortMode = z.infer<typeof SortModeSchema>;

export const SourceTypeSchema = z.enum(['category', 'subcategory', 'search', 'market']);
export type SourceType = z.infer<typeof SourceTypeSchema>;

/**
 * Simplified Collection Strategies (Sections 4 & 5):
 * - `deep_scan` (Default): Sequentially scans each target across pages 1..250 without adaptive page reduction.
 * - `discovery` (Optional): Adaptive target allocation to surface unseen advertised listings.
 * - `tracking` (Optional): Fixed panel monitoring without adaptive changes.
 */
export const ScanModeSchema = z.enum(['deep_scan', 'discovery', 'tracking']);
export type ScanMode = z.infer<typeof ScanModeSchema>;

export const TargetGroupSchema = z.enum([
  'Clothing',
  'Home & Living',
  'Accessories',
  'Art & Other POD',
  'Custom Targets',
]);
export type TargetGroup = z.infer<typeof TargetGroupSchema>;

export const TargetRunStatusSchema = z.enum([
  'idle',
  'running',
  'completed',
  'pagination_ended',
  'budget_reached',
  'operator_stopped',
  'failed',
  'safety_paused',
]);
export type TargetRunStatus = z.infer<typeof TargetRunStatusSchema>;

export const TaskStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'paused',
  'safety_paused',
  'skipped',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const SyncStatusSchema = z.enum([
  'local_only',
  'ready_to_sync',
  'queued',
  'uploading',
  'synced',
  'failed',
  'retry_scheduled',
  'pending', // Legacy V1 compatibility alias
]);
export type SyncStatus = z.infer<typeof SyncStatusSchema>;

export const AdDetectionEvidenceSchema = z.enum([
  'visible_ad_label',
  'screen_reader_ad_label',
  'aria_ad_badge',
  'data_ad_attribute',
  'logging_ad_url',
]);
export type AdDetectionEvidence = z.infer<typeof AdDetectionEvidenceSchema>;

export const ImageSourceSchema = z.enum([
  'srcset',
  'picture_source',
  'current_src',
  'img_src',
  'lazy_attr',
  'structured_data',
]);
export type ImageSource = z.infer<typeof ImageSourceSchema>;

export const ExtractionOutcomeSchema = z.enum([
  'SUCCESS_WITH_ADS',
  'SUCCESS_ZERO_ADS',
  'INVALID_PAGE',
  'INCOMPLETE_RENDER',
  'EXTRACTOR_ERROR',
  'NETWORK_ERROR',
  'ACCESS_RESTRICTED',
  'CAPTCHA_DETECTED',
]);
export type ExtractionOutcome = z.infer<typeof ExtractionOutcomeSchema>;

export const PageScanResultCodeSchema = z.enum([
  'ok',
  'zero_ads',
  'incomplete',
  'error',
  'invalid_page',
  'network_error',
  'restricted',
  'captcha',
]);
export type PageScanResultCode = z.infer<typeof PageScanResultCodeSchema>;

export const SkipReasonSchema = z.enum([
  'DAILY_TARGET_REACHED',
  'DAILY_PAGE_BUDGET_REACHED',
  'PAGINATION_END',
  'OPERATOR_STOPPED',
  'TARGET_DISABLED',
  'DUPLICATE_TASK',
  'ADAPTIVE_LIMIT_REACHED',
  'ACCESS_RESTRICTED',
  'CONFIG_CHANGED',
]);
export type SkipReason = z.infer<typeof SkipReasonSchema>;

export const PageDiagnosticsSchema = z.object({
  expected_url: z.string(),
  actual_url: z.string(),
  expected_page: z.number().int().min(1),
  detected_page: z.number().int().min(1).nullable(),
  page_identity_verified: z.boolean(),
  redirected_to_page_one: z.boolean().default(false),
  repeated_content_detected: z.boolean().default(false),
  page_signature: z.string().default(''),
  total_cards: z.number().int().nonnegative(),
  confirmed_ads: z.number().int().nonnegative(),
  organic_cards: z.number().int().nonnegative(),
  unknown_cards: z.number().int().nonnegative(),
  has_next_page: z.boolean(),
  max_detected_page: z.number().int().positive().nullable().default(null),
  extractor_version: z.string(),
  outcome: ExtractionOutcomeSchema,
  error_reason: z.string().nullable().default(null),
});
export type PageDiagnostics = z.infer<typeof PageDiagnosticsSchema>;

export const SortStrategyConfigSchema = z.object({
  mode: SortModeSchema,
  weight: z.number().min(0).max(100),
  enabled: z.boolean(),
});
export type SortStrategyConfig = z.infer<typeof SortStrategyConfigSchema>;

/**
 * Section 11: First-Class Page Scan Record (`page_scans` IndexedDB store)
 * Uses a stable `page_scan_id` per session/task attempt to prevent duplicate writes on retry,
 * while creating separate records when the same page is scanned at different times/sessions.
 */
export const PageScanRecordSchema = z.object({
  page_scan_id: z.string().min(3),
  session_id: z.string().min(1),
  task_id: z.string().min(1),
  target_id: z.string().min(1),
  category: z.string().min(1),
  source_type: SourceTypeSchema,
  keyword: z.string().nullable().default(null),
  sort_mode: SortModeSchema,
  market: z.string().min(2).max(10).default('US'),
  page_number: z.number().int().min(1),
  detected_page: z.number().int().min(1).nullable().default(null),
  expected_url: z.string(),
  actual_url: z.string(),
  scanned_at: z.string().datetime(),
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  result: PageScanResultCodeSchema,
  outcome: ExtractionOutcomeSchema,
  ads_count: z.number().int().nonnegative(),
  organic_count: z.number().int().nonnegative(),
  unknown_count: z.number().int().nonnegative().default(0),
  has_next_page: z.boolean().default(false),
  duration_ms: z.number().nonnegative().default(0),
  extractor_version: z.string().default(EXTRACTOR_VERSION),
  error_reason: z.string().nullable().default(null),
});
export type PageScanRecord = z.infer<typeof PageScanRecordSchema>;

/**
 * Section 11: Ad Observation Schema (backward-compatible with V1/V1.1 records,
 * avoids duplicating multi-image metadata arrays on every observation row)
 */
export const AdObservationSchema = z
  .object({
    schema_version: z.union([z.literal(1), z.literal(2)]).default(SCHEMA_VERSION),
    idempotency_key: z.string().min(5),
    observation_id: z.string().optional(),
    page_scan_id: z.string().nullable().optional(),
    session_id: z.string().optional(),
    listing_id: z.string().regex(/^\d+$/, 'listing_id must be numeric string'),
    listing_url: z.string().url(),
    source_type: SourceTypeSchema,
    category_id: z.string().min(1),
    category_name: z.string().min(1),
    source_url: z.string().min(1),
    sort_mode: SortModeSchema,
    page_number: z.number().int().min(1),
    position: z.number().int().min(1),
    ad_position: z.number().int().min(1),
    is_ad: z.literal(true),
    ad_detection_evidence: AdDetectionEvidenceSchema,
    evidence: AdDetectionEvidenceSchema.optional(),
    observed_at: z.string().datetime(),
    report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    report_hour: z.number().int().min(0).max(23),
    market: z.string().min(2).max(10).default('US'),
    run_id: z.string().min(1),
    task_id: z.string().min(1),
    collector_id: z.string().min(1),
    extractor_version: z.string().min(1),
    // Lightweight single-value passive card fields (never fetched from detail page; multi-image arrays live on MasterListing)
    title: z.string().nullable().optional(),
    shop_id: z.string().nullable().optional(),
    shop_name: z.string().nullable().optional(),
    price_text: z.string().nullable().optional(),
    image_url: z.string().nullable().optional(),
    sync_status: SyncStatusSchema.default('local_only'),
  })
  .transform((o) => ({
    ...o,
    observation_id: o.observation_id ?? o.idempotency_key,
    session_id: o.session_id ?? o.run_id,
    page_scan_id: o.page_scan_id ?? `${o.run_id}:${o.task_id}`,
    evidence: o.evidence ?? o.ad_detection_evidence,
  }));
export type AdObservation = z.output<typeof AdObservationSchema>;
export type AdObservationInput = z.input<typeof AdObservationSchema>;

export const TargetHealthStatusSchema = z.enum([
  'healthy',
  'degraded',
  'failing',
  'restricted',
  'untested',
]);
export type TargetHealthStatus = z.infer<typeof TargetHealthStatusSchema>;

/** A day of the year, `MM-DD`. */
const MonthDaySchema = z.string().regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'Use MM-DD, for example 08-01');

/**
 * Sections 3, 4, 7, 12 & 14: Scan Target Schema with Deep Scan 250-page checkpoints,
 * explicit ordering, overlap advisories, and per-target image coverage.
 */
export const ScanTargetSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    parent_category: z.string().min(1),
    is_custom: z.boolean().default(false),
    sort_order: z.number().int().nonnegative().default(100),
    overlap_parent_id: z.string().nullable().default(null),
    overlap_note: z.string().nullable().default(null),
    source_type: SourceTypeSchema,
    category_url: z.string().url(),
    url_verified: z.boolean().default(true),
    taxonomy_id: z.number().int().positive().nullable().default(null),
    scan_mode: ScanModeSchema.default('deep_scan'),
    enabled: z.boolean().default(true),
    /** Scanned only between these days of the year, both included; null means all year. */
    season_start: MonthDaySchema.nullable().default(null),
    season_end: MonthDaySchema.nullable().default(null),
    priority: z.number().int().min(1).max(100).default(80),
    sort_strategies: z.array(SortStrategyConfigSchema).min(1),
    start_page: z.number().int().min(1).max(250).default(1),
    max_pages: z.number().int().min(1).max(250).default(250),
    configured_max_pages: z.number().int().min(1).max(250).optional(),
    adaptive_allocated_pages: z.number().int().min(1).max(250).nullable().default(null),
    detected_available_pages: z.number().int().min(1).nullable().default(null),
    // Per-target Deep Scan Checkpoint & Progress (Section 7)
    current_page: z.number().int().nonnegative().default(0),
    last_successful_page: z.number().int().nonnegative().default(0),
    next_page: z.number().int().min(1).max(251).default(1),
    last_status: TargetRunStatusSchema.default('idle'),
    last_stop_reason: z.string().nullable().default(null),
    scan_frequency_minutes: z.number().int().min(15).max(10080).default(180),
    last_scanned_at: z.string().nullable().default(null),
    next_scheduled_at: z.string().nullable().default(null),
    // Cumulative & diagnostic page counters
    raw_ads_collected: z.number().int().nonnegative().default(0),
    unique_ads_collected: z.number().int().nonnegative().default(0),
    new_listings_collected: z.number().int().nonnegative().default(0),
    listings_with_image_count: z.number().int().nonnegative().default(0),
    image_coverage: z.number().min(0).max(1).default(0),
    pages_scanned: z.number().int().nonnegative().default(0),
    attempted_pages: z.number().int().nonnegative().default(0),
    valid_pages: z.number().int().nonnegative().default(0),
    pages_with_ads: z.number().int().nonnegative().default(0),
    zero_ads_pages: z.number().int().nonnegative().default(0),
    restricted_pages: z.number().int().nonnegative().default(0),
    error_pages: z.number().int().nonnegative().default(0),
    skipped_pages: z.number().int().nonnegative().default(0),
    observed_shops_count: z.number().int().nonnegative().default(0),
    duplicate_rate: z.number().min(0).max(1).default(0),
    discovery_rate: z.number().min(0).max(1).default(0),
    unique_ads_per_page: z.number().nonnegative().default(0),
    new_listings_per_page: z.number().nonnegative().default(0),
    avg_scan_duration_ms: z.number().nonnegative().default(0),
    error_rate: z.number().min(0).max(1).default(0),
    // Decoupled Health & Discovery Scores
    target_health: TargetHealthStatusSchema.default('untested'),
    target_health_score: z.number().min(0).max(100).default(100),
    discovery_score: z.number().min(0).max(100).default(50),
    adaptive_score: z.number().default(50),
    consecutive_low_yield: z.number().int().nonnegative().default(0),
    consecutive_failures: z.number().int().nonnegative().default(0),
    cooldown_until: z.string().nullable().default(null),
    last_outcome: ExtractionOutcomeSchema.nullable().default(null),
    last_error_reason: z.string().nullable().default(null),
  })
  .transform((t) => ({
    ...t,
    configured_max_pages: t.configured_max_pages ?? t.max_pages,
  }));
export type ScanTarget = z.output<typeof ScanTargetSchema>;
export type ScanTargetInput = z.input<typeof ScanTargetSchema>;

/**
 * Parent ScanJob for Sequential / Lazy Page Task Generation
 */
export const JobStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'paused',
  'safety_paused',
  'stopped',
  'skipped',
  'failed',
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const ScanJobSchema = z.object({
  job_id: z.string().min(1),
  run_id: z.string().min(1),
  round_number: z.number().int().min(1),
  category_id: z.string().min(1),
  category_name: z.string().min(1),
  parent_category: z.string().min(1),
  source_type: SourceTypeSchema,
  scan_mode: ScanModeSchema,
  base_url: z.string().url(),
  sort_mode: SortModeSchema,
  sort_order: z.number().int().nonnegative().default(100),
  priority: z.number().int().min(1).max(100),
  start_page: z.number().int().min(1).max(250).default(1),
  configured_max_pages: z.number().int().min(1).max(250),
  effective_max_pages: z.number().int().min(1).max(250),
  /** Last page without the shared budget; only set when `effective_max_pages` is a share of it. */
  requested_max_pages: z.number().int().min(1).max(250).nullable().default(null),
  next_page_to_scan: z.number().int().min(1),
  attempted_pages: z.number().int().nonnegative().default(0),
  valid_pages: z.number().int().nonnegative().default(0),
  /** Valid pages in a row with too few ads that are new today. */
  consecutive_low_yield: z.number().int().nonnegative().default(0),
  skipped_remaining_pages: z.number().int().nonnegative().default(0),
  ads_found: z.number().int().nonnegative().default(0),
  last_page_signature: z.string().nullable().default(null),
  status: JobStatusSchema.default('pending'),
  skip_reason: SkipReasonSchema.nullable().default(null),
  stop_reason: z.string().nullable().default(null),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type ScanJob = z.infer<typeof ScanJobSchema>;

export const ScanTaskSchema = z.object({
  task_id: z.string().min(1),
  job_id: z.string().nullable().default(null),
  dedupe_signature: z.string().min(3),
  run_id: z.string().min(1),
  round_number: z.number().int().min(1),
  scan_mode: ScanModeSchema,
  category_id: z.string().min(1),
  category_name: z.string().min(1),
  source_type: SourceTypeSchema,
  target_url: z.string().url(),
  actual_url: z.string().nullable().default(null),
  sort_mode: SortModeSchema,
  sort_order: z.number().int().nonnegative().default(100),
  page_number: z.number().int().min(1),
  detected_page: z.number().int().min(1).nullable().default(null),
  priority: z.number().int().min(1).max(100),
  status: TaskStatusSchema,
  outcome: ExtractionOutcomeSchema.nullable().default(null),
  skip_reason: SkipReasonSchema.nullable().default(null),
  attempt_count: z.number().int().nonnegative().default(0),
  max_attempts: z.number().int().positive().default(2),
  created_at: z.string().datetime(),
  started_at: z.string().datetime().nullable().default(null),
  completed_at: z.string().datetime().nullable().default(null),
  duration_ms: z.number().nonnegative().nullable().default(null),
  ads_found: z.number().int().nonnegative().default(0),
  organic_found: z.number().int().nonnegative().default(0),
  unknown_found: z.number().int().nonnegative().default(0),
  new_listings_found: z.number().int().nonnegative().default(0),
  diagnostics: PageDiagnosticsSchema.nullable().default(null),
  error_code: z.string().nullable().default(null),
  error_message: z.string().nullable().default(null),
});
export type ScanTask = z.infer<typeof ScanTaskSchema>;

export const RunStatusSchema = z.enum([
  'running',
  'paused',
  'safety_paused',
  'paused_safety',
  'stopping',
  'completed',
  'partially_completed',
  'stopped',
  'failed',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const CompletionReasonSchema = z.enum([
  'COMPLETED_AS_PLANNED',
  'COMPLETED_DAILY_TARGET_REACHED',
  'COMPLETED_PAGE_BUDGET_REACHED',
  'COMPLETED_PAGINATION_END',
  'PARTIALLY_COMPLETED',
  'STOPPED_BY_OPERATOR',
  'STOPPED_ACCESS_RESTRICTED',
  'FAILED',
]);
export type CompletionReason = z.infer<typeof CompletionReasonSchema>;

/**
 * Scan Session / Run Summary (`scan_runs` store; `session_id` aliases `run_id`)
 */
export const ScanRunSchema = z.object({
  run_id: z.string().min(1),
  round_number: z.number().int().min(1),
  scheduled_round_index: z.number().int().positive().nullable().default(null),
  scan_mode: z.enum(['deep_scan', 'discovery', 'tracking', 'mixed']),
  trigger: z.enum(['manual', 'scheduled', 'continuous', 'recovery']),
  status: RunStatusSchema,
  completion_reason: CompletionReasonSchema.nullable().default(null),
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  started_at: z.string().datetime(),
  ended_at: z.string().datetime().nullable().default(null),
  duration_ms: z.number().nonnegative().default(0),
  planned_targets: z.number().int().nonnegative().default(0),
  completed_targets: z.number().int().nonnegative().default(0),
  planned_pages: z.number().int().nonnegative().default(0),
  attempted_pages: z.number().int().nonnegative().default(0),
  valid_pages: z.number().int().nonnegative().default(0),
  pages_with_ads: z.number().int().nonnegative().default(0),
  zero_ads_pages: z.number().int().nonnegative().default(0),
  pages_scanned: z.number().int().nonnegative().default(0),
  skipped_pages: z.number().int().nonnegative().default(0),
  restricted_pages: z.number().int().nonnegative().default(0),
  error_pages: z.number().int().nonnegative().default(0),
  tasks_total: z.number().int().nonnegative().default(0),
  tasks_completed: z.number().int().nonnegative().default(0),
  tasks_failed: z.number().int().nonnegative().default(0),
  raw_ads_found: z.number().int().nonnegative().default(0),
  round_unique_ads: z.number().int().nonnegative().default(0),
  daily_new_additions: z.number().int().nonnegative().default(0),
  unique_ads_found: z.number().int().nonnegative().default(0),
  new_listings_found: z.number().int().nonnegative().default(0),
  existing_listings_found: z.number().int().nonnegative().default(0),
  duplicate_ads_found: z.number().int().nonnegative().default(0),
  images_captured_count: z.number().int().nonnegative().default(0),
  stop_reason: z.string().nullable().default(null),
  sync_status: SyncStatusSchema.default('local_only'),
});
export type ScanRun = z.infer<typeof ScanRunSchema>;

/**
 * Sections 9, 10 & 11: Master Listing Record with Verified Image Metadata & Price Breakdown.
 * Tagged with `metadata_source` so captured card metadata never overwrites fresher official API data on Merch Research.
 */
export const MasterListingSchema = z
  .object({
    listing_id: z.string().regex(/^\d+$/),
    listing_url: z.string().url(),
    title: z.string().nullable().default(null),
    shop_id: z.string().nullable().default(null),
    shop_name: z.string().nullable().default(null),
    price: z.string().nullable().default(null),
    original_price: z.string().nullable().default(null),
    currency: z.string().nullable().default(null),
    discount: z.string().nullable().default(null),
    price_text: z.string().nullable().default(null),
    primary_image_url: z.string().nullable().default(null),
    image_url: z.string().nullable().default(null),
    image_urls: z.array(z.string()).default([]),
    image_width: z.number().int().positive().nullable().default(null),
    image_height: z.number().int().positive().nullable().default(null),
    image_source: ImageSourceSchema.nullable().default(null),
    image_observed_at: z.string().nullable().default(null),
    last_evidence: AdDetectionEvidenceSchema.nullable().default(null),
    metadata_source: z.enum(['captured_card', 'official_api']).default('captured_card'),
    first_seen_at: z.string().datetime(),
    last_seen_at: z.string().datetime(),
    first_report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    last_report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    first_session_id: z.string().nullable().default(null),
    last_session_id: z.string().nullable().default(null),
    observed_count: z.number().int().min(1),
    observed_days_count: z.number().int().min(1).default(1),
    categories: z.array(z.string()),
    category_names: z.array(z.string()),
    sort_modes: z.array(SortModeSchema),
    sync_status: SyncStatusSchema.default('local_only'),
  })
  .transform((m) => {
    const primary = m.primary_image_url ?? m.image_url ?? m.image_urls[0] ?? null;
    const urls =
      m.image_urls.length > 0
        ? m.image_urls
        : primary
          ? [primary]
          : [];
    return {
      ...m,
      primary_image_url: primary,
      image_url: primary,
      image_urls: urls,
    };
  });
export type MasterListing = z.output<typeof MasterListingSchema>;
export type MasterListingInput = z.input<typeof MasterListingSchema>;

export const DailyUniqueListingSchema = z.object({
  key: z.string(), // `${report_date}:${listing_id}`
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  listing_id: z.string().regex(/^\d+$/),
  is_new_to_system: z.boolean(),
  has_image: z.boolean().default(false),
  first_observed_at: z.string().datetime(),
  last_observed_at: z.string().datetime(),
  observations_today: z.number().int().min(1),
  first_run_id: z.string().optional(),
  category_id: z.string(),
  category_name: z.string(),
  sort_mode: SortModeSchema,
});
export type DailyUniqueListing = z.infer<typeof DailyUniqueListingSchema>;

export interface DailyRollupRecord {
  report_date: string;
  raw_observations: number;
  daily_unique_ads: number;
  daily_unique_with_image: number;
  new_master_listings: number;
  existing_master_listings: number;
  duplicate_observations: number;
  attempted_pages: number;
  valid_pages: number;
  pages_with_ads: number;
  zero_ads_pages: number;
  extraction_errors: number;
  restricted_pages: number;
  skipped_tasks: number;
  hourly_observations: number[];
  hourly_unique_ads: number[];
  updated_at: string;
}

export interface DailyStatsSummary {
  report_date: string;
  raw_ads: number;
  raw_observations: number;
  daily_unique_ads: number;
  daily_unique_with_image: number;
  image_coverage: number; // daily_unique_with_image / daily_unique_ads (0..1)
  new_listings: number;
  new_master_listings: number;
  existing_listings: number;
  existing_master_listings: number;
  duplicate_ads: number;
  duplicate_observations: number;
  duplicate_rate: number;
  attempted_pages: number;
  valid_pages: number;
  pages_scanned: number;
  pages_with_ads: number;
  zero_ads_pages: number;
  extraction_errors: number;
  restricted_pages: number;
  skipped_tasks: number;
  ads_per_page: number;
  ads_per_valid_page: number;
  unique_ads_per_valid_page: number;
  unique_yield_per_attempt: number;
  hourly_observations: number[];
  hourly_unique_ads: number[];
}

export interface FeasibilityAssessment {
  daily_target: number;
  daily_page_budget: number;
  expected_max_raw_ads: number;
  effective_round_capacity_pages: number;
  measured_unique_yield_per_page: number;
  actual_unique_ads_per_valid_page: number;
  sample_valid_pages: number;
  confidence: 'insufficient_data' | 'low' | 'medium' | 'high';
  projected_daily_unique_ads: number;
  already_collected_unique_ads: number;
  remaining_budget_pages: number;
  remaining_unique_target: number;
  is_target_feasible: boolean;
  warning_message: string | null;
}

/** One upload of a session (`sync_queue`). `body` is the exact text that is sent, and sent again, until it is confirmed. */
export interface SyncBatch {
  batch_id: string; // `${session_id}#${seq}`
  session_id: string;
  seq: number;
  /** Emptied once the session is finalized; the rest of the row stays as a receipt. */
  body: string | null;
  sha256: string;
  bytes: number;
  page_scan_ids: string[];
  observations: number;
  outcomes: Record<string, number>;
  /** stored: not confirmed yet. abandoned: never stored by the server, its pages went into other batches. */
  status: 'stored' | 'confirmed' | 'abandoned';
  abandoned_reason: string | null;
  attempts: number;
  created_at: string;
  confirmed_at: string | null;
}

/**
 * pending: not synced yet. sending: being sent. waiting: continues by itself at `next_retry_at`.
 * synced: the server confirmed the whole session. blocked: needs a person.
 * closed: nothing to send (empty session, or removed by an administrator).
 */
export type SyncSessionStatus = 'pending' | 'sending' | 'waiting' | 'synced' | 'blocked' | 'closed';

export interface SyncProblem {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** Sync state of one scan session (`sync_sessions`). What the scan itself did stays in `scan_runs`. */
export interface SyncSession {
  session_id: string;
  status: SyncSessionStatus;
  trigger: 'manual' | 'automatic';
  pages: number;
  observations: number;
  batches: number;
  batches_confirmed: number;
  /** Batches the server holds under this session that this outbox did not write. */
  foreign_seqs: number[];
  problem: SyncProblem | null;
  /** True until the observations carry the `synced` label; a stopped worker finishes it later. */
  labels_pending: boolean;
  connection_id: string | null;
  updated_at: string;
  synced_at: string | null;
}

/** The one running or last sync (`kv_state`), stored so that an alarm or a browser start can continue it. */
export interface SyncJob {
  active: boolean;
  trigger: 'manual' | 'automatic';
  /** null: every ended session that is not synced. */
  session_ids: string[] | null;
  started_at: string;
  finished_at: string | null;
  next_retry_at: string | null;
  /** Failures in a row without any progress. */
  failures: number;
  current_session_id: string | null;
  sessions_synced: number;
  observations_synced: number;
  problem: SyncProblem | null;
}

/** Answer to the last "Test connection" or sync start (`kv_state`). Never holds the token. */
export interface SyncConnection {
  ok: boolean;
  checked_at: string;
  base_url: string;
  connection_id: string | null;
  contract_version: string | null;
  data_class: 'synthetic' | 'live' | null;
  manual_allowed: boolean;
  automatic_allowed: boolean;
  clock_offset_ms: number | null;
  problem: SyncProblem | null;
}

export const LogLevelSchema = z.enum(['info', 'warn', 'error', 'safety']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export interface CollectorLogEntry {
  id?: number;
  timestamp: string;
  level: LogLevel;
  scope: string;
  code: string;
  message: string;
  run_id?: string | null;
  round_number?: number | null;
  target_id?: string | null;
  details?: Record<string, unknown>;
}

export const DailyTargetPresetSchema = z.enum([
  '1000',
  '5000',
  '10000',
  '20000',
  '40000',
  'custom',
]);
export type DailyTargetPreset = z.infer<typeof DailyTargetPresetSchema>;

export const CollectorSettingsSchema = z.object({
  // 1. General
  collector_id: z.string().min(3),
  collector_name: z.string().min(1).default('Linux Primary Collector'),
  market: z.string().min(2).max(10).default('US'),
  reporting_timezone: z.string().default('Asia/Ho_Chi_Minh'),
  theme: z.enum(['system', 'light', 'dark']).default('system'),
  first_run_pending: z.boolean().default(true),

  // 2. Collection Strategy & Daily Budget
  collection_strategy: ScanModeSchema.default('deep_scan'),
  default_max_pages_per_target: z.number().int().min(1).max(250).default(250),
  resume_unfinished_targets: z.boolean().default(true),
  daily_target_preset: DailyTargetPresetSchema.default('5000'),
  daily_unique_ads_target: z.number().int().min(10).max(100000).default(5000),
  daily_page_budget: z.number().int().min(5).max(10000).default(650),
  stop_on_target_reached: z.boolean().default(true),
  /** `sequential`: the first target may use the whole day. `fair_share`: every target gets its part. */
  budget_allocation: z.enum(['sequential', 'fair_share']).default('sequential'),
  /** Leave a target after `low_pages` pages in a row with fewer than `min_new_ads` ads new today. Never for tracking. */
  early_stop_enabled: z.boolean().default(false),
  early_stop_min_pages: z.number().int().min(1).max(250).default(10),
  early_stop_low_pages: z.number().int().min(1).max(50).default(5),
  early_stop_min_new_ads: z.number().int().min(1).max(50).default(2),

  // 3. Sort & Optional Adaptive Discovery
  enable_most_recent_sort: z.boolean().default(false),
  default_relevancy_weight: z.number().min(0).max(100).default(100),
  default_most_recent_weight: z.number().min(0).max(100).default(0),
  sort_allocation_mode: z.enum(['page_budget_split', 'round_rotation']).default('round_rotation'),
  enable_top_reviews: z.boolean().default(false),
  enable_lowest_price: z.boolean().default(false),
  enable_highest_price: z.boolean().default(false),
  adaptive_discovery_enabled: z.boolean().default(false),
  adaptive_min_sample_pages: z.number().int().min(2).max(50).default(5),
  low_yield_threshold: z.number().min(0).max(5).default(0.5),
  max_pages_cap: z.number().int().min(1).max(250).default(25),

  // 4. Scheduling (Automatic Collection OFF by default per Section 17C)
  schedule_mode: z.enum(['manual', 'scheduled', 'continuous']).default('manual'),
  rounds_per_day: z.number().int().min(1).max(24).default(4),
  count_manual_runs_toward_schedule_limit: z.boolean().default(false),
  round_interval_minutes: z.number().int().min(15).max(1440).default(180),
  allowed_start_hour: z.number().int().min(0).max(23).default(0),
  allowed_end_hour: z.number().int().min(1).max(24).default(24),

  // 5. Browser
  reuse_scanner_tab: z.boolean().default(true),
  scanner_tab_active: z.boolean().default(false),
  max_concurrent_tasks: z.number().int().min(1).max(3).default(1),
  page_load_timeout_ms: z.number().int().min(5000).max(120000).default(25000),
  render_settle_delay_ms: z.number().int().min(200).max(10000).default(1200),

  // 6. Storage
  retention_days: z.number().int().min(3).max(365).default(30),
  max_log_entries: z.number().int().min(200).max(50000).default(5000),
  protect_unsynced_data: z.boolean().default(true),

  // 7. Backend Integration (Manual Sync default per Section 17C & 19)
  backend_enabled: z.boolean().default(false),
  auto_sync_enabled: z.boolean().default(false),
  backend_base_url: z.string().default('http://localhost:8100'),
  backend_api_token: z.string().default(''),
  sync_max_payload_kb: z.number().int().min(64).max(2048).default(900),
  sync_max_retries: z.number().int().min(1).max(12).default(6),
  heartbeat_interval_minutes: z.number().int().min(1).max(60).default(5),

  // 8. Export
  auto_export_enabled: z.boolean().default(false),
  auto_export_format: z.enum(['zip', 'csv', 'json']).default('zip'),
  export_filename_prefix: z.string().default('etsy_ads'),
  native_host_enabled: z.boolean().default(false),
  native_host_name: z.string().default('com.merchresearch.etsy_collector'),

  // 9. Safety & Limits
  min_delay_between_pages_ms: z.number().int().min(1000).max(60000).default(3500),
  max_delay_between_pages_ms: z.number().int().min(1500).max(120000).default(6500),
  max_task_retries: z.number().int().min(1).max(5).default(2),
  watchdog_stale_task_ms: z.number().int().min(15000).max(300000).default(60000),
  pause_on_captcha_or_rate_limit: z.boolean().default(true),
  max_consecutive_errors: z.number().int().min(2).max(20).default(5),

  // 10. Advanced
  simulation_fixture_mode: z.boolean().default(false),
  debug_logging: z.boolean().default(false),
});
export type CollectorSettings = z.infer<typeof CollectorSettingsSchema>;

export type EngineStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'safety_paused'
  | 'paused_safety'
  | 'stopping'
  | 'stopped';

export interface EngineRuntimeState {
  status: EngineStatus;
  active_run_id: string | null;
  active_runner_token: string | null;
  current_round: number;
  current_job_id: string | null;
  current_task_id: string | null;
  current_target_id: string | null;
  current_category_name: string | null;
  current_page: number;
  current_target_max_pages: number;
  scanner_tab_id: number | null;
  consecutive_errors: number;
  // Independent Safety Lock — survives Stop AND survives Factory Reset until operator confirms access
  safety_lock_active: boolean;
  safety_lock_code: string | null;
  safety_block_reason: string | null;
  safety_locked_at: string | null;
  last_heartbeat_at: string | null;
  last_sync_at: string | null;
  last_export_at: string | null;
  last_reset_at: string | null;
  last_error: string | null;
  last_warning: string | null;
  updated_at: string;
}
