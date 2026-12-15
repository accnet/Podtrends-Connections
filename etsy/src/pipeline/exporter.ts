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
  EXTENSION_VERSION,
  EXTRACTOR_VERSION,
  SCHEMA_VERSION,
  type AdObservation,
  type DailyUniqueListing,
  type PageScanRecord,
  type ScanRun,
} from '../types/schemas';
import { keywordFromUrl } from '../sync/mapping';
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
  /** One session, whatever its dates are. */
  sessionId?: string;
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
 * Section 19: Generates CSV, JSON Manifest & Sanitized Operational Diagnostics artifacts
 * with full Image Metadata (`primary_image_url`, JSON-serialized `image_urls`, `image_count`, `image_observed_at`),
 * `page_scans.csv`, and `sessions.csv`, compatible with Merch Research Collector Connection.
 * Strictly preserves `listing_id` as a string and strips all tokens/credentials.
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
  const sessionId = opts.sessionId ?? null;
  const startDate = opts.startDate ?? opts.reportDate ?? today;
  const endDate = opts.endDate ?? opts.reportDate ?? startDate;
  let dates = enumerateDateRange(
    startDate <= endDate ? startDate : endDate,
    startDate <= endDate ? endDate : startDate
  );

  const db = await getDb();

  const dailyUniques: DailyUniqueListing[] = [];
  const observations: AdObservation[] = [];
  const pageScans: PageScanRecord[] = [];
  const runs: ScanRun[] = [];

  if (sessionId) {
    const [run, ps, ob] = await Promise.all([
      db.get('scan_runs', sessionId),
      db.getAllFromIndex('page_scans', 'by_session_id', sessionId),
      db.getAllFromIndex('ad_observations', 'by_run_id', sessionId),
    ]);
    if (!run) throw new Error('This session is no longer stored here.');
    runs.push(run);
    pageScans.push(...ps);
    observations.push(...ob);
    dates = [...new Set([run.report_date, ...ob.map((o) => o.report_date)])].sort();
    for (const key of new Set(ob.map((o) => `${o.report_date}:${o.listing_id}`))) {
      const daily = await db.get('daily_unique_listings', key);
      if (daily) dailyUniques.push(daily);
    }
  }
  for (const d of sessionId ? [] : dates) {
    const [du, ob, ps, rn] = await Promise.all([
      db.getAllFromIndex('daily_unique_listings', 'by_report_date', d),
      db.getAllFromIndex('ad_observations', 'by_report_date', d),
      db.getAllFromIndex('page_scans', 'by_report_date', d),
      db.getAllFromIndex('scan_runs', 'by_report_date', d),
    ]);
    dailyUniques.push(...du);
    observations.push(...ob);
    pageScans.push(...ps);
    runs.push(...rn);
  }

  // A session that went past midnight belongs to its first day; its pages of the next day still need its row.
  const runIds = new Set(runs.map((run) => run.run_id));
  for (const id of new Set(pageScans.map((page) => page.session_id))) {
    const run = runIds.has(id) ? undefined : await db.get('scan_runs', id);
    if (run) runs.push(run);
  }

  const reportDateLabel =
    dates.length === 1 ? dates[0]! : `${dates[0]}_to_${dates[dates.length - 1]}`;
  const prefix =
    `${opts.filenamePrefix ?? settings.export_filename_prefix}_${reportDateLabel}` +
    (sessionId ? `_${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}` : '');

  // Deduplicate unique listing IDs across multi-day ranges for clean image coverage calculation
  const distinctExportListingIds = Array.from(
    new Set(dailyUniques.map((u) => String(u.listing_id)))
  );
  const masterMap = new Map<string, Awaited<ReturnType<typeof db.get<'master_listings'>>>>();
  if (distinctExportListingIds.length > 0) {
    const masterTx = db.transaction('master_listings', 'readonly');
    for (const lid of distinctExportListingIds) {
      const m = await masterTx.store.get(lid);
      if (m) masterMap.set(lid, m);
    }
    await masterTx.done;
  }

  let listingsWithValidImage = 0;
  for (const lid of distinctExportListingIds) {
    const m = masterMap.get(lid);
    if (m?.primary_image_url || m?.image_url) {
      listingsWithValidImage += 1;
    }
  }
  const exportImageCoverageRatio =
    distinctExportListingIds.length > 0
      ? Number((listingsWithValidImage / distinctExportListingIds.length).toFixed(4))
      : 0;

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

  // 1. Listings CSV (`listings.csv` — includes image metadata & JSON-serialized `image_urls`)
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
      'shop_id',
      'price',
      'original_price',
      'currency',
      'discount',
      'price_text',
      'primary_image_url',
      'image_urls',
      'image_count',
      'image_observed_at',
      'metadata_source',
      'sync_status',
    ],
    dailyUniques.map((u) => {
      const lid = String(u.listing_id);
      const master = masterMap.get(lid);
      const primaryImg = master?.primary_image_url ?? master?.image_url ?? '';
      const imgUrls =
        master?.image_urls && master.image_urls.length > 0
          ? master.image_urls
          : primaryImg
            ? [primaryImg]
            : [];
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
        master?.shop_id ?? '',
        master?.price ?? '',
        master?.original_price ?? '',
        master?.currency ?? '',
        master?.discount ?? '',
        master?.price_text ?? '',
        primaryImg,
        JSON.stringify(imgUrls),
        imgUrls.length,
        master?.image_observed_at ?? '',
        master?.metadata_source ?? 'captured_card',
        master?.sync_status ?? (settings.backend_enabled ? 'ready_to_sync' : 'local_only'),
      ];
    })
  );

  // 2. Ad Observations CSV (`observations.csv`)
  const observationsCsv = toCsv(
    [
      'schema_version',
      'observation_id',
      'idempotency_key',
      'page_scan_id',
      'session_id',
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
      'evidence',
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
      o.observation_id ?? o.idempotency_key,
      o.idempotency_key,
      o.page_scan_id ?? `${o.run_id}:${o.task_id}`,
      o.session_id ?? o.run_id,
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
      o.evidence ?? o.ad_detection_evidence,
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

  // 3. Page Scans CSV (`page_scans.csv`)
  const pageScansCsv = toCsv(
    [
      'page_scan_id',
      'session_id',
      'task_id',
      'target_id',
      'category',
      'source_type',
      'keyword',
      'sort_mode',
      'market',
      'page_number',
      'detected_page',
      'expected_url',
      'actual_url',
      'scanned_at',
      'report_date',
      'result',
      'outcome',
      'ads_count',
      'organic_count',
      'unknown_count',
      'has_next_page',
      'duration_ms',
      'extractor_version',
      'error_reason',
    ],
    pageScans.map((p) => [
      p.page_scan_id,
      p.session_id,
      p.task_id,
      p.target_id,
      p.category,
      p.source_type,
      p.keyword || (p.source_type === 'search' ? (keywordFromUrl(p.expected_url) ?? '') : ''),
      p.sort_mode,
      p.market,
      p.page_number,
      p.detected_page ?? '',
      p.expected_url,
      p.actual_url,
      p.scanned_at,
      p.report_date,
      p.result,
      p.outcome,
      p.ads_count,
      p.organic_count,
      p.unknown_count,
      p.has_next_page,
      Math.round(p.duration_ms),
      p.extractor_version,
      p.error_reason ?? '',
    ])
  );

  // 4. Sessions / Runs CSV (`sessions.csv` & backward-compatible `runs.csv`)
  const sessionsCsv = toCsv(
    [
      'session_id',
      'run_id',
      'round_number',
      'scheduled_round_index',
      'scan_mode',
      'trigger',
      'status',
      'completion_reason',
      'report_date',
      'started_at',
      'ended_at',
      'duration_ms',
      'planned_targets',
      'completed_targets',
      'planned_pages',
      'attempted_pages',
      'valid_pages',
      'pages_with_ads',
      'zero_ads_pages',
      'skipped_pages',
      'restricted_pages',
      'error_pages',
      'raw_ads_found',
      'session_unique_ads',
      'round_unique_ads',
      'daily_new_additions',
      'new_listings_found',
      'existing_listings_found',
      'duplicate_ads_found',
      'images_captured_count',
      'stop_reason',
      'sync_status',
    ],
    runs.map((r) => [
      r.run_id,
      r.run_id,
      r.round_number,
      r.scheduled_round_index ?? '',
      r.scan_mode,
      r.trigger,
      r.status,
      r.completion_reason ?? '',
      r.report_date,
      r.started_at,
      r.ended_at ?? '',
      Math.round(r.duration_ms),
      r.planned_targets,
      r.completed_targets,
      r.planned_pages,
      r.attempted_pages,
      r.valid_pages,
      r.pages_with_ads,
      r.zero_ads_pages,
      r.skipped_pages,
      r.restricted_pages,
      r.error_pages,
      r.raw_ads_found,
      r.round_unique_ads,
      r.round_unique_ads,
      r.daily_new_additions,
      r.new_listings_found,
      r.existing_listings_found,
      r.duplicate_ads_found,
      r.images_captured_count ?? 0,
      r.stop_reason ?? '',
      r.sync_status,
    ])
  );

  // 5. Categories / Scan Targets CSV
  const categoriesCsv = toCsv(
    [
      'id',
      'name',
      'parent_category',
      'sort_order',
      'source_type',
      'scan_mode',
      'enabled',
      'priority',
      'configured_max_pages',
      'effective_max_pages',
      'current_page',
      'last_successful_page',
      'next_page',
      'last_status',
      'attempted_pages',
      'valid_pages',
      'raw_ads_collected',
      'unique_ads_collected',
      'new_listings_collected',
      'listings_with_image_count',
      'image_coverage',
      'duplicate_rate',
      'discovery_rate',
      'unique_ads_per_page',
      'target_health',
      'last_outcome',
      'last_scanned_at',
    ],
    targets.map((t) => [
      t.id,
      t.name,
      t.parent_category,
      t.sort_order,
      t.source_type,
      t.scan_mode,
      t.enabled,
      t.priority,
      t.configured_max_pages,
      computeEffectiveMaxPages(t, settings),
      t.current_page,
      t.last_successful_page,
      t.next_page,
      t.last_status,
      t.attempted_pages,
      t.valid_pages,
      t.raw_ads_collected,
      t.unique_ads_collected,
      t.new_listings_collected,
      t.listings_with_image_count,
      t.image_coverage,
      t.duplicate_rate,
      t.discovery_rate,
      t.unique_ads_per_page,
      t.target_health,
      t.last_outcome ?? '',
      t.last_scanned_at ?? '',
    ])
  );

  // 6. Error & operational logs CSV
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

  // 7. Sanitized Diagnostics JSON (never leaks backend_api_token or credentials!)
  const sanitizedSettings = {
    ...settings,
    backend_api_token: settings.backend_api_token ? '[CONFIGURED_REDACTED]' : '',
  };

  const exportedAt = nowUtcIso();
  const diagnostics = {
    generated_at: exportedAt,
    extension_version: EXTENSION_VERSION,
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

  const sessionIds = runs.map((r) => r.run_id);
  const latestSessionId = runs[runs.length - 1]?.run_id ?? runtime.active_run_id ?? null;

  // 8. Manifest JSON (Section 19 — Collector Connection compatible, ZERO secrets!)
  const manifest = {
    schema_version: SCHEMA_VERSION,
    extension_version: EXTENSION_VERSION,
    extractor_version: EXTRACTOR_VERSION,
    collector_type: 'etsy_ads_browser_extension',
    collector_id: settings.collector_id,
    collector_name: settings.collector_name,
    session_id: latestSessionId,
    session_ids: sessionIds,
    export_timestamp: exportedAt,
    generated_at: exportedAt,
    report_date: reportDateLabel,
    dates_included: dates,
    market: settings.market,
    reporting_timezone: settings.reporting_timezone,
    image_coverage: {
      listings_with_image: listingsWithValidImage,
      total_unique_listings: distinctExportListingIds.length,
      coverage_ratio: exportImageCoverageRatio,
      coverage_pct: Number((exportImageCoverageRatio * 100).toFixed(2)),
    },
    record_counts: {
      listings: dailyUniques.length,
      distinct_listings: distinctExportListingIds.length,
      observations: observations.length,
      page_scans: pageScans.length,
      sessions: runs.length,
      categories: targets.length,
      logs: logs.length,
    },
    file_counts: {
      listings: dailyUniques.length,
      observations: observations.length,
      page_scans: pageScans.length,
      sessions: runs.length,
      runs: runs.length,
      categories: targets.length,
      logs: logs.length,
    },
    dataset_descriptions: {
      listings_csv:
        'Daily unique advertised Etsy listings with captured card metadata, primary_image_url, JSON-serialized image_urls, and image_count.',
      observations_csv:
        'Raw verified ad slot impressions linked via observation_id, page_scan_id, and session_id.',
      page_scans_csv:
        'Page-level scan outcomes, organic vs ad card counts, pagination verification, and latency.',
      sessions_csv:
        'Collection session / round summaries with coverage, distinct session unique ads, daily new additions, and completion reasons.',
      categories_csv:
        'Configured POD scan targets with 250-page Deep Scan progress, checkpoints, and per-target image coverage.',
    },
    summary: dailyStats,
    feasibility,
  };

  const files: Record<string, string> = {
    [`${prefix}_listings.csv`]: listingsCsv,
    [`${prefix}_observations.csv`]: observationsCsv,
    [`${prefix}_page_scans.csv`]: pageScansCsv,
    [`${prefix}_sessions.csv`]: sessionsCsv,
    [`${prefix}_runs.csv`]: sessionsCsv,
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
    sessionId?: string;
    format?: 'zip' | 'csv' | 'json';
    singleFile?:
      | 'listings'
      | 'observations'
      | 'page_scans'
      | 'sessions'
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
    sessionId: options?.sessionId,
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
