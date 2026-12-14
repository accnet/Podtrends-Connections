import JSZip from 'jszip';
import { getBrowserAdapter, type BrowserAdapter } from '../adapters/browser-adapter';
import { computeEffectiveMaxPages } from '../engine/adaptive-discovery';
import { evaluateCollectionFeasibility } from '../engine/feasibility';
import { getDb } from '../storage/db';
import {
  appendLog,
  getAllScanTargets,
  getDailyStatsSummary,
  getRecentLogs,
  getRuntimeState,
  getScanTasks,
  getSettings,
  getStorageDiagnostics,
  getSyncBacklogBreakdown,
  saveRuntimeState,
} from '../storage/repositories';
import {
  EXTRACTOR_VERSION,
  SCHEMA_VERSION,
  type AdObservation,
  type DailyUniqueListing,
  type ScanRun,
} from '../types/schemas';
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
  reportDateLabel: string;
  prefix: string;
  files: Record<string, string>;
  manifest: Record<string, unknown>;
  diagnostics: Record<string, unknown>;
}

export interface BuildExportOptions {
  reportDate?: string;
  startDate?: string;
  endDate?: string;
  filenamePrefix?: string;
}

function enumerateDateRange(start: string, end: string): string[] {
  if (start === end) return [start];
  const dates: string[] = [];
  const cur = new Date(`${start}T00:00:00.000Z`);
  const endObj = new Date(`${end}T00:00:00.000Z`);
  let guard = 0;
  while (cur <= endObj && guard < 366) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
    guard++;
  }
  return dates.length > 0 ? dates : [start];
}

/**
 * Generates Section 15 CSV, JSON Manifest & Sanitized Operational Diagnostics artifacts
 * for either a single `reportDate` or a `startDate..endDate` date range.
 * Strictly preserves `listing_id` as a string across all outputs.
 */
