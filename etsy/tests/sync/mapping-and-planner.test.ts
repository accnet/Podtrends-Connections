import { describe, expect, it } from 'vitest';
import type { AdObservation, MasterListing, PageScanRecord } from '../../src/types/schemas';
import type { PagePayload } from '../../src/sync/contract';
import {
  SyncError,
  decideError,
  hostPermissionPattern,
  isSyntheticListingId,
  normalizeBaseUrl,
  parseConnectionConfig,
} from '../../src/sync/contract';
import { collectionStatus, pageOutcome, toAd, toPage, toPageWithoutRecord } from '../../src/sync/mapping';
import { planBatches, sha256Hex } from '../../src/sync/planner';
import { API, apiProblems } from '../support/contract';
import { TOKEN } from '../support/fake-merch-research';

const page = (overrides: Partial<PageScanRecord> = {}): PageScanRecord => ({
  page_scan_id: 'ses_r1_abc:tsk_1', session_id: 'ses_r1_abc', task_id: 'tsk_1', target_id: 't', category: 'T-shirts',
  source_type: 'search', keyword: 'graphic t-shirt', sort_mode: 'relevancy', market: 'US', page_number: 2, detected_page: 2,
  expected_url: 'https://www.etsy.com/search?q=graphic+t-shirt&page=2', actual_url: 'https://www.etsy.com/search?q=x',
  scanned_at: '2026-12-14T02:00:05.814Z', report_date: '2026-12-14', result: 'ok', outcome: 'SUCCESS_WITH_ADS', ads_count: 1,
  organic_count: 48, unknown_count: 0, has_next_page: true, duration_ms: 1, extractor_version: '1.2.0', error_reason: null,
  ...overrides,
});
const sighting = (overrides: Partial<AdObservation> = {}): AdObservation =>
  ({
    page_scan_id: 'ses_r1_abc:tsk_1', listing_id: '9900000000001', position: 1, evidence: 'visible_ad_label',
    ad_detection_evidence: 'visible_ad_label', title: 'Synthetic Tee', price_text: '$15.50', shop_id: '990000002',
    shop_name: 'SyntheticShop2', image_url: 'https://i.etsystatic.com/synthetic/a.jpg', source_type: 'search',
    category_name: 'T-shirts', source_url: 'https://www.etsy.com/search?q=mug', sort_mode: 'most_recent', market: 'US',
    page_number: 4, observed_at: '2026-12-14T02:00:05.814Z', ...overrides,
  }) as AdObservation;

