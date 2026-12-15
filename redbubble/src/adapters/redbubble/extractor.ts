import type {
  ExtractionDomDiagnostics,
  PageContext,
  RawObservation,
} from '../../types/models';
import {
  extractBestImageUrl,
  extractProductVariantFromImageUrl,
  parseFallbackCardFromImageAndHref,
  parsePriceAndCurrency,
  parseRedbubbleAccessibilityLabel,
  parseRedbubbleProductUrl,
  type ParsedProductUrl,
} from './parsers';

interface CandidateCard {
  container: Element;
  primaryAnchor: HTMLAnchorElement;
  parsedUrl: ParsedProductUrl;
}

const EXCLUDED_SECTION_SELECTORS = [
  'nav',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[data-testid*="recently-viewed" i]',
  '[data-testid*="related-products" i]',
  '[data-testid*="recommended" i]',
  '[data-testid*="carousel" i]:not([data-testid*="product-preview-carousel" i])',
  '[data-testid*="site-header" i]',
  '[data-testid*="site-footer" i]',
].join(', ');

const UI_NOISE_TEXT_REGEX =
  /^(?:new|sale|sponsored|promoted|ad|best\s*seller|trending|popular|-\d+%|save\s+\d+%|\d+%\s+off|free\s+shipping|favourite|favorite)$/i;

function isInsideSiteChrome(anchor: Element): boolean {
  if (anchor.closest(EXCLUDED_SECTION_SELECTORS)) {
    return true;
  }

  let el: Element | null = anchor.parentElement;
  while (el) {
    const tag = el.tagName;
    if (tag === 'HEADER' || tag === 'FOOTER') {
      const parentTag = el.parentElement?.tagName;
      if (!el.closest('article') && (parentTag === 'BODY' || parentTag === 'DIV')) {
        if (!el.closest('main, [role="main"]')) {
          return true;
        }
      }
    }
    el = el.parentElement;
  }

  return false;
}

function describeElement(el: Element | null): string {
  if (!el) return 'none';
  const tag = el.tagName.toLowerCase();
  const id = el.id ? `#${el.id}` : '';
  const testId = el.getAttribute('data-testid')
    ? `[data-testid="${el.getAttribute('data-testid')}"]`
    : '';
  return `${tag}${id}${testId}`;
}

/**
 * Isolates the primary homogeneous listing grid container when a scope (like `<main>`)
 * also contains small secondary promo/recommendation sections outside the main results grid.
 */
function isolatePrimaryGridCards(cards: CandidateCard[]): {
  isolated: CandidateCard[];
  excludedCount: number;
  gridDescriptor: string;
} {
  if (cards.length <= 12) {
    return {
      isolated: cards,
      excludedCount: 0,
      gridDescriptor: describeElement(cards[0]?.container.parentElement ?? null),
    };
  }

  // Group cards by immediate parent container (grid wrapper)
  const byParent = new Map<Element, CandidateCard[]>();
  for (const card of cards) {
    const parent = card.container.parentElement;
    if (!parent) continue;
    const list = byParent.get(parent) ?? [];
    list.push(card);
    byParent.set(parent, list);
  }

  let largestParent: Element | null = null;
  let largestGroup: CandidateCard[] = [];
  for (const [parent, group] of byParent.entries()) {
    if (group.length > largestGroup.length) {
      largestGroup = group;
      largestParent = parent;
    }
  }

  // If a single grid container holds >= 70% of all cards on the page (and >= 12 cards),
  // any stray cards outside that container are secondary carousels/rails and should be excluded!
  if (
    largestParent &&
    largestGroup.length >= 12 &&
    largestGroup.length < cards.length &&
    largestGroup.length >= cards.length * 0.7
  ) {
    return {
      isolated: largestGroup,
      excludedCount: cards.length - largestGroup.length,
      gridDescriptor: describeElement(largestParent),
    };
  }

  return {
    isolated: cards,
    excludedCount: 0,
    gridDescriptor: describeElement(largestParent),
  };
}