export async function buildExportArtifacts(
  options?: string | BuildExportOptions,
  legacyPrefix?: string
): Promise<ExportArtifacts> {
  const opts: BuildExportOptions =
    typeof options === 'string'
      ? { reportDate: options, filenamePrefix: legacyPrefix }
      : (options ?? {});

  const settings = await getSettings();
  const today = getTodayReportDate(settings.reporting_timezone);
  const startDate = opts.startDate ?? opts.reportDate ?? today;
  const endDate = opts.endDate ?? opts.reportDate ?? startDate;
  const dates = enumerateDateRange(
    startDate <= endDate ? startDate : endDate,
    startDate <= endDate ? endDate : startDate
  );

  const reportDateLabel =
    dates.length === 1 ? dates[0]! : `${dates[0]}_to_${dates[dates.length - 1]}`;
  const prefix = `${opts.filenamePrefix ?? settings.export_filename_prefix}_${reportDateLabel}`;

  const db = await getDb();

  const dailyUniques: DailyUniqueListing[] = [];
  const observations: AdObservation[] = [];
  const runs: ScanRun[] = [];

  for (const d of dates) {
    const [du, ob, rn] = await Promise.all([
      db.getAllFromIndex('daily_unique_listings', 'by_report_date', d),
      db.getAllFromIndex('ad_observations', 'by_report_date', d),
      db.getAllFromIndex('scan_runs', 'by_report_date', d),
    ]);
    dailyUniques.push(...du);
    observations.push(...ob);
    runs.push(...rn);
  }

  // Only fetch master_listings referenced by dailyUniques (avoids loading entire 100k table!)
  const uniqueIdsNeeded = Array.from(new Set(dailyUniques.map((u) => String(u.listing_id))));
  const masterMap = new Map<string, Awaited<ReturnType<typeof db.get<'master_listings'>>>>();
  if (uniqueIdsNeeded.length > 0) {
    const masterTx = db.transaction('master_listings', 'readonly');
    for (const lid of uniqueIdsNeeded) {
      const m = await masterTx.store.get(lid);
      if (m) masterMap.set(lid, m);
    }
    await masterTx.done;
  }

  const [targets, logs, dailyStats, runtime, storage, syncBacklog, recentTasks] =
    await Promise.all([
      getAllScanTargets(),
      getRecentLogs({ limit: 1000 }),
      getDailyStatsSummary(dates[dates.length - 1] ?? today),
      getRuntimeState(),
      getStorageDiagnostics(),
      getSyncBacklogBreakdown(),
      getScanTasks({ activeFocusOnly: true, limit: 100 }),
    ]);

  const feasibility = evaluateCollectionFeasibility(settings, dailyStats, targets);

  // 1. Daily unique listings CSV (`listing_id` strictly formatted as string)
  const listingsCsv = toCsv(
    [
      'report_date',
      'listing_id',
      'is_new_to_system',
      'observations_today',
      'total_observed_count',
      'observed_days_count',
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
      const lid = String(u.listing_id);
      const master = masterMap.get(lid);
      return [
        u.report_date,
        lid,
        u.is_new_to_system,
        u.observations_today,
        master?.observed_count ?? u.observations_today,
        master?.observed_days_count ?? 1,
        u.first_observed_at,
        u.last_observed_at,
        u.category_id,
        u.category_name,
        u.sort_mode,
        master?.listing_url ?? `https://www.etsy.com/listing/${lid}`,
        master?.title ?? '',
        master?.shop_name ?? '',
        master?.price_text ?? '',
        master?.sync_status ?? (settings.backend_enabled ? 'ready_to_sync' : 'local_only'),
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
      String(o.listing_id),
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

  // 3. Scan runs CSV (unambiguous Round Unique vs Daily New Additions)
  const runsCsv = toCsv(
    [
      'run_id',
      'round_number',
      'scan_mode',
      'trigger',
      'status',
      'completion_reason',
      'report_date',
      'started_at',
      'ended_at',
      'duration_ms',
      'planned_pages',
      'attempted_pages',
      'valid_pages',
      'skipped_pages',
      'restricted_pages',
      'error_pages',
      'raw_ads_found',
      'round_unique_ads',
      'daily_new_additions',
      'new_master_listings',
      'duplicate_ads_found',
      'stop_reason',
    ],
    runs.map((r) => [
      r.run_id,
      r.round_number,
      r.scan_mode,
      r.trigger,
      r.status,
      r.completion_reason ?? '',
      r.report_date,
      r.started_at,
      r.ended_at ?? '',
      r.duration_ms ?? 0,
      r.planned_pages ?? 0,
      r.attempted_pages ?? r.pages_scanned,
      r.valid_pages ?? r.pages_scanned,
      r.skipped_pages ?? 0,
      r.restricted_pages ?? 0,
      r.error_pages ?? 0,
      r.raw_ads_found,
      r.round_unique_ads ?? r.unique_ads_found,
      r.daily_new_additions ?? r.unique_ads_found,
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
      'source_type',
      'scan_mode',
      'enabled',
      'priority',
      'configured_max_pages',
      'effective_max_pages',
      'attempted_pages',
      'valid_pages',
      'raw_ads_collected',
      'unique_ads_collected',
      'new_listings_collected',
      'duplicate_rate',
      'discovery_rate',
      'unique_ads_per_page',
      'new_listings_per_page',
      'target_health',
      'target_health_score',
      'discovery_score',
      'last_outcome',
      'last_scanned_at',
    ],
    targets.map((t) => [
      t.id,
      t.name,
      t.parent_category,
      t.source_type,
      t.scan_mode,
      t.enabled,
      t.priority,
      t.configured_max_pages,
      computeEffectiveMaxPages(t, settings),
      t.attempted_pages,
      t.valid_pages,
      t.raw_ads_collected,
      t.unique_ads_collected,
      t.new_listings_collected,
      t.duplicate_rate,
      t.discovery_rate,
      t.unique_ads_per_page,
      t.new_listings_per_page,
      t.target_health,
      t.target_health_score,
      t.discovery_score,
      t.last_outcome ?? '',
      t.last_scanned_at ?? '',
    ])
  );

  // 5. Error & operational logs CSV
  const errorsCsv = toCsv(
    ['timestamp', 'level', 'scope', 'code', 'round_number', 'target_id', 'message'],
    logs.map((l) => [
      l.timestamp,
      l.level,
      l.scope,
      l.code,
      l.round_number ?? '',
      l.target_id ?? '',
      l.message,
    ])
  );

  // 6. Sanitized Diagnostics JSON (never leaks backend_api_token)
  const sanitizedSettings = {
    ...settings,
    backend_api_token: settings.backend_api_token ? '[CONFIGURED_REDACTED]' : '',
  };

  const diagnostics = {
    generated_at: nowUtcIso(),
    extractor_version: EXTRACTOR_VERSION,
    schema_version: SCHEMA_VERSION,
    date_range: { start: dates[0], end: dates[dates.length - 1], days: dates.length },
    runtime_state: runtime,
    settings: sanitizedSettings,
    feasibility,
    sync_backlog: syncBacklog,
    storage,
    attention_tasks: recentTasks
      .filter((t) => t.status === 'failed' || t.status === 'safety_paused')
      .slice(0, 50),
    recent_logs: logs.slice(0, 100),
  };

  // 7. Manifest JSON
  const manifest = {
    schema_version: SCHEMA_VERSION,
    extractor_version: EXTRACTOR_VERSION,
    generated_at: nowUtcIso(),
    report_date: reportDateLabel,
    dates_included: dates,
    reporting_timezone: settings.reporting_timezone,
    collector_id: settings.collector_id,
    collector_name: settings.collector_name,
    market: settings.market,
    summary: dailyStats,
    feasibility,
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
    [`${prefix}_diagnostics.json`]: JSON.stringify(diagnostics, null, 2),
  };

  return {
    reportDateLabel,
    prefix,
    files,
    manifest,
    diagnostics,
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
    startDate?: string;
    endDate?: string;
    format?: 'zip' | 'csv' | 'json';
    singleFile?:
      | 'listings'
      | 'observations'
      | 'runs'
      | 'categories'
      | 'errors'
      | 'diagnostics';
  },
  adapter: BrowserAdapter = getBrowserAdapter()
): Promise<{ filename: string; downloadId?: number; viaNativeHost: boolean }> {
  const settings = await getSettings();
  const artifacts = await buildExportArtifacts({
    reportDate: options?.reportDate,
    startDate: options?.startDate,
    endDate: options?.endDate,
  });
  const format = options?.format ?? settings.auto_export_format;

  if (
    !options?.singleFile &&
    settings.native_host_enabled &&
    (await adapter.hasPermission('nativeMessaging'))
  ) {
    try {
      const res = await adapter.sendNativeMessage<
        Record<string, unknown>,
        { ok: boolean; written_dir?: string; error?: string }
      >(settings.native_host_name, {
        action: 'write_export_bundle',
        report_date: artifacts.reportDateLabel,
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

  if (options?.singleFile === 'diagnostics') {
    filename = `${artifacts.prefix}_diagnostics.json`;
    blob = new Blob([artifacts.files[filename] ?? '{}'], {
      type: 'application/json;charset=utf-8',
    });
  } else if (format === 'zip' && !options?.singleFile) {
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
