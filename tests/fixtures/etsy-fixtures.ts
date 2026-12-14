/**
 * Realistic Etsy HTML DOM Fixtures for Unit, Regression, Integration & Benchmark Suites.
 * Covers Section 21 Regression Test requirements:
 * 1. Search results (16 ads + 48 organic cards, matching user's 16-ads/page observation)
 * 2. Category pages (`/c/clothing/mens-clothing`)
 * 3. Ads cards across all 4 evidence types (visible label, ARIA badge, data attribute, /aclick logging URL)
 * 4. Organic cards (including tricky titles containing words "Ad" or "Sponsored" -> MUST NOT false-positive!)
 * 5. Missing / hidden / ambiguous labels -> MUST classify as `unknown`, NEVER false-positive as `ad`
 * 6. Duplicate listing cards / responsive nested `[data-listing-id]` wrappers
 * 7. Dynamic / lazy-rendered cards
 * 8. Empty search results page
 * 9. Error / CAPTCHA / HTTP 429 rate-limit pages
 */

export interface MockCardSpec {
  listingId: string;
  title: string;
  shopName?: string;
  shopId?: string;
  price?: string;
  variant:
    | 'ad_visible_seller'
    | 'ad_sponsored_badge'
    | 'ad_aria_only'
    | 'ad_data_attr'
    | 'ad_aclick_url'
    | 'organic'
    | 'organic_tricky_title'
    | 'ambiguous_hidden_badge'
    | 'ambiguous_unverified_aclick'
    | 'broken_missing_id';
}

function renderMockCardHtml(spec: MockCardSpec): string {
  const price = spec.price ?? '24.99';
  const shopName = spec.shopName ?? 'NorthStarPOD';
  const shopAttr = spec.shopId ? ` data-shop-id="${spec.shopId}"` : '';

  switch (spec.variant) {
    case 'ad_visible_seller':
      return `
        <li class="wt-list-unstyled wt-grid__item-xs-6 wt-grid__item-md-3">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}" data-behat-listing-card="true"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/graphic-tee?click_key=abc" data-listing-id="${spec.listingId}">
              <div class="v2-listing-card__info">
                <h3 class="v2-listing-card__title" data-listing-card-title>${spec.title}</h3>
                <div class="v2-listing-card__shop">
                  <span class="wt-text-caption wt-text-gray">Ad by Etsy seller</span>
                  <p class="shop-name" data-shop-name="${shopName}">${shopName}</p>
                </div>
                <p class="wt-text-title-01"><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
              </div>
            </a>
          </div>
        </li>`;

    case 'ad_sponsored_badge':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/custom-hoodie">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <span class="wt-badge wt-badge--statusSubtle" data-ad-badge="true">Sponsored</span>
              <p class="shop-name" data-shop-name="${shopName}">${shopName}</p>
              <p><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'ad_aria_only':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/pod-mug">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <div class="ad-slot-meta" aria-label="Ad by ${shopName}">
                <svg width="12" height="12"></svg>
              </div>
              <p><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'ad_data_attr':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}" data-is-ad="true"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/canvas-tote">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <p><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'ad_aclick_url':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card">
            <a class="listing-link" href="https://www.etsy.com/aclick?plkey=9f81a&is_ad=1&url=${encodeURIComponent(`https://www.etsy.com/listing/${spec.listingId}/retro-sweatshirt`)}">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <p><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'organic':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}" data-is-ad="false"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/organic-item" data-listing-id="${spec.listingId}">
              <h3 class="v2-listing-card__title" data-listing-card-title>${spec.title}</h3>
              <p class="shop-name" data-shop-name="${shopName}">${shopName}</p>
              <p><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'organic_tricky_title':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}">
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/sponsored-by-coffee-shirt">
              <h3 class="v2-listing-card__title" data-listing-card-title><span>Sponsored</span></h3>
              <p class="shop-name" data-shop-name="CoffeeLovers">CoffeeLovers</p>
              <p><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'ambiguous_hidden_badge':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}">
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/hidden-template-card">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <span class="wt-display-none" style="display: none;">Ad by Etsy seller</span>
            </a>
          </div>
        </li>`;

    case 'ambiguous_unverified_aclick':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}">
            <a class="listing-link" href="https://www.etsy.com/aclick?ref=unknown_redirect&listing_id=${spec.listingId}">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
            </a>
          </div>
        </li>`;

    case 'broken_missing_id':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card">
            <a class="listing-link" href="https://www.etsy.com/shop/SomeShopOnly">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <span>Ad by Etsy seller</span>
            </a>
          </div>
        </li>`;
  }
}

export function buildMockEtsyPageHtml(options: {
  title?: string;
  cards: MockCardSpec[];
  currentPage?: number;
  hasNextPage?: boolean;
}): string {
  const currentPage = options.currentPage ?? 1;
  const hasNext = options.hasNextPage ?? true;
  const nextAttr = hasNext
    ? `<a href="https://www.etsy.com/search?q=t-shirt&page=${currentPage + 1}" aria-label="Next page">Next</a>`
    : `<a class="wt-is-disabled" aria-disabled="true" aria-label="Next page">Next</a>`;

  return `<!doctype html>
