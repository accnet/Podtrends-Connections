import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  buildObservationsCsv,
  CSV_HEADERS_V1_0,
  CSV_HEADERS_V1_1,
  PAGES_CSV_HEADERS,
  sanitizeAndEscapeCsvCell,
} from '../src/exporters/csv';
import { buildSessionZipBytes } from '../src/exporters/zip';
import type {
  CollectionSession,
  ExportManifest,
  RankingObservation,
} from '../src/types/models';

const sampleObservations: RankingObservation[] = [
  {
    schema_version: '1.1',
    snapshot_id: 'rb_20261209_001',
    captured_at: '2026-12-09T08:00:00.000Z',
    country: 'US',
    category: 't-shirts',
    sort_type: 'trending',
    page: 1,
    position: 1,
    rank: 1,
    page_size: 90,
    rank_method: 'page_1_direct',
    work_id: '50001',
    title: '=CMD|\' /C calc\'!A0, "Dangerous" Title',
    raw_title: 'Item preview, =CMD|\' /C calc\'!A0, "Dangerous" Title designed and sold by +MaliciousArtist.',
    artist: '+MaliciousArtist',
    artist_url: '',
    product_type: 't-shirt',
    product_variant: 'classic_tee',
    product_url: 'https://www.redbubble.com/i/t-shirt/Slug/50001/lrcw',
    image_url: 'https://ih1.redbubble.net/image.50001/ssrco,classic_tee,600x600.jpg',
    price: 21.9,
    currency: 'USD',
  },
  {
    schema_version: '1.1',
    snapshot_id: 'rb_20261209_001',
    captured_at: '2026-12-09T08:00:00.000Z',
    country: 'US',
    category: 't-shirts',
    sort_type: 'trending',
    page: 2,
    position: 1,
    rank: null, // Unverified rank must remain empty on export, never recomputed
    page_size: 90,
    rank_method: 'unverified_high_overlap',
    work_id: '50001', // Duplicate work_id across pages -> must NOT be deduplicated
    title: 'Áo thun Mèo Vũ Trụ — Edición Especial',
    raw_title: 'Item preview, Áo thun Mèo Vũ Trụ — Edición Especial designed and sold by CosmicStudio.',
    artist: 'CosmicStudio',
    artist_url: '',
    product_type: 't-shirt',
    product_variant: 'oversize_tee',
    product_url: 'https://www.redbubble.com/i/t-shirt/Slug/50001/rh5j',
    image_url: 'https://ih1.redbubble.net/image.50001/ssrco,oversize_tee,600x600.jpg',
    price: 24.5,
    currency: 'USD',
  },
];

describe('CSV v1.1 / v1.0 & ZIP (products.csv + pages.csv + manifest.json) Exporters', () => {
  it('neutralizes CSV formula injection and escapes quotes/commas properly', () => {
    expect(sanitizeAndEscapeCsvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(sanitizeAndEscapeCsvCell('+12345')).toBe("'+12345");
    expect(sanitizeAndEscapeCsvCell('-1+2')).toBe("'-1+2");
    expect(sanitizeAndEscapeCsvCell('@IMPORTXML("url")')).toBe(
      `"'@IMPORTXML(""url"")"`,
    );
  });

  it('exports v1.1 (22 columns) and backward-compatible v1.0 (18 columns) without deduplicating or altering ranks', () => {
    const csvV11 = buildObservationsCsv(sampleObservations, {
      includeBom: false,
      schemaVersion: '1.1',
    });
    const lines11 = csvV11.trim().split('\r\n');
    expect(lines11).toHaveLength(3);
    expect(lines11[0]).toBe(CSV_HEADERS_V1_1.join(','));
    expect(CSV_HEADERS_V1_1).toHaveLength(22);
    expect(CSV_HEADERS_V1_1.slice(0, 18)).toEqual([...CSV_HEADERS_V1_0]);
    expect(lines11[1]).toContain(',classic_tee,90,page_1_direct');
    expect(lines11[2]).toContain(',oversize_tee,90,unverified_high_overlap');

    // Backward-compatible v1.0 export
    const csvV10 = buildObservationsCsv(sampleObservations, {
      includeBom: true,
      schemaVersion: '1.0',
    });
    expect(csvV10.startsWith('\uFEFF')).toBe(true);
    const lines10 = csvV10.slice(1).trim().split('\r\n');
    expect(lines10[0]).toBe(CSV_HEADERS_V1_0.join(','));
    expect(lines10[1]?.startsWith('1.0,rb_20261209_001,')).toBe(true);
  });

  it('bundles products.csv, pages.csv, and manifest.json into ZIP archive', () => {
    const session: CollectionSession = {
      snapshot_id: 'rb_20261209_001',
      source: 'redbubble',
      country: 'US',
      category: 't-shirts',
      query: '',
      sort_type: 'trending',
      capture_mode: 'multi_assisted',
      status: 'completed',
      block_reason: null,
      started_at: '2026-12-09T08:00:00.000Z',
      updated_at: '2026-12-09T08:05:00.000Z',
      finished_at: '2026-12-09T08:05:00.000Z',
      start_page: 1,
      target_pages: 2,
      current_page: 2,
      last_url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=2',
      tab_id: 10,
      total_records: 2,
      unique_works: 1,
      duplicate_count: 1,
      duplicate_rate: 0.5,
      inferred_page_size: 90,
      extractor_version: 'redbubble-dom-1.1.0',
      pages: {
        1: {
          page: 1,
          status: 'completed',
          record_count: 1,
          unique_work_count: 1,
          quality_grade: 'verified',
          captured_at: '2026-12-09T08:00:00.000Z',
        },
        2: {
          page: 2,
          status: 'completed',
          record_count: 1,
          unique_work_count: 1,
          quality_grade: 'degraded',
          warnings: ['High cross-page overlap'],
          captured_at: '2026-12-09T08:01:00.000Z',
        },
      },
    };

    const zipBytes = buildSessionZipBytes(session, sampleObservations, {
      includeBom: false,
    });
    const unzipped = unzipSync(zipBytes);

    expect(Object.keys(unzipped).sort()).toEqual([
      'manifest.json',
      'pages.csv',
      'products.csv',
    ]);

    const pagesText = strFromU8(unzipped['pages.csv']!);
    expect(pagesText.split('\r\n')[0]).toBe(PAGES_CSV_HEADERS.join(','));
    expect(pagesText).toContain('High cross-page overlap');

    const manifest = JSON.parse(
      strFromU8(unzipped['manifest.json']!),
    ) as ExportManifest;
    expect(manifest).toMatchObject({
      schema_version: '1.1',
      snapshot_id: 'rb_20261209_001',
      total_records: 2,
      unique_works: 1,
      duplicate_rate: 0.5,
      inferred_page_size: 90,
    });
  });
});
