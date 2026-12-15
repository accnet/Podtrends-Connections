import { beforeEach, describe, expect, it } from 'vitest';
import {
  extractImagesFromAdCard,
  isSafeProductImageUrl,
  parseSrcsetAttribute,
} from '../../src/extractor/image-extractor';
import { extractAdsFromDocument } from '../../src/extractor/page-extractor';
import { ingestObservationsBatch } from '../../src/pipeline/deduplicator';
import { buildExportArtifacts } from '../../src/pipeline/exporter';
import { getDb, resetDatabaseForTesting } from '../../src/storage/db';
import { getDailyStatsSummary, queryMasterListings } from '../../src/storage/repositories';

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

const baseExtractCtx = {
  pageUrl: 'https://www.etsy.com/search?q=graphic+t-shirt&page=1',
  categoryId: 'clothing-tshirts',
  categoryName: 'T-shirts',
  market: 'US',
  runId: 'session_img_01',
  taskId: 'task_img_01',
  collectorId: 'col_img_test',
  reportingTimezone: 'Asia/Ho_Chi_Minh',
  observedAt: '2026-12-15T06:00:00.000Z',
};

describe('Passive Card Image URL & Metadata Extraction Suite (Sections 9, 10, 19 & 20)', () => {
  beforeEach(async () => {
    await resetDatabaseForTesting();
  });

  it('extracts valid product images from img[src], img.currentSrc, responsive srcset, <picture><source>, and lazy attributes without modifying CDN URLs', () => {
    // 1. Standard img[src]
    const docSrc = parseHtml(`
      <div class="v2-listing-card" data-listing-id="1001">
        <img src="https://i.etsystatic.com/24501/r/il/ab12/55001/il_340x270.55001_abcd.jpg" width="340" height="270" />
      </div>
    `);
    const cardSrc = docSrc.querySelector('.v2-listing-card')!;
    const resSrc = extractImagesFromAdCard(cardSrc, '2026-12-15T06:00:00.000Z');
    expect(resSrc.primary_image_url).toBe(
      'https://i.etsystatic.com/24501/r/il/ab12/55001/il_340x270.55001_abcd.jpg'
    );
    expect(resSrc.image_urls).toEqual([
      'https://i.etsystatic.com/24501/r/il/ab12/55001/il_340x270.55001_abcd.jpg',
    ]);
    expect(resSrc.image_width).toBe(340);
    expect(resSrc.image_height).toBe(270);
    expect(resSrc.image_source).toBe('img_src');

    // 2. img.currentSrc
    const docCurrent = parseHtml(`
      <div class="v2-listing-card" data-listing-id="1002">
        <img src="https://i.etsystatic.com/24501/r/il/ab12/55002/il_300x300.55002.jpg" />
      </div>
    `);
    const imgEl = docCurrent.querySelector('img')!;
    Object.defineProperty(imgEl, 'currentSrc', {
      value: 'https://i.etsystatic.com/24501/r/il/ab12/55002/il_794xN.55002.jpg',
      configurable: true,
    });
    const resCurrent = extractImagesFromAdCard(
      docCurrent.querySelector('.v2-listing-card')!,
      '2026-12-15T06:00:00.000Z'
    );
    expect(resCurrent.primary_image_url).toBe(
      'https://i.etsystatic.com/24501/r/il/ab12/55002/il_794xN.55002.jpg'
    );
    expect(resCurrent.image_source).toBe('current_src');
    expect(resCurrent.image_width).toBe(794);
    expect(resCurrent.image_urls).toHaveLength(2);

    // 3. Responsive srcset -> chooses highest verified resolution (680w over 340w) without inventing unverified URLs
    const parsedSrcset = parseSrcsetAttribute(
      'https://i.etsystatic.com/11/r/il/aa/1/il_340x270.1.jpg 340w, https://i.etsystatic.com/11/r/il/aa/1/il_680x540.1.jpg 680w'
    );
    expect(parsedSrcset).toHaveLength(2);
    expect(parsedSrcset[1]?.width).toBe(680);

    const docSrcset = parseHtml(`
      <div class="v2-listing-card" data-listing-id="1003">
        <img
          src="https://i.etsystatic.com/11/r/il/aa/1/il_340x270.1.jpg"
          srcset="https://i.etsystatic.com/11/r/il/aa/1/il_340x270.1.jpg 1x, https://i.etsystatic.com/11/r/il/aa/1/il_680x540.1.jpg 2x"
        />
      </div>
    `);
    const resSrcset = extractImagesFromAdCard(
      docSrcset.querySelector('.v2-listing-card')!,
      '2026-12-15T06:00:00.000Z'
    );
    expect(resSrcset.primary_image_url).toBe(
      'https://i.etsystatic.com/11/r/il/aa/1/il_680x540.1.jpg'
    );
    expect(resSrcset.image_source).toBe('srcset');
    expect(resSrcset.image_width).toBe(680);
    expect(resSrcset.image_height).toBe(540);

    // 4. <picture><source srcset="..."> + 5. Lazy-loaded data-src / data-lazy-src
    const docPictureAndLazy = parseHtml(`
      <div class="v2-listing-card" data-listing-id="1004">
        <picture>
          <source srcset="https://i.etsystatic.com/99/r/il/bb/2/il_1140xN.2.webp 1140w" type="image/webp" />
          <img data-src="https://i.etsystatic.com/99/r/il/bb/2/il_570xN.2.jpg" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
        </picture>
        <img data-lazy-src="https://i.etsystatic.com/99/r/il/cc/3/il_570xN.3_angle2.jpg" />
      </div>
    `);
    const resPic = extractImagesFromAdCard(
      docPictureAndLazy.querySelector('.v2-listing-card')!,
      '2026-12-15T06:00:00.000Z'
    );
    expect(resPic.primary_image_url).toBe(
      'https://i.etsystatic.com/99/r/il/bb/2/il_1140xN.2.webp'
    );
    expect(resPic.image_source).toBe('picture_source');
    expect(resPic.image_urls).toEqual([
      'https://i.etsystatic.com/99/r/il/bb/2/il_1140xN.2.webp',
      'https://i.etsystatic.com/99/r/il/bb/2/il_570xN.2.jpg',
      'https://i.etsystatic.com/99/r/il/cc/3/il_570xN.3_angle2.jpg',
    ]);
  });

  it('handles missing images, multiple gallery images, duplicate image URLs, placeholders, invalid schemes, and shop avatars without false capture', () => {
    // Missing image
    const docMissing = parseHtml(`<div class="v2-listing-card" data-listing-id="2001"><h3>No Image Card</h3></div>`);
    const resMissing = extractImagesFromAdCard(
      docMissing.querySelector('.v2-listing-card')!,
      '2026-12-15T06:00:00.000Z'
    );
    expect(resMissing.primary_image_url).toBeNull();
    expect(resMissing.image_urls).toEqual([]);
    expect(resMissing.image_observed_at).toBeNull();

    // Unsafe / invalid schemes & placeholders rejected by `isSafeProductImageUrl`
    expect(isSafeProductImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeProductImageUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(false);
    expect(isSafeProductImageUrl('blob:https://www.etsy.com/1234')).toBe(false);
    expect(isSafeProductImageUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeProductImageUrl('https://www.etsy.com/images/etsy-logo.svg')).toBe(false);
    expect(isSafeProductImageUrl('https://www.etsy.com/assets/loading-skeleton-placeholder.png')).toBe(false);
    expect(isSafeProductImageUrl('https://i.etsystatic.com/iusa_75x75.998877_abcd.jpg')).toBe(false);
    expect(isSafeProductImageUrl('https://i.etsystatic.com/isla_180x180.443322_shop.jpg')).toBe(false);

    // Card containing shop avatar + tracking pixel + duplicate product URLs + adjacent organic card image outside card!
    const docComplex = parseHtml(`
      <ul data-results-grid-container>
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="200200001">
            <a class="listing-link" href="https://www.etsy.com/listing/200200001/ad-mug">
              <img src="https://www.etsy.com/assets/blank.gif" />
              <img src="https://px.ads.linkedin.com/collect?pid=1" width="1" height="1" />
              <img src="https://i.etsystatic.com/33/r/il/dd/99/il_570xN.99_main.jpg" />
              <img data-src="https://i.etsystatic.com/33/r/il/dd/99/il_570xN.99_main.jpg" />
              <img data-src="https://i.etsystatic.com/33/r/il/dd/99/il_570xN.99_detail2.jpg" />
              <div class="v2-listing-card__info">
                <h3 class="v2-listing-card__title">Custom Ceramic Mug</h3>
                <div class="v2-listing-card__shop">
                  <img src="https://i.etsystatic.com/iusa_75x75.123456.jpg" alt="Shop avatar" />
                  <img class="shop-icon" src="https://i.etsystatic.com/33/r/il/avatar/custom_avatar.jpg" alt="Seller avatar" />
                  <span>Ad by Etsy seller</span>
                  <p class="shop-name" data-shop-name="MugStudio">MugStudio</p>
                </div>
                <p><span class="currency-symbol">$</span><span class="currency-value">18.50</span></p>
                <p class="wt-text-strikethrough">$25.00</p>
                <span>(26% off)</span>
              </div>
            </a>
          </div>
        </li>
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="200300001" data-is-ad="false">
            <a class="listing-link" href="https://www.etsy.com/listing/200300001/organic-neighbor">
              <img src="https://i.etsystatic.com/88/r/il/ff/777/il_570xN.777_organic_only.jpg" />
              <h3 class="v2-listing-card__title">Adjacent Organic Mug</h3>
            </a>
          </div>
        </li>
      </ul>
    `);

    const extracted = extractAdsFromDocument(docComplex, baseExtractCtx);
    expect(extracted.ads_count).toBe(1);
    expect(extracted.organic_count).toBe(1);

    const adCard = extracted.cards.find((c) => c.listing_id === '200200001')!;
    expect(adCard.primary_image_url).toBe(
      'https://i.etsystatic.com/33/r/il/dd/99/il_570xN.99_main.jpg'
    );
    // Deduplicated to exactly the 2 valid product images — no shop avatar, no tracking pixel, no adjacent organic image!
    expect(adCard.image_urls).toEqual([
      'https://i.etsystatic.com/33/r/il/dd/99/il_570xN.99_main.jpg',
      'https://i.etsystatic.com/33/r/il/dd/99/il_570xN.99_detail2.jpg',
    ]);
    expect(adCard.price).toBe('18.50');
    expect(adCard.currency).toBe('USD');
    expect(adCard.original_price).toBe('25.00');
    expect(adCard.discount).toContain('26% off');
  });

  it('never overwrites an existing valid image with null/placeholder, protects official_api metadata, tracks Image Coverage, and exports image metadata in CSV/Manifest', async () => {
    // First observation of listing 300010001 WITH valid primary + secondary images, and listing 300020001 WITHOUT image
    const page1Html = `
      <div data-search-results-container>
        <ul data-results-grid-container>
          <li>
            <div class="v2-listing-card" data-listing-id="300010001">
              <a class="listing-link" href="https://www.etsy.com/listing/300010001/pod-shirt">
                <img
                  src="https://i.etsystatic.com/44/r/il/11/300010001/il_340x270.300010001.jpg"
                  srcset="https://i.etsystatic.com/44/r/il/11/300010001/il_340x270.300010001.jpg 340w, https://i.etsystatic.com/44/r/il/11/300010001/il_794xN.300010001.jpg 794w"
                />
                <h3 class="v2-listing-card__title">Retro Mountain Shirt</h3>
                <span>Ad by Etsy seller</span>
                <p class="shop-name" data-shop-name="AlpinePOD">AlpinePOD</p>
                <p><span class="currency-symbol">$</span><span class="currency-value">24.99</span></p>
              </a>
            </div>
          </li>
          <li>
            <div class="v2-listing-card" data-listing-id="300020001">
              <a class="listing-link" href="https://www.etsy.com/listing/300020001/missing-img-shirt">
                <img src="https://www.etsy.com/assets/skeleton-placeholder.gif" />
                <h3 class="v2-listing-card__title">Unrendered Lazy Shirt</h3>
                <span>Ad by Etsy seller</span>
              </a>
            </div>
          </li>
        </ul>
      </div>
    `;

    const p1 = extractAdsFromDocument(parseHtml(page1Html), baseExtractCtx);
    expect(p1.ads_count).toBe(2);
    await ingestObservationsBatch(p1.observations, {
      capturedCards: p1.cards,
      pageScan: p1.page_scan,
    });

    // Image coverage after page 1: 1 of 2 unique listings has a valid image -> 0.5 (50%)
    const statsAfterP1 = await getDailyStatsSummary('2026-12-15');
    expect(statsAfterP1.daily_unique_ads).toBe(2);
    expect(statsAfterP1.daily_unique_with_image).toBe(1);
    expect(statsAfterP1.image_coverage).toBe(0.5);

    // Second observation of listing 300010001 where image failed to lazy-load (null / placeholder) -> MUST NOT overwrite valid image!
    const page2Html = `
      <div data-search-results-container>
        <ul data-results-grid-container>
          <li>
            <div class="v2-listing-card" data-listing-id="300010001">
              <a class="listing-link" href="https://www.etsy.com/listing/300010001/pod-shirt">
                <h3 class="v2-listing-card__title">Retro Mountain Shirt</h3>
                <span>Ad by Etsy seller</span>
              </a>
            </div>
          </li>
        </ul>
      </div>
    `;
    const p2 = extractAdsFromDocument(parseHtml(page2Html), {
      ...baseExtractCtx,
      taskId: 'task_img_02',
      pageNumber: 2,
      pageUrl: 'https://www.etsy.com/search?q=graphic+t-shirt&page=2',
      observedAt: '2026-12-15T07:00:00.000Z',
    });
    await ingestObservationsBatch(p2.observations, {
      capturedCards: p2.cards,
      pageScan: p2.page_scan,
    });

    const masterAfterNull = (await queryMasterListings({ search: '300010001' })).items[0]!;
    expect(masterAfterNull.primary_image_url).toBe(
      'https://i.etsystatic.com/44/r/il/11/300010001/il_794xN.300010001.jpg'
    );
    expect(masterAfterNull.image_urls).toHaveLength(2);
    expect(masterAfterNull.metadata_source).toBe('captured_card');

    // Mark 300010001 as enriched by `official_api` on backend -> subsequent captured_card title must not overwrite official title
    const db = await getDb();
    await db.put('master_listings', {
      ...masterAfterNull,
      title: 'Official Etsy API v3 Title',
      metadata_source: 'official_api',
    });
    await ingestObservationsBatch(
      p2.observations.map((o) => ({
        ...o,
        idempotency_key: 'session_img_01:task_img_03:300010001:1',
        observation_id: 'session_img_01:task_img_03:300010001:1',
        task_id: 'task_img_03',
        title: 'Stale Card Title',
      }))
    );
    const masterProtected = (await queryMasterListings({ search: '300010001' })).items[0]!;
    expect(masterProtected.title).toBe('Official Etsy API v3 Title');
    expect(masterProtected.metadata_source).toBe('official_api');

    // Missing-images query filter returns only 300020001
    const missingOnly = await queryMasterListings({ missingImagesOnly: true });
    expect(missingOnly.total).toBe(1);
    expect(missingOnly.items[0]?.listing_id).toBe('300020001');

    // Verify CSV & Manifest Export contains image metadata & JSON-serialized CSV-escaped image_urls
    const exportBundle = await buildExportArtifacts('2026-12-15');
    const listingsCsv = exportBundle.files['etsy_ads_2026-12-15_listings.csv']!;
    const pageScansCsv = exportBundle.files['etsy_ads_2026-12-15_page_scans.csv']!;
    const sessionsCsv = exportBundle.files['etsy_ads_2026-12-15_sessions.csv']!;
    const manifestJson = JSON.parse(exportBundle.files['etsy_ads_2026-12-15_manifest.json']!);

    expect(listingsCsv).toContain('primary_image_url,image_urls,image_count,image_observed_at');
    expect(listingsCsv).toContain('https://i.etsystatic.com/44/r/il/11/300010001/il_794xN.300010001.jpg');
    // JSON array inside RFC 4180 CSV is quoted and internal quotes doubled `"[""https://...""]"`
    expect(listingsCsv).toContain('"[""https://i.etsystatic.com/44/r/il/11/300010001/il_794xN.300010001.jpg""');
    expect(pageScansCsv).toContain('page_scan_id,session_id,task_id,target_id,category');
    expect(sessionsCsv).toContain('session_id,run_id,round_number,scheduled_round_index,scan_mode,trigger');
    expect(manifestJson.schema_version).toBe(2);
    expect(manifestJson.collector_type).toBe('etsy_ads_browser_extension');
    expect(manifestJson.image_coverage).toMatchObject({
      coverage_ratio: 0.5,
      coverage_pct: 50,
      listings_with_image: 1,
      total_unique_listings: 2,
    });
    expect(JSON.stringify(manifestJson)).not.toContain('backend_api_token');
  });
});