function collectCardsWithinScope(
  scope: Element,
  baseOrigin: string,
): CandidateCard[] {
  // Tier 1: Explicit semantic product/search result card wrappers
  const explicitContainers = Array.from(
    scope.querySelectorAll(
      '[data-testid="search-result-card"], [data-testid*="product-card" i], [data-testid*="work-card" i], [data-testid*="search-result-item" i]',
    ),
  );

  if (explicitContainers.length > 0) {
    const tier1Cards: CandidateCard[] = [];
    for (const container of explicitContainers) {
      if (isInsideSiteChrome(container)) continue;
      const anchors = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href]'));
      for (const anchor of anchors) {
        const parsed = parseRedbubbleProductUrl(
          anchor.getAttribute('href') || '',
          baseOrigin,
        );
        if (parsed) {
          tier1Cards.push({ container, primaryAnchor: anchor, parsedUrl: parsed });
          break;
        }
      }
    }
    if (tier1Cards.length > 0) {
      return tier1Cards;
    }
  }

  // Tier 2: Structural climb from all recognized Redbubble product/work anchors
  const allAnchors = Array.from(scope.querySelectorAll<HTMLAnchorElement>('a[href]'));
  const seenContainers = new Set<Element>();
  const seenWorkKeys = new Set<string>();
  const cards: CandidateCard[] = [];

  for (const anchor of allAnchors) {
    if (isInsideSiteChrome(anchor)) continue;

    const rawHref = anchor.getAttribute('href') || '';
    const parsed = parseRedbubbleProductUrl(rawHref, baseOrigin);
    if (!parsed) continue;

    const cardContainer = findCardContainerForAnchor(anchor, scope, baseOrigin);
    const dedupeKey = `${parsed.workId}::${parsed.productType}::${parsed.cleanUrl}`;

    if (seenContainers.has(cardContainer) || seenWorkKeys.has(dedupeKey)) {
      continue;
    }

    seenContainers.add(cardContainer);
    seenWorkKeys.add(dedupeKey);
    cards.push({
      container: cardContainer,
      primaryAnchor: anchor,
      parsedUrl: parsed,
    });
  }

  if (cards.length > 0) {
    return cards;
  }

  // Tier 3: Image-anchored fallback
  for (const anchor of allAnchors) {
    if (isInsideSiteChrome(anchor)) continue;
    const img = anchor.querySelector('img');
    const imgUrl = extractBestImageUrl(img, baseOrigin);
    if (!imgUrl || !/redbubble\.net\/image\.\d+/i.test(imgUrl)) continue;

    const parsedFallback = parseFallbackCardFromImageAndHref(
      anchor.getAttribute('href') || '',
      imgUrl,
      baseOrigin,
    );
    if (!parsedFallback) continue;

    const dedupeKey = `${parsedFallback.workId}::${parsedFallback.cleanUrl}`;
    if (seenWorkKeys.has(dedupeKey)) continue;

    seenWorkKeys.add(dedupeKey);
    const cardContainer = findCardContainerForAnchor(anchor, scope, baseOrigin);
    seenContainers.add(cardContainer);
    cards.push({
      container: cardContainer,
      primaryAnchor: anchor,
      parsedUrl: parsedFallback,
    });
  }

  return cards;
}

function locateProductCards(doc: Document, baseOrigin: string): {
  cards: CandidateCard[];
  totalCandidates: number;
  excludedOutsideGrid: number;
  gridDescriptor: string;
} {
  if (!doc.body) {
    return {
      cards: [],
      totalCandidates: 0,
      excludedOutsideGrid: 0,
      gridDescriptor: 'none',
    };
  }

  const preferredScopes = Array.from(
    doc.querySelectorAll(
      '[data-testid="search-results-grid"], #SearchResultsGrid, [data-testid*="search-results" i], main, [role="main"]',
    ),
  );

  for (const scope of preferredScopes) {
    const found = collectCardsWithinScope(scope, baseOrigin);
    if (found.length > 0) {
      const isolated = isolatePrimaryGridCards(found);
      return {
        cards: isolated.isolated,
        totalCandidates: found.length,
        excludedOutsideGrid: isolated.excludedCount,
        gridDescriptor: isolated.gridDescriptor,
      };
    }
  }

  const bodyFound = collectCardsWithinScope(doc.body, baseOrigin);
  const isolated = isolatePrimaryGridCards(bodyFound);
  return {
    cards: isolated.isolated,
    totalCandidates: bodyFound.length,
    excludedOutsideGrid: isolated.excludedCount,
    gridDescriptor: isolated.gridDescriptor,
  };
}