describe('mapping to the contract', () => {
  it.each([
    [{ result: 'ok', ads_count: 3 }, 2, 'incomplete', 'ads_missing'],
    [{ result: 'ok', ads_count: 1 }, 2, 'incomplete', 'ads_count_mismatch'],
    [{ result: 'ok', ads_count: 2, detected_page: 1 }, 2, 'incomplete', 'page_mismatch'],
    [{ result: 'ok', ads_count: 2 }, 2, 'ok_with_ads', undefined],
    [{ result: 'ok', ads_count: 2, detected_page: null }, 2, 'ok_with_ads', undefined],
    [{ result: 'zero_ads', ads_count: 0 }, 0, 'ok_no_ads', undefined],
    [{ result: 'zero_ads', ads_count: 0, organic_count: 0 }, 0, 'incomplete', 'no_results_seen'],
    [{ result: 'incomplete', outcome: 'PARTIAL_EXTRACTION' }, 2, 'incomplete', 'PARTIAL_EXTRACTION'],
    [{ result: 'captcha', outcome: 'CAPTCHA_DETECTED' }, 0, 'blocked', 'CAPTCHA_DETECTED'],
    [{ result: 'restricted', outcome: 'HTTP_429' }, 0, 'blocked', 'HTTP_429'],
    [{ result: 'network_error', outcome: 'NETWORK_ERROR' }, 0, 'extraction_error', 'NETWORK_ERROR'],
    [{ result: 'invalid_page', outcome: 'INVALID_PAGE' }, 0, 'extraction_error', 'INVALID_PAGE'],
  ])('outcome of %j with %i ads', (overrides, ads, outcome, code) => {
    const got = pageOutcome(page(overrides as Partial<PageScanRecord>), ads);
    expect([got.outcome, got.error_code]).toEqual([outcome, code]);
  });

  it('keeps ids and times as they are and sends listing ids as integers', () => {
    const body = toPage(page(), [sighting()]);
    expect(body).toMatchObject({
      page_scan_id: 'ses_r1_abc:tsk_1', page_no: 2, scanned_at: '2026-12-14T02:00:05.814Z', market: 'US',
      target: { kind: 'keyword', category: 'T-shirts', keyword: 'graphic t-shirt', sort: 'relevancy' },
    });
    expect(body.ads[0]!.listing_id).toBe(9900000000001);
    expect(apiProblems('Page', JSON.parse(JSON.stringify(body)))).toEqual([]);
  });

  it('finds the keyword of a failed search page in its address', () => {
    expect(toPage(page({ keyword: null, result: 'network_error', outcome: 'NETWORK_ERROR', ads_count: 0 }), []).target.keyword).toBe('graphic t-shirt');
  });

  it('leaves out what the card did not show', () => {
    const bare = toAd(sighting({ title: null, price_text: null, shop_id: null, shop_name: '', image_url: 'https://evil.example/x.jpg' }));
    expect(JSON.parse(JSON.stringify(bare))).toEqual({ position: 1, listing_id: 9900000000001, evidence: 'visible_ad_label' });
  });

  it('sends the currency only while the price is still the one that was seen', () => {
    const listing = { currency: 'USD', price_text: '$15.50' } as MasterListing;
    expect(toAd(sighting(), listing).captured!.currency).toBe('USD');
    expect(toAd(sighting({ price_text: '$9.00' }), listing).captured!.currency).toBeUndefined();
  });

  it('keeps sightings whose page record is missing, as a page that was not read to the end', () => {
    const body = toPageWithoutRecord([sighting({ position: 2 }), sighting({ position: 1, listing_id: '9900000000002' })]);
    expect(body).toMatchObject({ outcome: 'incomplete', error_code: 'page_scan_missing', target: { keyword: 'mug', sort: 'most_recent' } });
    expect(body.ads.map((ad) => ad.position)).toEqual([1, 2]);
  });

  it('maps how a scan ended', () => {
    expect(['completed', 'partially_completed', 'running', 'paused', 'stopped', 'safety_paused', 'failed'].map((s) => collectionStatus(s as never)))
      .toEqual(['completed', 'completed', 'running', 'running', 'stopped', 'stopped', 'failed']);
  });
});

describe('batch planner', () => {
  const pages = (count: number, ads: number): PagePayload[] =>
    Array.from({ length: count }, (_, i) => ({
      ...toPage(page({ page_scan_id: `ses_r1_abc:tsk_${i}`, ads_count: ads }), []),
      ads: Array.from({ length: ads }, (_, n) => ({ position: n + 1, listing_id: 9900000000001 + n, captured: { title: 'áo 🐱' } })),
    }));
  const plan = async (input: PagePayload[], limits = {}) => {
    const batches = [];
    for await (const b of planBatches(input, { maxBytes: 1_000_000, maxPages: 50, maxObservations: 1000, ...limits })) batches.push(b);
    return batches;
  };

  it('closes a batch by pages, by sightings and by bytes, and never splits a page', async () => {
    expect((await plan(pages(120, 1))).map((b) => b.pageScanIds.length)).toEqual([50, 50, 20]);
    expect((await plan(pages(5, 400))).map((b) => b.observations)).toEqual([800, 800, 400]);
    const small = await plan(pages(20, 10), { maxBytes: 3000 });
    expect(small.length).toBeGreaterThan(5);
    for (const batch of small) {
      expect(batch.bytes).toBe(Buffer.byteLength(batch.body));
      expect(batch.bytes).toBeLessThanOrEqual(3000);
      expect(JSON.parse(batch.body).pages).toHaveLength(batch.pageScanIds.length);
    }
    expect(small.flatMap((b) => b.pageScanIds)).toEqual(pages(20, 10).map((p) => p.page_scan_id));
  });

  it('makes a checksum of the bytes, not of the characters', async () => {
    expect(await sha256Hex('áo 🐱')).toBe('15de21b1b5b26288396423d1b318d07a46dc2f2bdfbd2f3eff38d03c8630bd7b');
  });
});

