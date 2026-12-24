/**
 * Amazon US Best Sale Listing Page Parser (V1 — Data Contract First).
 *
 * Strictly extracts ONLY fields required by `apps/shared/contracts.py` (`PageMessage`
 * & `ProductPayload`) and `apps/crawler/app/parser.py`:
 *  - Listing fields: `position`, `asin`, `title`, `image_url`, `product_url`,
 *    `is_sponsored`, `rating`, `review_count`, `bought_past_month` (integer).
 *  - Page metadata: `page_number`, `source_url`, `zipcode` (auto-detected from DOM if visible),
 *    `crawl_profile_key`, `status`, `error`.
 *
 * Explicitly omits unused fields (`brand`, `price`, `currency`, `searchKeyword`, `category`).
 */

import { FIELD_STATUS, PAGE_STATUS, inferCrawlProfile } from '../constants.js';
import { normalizeAsin } from '../models.js';
import { detectAccessRestriction } from './access-detector.js';

const GENERIC_APPAREL_TITLES = new Set([
  't-shirt',
  'tank top',
  'pullover hoodie',
  'hoodie',
  'sweatshirt',
  'zip hoodie',
  'v-neck t-shirt',
]);

const SPONSORED_CSS_SELECTORS = [
  '.puis-sponsored-label-text',
  '.s-sponsored-label-text',
  '.s-sponsored-label-info-icon',
  '.s-sponsored-label',
  '[data-component-type="sp-sponsored-result"]',
  '.ad-feedback',
  '[data-ad-feedback]',
  '.AdHolder',
  '.s-widget-spacing-small[data-component-type="sp-sponsored-result"]',
  '[aria-label="Sponsored"]',
].join(', ');

const SPONSORED_URL_PATTERNS = [
  '/gp/slredirect/',
  'picassoRedirect',
  '/gp/redirect/',
  '/sspa/click',
  '/sspa/',
  'sp_csd=',
];

function cleanText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/[\u200E\u200F\u202A-\u202E\u00A0]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function looksGenericTitle(title) {
  return GENERIC_APPAREL_TITLES.has(cleanText(title).toLowerCase());
}

export function parseCompactInt(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = cleanText(raw).replace(/[(),]/g, '');
  const match = cleaned.match(/(\d+(?:\.\d+)?)\s*([KkMm])?\+?/);
  if (!match) return null;
  let num = Number.parseFloat(match[1]);
  if (Number.isNaN(num)) return null;
  const unit = (match[2] || '').toLowerCase();
  if (unit === 'k') num *= 1000;
  else if (unit === 'm') num *= 1000000;
  return Math.trunc(num);
}

export function parseRatingScore(raw) {
  if (!raw) return null;
  const text = cleanText(raw);
  const match =
    text.match(/(\d(?:\.\d+)?)\s*(?:out of\s*5|de\s*5|\/5|stars?)/i) ||
    text.match(/^(\d(?:\.\d)?)$/);
  if (!match) return null;
  const val = Number.parseFloat(match[1]);
  if (Number.isNaN(val) || val < 0 || val > 5) return null;
  return Math.round(val * 10) / 10;
}

/**
 * Extracts integer `bought_past_month` matching `apps/crawler/app/parser.py :: _extract_bought_past_month`.
 * Example: `"200+ bought in past month"` -> `200`, `"1K+ bought in past month"` -> `1000`.
 */
export function extractBoughtPastMonthInt(card) {
  const spans = card.querySelectorAll(
    'span.a-size-small.a-color-secondary, span.a-color-secondary, span.a-size-base'
  );
  const rx = /([\d,]+(?:\.\d+)?)\s*([KkMm])?\+?\s*bought in past month/i;

  for (const span of spans) {
    const txt = cleanText(span.textContent);
    if (!txt || txt.length > 90) continue;
    const m = txt.match(rx);
    if (m) {
      return parseCompactInt(`${m[1]}${m[2] || ''}`);
    }
  }

  const fallbackMatch = cleanText(card.textContent).match(rx);
  if (fallbackMatch) {
    return parseCompactInt(`${fallbackMatch[1]}${fallbackMatch[2] || ''}`);
  }
  return null;
}

export function detectDeliveryZipcode(doc) {
  const zipNodes = doc.querySelectorAll(
    '#glow-ingress-line2, #contextualIngressPtLabel_deliveryShortLine, #glow-ingress-block'
  );
  for (const node of zipNodes) {
    const txt = cleanText(node.textContent);
    const match = txt.match(/\b(\d{5})(?:-\d{4})?\b/);
    if (match) {
      return match[1];
    }
  }
  return null;
}

