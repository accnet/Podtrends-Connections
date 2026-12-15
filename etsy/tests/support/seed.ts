/** Ended scan sessions with synthetic listings, written the way the scan engine writes them. */
import { ingestObservationsBatch } from '../../src/pipeline/deduplicator';
import { getDb } from '../../src/storage/db';
import { getSettings } from '../../src/storage/repositories';
import {
  PageScanRecordSchema,
  ScanRunSchema,
  type PageScanRecord,
  type ScanRun,
} from '../../src/types/schemas';

export const SYNTHETIC_ID = 9_900_000_000_000;

export interface SeedOptions {
  pages?: number;
  adsPerPage?: number;
  startedAt?: string;
  /** First listing number; sessions with the same number see the same listings. */
  firstListing?: number;
  listingBase?: number;
  ended?: boolean;
  priceText?: string;
  page?: (index: number) => Partial<PageScanRecord>;
  run?: Partial<ScanRun>;
}

export async function seedSession(id: string, options: SeedOptions = {}): Promise<void> {
  const { pages = 3, adsPerPage = 4, startedAt = '2026-12-14T02:00:00.000Z', firstListing = 1, ended = true } = options;
  const base = options.listingBase ?? SYNTHETIC_ID;
  const at = (second: number) => new Date(Date.parse(startedAt) + second * 1000).toISOString();
  const day = startedAt.slice(0, 10);
  const db = await getDb();
  const defaultSyncStatus = (await getSettings()).backend_enabled ? 'ready_to_sync' as const : 'local_only' as const;
  for (let index = 0; index < pages; index += 1) {
    const overrides = options.page?.(index) ?? {};
    const task = `tsk_${index}`;
    const record = PageScanRecordSchema.parse({
      page_scan_id: `${id}:${task}`,
      session_id: id,
      task_id: task,
      target_id: 'clothing-tshirts',
      category: 'T-shirts',
      source_type: 'search',
      keyword: 'graphic t-shirt',
      sort_mode: 'relevancy',
      page_number: (index % 250) + 1,
      detected_page: (index % 250) + 1,
      expected_url: `https://www.etsy.com/search?q=graphic+t-shirt&page=${index + 1}`,
      actual_url: `https://www.etsy.com/search?q=graphic+t-shirt&page=${index + 1}`,
      scanned_at: at(index + 1),
      report_date: day,
      result: 'ok',
      outcome: 'SUCCESS_WITH_ADS',
      ads_count: adsPerPage,
      organic_count: 48,
      ...overrides,
    });
    if (adsPerPage > 0 && (record.result === 'ok' || record.result === 'incomplete')) {
      await ingestObservationsBatch(
        Array.from({ length: adsPerPage }, (_, slot) => {
          const number = firstListing + index * adsPerPage + slot;
          const listing = String(base + number);
          return {
            schema_version: 2 as const,
            idempotency_key: `${record.page_scan_id}:${listing}:${slot + 1}`,
            page_scan_id: record.page_scan_id,
            session_id: id,
            listing_id: listing,
            listing_url: `https://www.etsy.com/listing/${listing}/synthetic`,
            source_type: 'search' as const,
            category_id: 'clothing-tshirts',
            category_name: 'T-shirts',
            source_url: record.expected_url,
            sort_mode: 'relevancy' as const,
            page_number: record.page_number,
            position: slot + 1,
            ad_position: slot + 1,
            is_ad: true as const,
            ad_detection_evidence: 'visible_ad_label' as const,
            observed_at: record.scanned_at,
            report_date: day,
            report_hour: 9,
            market: record.market,
            run_id: id,
            task_id: task,
            collector_id: 'col_synthetic_test',
            extractor_version: '1.2.0',
            title: `Synthetic Tee ${number} – áo thun 🐱`,
            shop_id: String(990_000_000 + (number % 50)),
            shop_name: `SyntheticShop${number % 50}`,
            price_text: options.priceText ?? '$15.50',
            image_url: `https://i.etsystatic.com/synthetic/il_794xN.${listing}.jpg`,
          };
        }),
        { defaultSyncStatus }
      );
    }
    await db.put('page_scans', record);
  }
  await db.put(
    'scan_runs',
    ScanRunSchema.parse({
      run_id: id,
      round_number: 1,
      scan_mode: 'deep_scan',
      trigger: 'manual',
      status: ended ? 'completed' : 'running',
      completion_reason: ended ? 'COMPLETED_AS_PLANNED' : null,
      report_date: day,
      started_at: startedAt,
      ended_at: ended ? at(pages + 2) : null,
      planned_pages: pages,
      attempted_pages: pages,
      valid_pages: pages,
      raw_ads_found: pages * adsPerPage,
      ...options.run,
    })
  );
}
