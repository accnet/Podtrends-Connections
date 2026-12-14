import JSZip from 'jszip';
import { getBrowserAdapter, type BrowserAdapter } from '../adapters/browser-adapter';
import { getDb } from '../storage/db';
import {
  appendLog,
  getAllScanTargets,
  getDailyStatsSummary,
  getRecentLogs,
  getSettings,
  saveRuntimeState,
} from '../storage/repositories';
import { SCHEMA_VERSION } from '../types/schemas';
import { getTodayReportDate, nowUtcIso } from '../utils/time';

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function toCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

export interface ExportArtifacts {
  reportDate: string;
  prefix: string;
  files: Record<string, string>;
  manifest: Record<string, unknown>;
}

/**
 * Generates all Section 15 CSV & JSON Manifest export files for a given reportDate (or all dates if null).
 */
export async function buildExportArtifacts(
  reportDate?: string,
  filenamePrefix?: string
): Promise<ExportArtifacts> {
  const settings = await getSettings();
  const dateKey = reportDate ?? getTodayReportDate(settings.reporting_timezone);
  const prefix = `${filenamePrefix ?? settings.export_filename_prefix}_${dateKey}`;

  const db = await getDb();
  const [dailyUniques, observations, runs, targets, logs, masterMap, dailyStats] =
    await Promise.all([
      db.getAllFromIndex('daily_unique_listings', 'by_report_date', dateKey),
      db.getAllFromIndex('ad_observations', 'by_report_date', dateKey),
      db.getAllFromIndex('scan_runs', 'by_report_date', dateKey),
      getAllScanTargets(),
      getRecentLogs({ limit: 1000 }),
      db.getAll('master_listings').then((list) => new Map(list.map((m) => [m.listing_id, m]))),
      getDailyStatsSummary(dateKey),
    ]);

  // 1. Daily unique listings CSV
  const listingsCsv = toCsv(
    [
      'report_date',
      'listing_id',
      'is_new_to_system',
      'observations_today',
      'total_observed_count',
      'first_observed_at',
      'last_observed_at',
      'category_id',
      'category_name',
      'sort_mode',
      'listing_url',
      'title',
      'shop_name',
      'price_text',
      'sync_status',
    ],
    dailyUniques.map((u) => {
      const master = masterMap.get(u.listing_id);
      return [
        u.report_date,
        u.listing_id,
        u.is_new_to_system,
        u.observations_today,
        master?.observed_count ?? u.observations_today,
        u.first_observed_at,
        u.last_observed_at,
        u.category_id,
        u.category_name,
        u.sort_mode,
        master?.listing_url ?? `https://www.etsy.com/listing/${u.listing_id}`,
        master?.title ?? '',
        master?.shop_name ?? '',
        master?.price_text ?? '',
        master?.sync_status ?? 'pending',
      ];
    })
  );

  // 2. Ad observations CSV
  const observationsCsv = toCsv(
    [
      'schema_version',
      'idempotency_key',
      'listing_id',
      'listing_url',
      'source_type',
      'category_id',
      'category_name',
      'source_url',
      'sort_mode',
      'page_number',
      'position',
      'ad_position',
      'is_ad',
      'ad_detection_evidence',
      'observed_at',
      'report_date',
      'market',
      'run_id',
      'task_id',
      'collector_id',
      'extractor_version',
      'sync_status',
    ],
    observations.map((o) => [
      o.schema_version,
      o.idempotency_key,
      o.listing_id,
      o.listing_url,
      o.source_type,
      o.category_id,
      o.category_name,
      o.source_url,
      o.sort_mode,
      o.page_number,
      o.position,
      o.ad_position,
      o.is_ad,
      o.ad_detection_evidence,
      o.observed_at,
      o.report_date,
      o.market,
      o.run_id,
      o.task_id,
      o.collector_id,
      o.extractor_version,
      o.sync_status,
    ])
  );

  // 3. Scan runs CSV
  const runsCsv = toCsv(
    [
      'run_id',
      'round_number',
      'scan_mode',
      'trigger',
      'status',
      'report_date',
      'started_at',
      'ended_at',
      'pages_scanned',
      'raw_ads_found',
      'unique_ads_found',
      'new_listings_found',
      'duplicate_ads_found',
      'stop_reason',
    ],
    runs.map((r) => [
      r.run_id,
      r.round_number,
      r.scan_mode,
      r.trigger,
      r.status,
      r.report_date,
      r.started_at,
      r.ended_at ?? '',
      r.pages_scanned,
      r.raw_ads_found,
      r.unique_ads_found,
      r.new_listings_found,
      r.duplicate_ads_found,
      r.stop_reason ?? '',
    ])
  );

  // 4. Category statistics CSV
  const categoriesCsv = toCsv(
    [
      'category_id',
      'name',
      'parent_category',
      'scan_mode',
      'enabled',
      'priority',
      'max_pages',
      'pages_scanned',
      'raw_ads_collected',
      'unique_ads_collected',
      'new_listings_collected',
      'duplicate_rate',
      'discovery_rate',
      'unique_ads_per_page',
      'new_listings_per_page',
      'adaptive_score',
      'last_scanned_at',
    ],
    targets.map((t) => [
      t.id,
      t.name,
      t.parent_category,
      t.scan_mode,
      t.enabled,
      t.priority,
      t.max_pages,
      t.pages_scanned,
      t.raw_ads_collected,
      t.unique_ads_collected,
      t.new_listings_collected,
      t.duplicate_rate,
      t.discovery_rate,
      t.unique_ads_per_page,
      t.new_listings_per_page,
      t.adaptive_score,
      t.last_scanned_at ?? '',
    ])
  );

  // 5. Error & operational logs CSV
  const errorsCsv = toCsv(
    ['timestamp', 'level', 'scope', 'code', 'message'],
    logs.map((l) => [l.timestamp, l.level, l.scope, l.code, l.message])
  );

  // 6. Manifest JSON
  const manifest = {
    schema_version: SCHEMA_VERSION,
    generated_at: nowUtcIso(),
    report_date: dateKey,
    reporting_timezone: settings.reporting_timezone,
    collector_id: settings.collector_id,
    collector_name: settings.collector_name,
    market: settings.market,
    summary: dailyStats,
    file_counts: {
      listings: dailyUniques.length,
      observations: observations.length,
      runs: runs.length,
      categories: targets.length,
      logs: logs.length,
    },
  };

  const files: Record<string, string> = {
    [`${prefix}_listings.csv`]: listingsCsv,
    [`${prefix}_observations.csv`]: observationsCsv,
    [`${prefix}_runs.csv`]: runsCsv,
    [`${prefix}_categories.csv`]: categoriesCsv,
    [`${prefix}_errors.csv`]: errorsCsv,
    [`${prefix}_manifest.json`]: JSON.stringify(manifest, null, 2),
  };

  return {
    reportDate: dateKey,
    prefix,
    files,
    manifest,
  };
}

