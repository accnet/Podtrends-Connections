import type { ImageSource } from '../types/schemas';

export interface ExtractedCardImages {
  primary_image_url: string | null;
  image_urls: string[];
  image_width: number | null;
  image_height: number | null;
  image_source: ImageSource | null;
  image_observed_at: string | null;
}

interface ImageCandidate {
  url: string;
  source: ImageSource;
  width: number | null;
  height: number | null;
  score: number;
  order: number;
}

const AVATAR_OR_CHROME_CONTAINER_SELECTOR = [
  '.v2-listing-card__shop',
  '.shop-name',
  '[data-shop-avatar]',
  '[data-avatar]',
  '[class*="avatar" i]',
  '[class*="shop-icon" i]',
  '[class*="seller-badge" i]',
  '[class*="star-seller" i]',
  '[class*="etsy-logo" i]',
].join(', ');

const REJECTED_URL_PATTERNS: RegExp[] = [
  /^data:/i,
  /^blob:/i,
  /^javascript:/i,
  /^vbscript:/i,
  /^file:/i,
  /\.svg(?:[?#]|$)/i,
  /\/iusa_\d+x\d+/i, // Etsy user/shop avatar CDN prefix
  /\/isla_(?:\d+x\d+|fullxfull)/i, // Etsy shop icon/logo CDN prefix
  /\/(?:avatars?|user[-_]?avatar|shop[-_]?icon|logo|favicon|sprite|badges?)\b/i,
  /(?:placeholder|blank\.gif|spacer\.gif|skeleton|loading[-_]?spinner|1x1|pixel\.gif|transparent\.png)/i,
  /(?:doubleclick|google-analytics|bat\.bing|facebook\.com\/tr|px\.ads)/i,
];

const REJECTED_ALT_RE =
  /\b(shop\s+avatar|user\s+avatar|shop\s+icon|seller\s+avatar|etsy\s+logo|star\s+seller|loading|placeholder)\b/i;

/**
 * Validates that a candidate URL is a safe `https://` or `http://` product image URL
 * and does not match placeholders, tracking pixels, SVGs, or shop avatars.
 * Used both at extraction time and before rendering thumbnails in the Extension UI.
 */
export function isSafeProductImageUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length < 12 || trimmed.length > 2048) return false;

  for (const re of REJECTED_URL_PATTERNS) {
    if (re.test(trimmed)) return false;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (!host || (!host.includes('.') && host !== 'localhost' && host !== '127.0.0.1')) {
      return false;
    }
    if (!parsed.pathname || parsed.pathname === '/') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses dimensions deterministically from an Etsy CDN filename (e.g. `il_570xN.123.jpg` or `il_340x270.123.jpg`)
 * without ever rewriting or fabricating CDN URLs.
 */
function inferEtsyUrlDimensions(url: string): { width: number | null; height: number | null } {
  const ilMatch = url.match(/\/il_(\d+)x(\d+|N)\./i);
  if (ilMatch) {
    const w = Number.parseInt(ilMatch[1]!, 10);
    const hRaw = ilMatch[2]!;
    const h = hRaw.toUpperCase() === 'N' ? null : Number.parseInt(hRaw, 10);
    return {
      width: Number.isFinite(w) && w > 32 ? w : null,
      height: h !== null && Number.isFinite(h) && h > 32 ? h : null,
    };
  }
  if (/\/il_fullxfull\./i.test(url)) {
    return { width: 1500, height: null };
  }
  return { width: null, height: null };
}

/**
 * Parses a standard HTML `srcset` attribute into candidate URLs with width/density descriptors.
 * Never invents URLs not explicitly listed in `srcset`.
 */
export function parseSrcsetAttribute(
  srcsetRaw: string
): Array<{ url: string; width: number | null; density: number }> {
  if (!srcsetRaw || !srcsetRaw.trim()) return [];
  const entries: Array<{ url: string; width: number | null; density: number }> = [];

  // Split srcset entries separated by comma + whitespace before next URL
  const parts = srcsetRaw
    .trim()
    .split(/,\s+(?=https?:\/\/|\/\/|\/)/)
    .flatMap((chunk) => {
      // Also handle standard `url 1x, url2 2x` when comma has single space
      if (!/\s+\d+(?:\.\d+)?[wx]\s*,/i.test(chunk)) return [chunk];
      return chunk.split(/,\s*/);
    });

  for (const part of parts) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const rawUrl = tokens[0]!;
    let width: number | null = null;
    let density = 1;

    for (let i = 1; i < tokens.length; i++) {
      const desc = tokens[i]!;
      const wMatch = desc.match(/^(\d+)w$/i);
      if (wMatch) {
        const parsedW = Number.parseInt(wMatch[1]!, 10);
        if (parsedW > 0) width = parsedW;
      }
      const xMatch = desc.match(/^(\d+(?:\.\d+)?)x$/i);
      if (xMatch) {
        const parsedX = Number.parseFloat(xMatch[1]!);
        if (parsedX > 0) density = parsedX;
      }
    }

    entries.push({ url: rawUrl, width, density });
  }

  return entries;
}

function normalizeCandidateUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withProtocol = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  return isSafeProductImageUrl(withProtocol) ? withProtocol : null;
}

