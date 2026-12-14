import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;
export const EXTRACTOR_VERSION = '1.0.0' as const;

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
  'skipped',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const SyncStatusSchema = z.enum(['pending', 'synced', 'failed']);
export type SyncStatus = z.infer<typeof SyncStatusSchema>;

export const AdDetectionEvidenceSchema = z.enum([
  'visible_ad_label',
  'aria_ad_badge',
  'data_ad_attribute',
  'logging_ad_url',
]);
export type AdDetectionEvidence = z.infer<typeof AdDetectionEvidenceSchema>;

export const SortStrategyConfigSchema = z.object({
  mode: SortModeSchema,
  weight: z.number().min(0).max(100),
  enabled: z.boolean(),
});
export type SortStrategyConfig = z.infer<typeof SortStrategyConfigSchema>;

/**
 * Section 12: Data Collection Schema
 */
export const AdObservationSchema = z.object({
  schema_version: z.literal(1),
  idempotency_key: z.string().min(5),
  listing_id: z.string().regex(/^\d+$/, 'listing_id must be numeric'),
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
  // Optional passive card fields (never fetched from listing detail page)
  title: z.string().nullable().optional(),
  shop_id: z.string().nullable().optional(),
  shop_name: z.string().nullable().optional(),
  price_text: z.string().nullable().optional(),
  sync_status: SyncStatusSchema.default('pending'),
});
export type AdObservation = z.infer<typeof AdObservationSchema>;

/**
 * Section 6 & 11: Category / Scan Target Schema
 */
export const ScanTargetSchema = z.object({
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
  max_pages: z.number().int().min(1).max(250).default(5),
  scan_frequency_minutes: z.number().int().min(15).max(10080).default(180),
  last_scanned_at: z.string().nullable().default(null),
  next_scheduled_at: z.string().nullable().default(null),
  // Adaptive & historical performance stats
  raw_ads_collected: z.number().int().nonnegative().default(0),
  unique_ads_collected: z.number().int().nonnegative().default(0),
  new_listings_collected: z.number().int().nonnegative().default(0),
  pages_scanned: z.number().int().nonnegative().default(0),
  duplicate_rate: z.number().min(0).max(1).default(0),
  discovery_rate: z.number().min(0).max(1).default(0),
  unique_ads_per_page: z.number().nonnegative().default(0),
  new_listings_per_page: z.number().nonnegative().default(0),
  avg_scan_duration_ms: z.number().nonnegative().default(0),
  error_rate: z.number().min(0).max(1).default(0),
  adaptive_score: z.number().default(50),
  consecutive_low_yield: z.number().int().nonnegative().default(0),
  cooldown_until: z.string().nullable().default(null),
});
export type ScanTarget = z.infer<typeof ScanTargetSchema>;

/**
 * Section 8: Persistent Scan Task Schema
 */
export const ScanTaskSchema = z.object({
  task_id: z.string().min(1),
  dedupe_signature: z.string().min(1),
  run_id: z.string().min(1),
  round_number: z.number().int().min(1),
  scan_mode: ScanModeSchema,
  category_id: z.string().min(1),
  category_name: z.string().min(1),
  source_type: SourceTypeSchema,
  target_url: z.string().url(),
  sort_mode: SortModeSchema,
  page_number: z.number().int().min(1),
  priority: z.number().int().min(1).max(100),
  status: TaskStatusSchema,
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
  error_code: z.string().nullable().default(null),
  error_message: z.string().nullable().default(null),
});
export type ScanTask = z.infer<typeof ScanTaskSchema>;

/**
 * Section 9: Scan Run / Round Schema
 */
