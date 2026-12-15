import {
  SCHEMA_VERSION_V1_0,
  SCHEMA_VERSION_V1_1,
  type CollectionSession,
  type RankingObservation,
  type SupportedSchemaVersion,
} from '../types/models';

export const CSV_HEADERS_V1_0 = [
  'schema_version',
  'snapshot_id',
  'captured_at',
  'country',
  'category',
  'sort_type',
  'page',
  'position',
  'rank',
  'work_id',
  'title',
  'artist',
  'artist_url',
  'product_type',
  'product_url',
  'image_url',
  'price',
  'currency',
] as const;

export const CSV_HEADERS_V1_1 = [
  ...CSV_HEADERS_V1_0,
  'raw_title',
  'product_variant',
  'page_size',
  'rank_method',
] as const;

export const CSV_HEADERS = CSV_HEADERS_V1_1;

export const PAGES_CSV_HEADERS = [
  'snapshot_id',
  'page',
  'status',
  'captured_at',
  'url',
  'product_count',
  'unique_work_ids',
  'intra_page_duplicates',
  'inferred_page_size',
  'page_fingerprint',
  'max_overlap_ratio',
  'max_overlap_page',
  'is_duplicate_page',
  'rank_consistent',
  'rank_method',
  'missing_title_count',
  'missing_artist_count',
  'missing_price_count',
  'missing_image_count',
  'quality_grade',
  'warnings',
] as const;

const FORMULA_INJECTION_REGEX = /^(?:[=+\-@\t\r\n]|\s+[=+\-@])/;

/**
 * Neutralizes spreadsheet formula injection (e.g. =CMD(), +SUM(), -1+1, @IMPORT)
 * and escapes values according to RFC 4180.
 */
export function sanitizeAndEscapeCsvCell(
  value: string | number | boolean | null | undefined,
  isNumericField = false,
): string {
  if (value === null || value === undefined) {
    return '';
  }

  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    return String(value);
  }

  let str = String(value);
  if (!str) return '';

  if (!isNumericField && FORMULA_INJECTION_REGEX.test(str)) {
    str = `'${str}`;
  }

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

export interface CsvExportOptions {
  includeBom?: boolean;
  schemaVersion?: SupportedSchemaVersion;
}

/**
 * Serializes raw ranking observations into UTF-8 CSV (v1.1 default, backward-compatible with v1.0).
 * STRICT RULE: Never deduplicates Work IDs and never recalculates ranks during export.
 */
export function buildObservationsCsv(
  observations: RankingObservation[],
  options: CsvExportOptions = {},
): string {
  const includeBom = options.includeBom ?? false;
  const targetSchema = options.schemaVersion ?? SCHEMA_VERSION_V1_1;
  const isV10 = targetSchema === SCHEMA_VERSION_V1_0;
  const headers = isV10 ? CSV_HEADERS_V1_0 : CSV_HEADERS_V1_1;

  const lines: string[] = [headers.join(',')];

  for (const obs of observations) {
    const baseRow = [
      sanitizeAndEscapeCsvCell(isV10 ? SCHEMA_VERSION_V1_0 : SCHEMA_VERSION_V1_1),
      sanitizeAndEscapeCsvCell(obs.snapshot_id),
      sanitizeAndEscapeCsvCell(obs.captured_at),
      sanitizeAndEscapeCsvCell(obs.country),
      sanitizeAndEscapeCsvCell(obs.category),
      sanitizeAndEscapeCsvCell(obs.sort_type),
      sanitizeAndEscapeCsvCell(obs.page, true),
      sanitizeAndEscapeCsvCell(obs.position, true),
      sanitizeAndEscapeCsvCell(obs.rank, true),
      sanitizeAndEscapeCsvCell(obs.work_id),
      sanitizeAndEscapeCsvCell(obs.title),
      sanitizeAndEscapeCsvCell(obs.artist),
      sanitizeAndEscapeCsvCell(obs.artist_url),
      sanitizeAndEscapeCsvCell(obs.product_type),
      sanitizeAndEscapeCsvCell(obs.product_url),
      sanitizeAndEscapeCsvCell(obs.image_url),
      obs.price !== null && Number.isFinite(obs.price)
        ? obs.price.toFixed(2)
        : '',
      sanitizeAndEscapeCsvCell(obs.currency),
    ];

    if (!isV10) {
      baseRow.push(
        sanitizeAndEscapeCsvCell(obs.raw_title ?? obs.title),
        sanitizeAndEscapeCsvCell(obs.product_variant ?? ''),
        sanitizeAndEscapeCsvCell(obs.page_size ?? null, true),
        sanitizeAndEscapeCsvCell(obs.rank_method ?? ''),
      );
    }

    lines.push(baseRow.join(','));
  }

  const body = `${lines.join('\r\n')}\r\n`;
  return includeBom ? `\uFEFF${body}` : body;
}

/**
 * Serializes per-page collection & Page Quality Validator telemetry into `pages.csv`.
 */
export function buildPagesQualityCsv(
  session: CollectionSession,
  options: { includeBom?: boolean } = {},
): string {
  const includeBom = options.includeBom ?? false;
  const lines: string[] = [PAGES_CSV_HEADERS.join(',')];

  const pageStates = Object.values(session.pages).sort((a, b) => a.page - b.page);

  for (const ps of pageStates) {
    const q = ps.quality;
    const warningsText = (q?.warnings ?? ps.warnings ?? []).join('; ');
    const row = [
      sanitizeAndEscapeCsvCell(session.snapshot_id),
      sanitizeAndEscapeCsvCell(ps.page, true),
      sanitizeAndEscapeCsvCell(ps.status),
      sanitizeAndEscapeCsvCell(ps.captured_at ?? ''),
      sanitizeAndEscapeCsvCell(ps.url ?? ''),
      sanitizeAndEscapeCsvCell(q?.product_count ?? ps.record_count, true),
      sanitizeAndEscapeCsvCell(
        q?.unique_work_ids ?? ps.unique_work_count ?? 0,
        true,
      ),
      sanitizeAndEscapeCsvCell(q?.intra_page_duplicates ?? 0, true),
      sanitizeAndEscapeCsvCell(
        q?.inferred_page_size ?? ps.inferred_page_size ?? session.inferred_page_size ?? null,
        true,
      ),
      sanitizeAndEscapeCsvCell(q?.page_fingerprint ?? ps.page_fingerprint ?? ''),
      q ? q.max_overlap_ratio.toFixed(4) : '',
      sanitizeAndEscapeCsvCell(q?.max_overlap_page ?? ps.max_overlap_page ?? null, true),
      sanitizeAndEscapeCsvCell(q?.is_duplicate_page ?? ps.is_duplicate_page ?? false),
      sanitizeAndEscapeCsvCell(q ? q.rank_consistent : false),
      sanitizeAndEscapeCsvCell(q?.rank_method ?? ''),
      sanitizeAndEscapeCsvCell(q?.missing_fields.title ?? 0, true),
      sanitizeAndEscapeCsvCell(q?.missing_fields.artist ?? 0, true),
      sanitizeAndEscapeCsvCell(q?.missing_fields.price ?? 0, true),
      sanitizeAndEscapeCsvCell(q?.missing_fields.image_url ?? 0, true),
      sanitizeAndEscapeCsvCell(q?.quality_grade ?? ps.quality_grade ?? 'unverified'),
      sanitizeAndEscapeCsvCell(warningsText),
    ];
    lines.push(row.join(','));
  }

  const body = `${lines.join('\r\n')}\r\n`;
  return includeBom ? `\uFEFF${body}` : body;
}
