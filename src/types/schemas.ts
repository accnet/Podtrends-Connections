import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;
export const EXTRACTOR_VERSION = '1.1.0' as const;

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

export const ScanModeSchema = z.enum(['discovery', 'tracking']);
export type ScanMode = z.infer<typeof ScanModeSchema>;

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

/**
 * V1.1 Explicit Sync States (backward-compatible with V1 'pending')
 */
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

/**
 * Section 4: Explicit Extraction Outcomes
 */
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

/**
 * Section 6: Explicit Skip Reasons (replaces generic SKIPPED)
 */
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

/**
 * Section 4 & 5: Page Extraction & Pagination Identity Diagnostics
 */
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
 * Ad Observation Schema (backward-compatible with V1 records)
 */
export const AdObservationSchema = z.object({
  schema_version: z.literal(1),
  idempotency_key: z.string().min(5),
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
  observed_at: z.string().datetime(),
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  report_hour: z.number().int().min(0).max(23),
  market: z.string().min(2).max(10).default('US'),
  run_id: z.string().min(1),
  task_id: z.string().min(1),
  collector_id: z.string().min(1),
  extractor_version: z.string().min(1),
  // Optional passive card fields (never fetched from detail page)
  title: z.string().nullable().optional(),
  shop_id: z.string().nullable().optional(),
  shop_name: z.string().nullable().optional(),
  price_text: z.string().nullable().optional(),
  image_url: z.string().nullable().optional(),
  sync_status: SyncStatusSchema.default('local_only'),
});
export type AdObservation = z.infer<typeof AdObservationSchema>;

export const TargetHealthStatusSchema = z.enum([
  'healthy',
  'degraded',
  'failing',
  'restricted',
  'untested',
]);
export type TargetHealthStatus = z.infer<typeof TargetHealthStatusSchema>;

/**
 * Scan Target Schema (V1.1 separates configured_max_pages vs effective/adaptive allocation
 * and separates Target Health from Discovery Score)
 */
export const ScanTargetSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    parent_category: z.string().min(1),
    source_type: SourceTypeSchema,
    category_url: z.string().url(),
    url_verified: z.boolean().default(true),
    taxonomy_id: z.number().int().positive().nullable().default(null),
    scan_mode: ScanModeSchema.default('discovery'),
    enabled: z.boolean().default(true),
    priority: z.number().int().min(1).max(100).default(50),
    sort_strategies: z.array(SortStrategyConfigSchema).min(1),
    // `max_pages` is preserved as user's configured max pages for V1 compatibility; never mutated by Adaptive Discovery
    max_pages: z.number().int().min(1).max(250).default(5),
    configured_max_pages: z.number().int().min(1).max(250).optional(),
    adaptive_allocated_pages: z.number().int().min(1).max(250).nullable().default(null),
    detected_available_pages: z.number().int().min(1).nullable().default(null),
    scan_frequency_minutes: z.number().int().min(15).max(10080).default(180),
    last_scanned_at: z.string().nullable().default(null),
    next_scheduled_at: z.string().nullable().default(null),
    // Cumulative & diagnostic page counters
    raw_ads_collected: z.number().int().nonnegative().default(0),
    unique_ads_collected: z.number().int().nonnegative().default(0),
    new_listings_collected: z.number().int().nonnegative().default(0),
    pages_scanned: z.number().int().nonnegative().default(0), // Valid pages scanned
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
    adaptive_score: z.number().default(50), // Synced alias for backward compatibility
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
 * Section 6: Parent ScanJob for Lazy Page Task Generation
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
  parent_category: z.string().default('General'),
  source_type: SourceTypeSchema,
  scan_mode: ScanModeSchema,
  base_url: z.string().url(),
  sort_mode: SortModeSchema,
  priority: z.number().int().min(1).max(100),
  configured_max_pages: z.number().int().min(1).max(250),
  effective_max_pages: z.number().int().min(1).max(250),
  next_page_to_scan: z.number().int().min(1).default(1),
  attempted_pages: z.number().int().nonnegative().default(0),
  valid_pages: z.number().int().nonnegative().default(0),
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

/**
 * Child ScanTask Schema (1 page navigation unit, backward-compatible with V1)
 */