function findCardContainerForAnchor(
  anchor: HTMLAnchorElement,
  rootBoundary: Element,
  baseOrigin: string,
): Element {
  let current: Element = anchor;
  let depth = 0;

  while (
    current.parentElement &&
    current.parentElement !== rootBoundary &&
    current.parentElement.tagName !== 'BODY' &&
    depth < 10
  ) {
    const parent = current.parentElement;
    const distinctProducts = countDistinctProductUrls(parent, baseOrigin);
    if (distinctProducts > 1) {
      break;
    }
    current = parent;
    depth++;

    if (current.tagName === 'ARTICLE' || current.tagName === 'LI') {
      break;
    }
  }
  return current;
}

function countDistinctProductUrls(el: Element, baseOrigin: string): number {
  const anchors = el.querySelectorAll<HTMLAnchorElement>('a[href]');
  if (anchors.length <= 1) return anchors.length;

  const workIds = new Set<string>();
  for (const a of anchors) {
    const parsed = parseRedbubbleProductUrl(a.getAttribute('href') || '', baseOrigin);
    if (parsed) {
      workIds.add(`${parsed.workId}::${parsed.productType}`);
      if (workIds.size > 1) return workIds.size;
    }
  }

  if (workIds.size <= 1) {
    const imgs = el.querySelectorAll<HTMLImageElement>('img');
    if (imgs.length > 1) {
      const imgIds = new Set<string>();
      for (const img of imgs) {
        const u = extractBestImageUrl(img, baseOrigin);
        const m = u.match(/redbubble\.net\/image\.(\d+)/i);
        if (m?.[1]) {
          imgIds.add(m[1]);
          if (imgIds.size > 1) return imgIds.size;
        }
      }
    }
  }

  return workIds.size;
}

function isLikelyPriceText(text: string): boolean {
  return /^(?:from\s+)?(?:US\$|CA\$|AU\$|NZ\$|MX\$|S\$|[$£€¥]|CHF|SEK|PLN)\s*\d|^\d+[.,]\d{2}\s*(?:€|zł|PLN|CHF|SEK)$/i.test(
    text.trim(),
  );
}

