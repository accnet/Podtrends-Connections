import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildEtsyScanUrl,
  extractListingIdFromUrl,
  parseEtsyUrl,
} from '../../src/categories/url-builder';
import { buildDefaultScanTargets } from '../../src/categories/default-targets';
import { resetDatabaseForTesting } from '../../src/storage/db';
import {
  deleteScanTarget,
  ensureSeedScanTargets,
  importScanTargets,
  upsertScanTarget,
} from '../../src/storage/repositories';

describe('Etsy URL Builder, Sort Parser & Category Management', () => {
  beforeEach(async () => {
    await resetDatabaseForTesting();
  });

  it('builds and parses all 5 Etsy sort modes and pagination parameters', () => {
    const base = 'https://www.etsy.com/c/clothing/mens-clothing?ref=catnav-10923';
    const recentPage2 = buildEtsyScanUrl(base, 'most_recent', 2);
    expect(recentPage2).toBe(
      'https://www.etsy.com/c/clothing/mens-clothing?order=date_desc&page=2'
    );

    const parsed = parseEtsyUrl(recentPage2);
    expect(parsed.isEtsyDomain).toBe(true);
    expect(parsed.sourceType).toBe('subcategory');
    expect(parsed.sortMode).toBe('most_recent');
    expect(parsed.pageNumber).toBe(2);

    expect(
      parseEtsyUrl(buildEtsyScanUrl('https://www.etsy.com/search?q=mug', 'lowest_price', 1))
    ).toMatchObject({
      sourceType: 'search',
      sortMode: 'lowest_price',
      pageNumber: 1,
      slugOrQuery: 'mug',
    });

    expect(
      parseEtsyUrl(buildEtsyScanUrl('https://www.etsy.com/market/funny_cat_shirt', 'top_reviews', 4))
    ).toMatchObject({
      sourceType: 'market',
      sortMode: 'top_reviews',
      pageNumber: 4,
    });
  });

  it('extracts numeric listing IDs from direct URLs and ad redirect URLs', () => {
    expect(
      extractListingIdFromUrl(
        'https://www.etsy.com/listing/1748291044/retro-cat-tshirt?click_key=123'
      )
    ).toBe('1748291044');

    expect(
      extractListingIdFromUrl(
        'https://www.etsy.com/aclick?plkey=abc&url=https%3A%2F%2Fwww.etsy.com%2Flisting%2F998877665%2Fcustom-mug'
      )
    ).toBe('998877665');

    expect(extractListingIdFromUrl('https://www.etsy.com/shop/MyShop')).toBeNull();
  });

  it('seeds all 21 priority POD scan targets across 5 parent categories and supports CRUD + import', async () => {
    const seeds = await ensureSeedScanTargets();
    expect(seeds).toHaveLength(21);

    const groups = new Set(seeds.map((s) => s.parent_category));
    expect(groups).toEqual(
      new Set([
        'Clothing',
        'Home & Living',
        'Accessories',
        'Art & Collectibles',
        'Paper & Party Supplies',
      ])
    );

    // Default sort weights: Relevancy 70%, Most Recent 30%
    const tshirts = seeds.find((s) => s.id === 'clothing-tshirts')!;
    expect(tshirts.sort_strategies.find((st) => st.mode === 'relevancy')?.weight).toBe(70);
    expect(tshirts.sort_strategies.find((st) => st.mode === 'most_recent')?.weight).toBe(30);

    // Update & delete
    await upsertScanTarget({ ...tshirts, max_pages: 12 });
    const afterUpdate = await ensureSeedScanTargets();
    expect(afterUpdate.find((s) => s.id === 'clothing-tshirts')?.max_pages).toBe(12);

    await deleteScanTarget('paper-greeting-cards');
    expect(await ensureSeedScanTargets()).toHaveLength(20);

    // Re-import full 21 targets
    const res = await importScanTargets(buildDefaultScanTargets(), true);
    expect(res.imported).toBe(21);
    expect(res.errors).toHaveLength(0);
  });
});
