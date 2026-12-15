import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';
import { redbubbleAdapter } from '../src/adapters/redbubble/adapter';
import { buildObservationsCsv, buildPagesQualityCsv } from '../src/exporters/csv';
import { buildExportManifest, buildSessionZipBytes } from '../src/exporters/zip';
import { resetDBForTests } from '../src/storage/db';
import {
  createSession,
  getSession,
  getSessionObservations,
  savePageCheckpoint,
} from '../src/storage/repositories';
import { escapeHtml } from '../src/ui/utils';

interface LegacyCsvRow {
  schema_version: string;
  snapshot_id: string;
  captured_at: string;
  country: string;
  category: string;
  sort_type: string;
  page: string;
  position: string;
  rank: string;
  work_id: string;
  title: string;
  artist: string;
  artist_url: string;
  product_type: string;
  product_url: string;
  image_url: string;
  price: string;
  currency: string;
}

/**
 * RFC 4180 CSV parser for loading the real 1,792-row regression fixture.
 */
function parseCsvFixture(csvContent: string): LegacyCsvRow[] {
  const clean = csvContent.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let current: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      current.push(cell);
      cell = '';
    } else if (ch === '\n') {
      current.push(cell.replace(/\r$/, ''));
      cell = '';
      if (current.length > 1 || current[0] !== '') {
        rows.push(current);
      }
      current = [];
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || current.length > 0) {
    current.push(cell.replace(/\r$/, ''));
    rows.push(current);
  }

  const headers = rows[0]!;
  return rows.slice(1).map((cols) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      let val = cols[idx] ?? '';
      // Undo formula-injection quote prefix from legacy export if present so DOM replay mirrors original DOM aria-label
      if (/^'[=+\-@]/.test(val)) {
        val = val.slice(1);
      }
      obj[h] = val;
    });
    return obj as unknown as LegacyCsvRow;
  });
}