function collectAccessibilityLabelFromCard(
  card: Element,
  primaryAnchor: HTMLAnchorElement,
): string {
  const candidates: Array<string | null | undefined> = [
    primaryAnchor.getAttribute('aria-label'),
    primaryAnchor.getAttribute('title'),
  ];

  for (const a of Array.from(card.querySelectorAll('a[aria-label], a[title]'))) {
    candidates.push(a.getAttribute('aria-label'), a.getAttribute('title'));
  }

  const img = card.querySelector('img');
  if (img) {
    candidates.push(img.getAttribute('alt'));
  }

  for (const c of candidates) {
    const trimmed = c?.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/**
 * Extracts visible title directly from the product card DOM first;
 * falls back to parsed accessibility label while keeping `raw_title` for audit/debug.
 */
function extractTitleAndRawTitle(
  card: Element,
  primaryAnchor: HTMLAnchorElement,
  parsedUrl: ParsedProductUrl,
): { title: string; rawTitle: string; parsedA11yArtist: string } {
  const a11yRaw = collectAccessibilityLabelFromCard(card, primaryAnchor);
  const parsedA11y = parseRedbubbleAccessibilityLabel(a11yRaw);

  // 1. Explicit semantic title nodes inside the card
  const titleSelectors = [
    '[data-testid*="title" i]',
    '[data-testid*="work-name" i]',
    'h2',
    'h3',
    'h4',
  ];

  for (const sel of titleSelectors) {
    const el = card.querySelector(sel);
    const text = el?.textContent?.trim();
    if (text && !UI_NOISE_TEXT_REGEX.test(text) && !isLikelyPriceText(text)) {
      const checkA11y = parseRedbubbleAccessibilityLabel(text);
      return {
        title: checkA11y.isAccessibilityLabel ? checkA11y.title : text,
        rawTitle: a11yRaw || text,
        parsedA11yArtist: parsedA11y.artist || checkA11y.artist,
      };
    }
  }

  // 2. Secondary product anchor text (an anchor to the product that does NOT wrap <img> and has clean visible title text)
  const productAnchors = Array.from(card.querySelectorAll<HTMLAnchorElement>('a[href]'));
  for (const a of productAnchors) {
    if (a.querySelector('img, picture, svg')) continue;
    const p = parseRedbubbleProductUrl(a.getAttribute('href') || '');
    if (!p || p.workId !== parsedUrl.workId) continue;

    const text = a.textContent?.trim() || '';
    if (
      text.length >= 2 &&
      !isLikelyPriceText(text) &&
      !UI_NOISE_TEXT_REGEX.test(text) &&
      !/^(?:by|von|par|por)\s+/i.test(text)
    ) {
      const checkA11y = parseRedbubbleAccessibilityLabel(text);
      return {
        title: checkA11y.isAccessibilityLabel ? checkA11y.title : text,
        rawTitle: a11yRaw || text,
        parsedA11yArtist: parsedA11y.artist || checkA11y.artist,
      };
    }
  }

  // 3. Direct leaf text inside card that matches neither price, artist byline, nor UI badge
  // (Only selected if it is not inside a price block or button)
  const leafCandidates = Array.from(card.querySelectorAll('span, div, p'));
  for (const leaf of leafCandidates) {
    if (leaf.children.length > 0) continue;
    if (leaf.closest('button, [data-testid*="price" i], [class*="price" i]')) continue;
    const txt = leaf.textContent?.trim() || '';
    if (
      txt.length >= 2 &&
      !isLikelyPriceText(txt) &&
      !UI_NOISE_TEXT_REGEX.test(txt) &&
      !/^(?:by|von|par|por)\s+/i.test(txt) &&
      // Guard against product-category subtitle lines when a11y has a richer specific title
      (!parsedA11y.title || txt.toLowerCase() === parsedA11y.title.toLowerCase())
    ) {
      return {
        title: txt,
        rawTitle: a11yRaw || txt,
        parsedA11yArtist: parsedA11y.artist,
      };
    }
  }

  // 4. Fallback to parsed Accessibility Label ("Item preview, <Title> designed and sold by <Artist>.")
  if (parsedA11y.title) {
    return {
      title: parsedA11y.title,
      rawTitle: a11yRaw,
      parsedA11yArtist: parsedA11y.artist,
    };
  }

  // 5. Final fallback to URL slug
  return {
    title: parsedUrl.slugTitleFallback,
    rawTitle: a11yRaw || parsedUrl.slugTitleFallback,
    parsedA11yArtist: parsedA11y.artist,
  };
}

/**
 * Extracts artist name and verified artist_url.
 * STRICT RULE: Never synthesize `artist_url` when no verified `/people/<artist>` link exists in DOM.
 */
function extractArtistAndUrl(
  card: Element,
  parsedUrl: ParsedProductUrl,
  parsedA11yArtist: string,
  baseOrigin: string,
): { artist: string; artistUrl: string } {
  // 1. Verified /people/<artist> profile/shop link in card DOM (excluding /works/ product link itself)
  const peopleLinks = Array.from(
    card.querySelectorAll<HTMLAnchorElement>('a[href*="/people/"]'),
  );
  for (const link of peopleLinks) {
    const rawHref = link.getAttribute('href') || '';
    if (/\/works\//i.test(rawHref)) continue;

    let artistUrl = '';
    try {
      const u = new URL(rawHref, baseOrigin);
      artistUrl = `${u.origin}${u.pathname}`;
    } catch {
      artistUrl = '';
    }

    let artist = (link.textContent?.trim() || '')
      .replace(/^(?:by|von|par|por)\s+/i, '')
      .trim();

    if (!artist && artistUrl) {
      const match = artistUrl.match(/\/people\/([^/]+)/i);
      if (match?.[1]) {
        try {
          artist = decodeURIComponent(match[1]);
        } catch {
          artist = match[1];
        }
      }
    }

    if (artist || artistUrl) {
      return {
        artist: artist || parsedA11yArtist || parsedUrl.slugArtistFallback,
        artistUrl,
      };
    }
  }

  // 2. Explicit artist DOM element on card
  const artistEl = card.querySelector(
    '[data-testid*="artist" i], [data-testid*="creator" i]',
  );
  if (artistEl?.textContent) {
    const cleaned = artistEl.textContent
      .trim()
      .replace(/^(?:by|von|par|por)\s+/i, '')
      .trim();
    if (cleaned) {
      return { artist: cleaned, artistUrl: '' };
    }
  }

  // 3. Leaf text starting with "by <Artist>"
  const spans = Array.from(card.querySelectorAll('span, div, p'));
  for (const el of spans) {
    if (el.children.length > 0) continue;
    const txt = el.textContent?.trim() || '';
    const byMatch = txt.match(/^(?:by|von|par|por)\s+(.{2,60})$/i);
    if (byMatch?.[1] && !isLikelyPriceText(byMatch[1])) {
      return { artist: byMatch[1].trim(), artistUrl: '' };
    }
  }

  // 4. Accessibility label ("... designed and sold by <Artist>.") — preserves display name, leaves artist_url = ""
  if (parsedA11yArtist) {
    return {
      artist: parsedA11yArtist,
      artistUrl: '',
    };
  }

  // 5. URL slug fallback ("...-by-<artist>") — leaves artist_url = ""
  return {
    artist: parsedUrl.slugArtistFallback,
    artistUrl: '',
  };
}

function extractPriceFromCard(
  card: Element,
  fallbackCurrency: string,
): { price: number | null; currency: string } {
  const explicitPriceNodes = Array.from(
    card.querySelectorAll('[data-testid*="price" i], [class*="price" i]'),
  );
  for (const node of explicitPriceNodes) {
    const parsed = parsePriceAndCurrency(node.textContent || '', fallbackCurrency);
    if (parsed.price !== null) {
      return parsed;
    }
  }

  const currencyPattern =
    /(?:US\$|CA\$|AU\$|NZ\$|MX\$|S\$|[$£€¥]|CHF|SEK|PLN)\s*\d|\d+[.,]\d{2}\s*(?:€|zł|PLN|CHF|SEK)/i;
  const leaves = Array.from(card.querySelectorAll('span, div, p, strong, b'));
  for (const el of leaves) {
    if (el.children.length > 0) continue;
    const txt = el.textContent?.trim() || '';
    if (currencyPattern.test(txt)) {
      const parsed = parsePriceAndCurrency(txt, fallbackCurrency);
      if (parsed.price !== null) {
        return parsed;
      }
    }
  }

  return { price: null, currency: fallbackCurrency };
}

export function computeOrderedWorkFingerprint(workIds: string[]): string {
  // Fast deterministic FNV-1a 32-bit hex digest over ordered work_ids
  let hash = 0x811c9dc5;
  const joined = workIds.join('|');
  for (let i = 0; i < joined.length; i++) {
    hash ^= joined.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv32_${(hash >>> 0).toString(16).padStart(8, '0')}_n${workIds.length}`;
}

export function extractRedbubblePageWithDiagnostics(
  doc: Document,
  context: PageContext,
): {
  observations: RawObservation[];
  diagnostics: ExtractionDomDiagnostics;
} {
  let baseOrigin = 'https://www.redbubble.com';
  try {
    baseOrigin = new URL(context.url).origin;
  } catch {
    // keep default
  }

  const located = locateProductCards(doc, baseOrigin);
  const observations: RawObservation[] = [];

  let position = 1;
  for (const { container, primaryAnchor, parsedUrl } of located.cards) {
    const { title, rawTitle, parsedA11yArtist } = extractTitleAndRawTitle(
      container,
      primaryAnchor,
      parsedUrl,
    );
    const { artist, artistUrl } = extractArtistAndUrl(
      container,
      parsedUrl,
      parsedA11yArtist,
      baseOrigin,
    );
    const imgEl = container.querySelector('img');
    const imageUrl = extractBestImageUrl(imgEl, baseOrigin);
    const productVariant = extractProductVariantFromImageUrl(imageUrl);
    const { price, currency } = extractPriceFromCard(container, context.currency);

    observations.push({
      position,
      work_id: parsedUrl.workId,
      title,
      raw_title: rawTitle,
      artist,
      artist_url: artistUrl,
      product_type: parsedUrl.productType,
      product_variant: productVariant,
      product_url: parsedUrl.cleanUrl,
      image_url: imageUrl,
      price,
      currency: currency || context.currency,
    });
    position++;
  }

  const domFingerprint = computeOrderedWorkFingerprint(
    observations.map((o) => o.work_id),
  );

  return {
    observations,
    diagnostics: {
      gridContainerDescriptor: located.gridDescriptor,
      totalCandidateCards: located.totalCandidates,
      isolatedGridCards: observations.length,
      excludedOutsideGridCards: located.excludedOutsideGrid,
      domFingerprint,
    },
  };
}

export function extractRedbubbleObservations(
  doc: Document,
  context: PageContext,
): RawObservation[] {
  return extractRedbubblePageWithDiagnostics(doc, context).observations;
}

export function diagnoseEmptyRedbubbleDom(doc: Document, url: URL): string {
  const path = url.pathname
    .replace(/^\/[a-z]{2}(?:-[a-z]{2,3})?(?=\/)/i, '')
    .toLowerCase();
  if (path === '/shop/trends' || path === '/shop/trends/') {
    return 'You are on the Redbubble Trends keyword directory (/shop/trends), which lists topic links rather than a product grid. Click a trending topic or click "Open Trending Grid" below.';
  }

  if (
    (path === '/shop' || path === '/shop/') &&
    !url.searchParams.get('iaCode') &&
    !url.searchParams.get('query') &&
    !url.searchParams.get('sortOrder')
  ) {
    return 'You are on the Redbubble Shop overview hub (/shop) without an active product grid. Click "Open Trending Grid" below or select a category.';
  }

  const anchors = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href]'));
  const rbImgs = doc.querySelectorAll(
    'img[src*="redbubble.net"], img[srcset*="redbubble.net"]',
  ).length;
  const samplePaths = Array.from(
    new Set(
      anchors
        .map((a) => a.getAttribute('href') || '')
        .filter((h) => h.startsWith('/') && h.length > 4 && !h.startsWith('/auth'))
        .map((h) => h.split('?')[0]!.slice(0, 40)),
    ),
  ).slice(0, 4);

  return `No product cards found in DOM (anchors: ${anchors.length}, CDN imgs: ${rbImgs}${
    samplePaths.length ? `, sample links: ${samplePaths.join(', ')}` : ''
  }). Scroll or wait for the grid to finish loading, or open a Trending category grid.`;
}

function preserveFilterParamsOnNextUrl(currentUrl: URL, candidateNextUrl: URL): string {
  const matureParam = currentUrl.searchParams.get('includeMatureContent');
  if (matureParam && !candidateNextUrl.searchParams.has('includeMatureContent')) {
    candidateNextUrl.searchParams.set('includeMatureContent', matureParam);
  }
  const iaCode = currentUrl.searchParams.get('iaCode');
  if (iaCode && !candidateNextUrl.searchParams.has('iaCode')) {
    candidateNextUrl.searchParams.set('iaCode', iaCode);
  }
  const sortOrder = currentUrl.searchParams.get('sortOrder');
  if (sortOrder && !candidateNextUrl.searchParams.has('sortOrder')) {
    candidateNextUrl.searchParams.set('sortOrder', sortOrder);
  }
  return candidateNextUrl.href;
}

function isValidListingNextPath(pathname: string): boolean {
  const normalized = pathname
    .toLowerCase()
    .replace(/^\/[a-z]{2}(?:-[a-z]{2,3})?(?=\/)/, '');
  if (normalized === '/shop/trends' || normalized === '/shop/trends/') {
    return false;
  }
  return (
    normalized === '/shop' ||
    normalized.startsWith('/shop/') ||
    normalized.startsWith('/g/') ||
    normalized.startsWith('/explore/') ||
    /^\/people\/[^/]+\/shop\/?$/.test(normalized)
  );
}

function resolveCandidateNextUrl(
  currentUrl: URL,
  rawHref: string | null,
  nextPage: number,
  fromExplicitNextControl: boolean,
): { url: string | null; linkedPage: number | null } {
  const trimmed = (rawHref || '').trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) {
    if (fromExplicitNextControl && isValidListingNextPath(currentUrl.pathname)) {
      const synth = new URL(currentUrl.href);
      synth.searchParams.set('page', String(nextPage));
      return { url: synth.href, linkedPage: nextPage };
    }
    return { url: null, linkedPage: null };
  }

  let candidate: URL;
  try {
    // CRITICAL: Resolve relative to currentUrl.href (NOT currentUrl.origin) so query-relative
    // links like "?iaCode=u-tees&page=2" preserve "/shop" instead of resolving to "/"!
    candidate = new URL(trimmed, currentUrl.href);
  } catch {
    return { url: null, linkedPage: null };
  }

  if (candidate.origin !== currentUrl.origin) {
    return { url: null, linkedPage: null };
  }

  if (
    candidate.pathname === '/' &&
    isValidListingNextPath(currentUrl.pathname)
  ) {
    candidate.pathname = currentUrl.pathname;
  }

  if (!isValidListingNextPath(candidate.pathname)) {
    return { url: null, linkedPage: null };
  }

  const rawPage = candidate.searchParams.get('page');
  const parsedPage = rawPage !== null ? Number.parseInt(rawPage, 10) : NaN;
  const linkedPage = Number.isFinite(parsedPage) ? parsedPage : null;

  if (fromExplicitNextControl) {
    if (linkedPage !== null && linkedPage !== nextPage) {
      return { url: null, linkedPage };
    }
    if (linkedPage === null) {
      if (candidate.pathname !== currentUrl.pathname) {
        return { url: null, linkedPage: null };
      }
      candidate.searchParams.set('page', String(nextPage));
    }
    return {
      url: preserveFilterParamsOnNextUrl(currentUrl, candidate),
      linkedPage: nextPage,
    };
  }

  if (linkedPage === nextPage) {
    return {
      url: preserveFilterParamsOnNextUrl(currentUrl, candidate),
      linkedPage,
    };
  }

  return { url: null, linkedPage };
}

export function extractRedbubbleNextPageUrl(
  doc: Document,
  url: URL,
  nextPage: number,
): string | null {
  const nextSelectors = [
    'a[rel="next"]',
    'a[data-testid*="pagination-next" i]',
    'a[aria-label*="next page" i]',
    'nav[aria-label*="pagination" i] a[aria-label*="next" i]',
    'a[aria-label="Next"]',
  ];

  for (const sel of nextSelectors) {
    const links = Array.from(doc.querySelectorAll<HTMLAnchorElement>(sel));
    for (const link of links) {
      if (
        link.getAttribute('aria-disabled') === 'true' ||
        link.hasAttribute('disabled')
      ) {
        return null;
      }
      const resolved = resolveCandidateNextUrl(
        url,
        link.getAttribute('href'),
        nextPage,
        true,
      );
      if (resolved.url) {
        return resolved.url;
      }
    }
  }

  const disabledNextBtn = doc.querySelector(
    'button[data-testid*="pagination-next" i][disabled], button[aria-label*="next" i][disabled], [data-testid*="pagination-next" i][aria-disabled="true"]',
  );
  if (disabledNextBtn) {
    return null;
  }

  const paginationLinks = Array.from(
    doc.querySelectorAll<HTMLAnchorElement>('a[href*="page="]'),
  );
  let maxLinkedPage = 0;
  for (const a of paginationLinks) {
    const resolved = resolveCandidateNextUrl(
      url,
      a.getAttribute('href'),
      nextPage,
      false,
    );
    if (resolved.linkedPage !== null && resolved.linkedPage > maxLinkedPage) {
      maxLinkedPage = resolved.linkedPage;
    }
    if (resolved.url) {
      return resolved.url;
    }
  }

  // If numbered page links exist in DOM (e.g. pages 1..19 on final page 20) and none reach nextPage,
  // and no enabled Next link was found above, we are on the final available page!
  if (paginationLinks.length > 0 && maxLinkedPage < nextPage) {
    return null;
  }

  const hasEnabledNextButton = Boolean(
    doc.querySelector(
      'button[data-testid*="pagination-next" i]:not([disabled]), button[aria-label*="next" i]:not([disabled])',
    ),
  );
  if (hasEnabledNextButton && isValidListingNextPath(url.pathname)) {
    const nextUrl = new URL(url.href);
    nextUrl.searchParams.set('page', String(nextPage));
    return preserveFilterParamsOnNextUrl(url, nextUrl);
  }

  return null;
}
