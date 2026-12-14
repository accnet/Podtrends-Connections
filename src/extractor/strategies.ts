import { extractListingIdFromUrl, normalizeListingUrl } from '../categories/url-builder';
import type { AdDetectionEvidence } from '../types/schemas';

export type CardClassification = 'ad' | 'organic' | 'unknown';

export interface ExtractedCardResult {
  listing_id: string | null;
  listing_url: string | null;
  position: number;
  classification: CardClassification;
  evidence: AdDetectionEvidence | null;
  ambiguity_reason: string | null;
  title: string | null;
  shop_id: string | null;
  shop_name: string | null;
  price_text: string | null;
  image_url: string | null;
}

const TITLE_SELECTORS = [
  '[data-listing-card-title]',
  '.v2-listing-card__title',
  'h2',
  'h3',
].join(', ');

/**
 * Explicit visible & localized Etsy ad badge patterns (evaluated ONLY outside product title elements).
 */
const EXPLICIT_VISIBLE_AD_PATTERNS: RegExp[] = [
  /^ad$/i,
  /^ad\s+by\s+etsy\s+seller$/i,
  /^ad\s+by\s+\S.*$/i,
  /^ad\s*[·•|-]\s*\S.*$/i,
  /^sponsored$/i,
  /^sponsored\s+by\s+\S.*$/i,
  /^advertisement$/i,
  /^advertisement\s+by\s+\S.*$/i,
  // Localized Etsy UI ad badges
  /^anzeige(\s+von\s+\S.*)?$/i,
  /^annonce(\s+par\s+\S.*)?$/i,
  /^anuncio(\s+de\s+\S.*)?$/i,
  /^annuncio(\s+di\s+\S.*)?$/i,
  /^advertentie(\s+van\s+\S.*)?$/i,
  /^quảng\s+cáo(\s+bởi\s+\S.*)?$/i,
  /^광고$/,
  /^広告$/,
];

/**
 * Explicit Etsy screen-reader ad accessibility patterns used on `/search` results cards
 * e.g. `<span class="wt-screen-reader-only">Ad from shop NorthStarPOD</span>`
 */
const EXPLICIT_SCREEN_READER_AD_PATTERNS: RegExp[] = [
  /^ad\s+from\s+shop\s+\S.*$/i,
  /^ad\s+by\s+etsy\s+seller$/i,
  /^ad\s+by\s+shop\s+\S.*$/i,
  /^ad\s+by\s+\S.*$/i,
  /^advertisement\s+(by|from\s+shop)\s+\S.*$/i,
  /^sponsored\s+(listing|result|by\s+\S.*)$/i,
];

const SCREEN_READER_CLASS_RE = /\b(wt-screen-reader-only|sr-only|visually-hidden)\b/i;
const CSS_HIDDEN_CLASS_RE = /\b(wt-display-none|display-none|d-none|hidden|is-hidden)\b/i;

/**
 * Checks whether `el` or any ancestor up to `cardRoot` is genuinely hidden from visual rendering
 * via `[hidden]`, `display: none`, `visibility: hidden`, or hidden utility classes.
 *
 * CRITICAL V1.1 FIX: Does NOT reject `aria-hidden="true"`, because Etsy `/search` wraps its
 * primary visible `"Ad by Etsy seller"` / `"Ad by <Shop>"` badge inside `<span aria-hidden="true">`
 * to avoid duplicate screen-reader narration alongside `.wt-screen-reader-only`!
 */
function isElementHiddenFromLayout(el: Element, cardRoot: Element): boolean {
  let current: Element | null = el;
  while (current) {
    if (current.hasAttribute('hidden')) return true;
    const htmlEl = current as HTMLElement;
    const inlineDisplay = htmlEl.style?.display?.toLowerCase();
    const inlineVisibility = htmlEl.style?.visibility?.toLowerCase();
    if (inlineDisplay === 'none' || inlineVisibility === 'hidden') {
      return true;
    }
    const className = typeof current.className === 'string' ? current.className : '';
    if (CSS_HIDDEN_CLASS_RE.test(className)) {
      return true;
    }
    if (current === cardRoot) break;
    current = current.parentElement;
  }
  return false;
}