describe('address, configuration and errors', () => {
  it.each([
    ['https://podtrends.example/api/', 'https://podtrends.example/api'],
    ['https://podtrends.example/api/collectors/v1', 'https://podtrends.example/api'],
    ['http://localhost:8100', 'http://localhost:8100'],
    ['http://192.168.1.20:8100/', 'http://192.168.1.20:8100'],
    ['https://192.168.1.20:8443', 'https://192.168.1.20:8443'],
    ['http://100.64.0.9:8100', 'http://100.64.0.9:8100'],
  ])('accepts %s', (input, base) => expect(normalizeBaseUrl(input)).toBe(base));

  it.each(['http://podtrends.example', 'http://8.8.8.8:8100', 'http://172.32.0.1', 'http://localhost.evil.example', 'ftp://localhost', 'localhost:8100', 'https://user:pw@host', 'https://host/?a=1', ''])(
    'refuses %s', (input) => expect(() => normalizeBaseUrl(input)).toThrow());

  it('asks for one host only', () => {
    expect(hostPermissionPattern('http://192.168.1.20:8100')).toBe('http://192.168.1.20/*');
  });

  it('reads a copied configuration and refuses anything else', () => {
    const config = { type: 'merch-research-collector', version: 1, platform: 'etsy', base_url: 'https://podtrends.example/api/', token: TOKEN };
    expect(parseConnectionConfig(JSON.stringify(config))).toEqual({ baseUrl: 'https://podtrends.example/api', token: TOKEN });
    expect(parseConnectionConfig(JSON.stringify({ ...config, token: undefined })).token).toBeNull();
    for (const change of [{ platform: 'redbubble' }, { version: 2 }, { type: 'x' }, { token: 'abc' }, { base_url: 'http://podtrends.example' }]) {
      expect(() => parseConnectionConfig(JSON.stringify({ ...config, ...change }))).toThrow();
    }
    expect(() => parseConnectionConfig(TOKEN)).toThrow();
  });

  it('knows the synthetic ids', () => {
    expect([9_900_000_000_000, 9_900_999_999_999, 8_000_000_000_000_000].every(isSyntheticListingId)).toBe(true);
    expect([1_400_000_001, 9_901_000_000_000].some(isSyntheticListingId)).toBe(false);
  });

  it('has a decision for every error code of the contract', () => {
    const status: Record<string, number> = { rate_limited: 429, store_unavailable: 503 };
    const codes = API.components.schemas.Error.properties.error_code.enum as string[];
    const decided = Object.fromEntries(codes.map((code) => [code, decideError(new SyncError(code, '', status[code] ?? 409))]));
    expect(codes.filter((code) => decided[code] === 'retry')).toEqual(['rate_limited', 'store_unavailable']);
    expect(codes.filter((code) => decided[code] === 'stop_session').sort()).toEqual([
      'batch_conflict', 'checksum_mismatch', 'client_disconnected', 'count_mismatch', 'incomplete', 'invalid_payload', 'observation_too_old',
      'page_scan_conflict', 'payload_too_large', 'session_conflict', 'session_expired', 'session_finalized', 'session_not_found',
    ]);
  });
});