export const ScanTaskSchema = z.object({
  task_id: z.string().min(1),
  job_id: z.string().optional(),
  dedupe_signature: z.string().min(1),
  run_id: z.string().min(1),
  round_number: z.number().int().min(1),
  scan_mode: ScanModeSchema,
  category_id: z.string().min(1),
  category_name: z.string().min(1),
  source_type: SourceTypeSchema,
  target_url: z.string().url(),
  actual_url: z.string().nullable().default(null),
  sort_mode: SortModeSchema,
  page_number: z.number().int().min(1),
  detected_page: z.number().int().nullable().default(null),
  priority: z.number().int().min(1).max(100),
  status: TaskStatusSchema,
  outcome: ExtractionOutcomeSchema.nullable().default(null),
  skip_reason: SkipReasonSchema.nullable().default(null),
  attempt_count: z.number().int().nonnegative().default(0),
  max_attempts: z.number().int().min(1).max(5).default(2),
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

/**
 * Section 7: Rich Run Lifecycle & Completion Reasons
 */
export const RunStatusSchema = z.enum([
  'running',
  'paused',
  'safety_paused',
  'paused_safety', // Legacy V1 alias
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

export const ScanRunSchema = z.object({
  run_id: z.string().min(1),
  round_number: z.number().int().min(1),
  scheduled_round_index: z.number().int().positive().nullable().default(null),
  scan_mode: z.enum(['discovery', 'tracking', 'mixed']),
  trigger: z.enum(['manual', 'scheduled', 'continuous', 'recovery']),
  status: RunStatusSchema,
  completion_reason: CompletionReasonSchema.nullable().default(null),
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  started_at: z.string().datetime(),
  ended_at: z.string().datetime().nullable().default(null),
  duration_ms: z.number().nonnegative().default(0),
  // Target & Page coverage breakdown
  planned_targets: z.number().int().nonnegative().default(0),
  completed_targets: z.number().int().nonnegative().default(0),
  planned_pages: z.number().int().nonnegative().default(0),
  attempted_pages: z.number().int().nonnegative().default(0),
  valid_pages: z.number().int().nonnegative().default(0),
  pages_with_ads: z.number().int().nonnegative().default(0),
  zero_ads_pages: z.number().int().nonnegative().default(0),
  pages_scanned: z.number().int().nonnegative().default(0), // Valid completed pages
  skipped_pages: z.number().int().nonnegative().default(0),
  restricted_pages: z.number().int().nonnegative().default(0),
  error_pages: z.number().int().nonnegative().default(0),
  tasks_total: z.number().int().nonnegative().default(0),
  tasks_completed: z.number().int().nonnegative().default(0),
  tasks_failed: z.number().int().nonnegative().default(0),
  // Unambiguous distinct metrics (Section 9)
  raw_ads_found: z.number().int().nonnegative().default(0),
  round_unique_ads: z.number().int().nonnegative().default(0), // COUNT DISTINCT listing_id in this round
  daily_new_additions: z.number().int().nonnegative().default(0), // Listings seen for 1st time today in this round
  unique_ads_found: z.number().int().nonnegative().default(0), // Kept synced with round_unique_ads
  new_listings_found: z.number().int().nonnegative().default(0), // New master listings
  existing_listings_found: z.number().int().nonnegative().default(0),
  duplicate_ads_found: z.number().int().nonnegative().default(0),
  stop_reason: z.string().nullable().default(null),
  sync_status: SyncStatusSchema.default('local_only'),
});
export type ScanRun = z.infer<typeof ScanRunSchema>;

/**
 * Master Listing Record (V1.1 adds observed_days_count & passive image_url)
 */
export const MasterListingSchema = z.object({
  listing_id: z.string().regex(/^\d+$/),
  listing_url: z.string().url(),
  title: z.string().nullable().default(null),
  shop_id: z.string().nullable().default(null),
  shop_name: z.string().nullable().default(null),
  price_text: z.string().nullable().default(null),
  image_url: z.string().nullable().default(null),
  first_seen_at: z.string().datetime(),
  last_seen_at: z.string().datetime(),
  first_report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  last_report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  observed_count: z.number().int().min(1),
  observed_days_count: z.number().int().min(1).default(1),
  categories: z.array(z.string()),
  category_names: z.array(z.string()),
  sort_modes: z.array(SortModeSchema),
  sync_status: SyncStatusSchema.default('local_only'),
});
export type MasterListing = z.infer<typeof MasterListingSchema>;

export const DailyUniqueListingSchema = z.object({
  key: z.string(), // `${report_date}:${listing_id}`
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  listing_id: z.string().regex(/^\d+$/),
  is_new_to_system: z.boolean(),
  first_observed_at: z.string().datetime(),
  last_observed_at: z.string().datetime(),
  observations_today: z.number().int().min(1),
  first_run_id: z.string().optional(),
  category_id: z.string(),
  category_name: z.string(),
  sort_mode: SortModeSchema,
});
export type DailyUniqueListing = z.infer<typeof DailyUniqueListingSchema>;

/**
 * Pre-aggregated O(1) Daily Rollup Record stored in `daily_rollups`
 */
export interface DailyRollupRecord {
  report_date: string;
  raw_observations: number;
  daily_unique_ads: number;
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
  hourly_observations: number[]; // length 24
  hourly_unique_ads: number[]; // length 24
  updated_at: string;
}

/**
 * Unified Statistics Summary exposed across Overview, Popup, History & Export
 */
export interface DailyStatsSummary {
  report_date: string;
  raw_ads: number; // Alias for raw_observations
  raw_observations: number;
  daily_unique_ads: number;
  new_listings: number; // Alias for new_master_listings
  new_master_listings: number;
  existing_listings: number; // Alias for existing_master_listings
  existing_master_listings: number;
  duplicate_ads: number;
  duplicate_observations: number;
  duplicate_rate: number; // (raw_observations - daily_unique_ads) / raw_observations
  attempted_pages: number;
  valid_pages: number;
  pages_scanned: number; // Valid pages
  pages_with_ads: number;
  zero_ads_pages: number;
  extraction_errors: number;
  restricted_pages: number;
  skipped_tasks: number;
  ads_per_page: number; // Ads per Valid Page
  ads_per_valid_page: number;
  unique_yield_per_attempt: number; // Daily Unique Ads / Attempted Pages
  hourly_observations: number[];
  hourly_unique_ads: number[];
}

/**
 * Section 12: Daily Target & Budget Feasibility Projection
 */
export interface FeasibilityAssessment {
  daily_target: number;
  daily_page_budget: number;
  effective_round_capacity_pages: number;
  measured_unique_yield_per_page: number;
  sample_valid_pages: number;
  confidence: 'insufficient_data' | 'low' | 'medium' | 'high';
  projected_daily_unique_ads: number;
  already_collected_unique_ads: number;
  remaining_budget_pages: number;
  is_target_feasible: boolean;
  warning_message: string | null;
}

export const SyncBatchSchema = z.object({
  batch_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  payload_type: z.enum(['observations', 'run']),
  observation_keys: z.array(z.string()),
  accepted_keys: z.array(z.string()).default([]),
  rejected_keys: z.array(z.string()).default([]),
  run_id: z.string().nullable().default(null),
  status: z.enum([
    'pending',
    'queued',
    'in_flight',
    'uploading',
    'partial',
    'synced',
    'retry_scheduled',
    'failed',
  ]),
  attempt_count: z.number().int().nonnegative().default(0),
  max_attempts: z.number().int().positive().default(6),
  created_at: z.string().datetime(),
  next_retry_at: z.string().datetime(),
  last_error: z.string().nullable().default(null),
});
export type SyncBatch = z.infer<typeof SyncBatchSchema>;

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

  // 2. Collection Targets
  daily_target_preset: DailyTargetPresetSchema.default('5000'),
  daily_unique_ads_target: z.number().int().min(10).max(100000).default(5000),
  daily_page_budget: z.number().int().min(5).max(10000).default(650),
  stop_on_target_reached: z.boolean().default(true),

  // 3. Scan Strategies & Adaptive Discovery
  default_relevancy_weight: z.number().min(0).max(100).default(70),
  default_most_recent_weight: z.number().min(0).max(100).default(30),
  sort_allocation_mode: z.enum(['page_budget_split', 'round_rotation']).default('page_budget_split'),
  enable_top_reviews: z.boolean().default(false),
  enable_lowest_price: z.boolean().default(false),
  enable_highest_price: z.boolean().default(false),
  adaptive_discovery_enabled: z.boolean().default(true),
  adaptive_min_sample_pages: z.number().int().min(2).max(50).default(5),
  low_yield_threshold: z.number().min(0).max(5).default(0.5),
  max_pages_cap: z.number().int().min(1).max(250).default(25),

  // 4. Scheduling
  schedule_mode: z.enum(['manual', 'scheduled', 'continuous']).default('scheduled'),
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

  // 7. Backend Integration
  backend_enabled: z.boolean().default(false),
  backend_base_url: z.string().default('http://localhost:8787'),
  backend_api_token: z.string().default(''),
  sync_batch_size: z.number().int().min(10).max(500).default(100),
  sync_max_payload_kb: z.number().int().min(64).max(2048).default(512),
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

/**
 * Engine Persistent Checkpoint State (V1.1 adds independent `safety_lock_active` & `active_runner_token`)
 */
export type EngineStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'safety_paused'
  | 'paused_safety' // Legacy V1 compatibility
  | 'stopping'
  | 'stopped';

export interface EngineRuntimeState {
  status: EngineStatus;
  active_run_id: string | null;
  active_runner_token: string | null;
  current_round: number;
  current_job_id: string | null;
  current_task_id: string | null;
  current_category_name: string | null;
  scanner_tab_id: number | null;
  consecutive_errors: number;
  // Independent Safety Lock — survives Stop & blocks Scheduled Alarms until operator confirms access
  safety_lock_active: boolean;
  safety_lock_code: string | null;
  safety_block_reason: string | null;
  safety_locked_at: string | null;
  last_heartbeat_at: string | null;
  last_sync_at: string | null;
  last_export_at: string | null;
  last_error: string | null;
  last_warning: string | null;
  updated_at: string;
}
