import { strToU8, zipSync } from 'fflate';
import {
  SCHEMA_VERSION_V1_1,
  type CollectionSession,
  type ExportManifest,
  type RankingObservation,
} from '../types/models';
import {
  buildObservationsCsv,
  buildPagesQualityCsv,
  type CsvExportOptions,
} from './csv';

export function buildExportManifest(
  session: CollectionSession,
  observations?: RankingObservation[],
  schemaVersion = SCHEMA_VERSION_V1_1,
): ExportManifest {
  const pageStates = Object.values(session.pages).sort((a, b) => a.page - b.page);
  const completedPageNumbers = pageStates
    .filter((p) => p.status === 'completed')
    .map((p) => p.page);
  const failedPageNumbers = pageStates
    .filter((p) => p.status === 'failed' || p.status === 'blocked')
    .map((p) => p.page);

  const q = session.quality_summary;
  const expectedPages: number[] = [];
  for (let i = 0; i < session.target_pages; i++) {
    expectedPages.push(session.start_page + i);
  }
  const missingPageNumbers =
    q?.missing_page_numbers ??
    expectedPages.filter((p) => !completedPageNumbers.includes(p));

  const verifiedRankRecords =
    q?.verified_rank_records ??
    (observations
      ? observations.filter((o) => o.rank !== null).length
      : session.total_records);
  const unverifiedRankRecords =
    q?.unverified_rank_records ??
    Math.max(0, session.total_records - verifiedRankRecords);

  const dupRate =
    q?.duplicate_rate ??
    session.duplicate_rate ??
    (session.total_records > 0
      ? Math.round((session.duplicate_count / session.total_records) * 10000) / 10000
      : 0);

  return {
    schema_version: schemaVersion,
    snapshot_id: session.snapshot_id,
    source: session.source,
    market: session.country,
    category: session.category,
    sort_type: session.sort_type,
    include_mature_content: Boolean(session.include_mature_content),
    capture_mode: session.capture_mode,
    schedule_id: session.schedule_id ?? null,
    started_at: session.started_at,
    finished_at: session.finished_at,
    target_pages: session.target_pages,
    completed_pages: completedPageNumbers.length,
    failed_pages: failedPageNumbers.length,
    completed_page_numbers: completedPageNumbers,
    failed_page_numbers: failedPageNumbers,
    missing_page_numbers: missingPageNumbers,
    inferred_page_size:
      q?.inferred_page_size ?? session.inferred_page_size ?? null,
    page_size_consistent: q?.page_size_consistent ?? true,
    total_records: session.total_records,
    unique_works: session.unique_works,
    duplicate_count: session.duplicate_count,
    duplicate_rate: dupRate,
    quality_grade: q?.grade ?? (session.total_records > 0 ? 'verified' : 'invalid'),
    rank_consistent: q?.rank_consistent ?? unverifiedRankRecords === 0,
    verified_rank_records: verifiedRankRecords,
    unverified_rank_records: unverifiedRankRecords,
    duplicate_page_numbers: q?.duplicate_page_numbers ?? [],
    high_overlap_pairs: q?.high_overlap_pairs ?? [],
    quality_warnings: q?.warnings ?? [],
    status: session.status,
    extractor_version: session.extractor_version,
  };
}

/**
 * Creates a ZIP archive containing `products.csv`, `pages.csv`, and `manifest.json`.
 */
export function buildSessionZipBytes(
  session: CollectionSession,
  observations: RankingObservation[],
  csvOptions: CsvExportOptions = {},
): Uint8Array {
  const targetSchema = csvOptions.schemaVersion ?? SCHEMA_VERSION_V1_1;
  const productsCsv = buildObservationsCsv(observations, {
    ...csvOptions,
    schemaVersion: targetSchema,
  });
  const pagesCsv = buildPagesQualityCsv(session, {
    includeBom: csvOptions.includeBom,
  });
  const manifest = buildExportManifest(session, observations, targetSchema);
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  return zipSync(
    {
      'products.csv': strToU8(productsCsv),
      'pages.csv': strToU8(pagesCsv),
      'manifest.json': strToU8(manifestJson),
    },
    { level: 6 },
  );
}