<html lang="en">
  <head><title>${options.title ?? 'Graphic T-Shirt - Etsy'}</title></head>
  <body>
    <main>
      <ul class="wt-grid wt-grid--block wt-pl-xs-0" data-results-grid-container>
        ${options.cards.map(renderMockCardHtml).join('\n')}
      </ul>
      <nav data-clg-id="WtPagination" aria-label="Pagination of results">
        <a href="https://www.etsy.com/search?q=t-shirt&page=${currentPage}">${currentPage}</a>
        ${nextAttr}
      </nav>
    </main>
  </body>
</html>`;
}

/**
 * Standard 64-card Etsy search result page with 16 ads interleaved across rows (4 rows x 4 ads)
 * and 48 organic listings.
 */
export function buildStandardSearchFixtureHtml(
  pageNumber = 1,
  seedOffset = 1000000000,
  adCount = 16,
  organicCount = 48,
  hasNextPage = true
): string {
  const cards: MockCardSpec[] = [];
  const adVariants: MockCardSpec['variant'][] = [
    'ad_visible_seller',
    'ad_sponsored_badge',
    'ad_aria_only',
    'ad_data_attr',
  ];

  let adsPlaced = 0;
  let organicPlaced = 0;
  const total = adCount + organicCount;

  for (let i = 0; i < total; i++) {
    // Place 4 ads every 16 slots, just like typical Etsy grid blocks
    const slotInBlock = i % 16;
    const shouldPlaceAd =
      adsPlaced < adCount && (slotInBlock < 4 || total - i <= adCount - adsPlaced);

    if (shouldPlaceAd) {
      const id = String(seedOffset + pageNumber * 1000 + adsPlaced + 1);
      cards.push({
        listingId: id,
        title: `POD Vintage Graphic Tee #${adsPlaced + 1}`,
        shopName: `StudioShop${(adsPlaced % 9) + 1}`,
        shopId: String(50000 + (adsPlaced % 9)),
        price: (19.95 + (adsPlaced % 7)).toFixed(2),
        variant: adVariants[adsPlaced % adVariants.length]!,
      });
      adsPlaced++;
    } else if (organicPlaced < organicCount) {
      const id = String(seedOffset + 9000000 + pageNumber * 1000 + organicPlaced + 1);
      cards.push({
        listingId: id,
        title: `Handmade Cotton Shirt Organic #${organicPlaced + 1}`,
        shopName: `OrganicMaker${(organicPlaced % 12) + 1}`,
        price: (22.5 + (organicPlaced % 5)).toFixed(2),
        variant: 'organic',
      });
      organicPlaced++;
    }
  }

  return buildMockEtsyPageHtml({
    title: `Graphic T-Shirt - Page ${pageNumber} - Etsy`,
    cards,
    currentPage: pageNumber,
    hasNextPage,
  });
}

export function buildEmptyResultsFixtureHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head><title>No results - Etsy</title></head>
  <body>
    <div data-empty-results="true">
      <h2>We couldn't find any results for "zzzznonexistentpodquery999"</h2>
    </div>
  </body>
</html>`;
}

export function buildCaptchaBlockFixtureHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head><title>Pardon Our Interruption</title></head>
  <body>
    <div id="captcha-box">
      <h1>Please verify you are a human</h1>
      <iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=mock"></iframe>
    </div>
  </body>
</html>`;
}

export function buildRateLimit429FixtureHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head><title>429 Too Many Requests</title></head>
  <body>
    <h1>HTTP Error 429: Too Many Requests</h1>
    <p>Rate limit exceeded. Please slow down.</p>
  </body>
</html>`;
}
