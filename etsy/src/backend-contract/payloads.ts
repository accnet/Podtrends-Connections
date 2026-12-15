import { z } from 'zod';
import { AdObservationSchema, ScanRunSchema } from '../types/schemas';

export const API_CONTRACT_VERSION = '2026-12-15' as const;

export const RejectedBatchItemSchema = z.object({
  idempotency_key: z.string(),
  reason: z.string(),
});
export type RejectedBatchItem = z.infer<typeof RejectedBatchItemSchema>;

/**
 * POST /api/collectors/etsy/ads/observations/batch
 */
export const ObservationBatchUploadRequestSchema = z.object({
  api_version: z.string().default(API_CONTRACT_VERSION),
  batch_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  collector_id: z.string().min(1),
  sent_at: z.string().datetime(),
  observations: z.array(AdObservationSchema).min(1).max(500),
});
export type ObservationBatchUploadRequest = z.infer<
  typeof ObservationBatchUploadRequestSchema
>;

export const ObservationBatchUploadResponseSchema = z.object({
  ok: z.boolean(),
  batch_id: z.string(),
  idempotency_key: z.string(),
  accepted_count: z.number().int().nonnegative(),
  deduped_count: z.number().int().nonnegative(),
  rejected_items: z.array(RejectedBatchItemSchema).default([]),
  unique_listing_ids: z.number().int().nonnegative(),
  queued_for_bulk_refresh: z.number().int().nonnegative(),
  skipped_fresh_snapshots: z.number().int().nonnegative(),
  server_timestamp: z.string().datetime(),
});
export type ObservationBatchUploadResponse = z.infer<
  typeof ObservationBatchUploadResponseSchema
>;

/**
 * POST /api/collectors/etsy/ads/runs
 */
export const RunReportUploadRequestSchema = z.object({
  api_version: z.string().default(API_CONTRACT_VERSION),
  collector_id: z.string().min(1),
  run: ScanRunSchema,
});
export type RunReportUploadRequest = z.infer<typeof RunReportUploadRequestSchema>;

/**
 * POST /api/collectors/heartbeat
 */
export const HeartbeatRequestSchema = z.object({
  api_version: z.string().default(API_CONTRACT_VERSION),
  collector_id: z.string().min(1),
  collector_name: z.string(),
  browser: z.string(),
  engine_status: z.string(),
  active_run_id: z.string().nullable(),
  pending_sync_count: z.number().int().nonnegative(),
  daily_unique_ads: z.number().int().nonnegative(),
  pages_scanned_today: z.number().int().nonnegative(),
  sent_at: z.string().datetime(),
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;
