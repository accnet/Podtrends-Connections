import { describe, expect, it } from 'vitest';
import { extractAdsFromDocument } from '../../src/extractor/page-extractor';
import {
  buildCaptchaBlockFixtureHtml,
  buildEmptyResultsFixtureHtml,
  buildMockEtsyPageHtml,
  buildRateLimit429FixtureHtml,
  buildStandardSearchFixtureHtml,
} from '../fixtures/etsy-fixtures';

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

const baseContext = {
  pageUrl: 'https://www.etsy.com/search?q=graphic+t-shirt&order=most_relevant&page=1',
  categoryId: 'clothing-tshirts',
  categoryName: 'T-shirts',
  market: 'US',
  runId: 'run_test_01',
  taskId: 'task_test_01',
  collectorId: 'col_test_01',
  reportingTimezone: 'Asia/Ho_Chi_Minh',
  observedAt: '2026-12-14T10:00:00.000Z',
};

describe('Etsy Ads Multi-Strategy Extractor — Regression Suite', () => {
  it('accurately detects 16 ads and 48 organic cards on a 64-card search results page without position guessing', () => {
    const doc = parseHtml(buildStandardSearchFixtureHtml(1, 1200000000, 16, 48, true));
    const res = extractAdsFromDocument(doc, baseContext);

    expect(res.safety.blocked).toBe(false);
    expect(res.total_cards).toBe(64);
    expect(res.ads_count).toBe(16);
    expect(res.organic_count).toBe(48);
    expect(res.unknown_count).toBe(0);
    expect(res.has_next_page).toBe(true);
    expect(res.observations).toHaveLength(16);

    // Check ad_position is sequential 1..16 while overall position reflects interleaved grid slots
    expect(res.observations[0]?.ad_position).toBe(1);
    expect(res.observations[15]?.ad_position).toBe(16);
    expect(res.observations[4]?.position).toBe(17); // 2nd block of 16 cards
    expect(res.observations[0]?.report_date).toBe('2026-12-14');
    expect(res.observations[0]?.report_hour).toBe(17); // 10:00 UTC == 17:00 Asia/Ho_Chi_Minh
  });

  it('supports all 4 explicit ad evidence types and extracts optional passive metadata', () => {
    const html = buildMockEtsyPageHtml({
      cards: [
        {
          listingId: '1111111111',
          title: 'Ad Visible Tee',
          shopName: 'AlphaTees',
          shopId: '991',
          price: '21.99',
          variant: 'ad_visible_seller',
        },
        {
          listingId: '2222222222',
          title: 'Sponsored Hoodie',
          variant: 'ad_sponsored_badge',
        },
        {
          listingId: '3333333333',
          title: 'Aria Badge Mug',
          variant: 'ad_aria_only',
        },
        {
          listingId: '4444444444',
          title: 'Data Attr Tote',
          variant: 'ad_data_attr',
        },
        {
          listingId: '5555555555',
          title: 'Aclick Redirect Sweatshirt',
          variant: 'ad_aclick_url',
        },
      ],
    });

    const res = extractAdsFromDocument(parseHtml(html), baseContext);
    expect(res.ads_count).toBe(5);
    expect(res.observations.map((o) => o.ad_detection_evidence)).toEqual([
      'visible_ad_label',
      'visible_ad_label',
      'aria_ad_badge',
      'data_ad_attribute',
      'logging_ad_url',
    ]);
    expect(res.observations[0]?.shop_name).toBe('AlphaTees');
    expect(res.observations[0]?.shop_id).toBe('991');
    expect(res.observations[0]?.price_text).toBe('$21.99');
  });

  it('ZERO FALSE POSITIVES: never misclassifies organic cards even at position #1 or with title "Sponsored"', () => {
    const html = buildMockEtsyPageHtml({
      cards: [
        {
          listingId: '6000000001',
          title: 'Sponsored',
          variant: 'organic_tricky_title',
        },
        {
          listingId: '6000000002',
          title: 'Organic Shirt at Top Row Position 2',
          variant: 'organic',
        },
      ],
    });

    const res = extractAdsFromDocument(parseHtml(html), baseContext);
    expect(res.ads_count).toBe(0);
    expect(res.organic_count).toBe(2);
    expect(res.observations).toHaveLength(0);
  });

  it('classifies ambiguous/hidden-badge/broken cards as unknown instead of false-positive ads', () => {
    const html = buildMockEtsyPageHtml({
      cards: [
        {
          listingId: '7000000001',
          title: 'Hidden Template Badge Card',
          variant: 'ambiguous_hidden_badge',
        },
        {
          listingId: '7000000002',
          title: 'Unverified Aclick Card',
          variant: 'ambiguous_unverified_aclick',
        },
        {
          listingId: '',
          title: 'Shop Banner Without Listing ID',
          variant: 'broken_missing_id',
        },
      ],
    });

    const res = extractAdsFromDocument(parseHtml(html), baseContext);
    expect(res.ads_count).toBe(0);
    expect(res.organic_count).toBe(0);
    expect(res.unknown_count).toBe(3);
  });

  it('handles category pages, last-page pagination, and empty result pages accurately', () => {
    const catDoc = parseHtml(buildStandardSearchFixtureHtml(3, 1300000000, 8, 24, false));
    const catRes = extractAdsFromDocument(catDoc, {
      ...baseContext,
      pageUrl: 'https://www.etsy.com/c/clothing/mens-clothing?order=date_desc&page=3',
    });

    expect(catRes.ads_count).toBe(8);
    expect(catRes.has_next_page).toBe(false);
    expect(catRes.observations[0]?.source_type).toBe('subcategory');
    expect(catRes.observations[0]?.sort_mode).toBe('most_recent');
    expect(catRes.observations[0]?.page_number).toBe(3);

    const emptyRes = extractAdsFromDocument(
      parseHtml(buildEmptyResultsFixtureHtml()),
      baseContext
    );
    expect(emptyRes.is_empty_results).toBe(true);
    expect(emptyRes.ads_count).toBe(0);
    expect(emptyRes.has_next_page).toBe(false);
  });

  it('immediately triggers safety block on CAPTCHA or HTTP 429 pages', () => {
    const captchaRes = extractAdsFromDocument(
      parseHtml(buildCaptchaBlockFixtureHtml()),
      baseContext
    );
    expect(captchaRes.safety.blocked).toBe(true);
    expect(captchaRes.safety.code).toBe('CAPTCHA_DETECTED');
    expect(captchaRes.observations).toHaveLength(0);

    const rateRes = extractAdsFromDocument(
      parseHtml(buildRateLimit429FixtureHtml()),
      baseContext
    );
    expect(rateRes.safety.blocked).toBe(true);
    expect(rateRes.safety.code).toBe('HTTP_429_RATE_LIMIT');
  });
});
