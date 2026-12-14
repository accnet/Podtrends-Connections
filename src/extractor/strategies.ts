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
}

const TITLE_SELECTORS = [
  '[data-listing-card-title]',
  '.v2-listing-card__title',
  'h2',
  'h3',
].join(', ');

const EXPLICIT_AD_TEXT_PATTERNS: RegExp[] = [
  /^ad$/i,
  /^ad\s+by\s+etsy\s+seller$/i,
  /^ad\s+by\s+.+$/i,
  /^sponsored$/i,
  /^advertisement$/i,
];

function isElementVisiblyRendered(el: Element): boolean {
  if (el.hasAttribute('hidden')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  const htmlEl = el as HTMLElement;
  const inlineDisplay = htmlEl.style?.display?.toLowerCase();
  const inlineVisibility = htmlEl.style?.visibility?.toLowerCase();
  if (inlineDisplay === 'none' || inlineVisibility === 'hidden') {
    return false;
  }
  const className = typeof el.className === 'string' ? el.className : '';
  if (/\b(wt-display-none|hidden|d-none)\b/i.test(className)) {
    return false;
  }
  return true;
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
 * Locates top-level listing card elements on an Etsy Search, Category, Subcategory, or Market page.
 * Filters out nested inner elements that share `data-listing-id` so each card slot is evaluated once.
 */
export function findListingCardElements(doc: Document): Element[] {
  const topLevel: Element[] = [];

  const isCovered = (el: Element): boolean =>
    topLevel.some((picked) => picked === el || picked.contains(el) || el.contains(picked));

  // Pass 1: Explicit Etsy card wrappers
  const explicitCards = Array.from(
    doc.querySelectorAll('.v2-listing-card, [data-behat-listing-card]')
  );
  for (const card of explicitCards) {
    if (!isCovered(card)) {
      topLevel.push(card);
    }
  }

  // Pass 2: Standalone `[data-listing-id]` containers not inside an already-picked card
  const idNodes = Array.from(doc.querySelectorAll('[data-listing-id]'));
  for (const node of idNodes) {
    if (node.tagName.toLowerCase() === 'a' && node.parentElement?.closest('[data-listing-id]')) {
      continue;
    }
    if (!isCovered(node)) {
      topLevel.push(node);
    }
  }

  // Pass 3: Fallback `li.wt-list-unstyled` items that hold a listing link without v2-listing-card
  const listItems = Array.from(doc.querySelectorAll('li.wt-list-unstyled'));
  for (const li of listItems) {
    const links = li.querySelectorAll('a[href*="/listing/"], a[href*="/aclick"]');
    if (links.length === 1 && !isCovered(li)) {
      topLevel.push(li);
    }
  }

  // Sort back into exact DOM document order so `position` (1..N) matches visual layout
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
} {
  const titleEl = card.querySelector(TITLE_SELECTORS);
  const title = titleEl?.textContent?.replace(/\s+/g, ' ').trim() || null;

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
      shopEl.textContent?.replace(/^ad\s+by\s+/i, '').trim() ??
      null;
    if (rawShop && !/^etsy\s+seller$/i.test(rawShop)) {
      shopName = rawShop;
    }
  }

  const priceValue = card.querySelector('.currency-value')?.textContent?.trim();
  const currencySymbol = card.querySelector('.currency-symbol')?.textContent?.trim() ?? '$';
  const priceText = priceValue ? `${currencySymbol}${priceValue}` : null;

  return {
    title,
    shop_id: shopId,
    shop_name: shopName,
    price_text: priceText,
  };
}

/**
 * Evaluates a single listing card using ordered evidence strategies.
 * Never infers ad status from position. Returns `unknown` if markers are contradictory or unverified.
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

  // Strategy 1: Visible Ad Label (excluding product title nodes!)
  const badgeCandidates = Array.from(
    card.querySelectorAll(
      'span, p, div.ad-indicator, [data-ad-badge], .wt-badge, .v2-listing-card__shop span'
    )
  );

  let sawHiddenAdBadge = false;

  for (const el of badgeCandidates) {
    if (el.children.length > 2) continue;
    if (isInsideProductTitle(el, card)) continue;

    // Gather direct text (ignoring nested screen-reader-only duplicates if needed)
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 60) continue;

    const matchesAdCopy = EXPLICIT_AD_TEXT_PATTERNS.some((re) => re.test(text));
    if (matchesAdCopy) {
      if (isElementVisiblyRendered(el)) {
        return {
          listing_id: listingId,
          listing_url: listingUrl,
          position,
          classification: 'ad',
          evidence: 'visible_ad_label',
          ambiguity_reason: null,
          ...meta,
        };
      } else {
        sawHiddenAdBadge = true;
      }
    }
  }

  // Strategy 2: ARIA Ad Badge on non-title indicator element
  const ariaElements = Array.from(card.querySelectorAll('[aria-label]'));
  for (const el of ariaElements) {
    if (isInsideProductTitle(el, card)) continue;
    const ariaText = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
    if (EXPLICIT_AD_TEXT_PATTERNS.some((re) => re.test(ariaText))) {
      if (isElementVisiblyRendered(el)) {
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

  // Strategy 3: Explicit DOM data attribute for ads
  const dataIsAd =
    card.getAttribute('data-is-ad') ??
    card.getAttribute('data-ad-listing') ??
    card.querySelector('[data-is-ad]')?.getAttribute('data-is-ad') ??
    null;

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

  // Strategy 4: Ad click redirect URL (`/aclick?...`) with explicit ad query param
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
    // Ambiguous redirect URL without verified ad token -> classify as unknown, never guess ad!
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

  // If a hidden ad badge existed in template DOM (e.g. Etsy client hydration template not active),
  // mark as organic only if data-is-ad="false", otherwise mark unknown if broken hydration suspected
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