describe('Real 1,792-Row Redbubble CSV Regression Audit & Pipeline Verification', () => {
  beforeEach(async () => {
    await resetDBForTests();
  });

  it('replays all 20 pages (1,792 cards) through v1.1 DOM Extractor, Page Quality Validator, IndexedDB, and ZIP Exporter', async () => {
    const csvPath = join(
      process.cwd(),
      'tests',
      'fixtures',
      'regression',
      'merch_collector_redbubble_us_t-shirts_trending_rb_20261209_084909_rd9rlw.csv',
    );
    const rawCsv = readFileSync(csvPath, 'utf-8');
    const legacyRows = parseCsvFixture(rawCsv);

    // Confirm baseline bug counts from the original v1.0 CSV
    expect(legacyRows).toHaveLength(1792);
    const legacyMisclassifiedProducts = legacyRows.filter(
      (r) => r.product_type === 'product',
    ).length;
    const legacyEmptyArtists = legacyRows.filter((r) => !r.artist).length;
    const legacyA11yTitles = legacyRows.filter((r) =>
      r.title.startsWith('Item preview,'),
    ).length;

    expect(legacyMisclassifiedProducts).toBe(588);
    expect(legacyEmptyArtists).toBe(1792);
    expect(legacyA11yTitles).toBe(1792);

    // Group rows by page (1..20)
    const byPage = new Map<number, LegacyCsvRow[]>();
    for (const r of legacyRows) {
      const p = Number.parseInt(r.page, 10);
      const list = byPage.get(p) ?? [];
      list.push(r);
      byPage.set(p, list);
    }
    expect(byPage.size).toBe(20);

    // Initialize v1.1 collection session on target URL with includeMatureContent=true
    const page1Url =
      'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true&page=1';
    await createSession({
      context: {
        source: 'redbubble',
        url: page1Url,
        isTrendingPage: true,
        country: 'US',
        currency: 'USD',
        category: 't-shirts',
        query: '',
        sort_type: 'trending',
        include_mature_content: true,
        page: 1,
        domActivePage: 1,
        domDeclaredPageSize: null,
        hasNextPage: true,
        verifiedFields: ['country', 'currency', 'category', 'sort_type', 'page'],
        unverifiedFields: [],
      },
      captureMode: 'multi_assisted',
      targetPages: 20,
      tabId: 1,
      snapshotId: 'rb_regression_v1_1',
    });

    // Replay each of the 20 pages through real DOM extraction & IndexedDB atomic checkpointing
    for (let page = 1; page <= 20; page++) {
      const pageRows = byPage.get(page)!;
      const cardsHtml = pageRows
        .map(
          (r) => `
          <div data-testid="ds-box">
            <a href="${escapeHtml(r.product_url)}" aria-label="${escapeHtml(r.title)}">
              <img src="${escapeHtml(r.image_url)}" />
            </a>
            <span>$${escapeHtml(r.price)}</span>
          </div>`,
        )
        .join('\n');

      const pageHtml = `
        <!doctype html>
        <html>
          <head><meta property="og:price:currency" content="USD" /></head>
          <body>
            <main>
              <div data-testid="ds-sort-dropdown"><button aria-pressed="true">Trending</button></div>
              <div data-testid="ds-box">${cardsHtml}</div>
              <nav aria-label="Pagination">
                <span aria-current="page">${page}</span>
                ${
                  page < 20
                    ? `<a rel="next" href="/shop?iaCode=u-tees&sortOrder=trending&page=${page + 1}">Next</a>`
                    : `<button data-testid="pagination-next" disabled>Next</button>`
                }
              </nav>
            </main>
            <footer><button data-country-code="US">US</button></footer>
          </body>
        </html>
      `;

      const doc = new DOMParser().parseFromString(pageHtml, 'text/html');
      const url = new URL(
        `https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true&page=${page}`,
      );
      const extracted = redbubbleAdapter.collectPage(doc, url);

      expect(extracted.validation.valid).toBe(true);
      expect(extracted.observations).toHaveLength(pageRows.length);

      await savePageCheckpoint({
        snapshotId: 'rb_regression_v1_1',
        page,
        url: url.href,
        country: extracted.context.country,
        category: extracted.context.category,
        sortType: extracted.context.sort_type,
        hasNextPage: extracted.nextPageUrl !== null,
        domDeclaredPageSize: extracted.context.domDeclaredPageSize,
        rawObservations: extracted.observations,
        capturedAt: pageRows[0]!.captured_at,
      });
    }

    const finalSession = (await getSession('rb_regression_v1_1'))!;
    const v11Obs = await getSessionObservations('rb_regression_v1_1');

    // 1. Raw observations integrity: ALL 1,792 records preserved (no deduplication!)
    expect(v11Obs).toHaveLength(1792);
    expect(finalSession.total_records).toBe(1792);
    expect(finalSession.unique_works).toBe(1491);
    expect(finalSession.duplicate_count).toBe(301);

    // 2. Title normalization & raw_title preservation: 0/1,792 contaminated titles!
    expect(
      v11Obs.filter((o) => o.title.startsWith('Item preview,')).length,
    ).toBe(0);
    expect(
      v11Obs.filter((o) => /designed and sold by\s+[^.]+\.?$/i.test(o.title))
        .length,
    ).toBe(0);
    expect(v11Obs.filter((o) => !o.title.trim()).length).toBe(0);
    expect(
      v11Obs.filter((o) => o.raw_title.startsWith('Item preview,')).length,
    ).toBe(1792);

    // 3. Artist extraction & zero fabricated artist_url: 1,792/1,792 artists extracted!
    expect(v11Obs.filter((o) => !o.artist.trim()).length).toBe(0);
    expect(v11Obs.filter((o) => o.artist_url !== '').length).toBe(0);
    const gooseRow = v11Obs.find(
      (o) => o.page === 1 && o.position === 90 && o.work_id === '175533924',
    );
    expect(gooseRow?.title).toBe(
      'Festive Goose On The Loose Christmas Funny Goose',
    );
    expect(gooseRow?.artist).toBe('will freed18');

    // 4. Product Type & Product Variant normalization: 1,792/1,792 = 't-shirt' (0 'product'!), 100% variants extracted!
    expect(v11Obs.filter((o) => o.product_type === 't-shirt').length).toBe(1792);
    expect(v11Obs.filter((o) => o.product_type === 'product').length).toBe(0);
    expect(v11Obs.filter((o) => !o.product_variant).length).toBe(0);

    const variantCounts = new Map<string, number>();
    for (const o of v11Obs) {
      variantCounts.set(
        o.product_variant,
        (variantCounts.get(o.product_variant) ?? 0) + 1,
      );
    }
    expect(variantCounts.get('classic_tee')).toBe(1204);
    expect(variantCounts.get('essential_tee')).toBe(433);
    expect(variantCounts.get('oversize_tee')).toBe(91);
    expect(variantCounts.get('active_tshirt')).toBe(16);
    expect(variantCounts.get('boxy_tee')).toBe(15);
    expect(variantCounts.get('premium_tee')).toBe(11);

    // 5. Non-hardcoded Page Size & Cross-page Overlap Quality Validation
    expect(finalSession.inferred_page_size).toBe(90);
    const qSummary = finalSession.quality_summary!;
    expect(qSummary.grade).toBe('degraded');
    expect(qSummary.rank_consistent).toBe(false);

    // Exact high-overlap pages (4, 10, 14, 16, 19) have rank suppressed (null) with unverified_high_overlap
    const unverifiedPages = Array.from(
      new Set(v11Obs.filter((o) => o.rank === null).map((o) => o.page)),
    ).sort((a, b) => a - b);
    expect(unverifiedPages).toEqual([4, 10, 14, 16, 19]);

    // Tail page 20 (82 items, 0 overlap) has verified global ranks 1711..1792
    const page20Obs = v11Obs.filter((o) => o.page === 20);
    expect(page20Obs).toHaveLength(82);
    expect(page20Obs[0]?.rank).toBe(1711);
    expect(page20Obs[81]?.rank).toBe(1792);
    expect(page20Obs[0]?.rank_method).toBe('cumulative_verified');

    // 6. Export CSV + ZIP bundle to disk (`exports/`) and verify contents
    const zipBytes = buildSessionZipBytes(finalSession, v11Obs, {
      includeBom: true,
      schemaVersion: '1.1',
    });
    const files = unzipSync(zipBytes);
    expect(Object.keys(files).sort()).toEqual([
      'manifest.json',
      'pages.csv',
      'products.csv',
    ]);
    const pagesCsvLines = strFromU8(files['pages.csv']!).trim().split('\r\n');
    expect(pagesCsvLines).toHaveLength(21); // header + 20 page rows

    const exportsDir = join(process.cwd(), 'exports');
    mkdirSync(exportsDir, { recursive: true });
    writeFileSync(
      join(exportsDir, 'merch_collector_v1_1_products.csv'),
      buildObservationsCsv(v11Obs, { includeBom: true, schemaVersion: '1.1' }),
      'utf-8',
    );
    writeFileSync(
      join(exportsDir, 'merch_collector_v1_1_pages.csv'),
      buildPagesQualityCsv(finalSession, { includeBom: true }),
      'utf-8',
    );
    writeFileSync(
      join(exportsDir, 'merch_collector_v1_1_manifest.json'),
      `${JSON.stringify(buildExportManifest(finalSession, v11Obs, '1.1'), null, 2)}\n`,
      'utf-8',
    );
    writeFileSync(
      join(exportsDir, 'merch_collector_v1_1_bundle.zip'),
      zipBytes,
    );
  });
});