function detectPageContext(doc, pageUrl, explicitProfileKey = '') {
  let urlObj;
  try {
    urlObj = new URL(pageUrl || 'https://www.amazon.com/s');
  } catch (_) {
    urlObj = new URL('https://www.amazon.com/s');
  }

  // Page number
  let pageNumber = null;
  const selectedPageEl = doc.querySelector(
    '.s-pagination-item.s-pagination-selected, ul.a-pagination li.a-selected'
  );
  if (selectedPageEl) {
    const parsed = Number.parseInt(cleanText(selectedPageEl.textContent), 10);
    if (!Number.isNaN(parsed) && parsed >= 1) pageNumber = parsed;
  }
  if (!pageNumber) {
    const urlPage = Number.parseInt(
      urlObj.searchParams.get('page') || urlObj.searchParams.get('pg') || '',
      10
    );
    if (!Number.isNaN(urlPage) && urlPage >= 1) pageNumber = urlPage;
  }
  if (!pageNumber) pageNumber = 1;

  // Next page link
  let nextPageUrl = null;
  const nextEl = doc.querySelector(
    'a.s-pagination-next:not(.s-pagination-disabled), ul.a-pagination li.a-last:not(.a-disabled) a'
  );
  if (nextEl && nextEl.getAttribute('aria-disabled') !== 'true') {
    const href = nextEl.getAttribute('href');
    if (href && !href.startsWith('javascript:')) {
      try {
        nextPageUrl = new URL(href, urlObj.origin).toString();
      } catch (_) {
        nextPageUrl = null;
      }
    }
  }

  let crawlProfileKey = 'unknown';
  try {
    crawlProfileKey = inferCrawlProfile(pageUrl, explicitProfileKey);
  } catch (_) {
    crawlProfileKey = inferCrawlProfile(pageUrl, '');
  }

  return {
    origin: urlObj.origin,
    sourceUrl: pageUrl,
    pageNumber,
    detectedZipcode: detectDeliveryZipcode(doc),
    crawlProfileKey,
    hasNextPage: Boolean(nextPageUrl),
    nextPageUrl,
  };
}

function isSponsoredUrl(url) {
  if (!url) return false;
  return SPONSORED_URL_PATTERNS.some((pattern) => url.includes(pattern));
}

function detectSponsoredCard(card, rawHref) {
  if (
    card.getAttribute('data-component-type') === 'sp-sponsored-result' ||
    card.classList.contains('AdHolder')
  ) {
    return true;
  }
  if (card.querySelector(SPONSORED_CSS_SELECTORS)) {
    return true;
  }
  if (isSponsoredUrl(rawHref)) {
    return true;
  }
  const links = card.querySelectorAll('a[href]');
  for (const a of links) {
    if (isSponsoredUrl(a.getAttribute('href') || '')) {
      return true;
    }
  }
  const smallLabels = card.querySelectorAll('span.a-color-secondary, span.puis-label-popover-default');
  for (const lbl of smallLabels) {
    if (cleanText(lbl.textContent).toLowerCase() === 'sponsored') {
      return true;
    }
  }
  return false;
}

