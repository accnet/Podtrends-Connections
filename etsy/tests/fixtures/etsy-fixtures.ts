/**
 * Realistic Etsy HTML DOM Fixtures for V1.1 Unit, Regression, Integration & Benchmark Suites.
 * Covers all Section 4, 5 & 18 requirements:
 * 1. Search results (`/search`) with `aria-hidden="true"` visible badge + `.wt-screen-reader-only` ("Ad from shop ...")
 *    AND top `.wt-action-group` filter bar above the grid (reproducing the exact V1.0 pilot bugs!)
 * 2. Category & Subcategory pages (`/c/...`) with differing DOM container (`[data-search-results] ol`)
 * 3. Ads cards across all 5 evidence types (visible label, multi-span label, screen-reader ad phrase, ARIA badge, data attribute, /aclick logging URL)
 * 4. Valid page with 0 ads (`SUCCESS_ZERO_ADS`, organic cards only)
 * 5. Organic cards (including tricky titles containing words "Ad" or "Sponsored" -> MUST NOT false-positive!)
 * 6. Hidden CSS (`display: none` / `.wt-display-none`) / ambiguous labels -> MUST classify as `unknown`, NEVER false-positive as `ad`
 * 7. Pagination page 1 -> page 2 -> final page, redirect-to-page-1, and repeated page content
 * 8. Empty search results page
 * 9. CAPTCHA / HTTP 429 / HTTP 403 / Sign-in restriction pages
 */

export interface MockCardSpec {
  listingId: string;
  title: string;
  shopName?: string;
  shopId?: string;
  price?: string;
  imageUrl?: string;
  variant:
    | 'ad_visible_seller'
    | 'ad_search_aria_hidden_with_sr'
    | 'ad_split_spans'
    | 'ad_localized_de'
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
  const imgUrl =
    spec.imageUrl ?? `https://i.etsystatic.com/mock/il_340x270.${spec.listingId || '000'}.jpg`;

