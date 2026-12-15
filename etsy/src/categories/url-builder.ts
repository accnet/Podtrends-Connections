import type { SortMode, SourceType } from '../types/schemas';

/**
 * Verified Etsy URL sort query parameter values (`order=<param>`)
 */
export const ETSY_SORT_PARAM_MAP: Record<SortMode, string> = {
  relevancy: 'most_relevant',
  most_recent: 'date_desc',
  top_reviews: 'highest_reviews',
  lowest_price: 'price_asc',
  highest_price: 'price_desc',
};

const REVERSE_SORT_MAP: Record<string, SortMode> = {
  most_relevant: 'relevancy',
  relevancy: 'relevancy',
  date_desc: 'most_recent',
  most_recent: 'most_recent',
  highest_reviews: 'top_reviews',
  customer_reviews: 'top_reviews',
  price_asc: 'lowest_price',
  price_desc: 'highest_price',
};

/**
 * Builds an Etsy scan page URL with sort mode and 1-based page number.
 * Preserves existing query parameters (such as `q`, `explicit`, `ship_to`).
 */
export function buildEtsyScanUrl(
  baseUrl: string,
  sortMode: SortMode,
  pageNumber: number
): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }

  parsed.searchParams.set('order', ETSY_SORT_PARAM_MAP[sortMode]);

  if (pageNumber > 1) {
    parsed.searchParams.set('page', String(pageNumber));
  } else {
    parsed.searchParams.delete('page');
  }

  // Remove transient tracking hashes/params if user pasted a messy URL
  parsed.hash = '';
  parsed.searchParams.delete('ref');
  parsed.searchParams.delete('click_key');
  parsed.searchParams.delete('click_sum');

  return parsed.toString();
}

/**
 * Parses an Etsy URL to detect source_type, sort_mode, page_number, and category/query slug.
 */
export function parseEtsyUrl(rawUrl: string): {
  isEtsyDomain: boolean;
  sourceType: SourceType;
  sortMode: SortMode;
  pageNumber: number;
  slugOrQuery: string;
} {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const isEtsyDomain =
    host === 'www.etsy.com' ||
    host === 'etsy.com' ||
    host.endsWith('.etsy.com') ||
    host === 'localhost' ||
    host === '127.0.0.1';

  const pathname = parsed.pathname.replace(/\/+$/, '');
  let sourceType: SourceType = 'category';
  let slugOrQuery = '';

  if (pathname.startsWith('/search')) {
    sourceType = 'search';
    slugOrQuery = parsed.searchParams.get('q')?.trim() ?? 'search';
  } else if (pathname.startsWith('/market/')) {
    sourceType = 'market';
    slugOrQuery = pathname.replace(/^\/market\//, '');
  } else if (pathname.includes('/c/')) {
    const afterC = pathname.split('/c/')[1] ?? '';
    const segments = afterC.split('/').filter(Boolean);
    sourceType = segments.length > 1 ? 'subcategory' : 'category';
    slugOrQuery = segments.join('/');
  } else {
    slugOrQuery = pathname.replace(/^\//, '') || 'root';
  }

  const orderRaw = (parsed.searchParams.get('order') ?? '').toLowerCase();
  const sortMode: SortMode = REVERSE_SORT_MAP[orderRaw] ?? 'relevancy';

  const pageRaw = Number.parseInt(parsed.searchParams.get('page') ?? '1', 10);
  const pageNumber = Number.isFinite(pageRaw) && pageRaw >= 1 ? pageRaw : 1;

  return {
    isEtsyDomain,
    sourceType,
    sortMode,
    pageNumber,
    slugOrQuery,
  };
}

/** The sort a pasted address asks for with `order=`, or null when it names none. */
export function sortModeInUrl(rawUrl: string): SortMode | null {
  if (!URL.canParse(rawUrl)) return null;
  const order = new URL(rawUrl).searchParams.get('order')?.toLowerCase() ?? '';
  return Object.hasOwn(REVERSE_SORT_MAP, order) ? REVERSE_SORT_MAP[order]! : null;
}

/**
 * Extracts numeric Etsy listing ID from a listing URL, e.g.
 * https://www.etsy.com/listing/1684920312/vintage-cat-tshirt?click_key=...
 */
export function extractListingIdFromUrl(href: string): string | null {
  const directMatch = href.match(/\/listing\/(\d{6,15})(?:\/|\?|$)/i);
  if (directMatch?.[1]) {
    return directMatch[1];
  }
  try {
    const parsed = new URL(href, 'https://www.etsy.com');
    const nestedUrl =
      parsed.searchParams.get('url') ??
      parsed.searchParams.get('dest') ??
      parsed.searchParams.get('redirect');
    if (nestedUrl) {
      const nestedMatch = decodeURIComponent(nestedUrl).match(
        /\/listing\/(\d{6,15})(?:\/|\?|$)/i
      );
      if (nestedMatch?.[1]) {
        return nestedMatch[1];
      }
    }
    const paramListingId = parsed.searchParams.get('listing_id');
    if (paramListingId && /^\d{6,15}$/.test(paramListingId)) {
      return paramListingId;
    }
  } catch {
    // Ignore malformed hrefs
  }
  return null;
}

export function normalizeListingUrl(listingId: string, rawHref?: string | null): string {
  if (rawHref) {
    try {
      const parsed = new URL(rawHref, 'https://www.etsy.com');
      const match = parsed.pathname.match(/^(\/listing\/\d+(?:\/[^/?#]+)?)/);
      if (match?.[1]) {
        return `https://www.etsy.com${match[1]}`;
      }
    } catch {
      // Fallback below
    }
  }
  return `https://www.etsy.com/listing/${listingId}`;
}
