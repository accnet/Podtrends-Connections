import { describe, expect, it } from 'vitest';
import { extractAdsFromDocument } from '../../src/extractor/page-extractor';
import {
  buildCaptchaBlockFixtureHtml,
  buildEmptyResultsFixtureHtml,
  buildForbidden403FixtureHtml,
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

describe('Etsy Ads Multi-Strategy Extractor V1.1 — Regression Suite', () => {
  it('accurately detects 16 ads (including /search aria-hidden="true" + screen-reader badges) and 48 organic cards while ignoring top .wt-action-group filter bars', () => {
    const doc = parseHtml(buildStandardSearchFixtureHtml(1, 1200000000, 16, 48, true, 'search'));
    const res = extractAdsFromDocument(doc, baseContext);

    expect(res.outcome).toBe('SUCCESS_WITH_ADS');
    expect(res.safety.blocked).toBe(false);
    expect(res.total_cards).toBe(64);
    expect(res.ads_count).toBe(16);
    expect(res.organic_count).toBe(48);
    expect(res.unknown_count).toBe(0);
    expect(res.has_next_page).toBe(true);
    expect(res.diagnostics.detected_page).toBe(1);
    expect(res.observations).toHaveLength(16);

    expect(res.observations[0]?.ad_position).toBe(1);
    expect(res.observations[15]?.ad_position).toBe(16);
    expect(res.observations[4]?.position).toBe(17);
    expect(res.observations[0]?.report_date).toBe('2026-12-14');
    expect(res.observations[0]?.report_hour).toBe(17);
    expect(res.observations[0]?.image_url).toContain('etsystatic.com');
    expect(res.diagnostics.outcome).toBe('SUCCESS_WITH_ADS');
    expect(res.diagnostics.extractor_version).toBe('1.1.0');
  });

  it('supports visible, aria-hidden+sr, split-span, localized, ARIA, data-attr, and /aclick ad evidence', () => {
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
          listingId: '1212121212',
          title: 'Search Aria Hidden + SR Tee',
          shopName: 'SearchShop',
          variant: 'ad_search_aria_hidden_with_sr',
        },
        {
          listingId: '1313131313',
          title: 'Split Spans Ad Tee',
          shopName: 'SplitShop',
          variant: 'ad_split_spans',
        },
        {
          listingId: '1414141414',
          title: 'German Localized Ad',
          variant: 'ad_localized_de',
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
    expect(res.outcome).toBe('SUCCESS_WITH_ADS');
    expect(res.ads_count).toBe(8);
    expect(res.observations[0]?.shop_name).toBe('AlphaTees');
    expect(res.observations[0]?.shop_id).toBe('991');
    expect(res.observations[0]?.price_text).toBe('$21.99');
  });

  it('ZERO FALSE POSITIVES: returns SUCCESS_ZERO_ADS on valid organic-only pages even when listing title is "Sponsored"', () => {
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
    expect(res.outcome).toBe('SUCCESS_ZERO_ADS');
    expect(res.ads_count).toBe(0);
    expect(res.organic_count).toBe(2);
    expect(res.observations).toHaveLength(0);
  });

  it('classifies CSS display:none / unverified / broken cards as unknown instead of false-positive ads', () => {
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

  it('handles category DOM, last-page pagination, page redirect mismatch (INVALID_PAGE), and empty result pages', () => {
    const catDoc = parseHtml(
      buildStandardSearchFixtureHtml(3, 1300000000, 8, 24, false, 'category')
    );
    const catRes = extractAdsFromDocument(catDoc, {
      ...baseContext,
      pageUrl: 'https://www.etsy.com/c/clothing/mens-clothing?explicit=1&order=date_desc&page=3',
      pageNumber: 3,
    });

    expect(catRes.outcome).toBe('SUCCESS_WITH_ADS');
    expect(catRes.ads_count).toBe(8);
    expect(catRes.has_next_page).toBe(false);
    expect(catRes.observations[0]?.source_type).toBe('subcategory');
    expect(catRes.observations[0]?.sort_mode).toBe('most_recent');
    expect(catRes.observations[0]?.page_number).toBe(3);

    // Redirect back to page 1 when requesting page 5 -> INVALID_PAGE with ZERO committed observations!
    const redirectedDoc = parseHtml(buildStandardSearchFixtureHtml(1, 1300000000, 16, 20, true));
    const redirectRes = extractAdsFromDocument(redirectedDoc, {
      ...baseContext,
      pageUrl: 'https://www.etsy.com/search?q=t-shirt&page=5',
      actualUrl: 'https://www.etsy.com/search?q=t-shirt&page=1',
      pageNumber: 5,
    });
    expect(redirectRes.outcome).toBe('INVALID_PAGE');
    expect(redirectRes.diagnostics.expected_page).toBe(5);
    expect(redirectRes.diagnostics.detected_page).toBe(1);
    expect(redirectRes.observations).toHaveLength(0);

    const emptyRes = extractAdsFromDocument(
      parseHtml(buildEmptyResultsFixtureHtml()),
      baseContext
    );
    expect(emptyRes.outcome).toBe('SUCCESS_ZERO_ADS');
    expect(emptyRes.is_empty_results).toBe(true);
    expect(emptyRes.ads_count).toBe(0);
    expect(emptyRes.has_next_page).toBe(false);
  });

  it('distinguishes CAPTCHA_DETECTED from ACCESS_RESTRICTED (HTTP 429 / 403)', () => {
    const captchaRes = extractAdsFromDocument(
      parseHtml(buildCaptchaBlockFixtureHtml()),
      baseContext
    );
    expect(captchaRes.outcome).toBe('CAPTCHA_DETECTED');
    expect(captchaRes.safety.blocked).toBe(true);
    expect(captchaRes.safety.code).toBe('CAPTCHA_DETECTED');
    expect(captchaRes.observations).toHaveLength(0);

    const rateRes = extractAdsFromDocument(
      parseHtml(buildRateLimit429FixtureHtml()),
      baseContext
    );
    expect(rateRes.outcome).toBe('ACCESS_RESTRICTED');
    expect(rateRes.safety.blocked).toBe(true);
    expect(rateRes.safety.code).toBe('HTTP_429_RATE_LIMIT');

    const forbiddenRes = extractAdsFromDocument(
      parseHtml(buildForbidden403FixtureHtml()),
      baseContext
    );
    expect(forbiddenRes.outcome).toBe('ACCESS_RESTRICTED');
    expect(forbiddenRes.safety.blocked).toBe(true);
    expect(forbiddenRes.safety.code).toBe('HTTP_403_FORBIDDEN');
  });
});