function readPositiveElementDim(el: Element, attr: 'width' | 'height'): number | null {
  const raw = el.getAttribute(attr);
  if (raw && /^\d+$/.test(raw.trim())) {
    const val = Number.parseInt(raw.trim(), 10);
    return val > 0 ? val : null;
  }
  if (attr === 'width' && 'naturalWidth' in el) {
    const nw = (el as HTMLImageElement).naturalWidth;
    if (typeof nw === 'number' && nw > 0) return nw;
  }
  if (attr === 'height' && 'naturalHeight' in el) {
    const nh = (el as HTMLImageElement).naturalHeight;
    if (typeof nh === 'number' && nh > 0) return nh;
  }
  return null;
}

function isExcludedImageNode(el: Element, cardRoot: Element): boolean {
  const alt = (el.getAttribute('alt') ?? '').trim();
  if (alt && REJECTED_ALT_RE.test(alt)) return true;

  const role = (el.getAttribute('role') ?? '').toLowerCase();
  if (role === 'icon') return true;

  const w = readPositiveElementDim(el, 'width');
  const h = readPositiveElementDim(el, 'height');
  if ((w !== null && w <= 32) || (h !== null && h <= 32)) {
    return true; // Tracking pixel or tiny badge icon
  }

  let cur: Element | null = el;
  while (cur && cur !== cardRoot) {
    if (cur.matches?.(AVATAR_OR_CHROME_CONTAINER_SELECTOR)) {
      return true;
    }
    const cls = typeof cur.className === 'string' ? cur.className : '';
    if (/\b(shop-avatar|user-avatar|etsy-icon|wt-icon|badge-icon)\b/i.test(cls)) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Section 9: Extracts verified product Image URLs strictly from a confirmed advertised listing card DOM.
 *
 * - Never navigates to listing detail pages.
 * - Never downloads image binaries.
 * - Never fabricates or mutates CDN image URLs.
 * - Selects the highest-resolution verified product image as `primary_image_url` and preserves
 *   all unique verified card images in `image_urls`.
 */
export function extractImagesFromAdCard(
  cardRoot: Element,
  observedAtIso: string
): ExtractedCardImages {
  const candidates: ImageCandidate[] = [];
  let seq = 0;

  const pushCandidate = (
    rawUrl: string | null | undefined,
    source: ImageSource,
    explicitWidth: number | null,
    explicitHeight: number | null,
    density = 1
  ) => {
    if (!rawUrl) return;
    const validUrl = normalizeCandidateUrl(rawUrl);
    if (!validUrl) return;

    const urlDims = inferEtsyUrlDimensions(validUrl);
    const width = explicitWidth && explicitWidth > 32 ? explicitWidth : urlDims.width;
    const height = explicitHeight && explicitHeight > 32 ? explicitHeight : urlDims.height;

    if ((explicitWidth !== null && explicitWidth <= 32) || (explicitHeight !== null && explicitHeight <= 32)) {
      return;
    }

    const resScore = width ? width : Math.round(density * 340);
    const sourceBonus =
      source === 'srcset' || source === 'picture_source'
        ? 25
        : source === 'current_src'
          ? 20
          : source === 'img_src'
            ? 15
            : source === 'lazy_attr'
              ? 12
              : 10;

    candidates.push({
      url: validUrl,
      source,
      width: width && width !== 1500 ? width : null,
      height,
      score: resScore + sourceBonus,
      order: seq++,
    });
  };

  // 1. `<picture><source srcset="...">` inside card
  const sourceEls = Array.from(cardRoot.querySelectorAll('picture source'));
  for (const srcEl of sourceEls) {
    if (isExcludedImageNode(srcEl, cardRoot)) continue;
    const srcsetVal =
      srcEl.getAttribute('srcset') ?? srcEl.getAttribute('data-srcset') ?? '';
    for (const entry of parseSrcsetAttribute(srcsetVal)) {
      pushCandidate(entry.url, 'picture_source', entry.width, null, entry.density);
    }
  }

  // 2. `<img>` elements inside card (`currentSrc`, `srcset`, `data-srcset`, `src`, lazy attributes)
  const imgEls = Array.from(cardRoot.querySelectorAll<HTMLImageElement>('img'));
  for (const img of imgEls) {
    if (isExcludedImageNode(img, cardRoot)) continue;

    const elW = readPositiveElementDim(img, 'width');
    const elH = readPositiveElementDim(img, 'height');

    // Responsive srcset / data-srcset
    const srcsetAttr = img.getAttribute('srcset');
    if (srcsetAttr) {
      for (const entry of parseSrcsetAttribute(srcsetAttr)) {
        pushCandidate(entry.url, 'srcset', entry.width ?? elW, null, entry.density);
      }
    }

    const dataSrcsetAttr = img.getAttribute('data-srcset');
    if (dataSrcsetAttr) {
      for (const entry of parseSrcsetAttribute(dataSrcsetAttr)) {
        pushCandidate(entry.url, 'lazy_attr', entry.width ?? elW, null, entry.density);
      }
    }

    // Browser-selected `currentSrc`
    if (typeof img.currentSrc === 'string' && img.currentSrc.trim()) {
      pushCandidate(img.currentSrc, 'current_src', elW, elH, 1);
    }

    // Standard `src`
    const srcAttr = img.getAttribute('src');
    if (srcAttr) {
      pushCandidate(srcAttr, 'img_src', elW, elH, 1);
    }

    // Lazy-loading attributes
    for (const lazyAttr of [
      'data-src',
      'data-lazy-src',
      'data-original',
      'data-image-url',
      'data-listing-card-listing-image',
    ]) {
      const val = img.getAttribute(lazyAttr);
      if (val) {
        pushCandidate(val, 'lazy_attr', elW, elH, 1);
      }
    }
  }

  // 3. Card-scoped JSON-LD structured data (if embedded inside the card itself)
  const ldScripts = Array.from(
    cardRoot.querySelectorAll('script[type="application/ld+json"]')
  );
  for (const script of ldScripts) {
    try {
      const parsed = JSON.parse(script.textContent ?? '') as {
        image?: string | string[] | { url?: string };
      };
      if (typeof parsed.image === 'string') {
        pushCandidate(parsed.image, 'structured_data', null, null, 1);
      } else if (Array.isArray(parsed.image)) {
        for (const item of parsed.image) {
          if (typeof item === 'string') {
            pushCandidate(item, 'structured_data', null, null, 1);
          }
        }
      } else if (parsed.image && typeof parsed.image === 'object' && parsed.image.url) {
        pushCandidate(parsed.image.url, 'structured_data', null, null, 1);
      }
    } catch {
      // Ignore malformed JSON-LD snippets
    }
  }

  if (candidates.length === 0) {
    return {
      primary_image_url: null,
      image_urls: [],
      image_width: null,
      image_height: null,
      image_source: null,
      image_observed_at: null,
    };
  }

  // Deduplicate by exact URL, keeping the highest-scoring metadata for each unique URL
  const bestByUrl = new Map<string, ImageCandidate>();
  for (const c of candidates) {
    const existing = bestByUrl.get(c.url);
    if (!existing || c.score > existing.score) {
      bestByUrl.set(c.url, {
        ...c,
        width: c.width ?? existing?.width ?? null,
        height: c.height ?? existing?.height ?? null,
      });
    }
  }

  // Also collapse multi-resolution variants of the SAME Etsy image asset ID ONLY for primary selection?
  // Note: Section 9 explicitly asks for `primary_image_url` to be the best-resolution valid product image URL
  // available on the card, and `image_urls` to hold deduplicated valid image URLs present on the card.
  const uniqueRanked = Array.from(bestByUrl.values()).sort(
    (a, b) => b.score - a.score || a.order - b.order
  );

  const primary = uniqueRanked[0]!;
  return {
    primary_image_url: primary.url,
    image_urls: uniqueRanked.map((c) => c.url),
    image_width: primary.width,
    image_height: primary.height,
    image_source: primary.source,
    image_observed_at: observedAtIso,
  };
}
