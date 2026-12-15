export const SCHEMA_VERSION_V1_0 = '1.0';
export const SCHEMA_VERSION_V1_1 = '1.1';
export const SCHEMA_VERSION = SCHEMA_VERSION_V1_1;
export const EXTRACTOR_VERSION = 'redbubble-dom-1.1.0';
export const DEFAULT_PAGE_LIMIT = 20;

export type SupportedSchemaVersion = '1.0' | '1.1';

export type MarketplaceSource = 'redbubble' | string;

export type CaptureMode =
  | 'current_page'
  | 'multi_assisted'
  | 'multi_auto'
  | 'scheduled_auto';

export type SessionStatus =
  | 'running'
  | 'paused'
  | 'paused_blocked'
  | 'completed'
  | 'failed';

export type PageCaptureStatus =
  | 'pending'
  | 'capturing'
  | 'completed'
  | 'failed'
  | 'blocked';

export type BlockReason =
  | 'cloudflare_challenge'
  | 'captcha'
  | 'access_denied'
  | 'rate_limited'
  | 'invalid_page'
  | 'context_mismatch'
  | 'stale_dom'
  | 'empty_products'
  | null;

export type RankMethod =
  | 'page_1_direct'
  | 'cumulative_verified'
  | 'unverified_duplicate_page'
  | 'unverified_high_overlap'
  | 'unverified_missing_prior_page'
  | 'unverified_inconsistent_page_size';

export type QualityGrade = 'verified' | 'degraded' | 'invalid';

export interface PageContext {
  source: MarketplaceSource;
  url: string;
  isTrendingPage: boolean;
  country: string;
  currency: string;
  category: string;
  query: string;
  sort_type: string;
  include_mature_content?: boolean;
  page: number;
  domActivePage: number | null;
  domDeclaredPageSize: number | null;
  hasNextPage: boolean;
  verifiedFields: string[];
  unverifiedFields: string[];
}

export interface PageValidationResult {
  valid: boolean;
  isSupportedMarketplace: boolean;
  isCollectibleListing: boolean;
  isTrending: boolean;
  blocked: boolean;
  blockReason: BlockReason;
  message: string;
  context: PageContext | null;
}

export interface RawObservation {
  position: number;
  work_id: string;
  title: string;
  raw_title: string;
  artist: string;
  artist_url: string;
  product_type: string;
  product_variant: string;
  product_url: string;
  image_url: string;
  price: number | null;
  currency: string;
}

export interface RankingObservation extends RawObservation {
  schema_version: string;
  snapshot_id: string;
  captured_at: string;
  country: string;
  category: string;
  sort_type: string;
  include_mature_content?: boolean;
  page: number;
  rank: number | null;
  page_size: number | null;
  rank_method: RankMethod | '';
}

export interface MissingFieldsSummary {
  work_id: number;
  title: number;
  artist: number;
  product_type: number;
  product_variant: number;
  product_url: number;
  image_url: number;
  price: number;
}

export interface PageQualityReport {
  page: number;
  product_count: number;
  unique_work_ids: number;
  intra_page_duplicates: number;
  page_fingerprint: string;
  inferred_page_size: number | null;
  max_overlap_ratio: number;
  max_overlap_page: number | null;
  overlap_by_page: Record<number, number>;
  is_duplicate_page: boolean;
  duplicate_of_page: number | null;
  rank_consistent: boolean;
  rank_method: RankMethod;
  missing_fields: MissingFieldsSummary;
  quality_grade: QualityGrade;
  warnings: string[];
}

export interface SnapshotQualitySummary {
  grade: QualityGrade;
  target_pages: number;
  completed_pages: number;
  failed_pages: number;
  missing_page_numbers: number[];
  is_complete: boolean;
  completeness_ratio: number;
  inferred_page_size: number | null;
  page_size_consistent: boolean;
  total_records: number;
  unique_works: number;
  duplicate_records: number;
  duplicate_rate: number;
  duplicate_page_numbers: number[];
  high_overlap_pairs: Array<{
    pageA: number;
    pageB: number;
    sharedWorks: number;
    overlapRatio: number;
  }>;
  rank_consistent: boolean;
  verified_rank_records: number;
  unverified_rank_records: number;
  missing_fields_totals: MissingFieldsSummary;
  warnings: string[];
}

export interface PageCheckpointState {
  page: number;
  status: PageCaptureStatus;
  record_count: number;
  unique_work_count?: number;
  page_fingerprint?: string;
  inferred_page_size?: number | null;
  max_overlap_ratio?: number;
  max_overlap_page?: number | null;
  is_duplicate_page?: boolean;
  quality_grade?: QualityGrade;
  warnings?: string[];
  quality?: PageQualityReport;
  captured_at: string | null;
  url?: string;
  error?: string;
}

export interface CollectionSession {
  snapshot_id: string;
  source: MarketplaceSource;
  country: string;
  category: string;
  query: string;
  sort_type: string;
  include_mature_content?: boolean;
  capture_mode: CaptureMode;
  schedule_id?: string | null;
  status: SessionStatus;
  block_reason: BlockReason;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  start_page: number;
  target_pages: number;
  current_page: number;
  last_url: string;
  tab_id: number | null;
  total_records: number;
  unique_works: number;
  duplicate_count: number;
  duplicate_rate?: number;
  inferred_page_size?: number | null;
  quality_summary?: SnapshotQualitySummary;
  extractor_version: string;
  /** Made by "Send test snapshot"; holds no Redbubble data. */
  synthetic?: boolean;
  pages: Record<number, PageCheckpointState>;
}

export type ActivityLogLevel = 'info' | 'success' | 'warn' | 'error';