  switch (spec.variant) {
    case 'ad_visible_seller':
      return `
        <li class="wt-list-unstyled wt-grid__item-xs-6 wt-grid__item-md-3">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}" data-behat-listing-card="true"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/graphic-tee?click_key=abc" data-listing-id="${spec.listingId}">
              <img class="wt-width-full" src="${imgUrl}" alt="" />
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

    case 'ad_search_aria_hidden_with_sr':
      // Exact Etsy /search DOM structure where visible span has aria-hidden="true" paired with .wt-screen-reader-only
      return `
        <li class="wt-list-unstyled wt-grid__item-xs-6 wt-grid__item-md-3">
          <div class="js-merch-stash-check-listing v2-listing-card" data-listing-id="${spec.listingId}"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/search-promoted-shirt?click_key=sr1">
              <img class="wt-width-full" data-src="${imgUrl}" alt="" />
              <div class="v2-listing-card__info">
                <h2 class="wt-text-caption v2-listing-card__title">${spec.title}</h2>
                <p class="wt-text-caption wt-text-truncate">
                  <span class="wt-screen-reader-only">Ad from shop ${shopName}</span>
                  <span aria-hidden="true">Ad by Etsy seller</span>
                </p>
                <p class="shop-name" data-shop-name="${shopName}">${shopName}</p>
                <p class="wt-text-title-01"><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
              </div>
            </a>
          </div>
        </li>`;

    case 'ad_split_spans':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/split-span-ad">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <p class="wt-text-caption"><span aria-hidden="true">Ad</span> <span aria-hidden="true">by</span> <span aria-hidden="true">${shopName}</span></p>
              <p><span class="currency-symbol">$</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'ad_localized_de':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/de/listing/${spec.listingId}/localized-ad">
              <h3 class="v2-listing-card__title">${spec.title}</h3>
              <span class="wt-text-caption" aria-hidden="true">Anzeige von Etsy-Verkäufer</span>
              <p><span class="currency-symbol">€</span><span class="currency-value">${price}</span></p>
            </a>
          </div>
        </li>`;

    case 'ad_sponsored_badge':
      return `
        <li class="wt-list-unstyled">
          <div class="v2-listing-card" data-listing-id="${spec.listingId}"${shopAttr}>
            <a class="listing-link" href="https://www.etsy.com/listing/${spec.listingId}/custom-hoodie">
              <img src="${imgUrl}" alt="" />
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
              <img src="${imgUrl}" alt="" />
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
  layoutVariant?: 'search' | 'category';
  baseUrl?: string;
}): string {
  const currentPage = options.currentPage ?? 1;
  const hasNext = options.hasNextPage ?? true;
  const layout = options.layoutVariant ?? 'search';
  const baseUrl =
    options.baseUrl ??
    (layout === 'category'
      ? 'https://www.etsy.com/c/clothing/mens-clothing?explicit=1'
      : 'https://www.etsy.com/search?q=t-shirt');
  const sep = baseUrl.includes('?') ? '&' : '?';

  const prevAttr =
    currentPage > 1
      ? `<a href="${baseUrl}${sep}page=${currentPage - 1}" aria-label="Previous page">Previous</a>`
      : `<a class="wt-is-disabled" aria-disabled="true" aria-label="Previous page">Previous</a>`;
  const nextAttr = hasNext
    ? `<a href="${baseUrl}${sep}page=${currentPage + 1}" aria-label="Next page">Next</a>`
    : `<a class="wt-is-disabled" aria-disabled="true" aria-label="Next page">Next</a>`;

  // Includes top `.wt-action-group` filter bar ABOVE the results grid to ensure pagination never mistakes filter controls for pagination!
  const topFilterToolbar = `
    <div class="wt-action-group wt-list-inline search-filter-toolbar" role="group" aria-label="Filters">
      <button type="button" class="wt-action-group__item">All Filters</button>
      <button type="button" class="wt-action-group__item">Star Seller</button>
    </div>`;

  const gridHtml =
    layout === 'category'
      ? `<div data-search-results>
          <ol class="wt-grid wt-grid--block wt-pl-xs-0" data-results-grid-container>
            ${options.cards.map(renderMockCardHtml).join('\n')}
          </ol>
        </div>`
      : `<div data-search-results-container>
          <ul class="wt-grid wt-grid--block wt-pl-xs-0" data-results-grid-container>
            ${options.cards.map(renderMockCardHtml).join('\n')}
          </ul>
        </div>`;

  return `<!doctype html>
<html lang="en">
  <head>
    <title>${options.title ?? 'Graphic T-Shirt - Etsy'}</title>
    <link rel="canonical" href="${baseUrl}${sep}page=${currentPage}" />
  </head>
  <body>
    <main>
      ${topFilterToolbar}
      ${gridHtml}
      <nav data-clg-id="WtPagination" aria-label="Pagination of results">
        ${prevAttr}
        <a href="${baseUrl}${sep}page=${currentPage}" aria-current="page" class="wt-is-selected">${currentPage}</a>
        ${hasNext ? `<a href="${baseUrl}${sep}page=${currentPage + 1}">${currentPage + 1}</a>` : ''}
        ${nextAttr}
      </nav>
    </main>
  </body>
</html>`;
}

/**
 * Standard 64-card Etsy search result page with 16 ads interleaved across rows (4 rows x 4 ads)
 * and 48 organic listings — using realistic `/search` `aria-hidden="true"` + `.wt-screen-reader-only` DOM!
 */
export function buildStandardSearchFixtureHtml(
  pageNumber = 1,
  seedOffset = 1000000000,
  adCount = 16,
  organicCount = 48,
  hasNextPage = true,
  layoutVariant: 'search' | 'category' = 'search'
): string {
  const cards: MockCardSpec[] = [];
  const adVariants: MockCardSpec['variant'][] =
    layoutVariant === 'search'
      ? [
          'ad_search_aria_hidden_with_sr',
          'ad_split_spans',
          'ad_sponsored_badge',
          'ad_aria_only',
        ]
      : [
          'ad_visible_seller',
          'ad_sponsored_badge',
          'ad_aria_only',
          'ad_data_attr',
        ];

  let adsPlaced = 0;
  let organicPlaced = 0;
  const total = adCount + organicCount;

  for (let i = 0; i < total; i++) {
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
    layoutVariant,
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

export function buildForbidden403FixtureHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head><title>403 Forbidden</title></head>
  <body>
    <h1>Access Denied</h1>
    <p>You don't have permission to access this resource on this server.</p>
  </body>
</html>`;
}