export async function buildZipExportBytes(artifacts: ExportArtifacts): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [filename, content] of Object.entries(artifacts.files)) {
    zip.file(filename, content);
  }
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export async function buildZipExportBlob(artifacts: ExportArtifacts): Promise<Blob> {
  const bytes = await buildZipExportBytes(artifacts);
  return new Blob([bytes as unknown as BlobPart], { type: 'application/zip' });
}

export async function triggerExportDownload(
  options?: {
    reportDate?: string;
    format?: 'zip' | 'csv' | 'json';
    singleFile?: 'listings' | 'observations' | 'runs' | 'categories' | 'errors';
  },
  adapter: BrowserAdapter = getBrowserAdapter()
): Promise<{ filename: string; downloadId?: number; viaNativeHost: boolean }> {
  const settings = await getSettings();
  const artifacts = await buildExportArtifacts(options?.reportDate);
  const format = options?.format ?? settings.auto_export_format;

  // Optional Native Messaging Host write if enabled & permitted
  if (settings.native_host_enabled && (await adapter.hasPermission('nativeMessaging'))) {
    try {
      const res = await adapter.sendNativeMessage<
        Record<string, unknown>,
        { ok: boolean; written_dir?: string; error?: string }
      >(settings.native_host_name, {
        action: 'write_export_bundle',
        report_date: artifacts.reportDate,
        files: artifacts.files,
      });
      if (res?.ok) {
        await saveRuntimeState({ last_export_at: nowUtcIso() });
        await appendLog(
          'info',
          'export',
          'NATIVE_EXPORT_OK',
          `Exported bundle via Native Host to ${res.written_dir ?? 'configured directory'}`
        );
        return { filename: `${artifacts.prefix}_bundle`, viaNativeHost: true };
      }
    } catch (err: unknown) {
      await appendLog(
        'warn',
        'export',
        'NATIVE_HOST_FALLBACK',
        `Native Host export failed (${err instanceof Error ? err.message : String(err)}); falling back to Browser Downloads API`
      );
    }
  }

  let filename: string;
  let blob: Blob;

  if (format === 'zip' && !options?.singleFile) {
    filename = `${artifacts.prefix}_bundle.zip`;
    blob = await buildZipExportBlob(artifacts);
  } else if (format === 'json' && !options?.singleFile) {
    filename = `${artifacts.prefix}_full.json`;
    blob = new Blob([JSON.stringify(artifacts, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
  } else {
    const targetSuffix = options?.singleFile ?? 'listings';
    filename = `${artifacts.prefix}_${targetSuffix}.csv`;
    const content = artifacts.files[filename] ?? '';
    blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  }

  const downloadId = await adapter.downloadFile({
    filename,
    blob,
    saveAs: false,
    conflictAction: 'uniquify',
  });

  await saveRuntimeState({ last_export_at: nowUtcIso() });
  await appendLog('info', 'export', 'EXPORT_COMPLETED', `Downloaded ${filename}`);

  return { filename, downloadId, viaNativeHost: false };
}