export const RunStatusSchema = z.enum([
  'running',
  'paused',
  'paused_safety',
  'completed',
  'stopped',
  'failed',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const ScanRunSchema = z.object({
  run_id: z.string().min(1),
  round_number: z.number().int().min(1),
  scan_mode: z.enum(['discovery', 'tracking', 'mixed']),
  trigger: z.enum(['manual', 'scheduled', 'continuous', 'recovery']),
  status: RunStatusSchema,
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  started_at: z.string().datetime(),
  ended_at: z.string().datetime().nullable().default(null),
  pages_scanned: z.number().int().nonnegative().default(0),
  tasks_total: z.number().int().nonnegative().default(0),
  tasks_completed: z.number().int().nonnegative().default(0),
  tasks_failed: z.number().int().nonnegative().default(0),
  raw_ads_found: z.number().int().nonnegative().default(0),
  unique_ads_found: z.number().int().nonnegative().default(0),
  new_listings_found: z.number().int().nonnegative().default(0),
  existing_listings_found: z.number().int().nonnegative().default(0),
  duplicate_ads_found: z.number().int().nonnegative().default(0),
  stop_reason: z.string().nullable().default(null),
  sync_status: SyncStatusSchema.default('pending'),
});
export type ScanRun = z.infer<typeof ScanRunSchema>;

/**
 * Section 13: Master Listing Record
 */
export const MasterListingSchema = z.object({
  listing_id: z.string().regex(/^\d+$/),
  listing_url: z.string().url(),
  title: z.string().nullable().default(null),
  shop_id: z.string().nullable().default(null),
  shop_name: z.string().nullable().default(null),
  price_text: z.string().nullable().default(null),
  first_seen_at: z.string().datetime(),
  last_seen_at: z.string().datetime(),
  first_report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  last_report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  observed_count: z.number().int().min(1),
  categories: z.array(z.string()),
  category_names: z.array(z.string()),
  sort_modes: z.array(SortModeSchema),
  sync_status: SyncStatusSchema.default('pending'),
});
export type MasterListing = z.infer<typeof MasterListingSchema>;

/**
 * Daily Unique Listing Entry & Daily Rollup Summary
 */
export const DailyUniqueListingSchema = z.object({
  key: z.string(), // `${report_date}:${listing_id}`
  report_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  listing_id: z.string().regex(/^\d+$/),
  is_new_to_system: z.boolean(),
  first_observed_at: z.string().datetime(),
  last_observed_at: z.string().datetime(),
  observations_today: z.number().int().min(1),
  category_id: z.string(),
  category_name: z.string(),
  sort_mode: SortModeSchema,
});
export type DailyUniqueListing = z.infer<typeof DailyUniqueListingSchema>;

export interface DailyStatsSummary {
  report_date: string;
  raw_ads: number;
  daily_unique_ads: number;
  new_listings: number;
  existing_listings: number;
  duplicate_ads: number;
  duplicate_rate: number;
  pages_scanned: number;
  ads_per_page: number;
  hourly_observations: number[]; // length 24
  hourly_unique_ads: number[]; // length 24
}

/**
 * Sync Queue Item
 */
export const SyncBatchSchema = z.object({
  batch_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  payload_type: z.enum(['observations', 'run']),
  observation_keys: z.array(z.string()),
  run_id: z.string().nullable().default(null),
  status: z.enum(['pending', 'in_flight', 'synced', 'failed']),
  attempt_count: z.number().int().nonnegative().default(0),
  created_at: z.string().datetime(),
  next_retry_at: z.string().datetime(),
  last_error: z.string().nullable().default(null),
});
export type SyncBatch = z.infer<typeof SyncBatchSchema>;

/**
 * Structured Operational Log Record
 */
export const LogLevelSchema = z.enum(['info', 'warn', 'error', 'safety']);
export type LogLevel = z.infer<typeof LogLevelSchema>;

export interface CollectorLogEntry {
  id?: number;
  timestamp: string;
  level: LogLevel;
  scope: string;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Section 18: 10-Group Collector Settings Schema
 */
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

  // 2. Collection Targets (Section 10)
  daily_target_preset: DailyTargetPresetSchema.default('5000'),
  daily_unique_ads_target: z.number().int().min(10).max(100000).default(5000),
  daily_page_budget: z.number().int().min(5).max(10000).default(650),
  stop_on_target_reached: z.boolean().default(true),

  // 3. Scan Strategies (Section 7 & 11)
  default_relevancy_weight: z.number().min(0).max(100).default(70),
  default_most_recent_weight: z.number().min(0).max(100).default(30),
  enable_top_reviews: z.boolean().default(false),
  enable_lowest_price: z.boolean().default(false),
  enable_highest_price: z.boolean().default(false),
  adaptive_discovery_enabled: z.boolean().default(true),
  low_yield_threshold: z.number().min(0).max(5).default(0.5),
  max_pages_cap: z.number().int().min(1).max(250).default(25),

  // 4. Scheduling (Section 9)
  schedule_mode: z.enum(['manual', 'scheduled', 'continuous']).default('scheduled'),
  rounds_per_day: z.number().int().min(1).max(24).default(4),
  round_interval_minutes: z.number().int().min(15).max(1440).default(180),
  allowed_start_hour: z.number().int().min(0).max(23).default(0),
  allowed_end_hour: z.number().int().min(1).max(24).default(24),

  // 5. Browser
  reuse_scanner_tab: z.boolean().default(true),
  scanner_tab_active: z.boolean().default(false),
  max_concurrent_tasks: z.number().int().min(1).max(3).default(1),
  page_load_timeout_ms: z.number().int().min(5000).max(120000).default(25000),
  render_settle_delay_ms: z.number().int().min(200).max(10000).default(1200),

  // 6. Storage (Section 14)
  retention_days: z.number().int().min(3).max(365).default(30),
  max_log_entries: z.number().int().min(200).max(50000).default(5000),
  protect_unsynced_data: z.boolean().default(true),

  // 7. Backend Integration (Section 16)
  backend_enabled: z.boolean().default(false),
  backend_base_url: z.string().default('http://localhost:8787'),
  backend_api_token: z.string().default(''),
  sync_batch_size: z.number().int().min(10).max(500).default(100),
  sync_max_payload_kb: z.number().int().min(64).max(2048).default(512),
  heartbeat_interval_minutes: z.number().int().min(1).max(60).default(5),

  // 8. Export (Section 15)
  auto_export_enabled: z.boolean().default(false),
  auto_export_format: z.enum(['zip', 'csv', 'json']).default('zip'),
  export_filename_prefix: z.string().default('etsy_ads'),
  native_host_enabled: z.boolean().default(false),
  native_host_name: z.string().default('com.merchresearch.etsy_collector'),

  // 9. Safety & Limits (Section 20)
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
 * Engine Persistent Checkpoint State
 */
export interface EngineRuntimeState {
  status: 'idle' | 'running' | 'paused' | 'paused_safety' | 'stopped';
  active_run_id: string | null;
  current_round: number;
  current_task_id: string | null;
  current_category_name: string | null;
  scanner_tab_id: number | null;
  consecutive_errors: number;
  safety_block_reason: string | null;
  last_heartbeat_at: string | null;
  last_sync_at: string | null;
  last_export_at: string | null;
  last_error: string | null;
  updated_at: string;
}
