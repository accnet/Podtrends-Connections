import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildEtsyScanUrl,
  extractListingIdFromUrl,
  parseEtsyUrl,
} from '../../src/categories/url-builder';
import {
  buildDefaultScanTargets,
  detectEnabledOverlapAdvisories,
} from '../../src/categories/default-targets';
import { resetDatabaseForTesting } from '../../src/storage/db';
import {
  deleteScanTarget,
  ensureSeedScanTargets,
  importScanTargets,
  restoreDefaultScanTargets,
  upsertScanTarget,
} from '../../src/storage/repositories';

describe('Etsy URL Builder, Sort Parser & Curated POD Category Management', () => {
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
      parseEtsyUrl(
        buildEtsyScanUrl('https://www.etsy.com/market/funny_cat_shirt', 'top_reviews', 4)
      )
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

  it('seeds all 19 curated POD scan targets across 4 priority groups (10 core leaf enabled at 250 pages, 9 umbrella/secondary disabled), detects overlap, and supports CRUD + restore', async () => {
    const seeds = await ensureSeedScanTargets();
    expect(seeds).toHaveLength(19);

    const groups = new Set(seeds.map((s) => s.parent_category));
    expect(groups).toEqual(
      new Set(['Clothing', 'Home & Living', 'Accessories', 'Art & Other POD'])
    );

    const enabledByDefault = seeds.filter((s) => s.enabled);
    expect(enabledByDefault).toHaveLength(10);
    expect(seeds.every((s) => s.configured_max_pages === 250)).toBe(true);
    expect(seeds.every((s) => s.scan_mode === 'deep_scan')).toBe(true);

    // Default sort weights: Relevancy 100%, Most Recent 0% (optional)
    const tshirts = seeds.find((s) => s.id === 'clothing-tshirts')!;
    expect(tshirts.sort_strategies.find((st) => st.mode === 'relevancy')?.weight).toBe(100);
    expect(tshirts.sort_strategies.find((st) => st.mode === 'most_recent')?.weight).toBe(0);

    // No overlap advisories when umbrella parents are disabled by default
    expect(detectEnabledOverlapAdvisories(seeds)).toHaveLength(0);

    // Enabling umbrella parent `Clothing` alongside `T-shirts`, `Sweatshirts`, `Hoodies` triggers overlap advisory
    const withUmbrellaEnabled = seeds.map((s) =>
      s.id === 'clothing' ? { ...s, enabled: true } : s
    );
    const advisories = detectEnabledOverlapAdvisories(withUmbrellaEnabled);
    expect(advisories).toHaveLength(1);
    expect(advisories[0]?.parentId).toBe('clothing');
    expect(advisories[0]?.enabledChildren).toContain('T-shirts');

    // Update & delete
    await upsertScanTarget({ ...tshirts, max_pages: 12, configured_max_pages: 12 });
    const afterUpdate = await ensureSeedScanTargets();
    expect(afterUpdate.find((s) => s.id === 'clothing-tshirts')?.configured_max_pages).toBe(12);

    await deleteScanTarget('paper-greeting-cards');
    expect(await ensureSeedScanTargets()).toHaveLength(18);

    // Re-import / restore full 19 targets
    const res = await importScanTargets(buildDefaultScanTargets(), true);
    expect(res.imported).toBe(19);
    expect(res.errors).toHaveLength(0);

    const restored = await restoreDefaultScanTargets();
    expect(restored).toHaveLength(19);
    expect(restored.find((s) => s.id === 'clothing-tshirts')?.configured_max_pages).toBe(250);
  });
});