function extractCardAsin(card) {
  const direct = normalizeAsin(card.getAttribute('data-asin'));
  if (direct) return direct;

  const innerAsinNode = card.querySelector('[data-asin]');
  if (innerAsinNode) {
    const inner = normalizeAsin(innerAsinNode.getAttribute('data-asin'));
    if (inner) return inner;
  }

  const dpLink = card.querySelector('a[href*="/dp/"], a[href*="/gp/product/"]');
  if (dpLink) {
    const href = dpLink.getAttribute('href') || '';
    const match = href.match(/\/(?:dp|gp\/product)\/([A-Za-z0-9]{10})(?:[/?#]|$)/);
    if (match) return normalizeAsin(match[1]);
  }
  return null;
}

function extractCardImageAndAlt(card) {
  const img =
    card.querySelector('img.s-image[src]') ||
    card.querySelector('.s-product-image-container img[src]') ||
    card.querySelector('.zg-grid-general-faceout img[src]') ||
    card.querySelector('img[src*="media-amazon.com"], img[src*="/images/"]') ||
    card.querySelector('img');

  if (!img) return { imageUrl: '', imageAlt: '' };

  let src = cleanText(img.getAttribute('src'));
  if (!src || src.startsWith('data:')) {
    src = cleanText(img.getAttribute('data-src')) || '';
  }
  const alt = cleanText(img.getAttribute('alt'));
  return { imageUrl: src, imageAlt: alt };
}

/**
 * Extracts title avoiding Amazon 2026 dual-`<h2>` unlinked brand header, and applies
 * `apps/crawler/app/parser.py`'s exact `image_alt` enrichment for generic/truncated titles.
 */
function extractCardTitle(card, imageAlt = '') {
  let title = '';

  const linkedSelectors = [
    '[data-cy="title-recipe"] a h2[aria-label]',
    '[data-cy="title-recipe"] a h2 span',
    '[data-cy="title-recipe"] a h2',
    '[data-cy="title-recipe"] h2 a span',
    'a.a-link-normal h2[aria-label]',
    'a.a-link-normal h2 span',
    'a.a-link-normal h2',
    'a[href*="/dp/"] h2 span',
    'a[href*="/sspa/click"] h2 span',
    'h2 a span',
    'h2 a',
    '.p13n-sc-truncate-desktop-type2',
    '._cDEzb_p13n-sc-css-line-clamp-3_g3dy1',
    '._cDEzb_p13n-sc-css-line-clamp-1_1Fn1y',
    '.octopus-pc-asin-title',
    '.zg-grid-general-faceout div[class*="line-clamp"]',
    'h2:not(.a-size-mini)[aria-label]',
    'h2:not(.a-size-mini) span.a-text-normal',
  ];

  for (const sel of linkedSelectors) {
    const el = card.querySelector(sel);
    if (el) {
      const txt = cleanText(el.getAttribute('aria-label') || el.textContent || el.getAttribute('title'));
      if (txt && txt.toLowerCase() !== 'sponsored') {
        title = txt;
        break;
      }
    }
  }

  if (!title) {
    const allH2 = Array.from(card.querySelectorAll('h2'));
    for (let i = allH2.length - 1; i >= 0; i -= 1) {
      const txt = cleanText(allH2[i].getAttribute('aria-label') || allH2[i].textContent);
      if (txt && txt.toLowerCase() !== 'sponsored') {
        title = txt;
        break;
      }
    }
  }

  // Exact `apps/crawler/app/parser.py` lines 163-168 `image_alt` enrichment
  if (
    imageAlt &&
    (!title ||
      looksGenericTitle(title) ||
      (title &&
        imageAlt.toLowerCase().includes(title.toLowerCase()) &&
        imageAlt.length >= title.length + 12))
  ) {
    title = imageAlt;
  }

  return title || null;
}

function extractCardUrl(card, asin, origin) {
  const linkEl =
    card.querySelector('[data-cy="title-recipe"] a[href]') ||
    card.querySelector('h2 a[href]') ||
    card.querySelector('a.a-link-normal[href*="/dp/"]') ||
    card.querySelector('a[href*="/sspa/click"]') ||
    card.querySelector('a.a-link-normal[href]') ||
    card.querySelector('a[href]');

  if (!linkEl) {
    return { productUrl: null, rawHref: '' };
  }

  const rawHref = (linkEl.getAttribute('href') || '').trim();
  if (!rawHref || rawHref.startsWith('javascript:')) {
    return { productUrl: null, rawHref: '' };
  }

  let linkOrigin = origin;
  try {
    linkOrigin = new URL(rawHref, origin).origin;
  } catch (_) {
    linkOrigin = origin;
  }

  return {
    productUrl: `${linkOrigin}/dp/${asin}`,
    rawHref,
  };
}

function extractCardRatingAndReviews(card) {
  let reviewCount = null;
  const reviewSelectors = [
    'span[aria-label*="ratings"]',
    'span[aria-label*="reviews"]',
    'a[href*="#customerReviews"] span.a-size-base',
    'a[href*="#customerReviews"] span.s-underline-text',
    'a[href*="#customerReviews"] span',
    'span.a-size-base.s-underline-text',
    '.a-icon-row span.a-size-small',
  ];

  for (const sel of reviewSelectors) {
    const el = card.querySelector(sel);
    if (el) {
      const candidate = el.getAttribute('aria-label') || el.textContent;
      const num = parseCompactInt(candidate);
      if (num !== null && num >= 0) {
        reviewCount = num;
        break;
      }
    }
  }

  let rating = null;
  const ratingEl = card.querySelector(
    'i.a-icon-star-small span.a-icon-alt, i.a-icon-star span.a-icon-alt, [aria-label*="out of 5 stars"], a[title*="out of 5 stars"]'
  );
  if (ratingEl) {
    rating = parseRatingScore(
      ratingEl.textContent || ratingEl.getAttribute('aria-label') || ratingEl.getAttribute('title')
    );
  }

  // Migration 061 rule: on Amazon a product cannot have a valid star rating without reviews!
  if (reviewCount === null || reviewCount <= 0) {
    rating = null;
  }

  return { rating, reviewCount };
}

function findTopLevelListingCards(doc) {
  const rawNodes = Array.from(
    doc.querySelectorAll(
      '[data-component-type="s-search-result"], .s-result-item[data-asin], #gridItemRoot, .zg-grid-general-faceout[data-asin], li.octopus-pc-item'
    )
  );

  const nodeSet = new Set(rawNodes);
  let preFilteredCount = 0;
  const cards = rawNodes.filter((node) => {
    let parent = node.parentElement;
    while (parent) {
      if (nodeSet.has(parent)) return false;
      parent = parent.parentElement;
    }
    if (
      node.classList.contains('s-widget') &&
      node.getAttribute('data-component-type') !== 's-search-result'
    ) {
      preFilteredCount += 1;
      return false;
    }
    return true;
  });

  return { cards, preFilteredCount };
}

/**
 * Parses an Amazon Search / Best Sale / Category Document into normalized `ProductPayload` items
 * and page context ready to construct `apps.shared.contracts.PageMessage`.
 */
export function parseListingDocument(doc, options = {}) {
  const pageUrl =
    options.pageUrl || (doc.location ? doc.location.href : 'https://www.amazon.com/s');
  const crawlTime = options.crawlTime || options.collectedAt || new Date().toISOString();

  const ctx = detectPageContext(doc, pageUrl, options.crawlProfileKey || '');
  if (options.overridePageNumber) {
    ctx.pageNumber = options.overridePageNumber;
  }

  const accessCheck = detectAccessRestriction({
    httpStatus: options.httpStatus ?? 200,
    url: pageUrl,
    doc,
  });

  if (accessCheck.restricted) {
    return {
      ok: false,
      restricted: true,
      pageStatus: PAGE_STATUS.BLOCKED,
      accessSignal: accessCheck.signal,
      errorReason: accessCheck.reason,
      crawlTime,
      pageContext: ctx,
      items: [],
      uniqueAsinsOnPage: [],
      duplicateCountOnPage: 0,
      invalidFilteredCount: 0,
      pageSignature: '',
    };
  }

  const { cards: candidateCards, preFilteredCount } = findTopLevelListingCards(doc);
  const items = [];
  const seenOnPage = new Set();
  let duplicateCountOnPage = 0;
  let invalidFilteredCount = preFilteredCount;
  let position = 0;

  for (const card of candidateCards) {
    // `position` counts every result card of the page from 1, sponsored and unusable ones included, like
    // `enumerate(cards, start=1)` in merch-research `apps/crawler/app/parser.py`.
    position += 1;
    const asin = extractCardAsin(card);
    if (!asin) {
      invalidFilteredCount += 1;
      continue;
    }

    const { imageUrl, imageAlt } = extractCardImageAndAlt(card);
    const title = extractCardTitle(card, imageAlt);
    const { productUrl, rawHref } = extractCardUrl(card, asin, ctx.origin);

    if (!title || !productUrl) {
      invalidFilteredCount += 1;
      continue;
    }

    if (seenOnPage.has(asin)) {
      duplicateCountOnPage += 1;
    } else {
      seenOnPage.add(asin);
    }

    const isSponsored = detectSponsoredCard(card, rawHref);
    const { rating, reviewCount } = extractCardRatingAndReviews(card);
    const boughtPastMonth = extractBoughtPastMonthInt(card);

    // Exact `ProductPayload` contract shape (`apps/shared/contracts.py`)
    items.push({
      position,
      asin,
      title,
      image_url: imageUrl,
      product_url: productUrl,
      is_sponsored: isSponsored,
      rating,
      review_count: reviewCount,
      bought_past_month: boughtPastMonth,
    });
  }

  const pageStatus = items.length > 0 ? PAGE_STATUS.SUCCESS : PAGE_STATUS.EMPTY;
  const errorReason = items.length > 0 ? '' : 'No product rows parsed';
  const pageSignature = items.map((it) => it.asin).join(',');

  return {
    ok: true,
    restricted: false,
    pageStatus,
    accessSignal: null,
    errorReason,
    crawlTime,
    pageContext: ctx,
    items,
    // Backward-friendly alias for internal callers
    listings: items,
    uniqueAsinsOnPage: Array.from(seenOnPage),
    duplicateCountOnPage,
    invalidFilteredCount,
    pageSignature,
    diagnosticStatuses: {
      itemsStatus: items.length > 0 ? FIELD_STATUS.PRESENT : FIELD_STATUS.NOT_PRESENT,
    },
  };
}
