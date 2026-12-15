import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { redbubbleAdapter } from '../src/adapters/redbubble/adapter';
import {
  extractProductVariantFromImageUrl,
  parsePriceAndCurrency,
  parseRedbubbleAccessibilityLabel,
  parseRedbubbleProductUrl,
} from '../src/adapters/redbubble/parsers';

function loadFixtureDoc(filename: string): Document {
  const html = readFileSync(
    join(process.cwd(), 'tests', 'fixtures', 'redbubble', filename),
    'utf-8',
  );
  return new DOMParser().parseFromString(html, 'text/html');
}

describe('Redbubble URL, Accessibility Label, Variant & Price Parsers', () => {
  it('parses modern slash-variant, dot-variant, dot-slug, no-slug, and /works/ URLs', () => {
    // Modern 2025/2026 slash-variant URL from real CSV
    const pModern = parseRedbubbleProductUrl(
      'https://www.redbubble.com/i/t-shirt/Joseph-Zada-by-StickWithVibe/186515142/rh5j',
    );
    expect(pModern).toEqual({
      workId: '186515142',
      productType: 't-shirt',
      urlVariantCode: 'rh5j',
      cleanUrl:
        'https://www.redbubble.com/i/t-shirt/Joseph-Zada-by-StickWithVibe/186515142/rh5j',
      slugTitleFallback: 'Joseph Zada',
      slugArtistFallback: 'StickWithVibe',
    });

    const p1 = parseRedbubbleProductUrl(
      'https://www.redbubble.com/i/t-shirt/Funny-Cat-by-ArtistOne/12345678.IJ6L0?ref=shop_grid',
    );
    expect(p1).toEqual({
      workId: '12345678',
      productType: 't-shirt',
      urlVariantCode: 'IJ6L0',
      cleanUrl:
        'https://www.redbubble.com/i/t-shirt/Funny-Cat-by-ArtistOne/12345678.IJ6L0',
      slugTitleFallback: 'Funny Cat',
      slugArtistFallback: 'ArtistOne',
    });

    const p2 = parseRedbubbleProductUrl(
      '/i/sticker/Cool-Design-Name.87654321.EJGI5',
    );
    expect(p2?.workId).toBe('87654321');
    expect(p2?.productType).toBe('sticker');

    const p3 = parseRedbubbleProductUrl('/i/sticker/12345678.EJAZ5');
    expect(p3).toMatchObject({
      workId: '12345678',
      productType: 'sticker',
    });

    const p4 = parseRedbubbleProductUrl(
      '/es-es/i/t-shirt/-by-TokyoArt/99887766.IJ6L0',
    );
    expect(p4?.workId).toBe('99887766');
    expect(p4?.slugArtistFallback).toBe('TokyoArt');

    const p5 = parseRedbubbleProductUrl(
      '/people/IndieMaker/works/44556677-retro-sunset?p=hoodie',
    );
    expect(p5).toMatchObject({
      workId: '44556677',
      productType: 'hoodie',
      slugArtistFallback: 'IndieMaker',
    });
  });

  it('normalizes accessibility preview labels into clean title and artist while preserving punctuation', () => {
    const parsed = parseRedbubbleAccessibilityLabel(
      "Item preview, 'Tis But a Scratch! designed and sold by will freed18.",
    );
    expect(parsed).toEqual({
      isAccessibilityLabel: true,
      title: "'Tis But a Scratch!",
      artist: 'will freed18',
      rawLabel:
        "Item preview, 'Tis But a Scratch! designed and sold by will freed18.",
    });

    const plain = parseRedbubbleAccessibilityLabel('Retro Cat Astronaut');
    expect(plain.isAccessibilityLabel).toBe(false);
    expect(plain.title).toBe('Retro Cat Astronaut');
    expect(plain.artist).toBe('');
  });

  it('extracts verified product_variant from Redbubble CDN image URLs', () => {
    expect(
      extractProductVariantFromImageUrl(
        'https://ih1.redbubble.net/image.6304079135.5142/ssrco,oversize_tee,flatlay,000000:44f0b734a5,front,product_square,x600.jpg',
      ),
    ).toBe('oversize_tee');
    expect(
      extractProductVariantFromImageUrl(
        'https://ih1.redbubble.net/image.6091811132.6874/ssrco,essential_tee,flatlay_01,heather_light_grey_4,front,product_square,x600.u2.jpg',
      ),
    ).toBe('essential_tee');
    expect(
      extractProductVariantFromImageUrl(
        'https://ih1.redbubble.net/image.54321098.1234/st,small,507x507-pad,600x600,f8f8f8.jpg',
      ),
    ).toBe('sticker_small');
    expect(
      extractProductVariantFromImageUrl('https://example.com/unknown.jpg'),
    ).toBe('');
  });

  it('parses international prices and currencies', () => {
    expect(parsePriceAndCurrency('$21.99')).toEqual({
      price: 21.99,
      currency: 'USD',
    });
    expect(parsePriceAndCurrency('CA$28.50')).toEqual({
      price: 28.5,
      currency: 'CAD',
    });
    expect(parsePriceAndCurrency('AU$31.10')).toEqual({
      price: 31.1,
      currency: 'AUD',
    });
    expect(parsePriceAndCurrency('20,45 €')).toEqual({
      price: 20.45,
      currency: 'EUR',
    });
    expect(parsePriceAndCurrency('£18.00')).toEqual({
      price: 18,
      currency: 'GBP',
    });
  });
});