export type ActivityLogCategory =
  | 'session'
  | 'extraction'
  | 'validation'
  | 'quality'
  | 'scheduler'
  | 'export'
  | 'storage'
  | 'sync';

export interface ActivityLogEntry {
  id?: number;
  snapshot_id: string | null;
  page?: number | null;
  category?: ActivityLogCategory;
  timestamp: string;
  level: ActivityLogLevel;
  message: string;
  details?: string;
}

export interface CollectorSettings {
  default_page_limit: number;
  default_capture_mode: CaptureMode;
  allow_auto_navigation: boolean;
  auto_nav_delay_ms: number;
  csv_include_utf8_bom: boolean;
  csv_schema_version: SupportedSchemaVersion;
  filename_prefix: string;
}

export const DEFAULT_SETTINGS: CollectorSettings = {
  default_page_limit: DEFAULT_PAGE_LIMIT,
  default_capture_mode: 'multi_assisted',
  allow_auto_navigation: false,
  auto_nav_delay_ms: 3200,
  csv_include_utf8_bom: true,
  csv_schema_version: SCHEMA_VERSION_V1_1,
  filename_prefix: 'merch_collector',
};

export type ScheduleIntervalType = 'interval_minutes' | 'daily_time';

export interface ScheduleJobConfig {
  id: string;
  name: string;
  enabled: boolean;
  source: MarketplaceSource;
  target_url: string;
  category_label: string;
  sort_type: string;
  target_pages: number;
  interval_type: ScheduleIntervalType;
  interval_minutes: number;
  daily_time_utc: string; // "HH:MM"
  auto_export_format: 'none' | 'csv' | 'zip';
  retention_max_snapshots: number;
  source_permission_confirmed: boolean;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  last_snapshot_id: string | null;
  last_status: string | null;
  next_run_at: string | null;
}

export interface ExportManifest {
  schema_version: string;
  snapshot_id: string;
  source: MarketplaceSource;
  market: string;
  category: string;
  sort_type: string;
  include_mature_content?: boolean;
  capture_mode: CaptureMode;
  schedule_id: string | null;
  started_at: string;
  finished_at: string | null;
  target_pages: number;
  completed_pages: number;
  failed_pages: number;
  completed_page_numbers: number[];
  failed_page_numbers: number[];
  missing_page_numbers: number[];
  inferred_page_size: number | null;
  page_size_consistent: boolean;
  total_records: number;
  unique_works: number;
  duplicate_count: number;
  duplicate_rate: number;
  quality_grade: QualityGrade;
  rank_consistent: boolean;
  verified_rank_records: number;
  unverified_rank_records: number;
  duplicate_page_numbers: number[];
  high_overlap_pairs: Array<{
    pageA: number;
    pageB: number;
    sharedWorks: number;
    overlapRatio: number;
  }>;
  quality_warnings: string[];
  status: SessionStatus;
  extractor_version: string;
}

export interface ExtractionDomDiagnostics {
  gridContainerDescriptor: string;
  totalCandidateCards: number;
  isolatedGridCards: number;
  excludedOutsideGridCards: number;
  domFingerprint: string;
}

export interface PageExtractionPayload {
  validation: PageValidationResult;
  context: PageContext;
  observations: RawObservation[];
  nextPageUrl: string | null;
  domDiagnostics?: ExtractionDomDiagnostics;
  capturedAt: string;
}

// --- Sync with Merch Research (src/sync) ---

/** What went wrong and what a person can do. `details` holds ids, field names and counts, never record content. */
export interface SyncProblem {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * pending: to be sent. sending, waiting: the sync has it. synced: the server has the whole snapshot.
 * blocked: needs a person, "Retry" tries again. closed: the server does not want it.
 */
export type SyncStatus = 'pending' | 'sending' | 'waiting' | 'synced' | 'blocked' | 'closed';

export interface SyncState {
  snapshot_id: string;
  status: SyncStatus;
  pages: number;
  observations: number;
  batches: number;
  batches_confirmed: number;
  /** Sequence numbers that the server holds with content this installation did not send now. */
  foreign_seqs: number[];
  /** What Merch Research did with the snapshot. Null when it was known before this sync. */
  result: 'imported' | 'duplicate' | 'checked' | null;
  problem: SyncProblem | null;
  updated_at: string;
  synced_at: string | null;
}

export interface SyncBatch {
  snapshot_id: string;
  seq: number;
  /** Null once the bytes are no longer needed. */
  body: string | null;
  sha256: string;
  bytes: number;
  page_nos: number[];
  observations: number;
  status: 'stored' | 'confirmed' | 'abandoned';
  abandoned_reason: string | null;
}

/** The current or last run. It is stored, so an alarm or a browser start can continue it. */
export interface SyncJob {
  active: boolean;
  trigger: 'manual' | 'automatic';
  /** Null: every snapshot that waits. */
  snapshot_ids: string[] | null;
  started_at: string;
  finished_at: string | null;
  next_retry_at: string | null;
  failures: number;
  current_snapshot_id: string | null;
  snapshots_synced: number;
  observations_synced: number;
  problem: SyncProblem | null;
}

/** What the last "hello" said. */
export interface SyncConnection {
  ok: boolean;
  checked_at: string;
  base_url: string;
  data_class: 'synthetic' | 'live' | null;
  manual_allowed: boolean;
  automatic_allowed: boolean;
  accept_after: string | null;
  contract_version: string | null;
  problem: SyncProblem | null;
}

export interface SyncSettings {
  base_url: string;
  token: string;
  automatic: boolean;
  /** Names this installation; Merch Research ties the connection to it. */
  collector_id: string;
}