function isScreenReaderOnlyElement(el: Element, cardRoot: Element): boolean {
  let current: Element | null = el;
  while (current && current !== cardRoot) {
    const className = typeof current.className === 'string' ? current.className : '';
    if (SCREEN_READER_CLASS_RE.test(className)) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isInsideProductTitle(el: Element, cardRoot: Element): boolean {
  let current: Element | null = el;
  while (current && current !== cardRoot) {
    if (current.matches?.(TITLE_SELECTORS)) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

/**
 * Extracts clean visible text of an element by stripping nested `.wt-screen-reader-only`
 * and `display:none` descendants so `<p><span class="wt-screen-reader-only">From shop X</span><span aria-hidden="true">Ad by X</span></p>`
 * yields `"Ad by X"` cleanly.
 */
function getVisibleOnlyText(el: Element, cardRoot: Element): string {
  if (isElementHiddenFromLayout(el, cardRoot) || isScreenReaderOnlyElement(el, cardRoot)) {
    return '';
  }
  if (el.children.length === 0) {
    return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
  const parts: string[] = [];
  el.childNodes.forEach((node) => {
    if (node.nodeType === 3) {
      // Node.TEXT_NODE === 3
      const t = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    } else if (node.nodeType === 1) {
      // Node.ELEMENT_NODE === 1
      const childText = getVisibleOnlyText(node as Element, cardRoot);
      if (childText) parts.push(childText);
    }
  });
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Locates top-level listing card elements across Etsy Search, Category, Subcategory, and Market pages.
 * Ensures each card slot is picked once in visual DOM order.
 */
export function findListingCardElements(doc: Document): Element[] {
  const topLevel: Element[] = [];

  const isCovered = (el: Element): boolean =>
    topLevel.some((picked) => picked === el || picked.contains(el) || el.contains(picked));

  // Pass 1: Explicit Etsy card wrappers across Search & Category templates
  const explicitCards = Array.from(
    doc.querySelectorAll(
      '.v2-listing-card, [data-behat-listing-card], .js-merch-stash-check-listing, [data-listing-card-v2]'
    )
  );
  for (const card of explicitCards) {
    const hasLinkOrId =
      card.hasAttribute('data-listing-id') ||
      Boolean(
        card.querySelector(
          '[data-listing-id], a.listing-link[href], a[href*="/listing/"], a[href*="/aclick"]'
        )
      );
    if (hasLinkOrId && !isCovered(card)) {
      topLevel.push(card);
    }
  }

  // Pass 2: Standalone `[data-listing-id]` containers (common on A/B tested `/search` React/SSR grids)
  const idNodes = Array.from(doc.querySelectorAll('[data-listing-id]'));
  for (const node of idNodes) {
    if (node.tagName.toLowerCase() === 'a' && node.parentElement?.closest('[data-listing-id]')) {
      continue;
    }
    if (!isCovered(node)) {
      // If node is a bare `<a>`, prefer its tight single-card `<li>` or `<div>` wrapper so sibling ad badges outside `<a>` are included!
      const wrapper = node.closest('li.wt-list-unstyled, div.wt-grid__item-xs-6');
      if (wrapper) {
        const distinctIds = new Set(
          Array.from(wrapper.querySelectorAll('[data-listing-id]'))
            .map((n) => n.getAttribute('data-listing-id'))
            .filter(Boolean)
        );
        if (distinctIds.size <= 1 && !isCovered(wrapper)) {
          topLevel.push(wrapper);
          continue;
        }
      }
      topLevel.push(node);
    }
  }

  // Pass 3: Fallback single-listing grid items (`li.wt-list-unstyled` / `[data-logger-id]`)
  const listItems = Array.from(
    doc.querySelectorAll('li.wt-list-unstyled, [data-search-results] [data-logger-id]')
  );
  for (const li of listItems) {
    const links = Array.from(
      li.querySelectorAll<HTMLAnchorElement>('a[href*="/listing/"], a[href*="/aclick"]')
    );
    if (links.length === 0) continue;
    const uniqueIds = new Set(
      links.map((a) => extractListingIdFromUrl(a.getAttribute('href') ?? '')).filter(Boolean)
    );
    if (uniqueIds.size === 1 && !isCovered(li)) {
      topLevel.push(li);
    }
  }

  topLevel.sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    return pos & 4 ? -1 : 1; // 4 === Node.DOCUMENT_POSITION_FOLLOWING
  });

  return topLevel;
}

function extractCardListingIdAndUrl(card: Element): {
  listingId: string | null;
  listingUrl: string | null;
  primaryHref: string | null;
} {
  const directAttr =
    card.getAttribute('data-listing-id') ??
    card.querySelector('[data-listing-id]')?.getAttribute('data-listing-id') ??
    card.getAttribute('data-palette-listing-id') ??
    card.querySelector('[data-palette-listing-id]')?.getAttribute('data-palette-listing-id') ??
    null;

  const anchor =
    card.querySelector<HTMLAnchorElement>('a.listing-link[href]') ??
    card.querySelector<HTMLAnchorElement>('a[data-listing-id][href]') ??
    card.querySelector<HTMLAnchorElement>('a[href*="/listing/"]') ??
    card.querySelector<HTMLAnchorElement>('a[href*="/aclick"]');

  const primaryHref = anchor?.getAttribute('href') ?? null;
  const urlId = primaryHref ? extractListingIdFromUrl(primaryHref) : null;

  const listingId =
    directAttr && /^\d{6,15}$/.test(directAttr.trim()) ? directAttr.trim() : urlId;

  const listingUrl = listingId ? normalizeListingUrl(listingId, primaryHref) : null;

  return { listingId, listingUrl, primaryHref };
}

function extractOptionalMetadata(card: Element): {
  title: string | null;
  shop_id: string | null;
  shop_name: string | null;
  price_text: string | null;
  image_url: string | null;
} {
  const titleEl =
    card.querySelector(TITLE_SELECTORS) ??
    card.querySelector('a.listing-link[title]');
  const title =
    titleEl?.textContent?.replace(/\s+/g, ' ').trim() ||
    titleEl?.getAttribute('title')?.trim() ||
    null;

  const shopId =
    card.getAttribute('data-shop-id') ??
    card.querySelector('[data-shop-id]')?.getAttribute('data-shop-id') ??
    null;

  let shopName: string | null = null;
  const shopEl = card.querySelector(
    '[data-shop-name], .v2-listing-card__shop p, .shop-name'
  );
  if (shopEl) {
    const rawShop =
      shopEl.getAttribute('data-shop-name') ??
      getVisibleOnlyText(shopEl, card)
        .replace(/^(ad|sponsored|advertisement)\s+(by|from\s+shop)\s+/i, '')
        .trim() ??
      null;
    if (rawShop && !/^etsy\s+seller$/i.test(rawShop) && rawShop.length <= 60) {
      shopName = rawShop;
    }
  }

  const priceValue = card.querySelector('.currency-value')?.textContent?.trim();
  const currencySymbol = card.querySelector('.currency-symbol')?.textContent?.trim() ?? '$';
  const priceText = priceValue ? `${currencySymbol}${priceValue}` : null;

  // Passive image thumbnail URL if already present in DOM (never fetched externally)
  const imgEl = card.querySelector<HTMLImageElement>('img[src], img[data-src]');
  const rawImg = imgEl?.getAttribute('src') || imgEl?.getAttribute('data-src') || null;
  const imageUrl = rawImg && /^https?:\/\//i.test(rawImg) ? rawImg : null;

  return {
    title,
    shop_id: shopId,
    shop_name: shopName,
    price_text: priceText,
    image_url: imageUrl,
  };
}

/**
 * Evaluates a single listing card using ordered evidence strategies.
 * Never infers ad status from card position. Returns `unknown` if markers are hidden/unverified.
 */
export function evaluateListingCard(card: Element, position: number): ExtractedCardResult {
  const { listingId, listingUrl, primaryHref } = extractCardListingIdAndUrl(card);
  const meta = extractOptionalMetadata(card);

  if (!listingId || !listingUrl) {
    return {
      listing_id: null,
      listing_url: null,
      position,
      classification: 'unknown',
      evidence: null,
      ambiguity_reason: 'missing_valid_listing_id',
      ...meta,
    };
  }

  let sawHiddenAdBadge = false;

  // Strategy 1: Visible Ad Label (works with `<span aria-hidden="true">Ad by Etsy seller</span>` AND multi-span captions!)
  const badgeCandidates = Array.from(
    card.querySelectorAll(
      'span, p, small, div.ad-indicator, [data-ad-badge], .wt-badge, .v2-listing-card__shop'
    )
  );

  for (const el of badgeCandidates) {
    if (isInsideProductTitle(el, card)) continue;
    if (isScreenReaderOnlyElement(el, card)) continue;

    // Check raw text first in case element is hidden by display:none / .wt-display-none
    const rawText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!rawText || rawText.length > 140) continue;

    if (isElementHiddenFromLayout(el, card)) {
      if (EXPLICIT_VISIBLE_AD_PATTERNS.some((re) => re.test(rawText))) {
        sawHiddenAdBadge = true;
      }
      continue;
    }

    const visibleText = getVisibleOnlyText(el, card);
    if (!visibleText || visibleText.length > 90) continue;

    if (EXPLICIT_VISIBLE_AD_PATTERNS.some((re) => re.test(visibleText))) {
      return {
        listing_id: listingId,
        listing_url: listingUrl,
        position,
        classification: 'ad',
        evidence: 'visible_ad_label',
        ambiguity_reason: null,
        ...meta,
      };
    }
  }

  // Strategy 2: Screen-Reader Accessibility Ad Label on active card (`wt-screen-reader-only` on Etsy `/search`)
  const srNodes = Array.from(
    card.querySelectorAll('.wt-screen-reader-only, .sr-only, .visually-hidden')
  );
  for (const sr of srNodes) {
    if (isInsideProductTitle(sr, card)) continue;
    const srText = (sr.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!srText || srText.length > 100) continue;

    if (EXPLICIT_SCREEN_READER_AD_PATTERNS.some((re) => re.test(srText))) {
      if (!isElementHiddenFromLayout(sr, card)) {
        return {
          listing_id: listingId,
          listing_url: listingUrl,
          position,
          classification: 'ad',
          evidence: 'screen_reader_ad_label',
          ambiguity_reason: null,
          ...meta,
        };
      } else {
        sawHiddenAdBadge = true;
      }
    }
  }

  // Strategy 3: ARIA Ad Badge on non-title indicator element
  const ariaElements = Array.from(card.querySelectorAll('[aria-label]'));
  for (const el of ariaElements) {
    if (isInsideProductTitle(el, card)) continue;
    const ariaText = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
    if (
      EXPLICIT_VISIBLE_AD_PATTERNS.some((re) => re.test(ariaText)) ||
      EXPLICIT_SCREEN_READER_AD_PATTERNS.some((re) => re.test(ariaText))
    ) {
      if (!isElementHiddenFromLayout(el, card)) {
        return {
          listing_id: listingId,
          listing_url: listingUrl,
          position,
          classification: 'ad',
          evidence: 'aria_ad_badge',
          ambiguity_reason: null,
          ...meta,
        };
      } else {
        sawHiddenAdBadge = true;
      }
    }
  }

  // Strategy 4: Explicit DOM data attribute for ads
  const dataIsAd =
    card.getAttribute('data-is-ad') ??
    card.getAttribute('data-ad-listing') ??
    card.querySelector('[data-is-ad]')?.getAttribute('data-is-ad') ??
    (card.querySelector('[data-ad-impression]') ? 'true' : null);

  if (dataIsAd === 'true' || dataIsAd === '1') {
    return {
      listing_id: listingId,
      listing_url: listingUrl,
      position,
      classification: 'ad',
      evidence: 'data_ad_attribute',
      ambiguity_reason: null,
      ...meta,
    };
  }

  // Strategy 5: Ad click / logging URL (`/aclick?...` with explicit ad param)
  if (primaryHref && /\/aclick\?/i.test(primaryHref)) {
    const hasExplicitAdParam = /[?&](is_ad=1|is_ad=true|ad_click=1|plkey=)/i.test(primaryHref);
    if (hasExplicitAdParam) {
      return {
        listing_id: listingId,
        listing_url: listingUrl,
        position,
        classification: 'ad',
        evidence: 'logging_ad_url',
        ambiguity_reason: null,
        ...meta,
      };
    }
    return {
      listing_id: listingId,
      listing_url: listingUrl,
      position,
      classification: 'unknown',
      evidence: null,
      ambiguity_reason: 'unverified_aclick_redirect',
      ...meta,
    };
  }

  if (sawHiddenAdBadge && dataIsAd !== 'false') {
    return {
      listing_id: listingId,
      listing_url: listingUrl,
      position,
      classification: 'unknown',
      evidence: null,
      ambiguity_reason: 'hidden_ad_badge_without_visible_evidence',
      ...meta,
    };
  }

  return {
    listing_id: listingId,
    listing_url: listingUrl,
    position,
    classification: 'organic',
    evidence: null,
    ambiguity_reason: null,
    ...meta,
  };
}