describe('Redbubble Page Validator & DOM Extractor', () => {
  it('extracts direct card titles, raw_title, product_variant, and verified artist_url from Trending shop fixture', () => {
    const doc = loadFixtureDoc('trending-shop.html');
    const url = new URL(
      'https://www.redbubble.com/shop/t-shirts?iaCode=u-tees&sortOrder=trending&page=1',
    );

    const payload = redbubbleAdapter.collectPage(doc, url);

    expect(payload.validation.valid).toBe(true);
    expect(payload.validation.isTrending).toBe(true);
    expect(payload.observations).toHaveLength(3);

    const first = payload.observations[0]!;
    expect(first).toEqual({
      position: 1,
      work_id: '54321098',
      title: 'Retro Cat Astronaut Classic T-Shirt',
      raw_title: 'Retro Cat Astronaut',
      artist: 'CosmicArt',
      artist_url: 'https://www.redbubble.com/people/CosmicArt/shop',
      product_type: 't-shirt',
      product_variant: 'classic_tee',
      product_url:
        'https://www.redbubble.com/i/t-shirt/Retro-Cat-Astronaut-by-CosmicArt/54321098.IJ6L0',
      image_url:
        'https://ih1.redbubble.net/image.54321098.1234/ssrco,classic_tee,mens,101010,front,square,600x600.jpg',
      price: 22.49,
      currency: 'USD',
    });

    const second = payload.observations[1]!;
    expect(second.work_id).toBe('65432109');
    expect(second.artist).toBe('NeonBrush');
    expect(second.artist_url).toBe('');
    expect(second.product_variant).toBe('mhoodie');

    const third = payload.observations[2]!;
    expect(third.work_id).toBe('54321098');
    expect(third.product_type).toBe('sticker');
    expect(third.product_variant).toBe('sticker_small');
  });

  it('prefers direct visible card title over accessibility label, and falls back to cleaned accessibility label without fabricating artist_url', () => {
    const html = `
      <html>
        <body>
          <main>
            <div data-testid="ds-box">
              <!-- Card 1: Only has aria-label (modern Redbubble preview link card) -->
              <div data-testid="ds-box">
                <a
                  href="/i/t-shirt/Joseph-Zada-by-StickWithVibe/186515142/rh5j"
                  aria-label="Item preview, Joseph Zada designed and sold by StickWithVibe."
                >
                  <img src="https://ih1.redbubble.net/image.6304079135.5142/ssrco,oversize_tee,flatlay,000000:44f0b734a5,front,product_square,x600.jpg" />
                </a>
                <span>$22.49</span>
              </div>

              <!-- Card 2: Has BOTH direct visible title anchor AND aria-label preview -->
              <div data-testid="ds-box">
                <a
                  href="/i/t-shirt/Festive-Goose-by-sergi-tugas/175533924/z5wf"
                  aria-label="Item preview, Festive Goose On The Loose designed and sold by will freed18."
                >
                  <img src="https://ih1.redbubble.net/image.5984510436.3924/ssrco,essential_tee,flatlay_01,101010,front,product_square,x600.u3.jpg" />
                </a>
                <a href="/i/t-shirt/Festive-Goose-by-sergi-tugas/175533924/z5wf">Festive Goose Direct Card Title</a>
                <span>$17.24</span>
              </div>
            </div>
          </main>
        </body>
      </html>
    `;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const payload = redbubbleAdapter.collectPage(
      doc,
      new URL('https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=1'),
    );

    expect(payload.observations).toHaveLength(2);
    expect(payload.observations[0]).toMatchObject({
      work_id: '186515142',
      title: 'Joseph Zada',
      raw_title: 'Item preview, Joseph Zada designed and sold by StickWithVibe.',
      artist: 'StickWithVibe',
      artist_url: '',
      product_type: 't-shirt',
      product_variant: 'oversize_tee',
      price: 22.49,
    });

    expect(payload.observations[1]).toMatchObject({
      work_id: '175533924',
      title: 'Festive Goose Direct Card Title',
      raw_title:
        'Item preview, Festive Goose On The Loose designed and sold by will freed18.',
      artist: 'will freed18',
      artist_url: '',
      product_type: 't-shirt',
      product_variant: 'essential_tee',
      price: 17.24,
    });
  });

  it('detects stale SPA pagination mismatch when URL page differs from DOM aria-current page', () => {
    const doc = loadFixtureDoc('trending-shop.html'); // fixture has <span aria-current="page">1</span>
    const mismatchRes = redbubbleAdapter.validatePage(
      doc,
      new URL('https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=2'),
    );
    expect(mismatchRes.valid).toBe(false);
    expect(mismatchRes.blockReason).toBe('stale_dom');
  });

  it('preserves includeMatureContent=true and iaCode=u-tees across pagination for mature Trending URL', () => {
    const doc = loadFixtureDoc('trending-shop.html');
    // Note: trending-shop.html has <a rel="next" href="/shop/t-shirts?sortOrder=trending&page=2"> without includeMatureContent
    const matureUrl = new URL(
      'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true',
    );
    const payload = redbubbleAdapter.collectPage(doc, matureUrl);

    expect(payload.validation.valid).toBe(true);
    expect(payload.context.category).toBe('t-shirts');
    expect(payload.context.sort_type).toBe('trending');
    expect(payload.context.include_mature_content).toBe(true);
    expect(payload.nextPageUrl).toContain('page=2');
    expect(payload.nextPageUrl).toContain('includeMatureContent=true');
    expect(payload.nextPageUrl).toContain('iaCode=u-tees');
  });

  it('preserves /shop pathname when pagination Next anchor uses query-relative href (?page=2)', () => {
    const html = `
      <html>
        <body>
          <header><a aria-label="Next" href="/g/promo">Promo Next</a></header>
          <main>
            <a href="/i/t-shirt/Design-by-Artist/186515142/rh5j" aria-label="Item preview, Design designed and sold by Artist.">
              <img src="https://ih1.redbubble.net/image.186515142/ssrco,classic_tee,mens,101010,front,square,600x600.jpg" />
            </a>
            <span>$21.99</span>
            <nav aria-label="Pagination">
              <span aria-current="page">1</span>
              <a data-testid="pagination-next" href="?iaCode=u-tees&amp;sortOrder=trending&amp;page=2">Next</a>
            </nav>
          </main>
        </body>
      </html>
    `;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const currentUrl = new URL(
      'https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true&page=1',
    );
    const payload = redbubbleAdapter.collectPage(doc, currentUrl);

    expect(payload.nextPageUrl).not.toBeNull();
    const parsedNext = new URL(payload.nextPageUrl!);
    expect(parsedNext.pathname).toBe('/shop');
    expect(parsedNext.searchParams.get('page')).toBe('2');
    expect(parsedNext.searchParams.get('iaCode')).toBe('u-tees');
    expect(parsedNext.searchParams.get('sortOrder')).toBe('trending');
    expect(parsedNext.searchParams.get('includeMatureContent')).toBe('true');
  });

  it('immediately detects Cloudflare challenge and HTTP 429 rate limiting', () => {
    const cfDoc = loadFixtureDoc('cloudflare-challenge.html');
    const cfPayload = redbubbleAdapter.collectPage(
      cfDoc,
      new URL('https://www.redbubble.com/shop?sortOrder=trending'),
    );
    expect(cfPayload.validation.blocked).toBe(true);
    expect(cfPayload.validation.blockReason).toBe('cloudflare_challenge');

    const rateDoc = new DOMParser().parseFromString(
      '<html><head><title>429 Too Many Requests</title></head><body>Too Many Requests.</body></html>',
      'text/html',
    );
    const rateRes = redbubbleAdapter.validatePage(
      rateDoc,
      new URL('https://www.redbubble.com/shop?sortOrder=trending'),
    );
    expect(rateRes.blocked).toBe(true);
    expect(rateRes.blockReason).toBe('rate_limited');
  });
});
