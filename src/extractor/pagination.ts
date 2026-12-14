import { parseEtsyUrl } from '../categories/url-builder';

export interface PaginationAnalysis {
  expectedPage: number;
  detectedPage: number | null;
  pageIdentityVerified: boolean;
  redirectedToPageOne: boolean;
  repeatedContentDetected: boolean;
  hasNextPage: boolean;
  maxDetectedPage: number | null;
  pageSignature: string;
  mismatchReason: string | null;
}

/**
 * Genuine Etsy pagination container selectors across `/search`, `/c/`, and `/market/` pages.
 * NEVER includes generic `.wt-action-group` (which matches top-of-page filter bars!).
 */
const PAGINATION_CONTAINER_SELECTORS = [
  '[data-clg-id="WtPagination"]',
  '[data-search-pagination]',
  'nav[aria-label*="Pagination" i]',
  'nav.search-pagination',
  '.search-pagination',
  '[data-appears-component-name*="pagination" i]',
].join(', ');

function extractPageNumFromElement(el: Element): number | null {
  const dataPage = el.getAttribute('data-page');
  if (dataPage && /^\d+$/.test(dataPage.trim())) {
    const n = Number.parseInt(dataPage.trim(), 10);
    if (n >= 1) return n;
  }

  const href = el.getAttribute('href');
  if (href) {
    const m = href.match(/[?&]page=(\d+)(?:&|#|$)/i);
    if (m?.[1]) {
      const n = Number.parseInt(m[1], 10);
      if (n >= 1) return n;
    }
  }

  const text = (el.textContent ?? '').trim();
  if (/^\d{1,4}$/.test(text)) {
    const n = Number.parseInt(text, 10);
    if (n >= 1) return n;
  }

  return null;
}

function isPaginationControlDisabled(el: Element): boolean {
  if (el.hasAttribute('disabled')) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  const cls = typeof el.className === 'string' ? el.className : '';
  if (/\b(wt-is-disabled|disabled|is-disabled)\b/i.test(cls)) return true;
  const parent = el.parentElement;
  if (parent) {
    if (parent.getAttribute('aria-disabled') === 'true') return true;
    const pCls = typeof parent.className === 'string' ? parent.className : '';
    if (/\b(wt-is-disabled|disabled|is-disabled)\b/i.test(pCls)) return true;
  }
  return false;
}

/**
 * Computes a compact, deterministic content fingerprint from the extracted listing IDs on a page
 * so we can detect silent server-side fallback where `?page=N` renders the exact same cards as `page=N-1`.
 */
export function computePageSignature(listingIds: string[]): string {
  const valid = listingIds.filter(Boolean);
  if (valid.length === 0) return '';
  // Order-preserving sample + set count catches both identical pages and re-rendered page 1
  const head = valid.slice(0, 12).join(',');
  const tail = valid.slice(-4).join(',');
  return `n=${valid.length}|h=${head}|t=${tail}`;
}

/**
 * Analyzes pagination DOM & actual URL to verify page identity, detect redirects to page 1,
 * detect repeated page content, and accurately determine `hasNextPage`.
 */
export function analyzePagination(options: {
  doc: Document;
  expectedPage: number;
  actualUrl: string;
  cardListingIds: string[];
  previousPageSignature?: string | null;
}): PaginationAnalysis {
  const { doc, expectedPage, actualUrl, cardListingIds, previousPageSignature } = options;
  const pageSignature = computePageSignature(cardListingIds);

  // 1. Validate URL is still a collection page (not redirected to detail `/listing/` or bare homepage `/`)
  let urlPageParam: number | null = null;
  let isCollectionPath = true;
  try {
    const parsed = new URL(actualUrl);
    const p = parsed.pathname.replace(/\/+$/, '');
    if (p === '' || p.startsWith('/listing/')) {
      isCollectionPath = false;
    }
    const rawPage = parsed.searchParams.get('page');
    if (rawPage && /^\d+$/.test(rawPage)) {
      urlPageParam = Number.parseInt(rawPage, 10);
    } else if (isCollectionPath) {
      urlPageParam = 1;
    }
    void parseEtsyUrl(actualUrl);
  } catch {
    isCollectionPath = false;
  }

  if (!isCollectionPath) {
    return {
      expectedPage,
      detectedPage: null,
      pageIdentityVerified: false,
      redirectedToPageOne: false,
      repeatedContentDetected: false,
      hasNextPage: false,
      maxDetectedPage: null,
      pageSignature,
      mismatchReason: `Unexpected non-collection URL: ${actualUrl}`,
    };
  }

  // 2. Inspect all genuine pagination containers in the document
  const containers = Array.from(doc.querySelectorAll(PAGINATION_CONTAINER_SELECTORS));

  let domActivePage: number | null = null;
  let maxDetectedPage: number | null = null;
  let hasNextByContainer = false;

  const inspectScope = (scope: ParentNode) => {
    // Active current page indicator
    const activeCandidates = Array.from(
      scope.querySelectorAll(
        '[aria-current="page"], .wt-is-selected, a.active, button.wt-is-selected, [data-current-page]'
      )
    );
    for (const activeEl of activeCandidates) {
      const currentAttr = activeEl.getAttribute('data-current-page');
      const n =
        currentAttr && /^\d+$/.test(currentAttr)
          ? Number.parseInt(currentAttr, 10)
          : extractPageNumFromElement(activeEl);
      if (n !== null) {
        domActivePage = n;
        break;
      }
    }

    // Track max page & check for target next page link (`expectedPage + 1`)
    const pageControls = Array.from(
      scope.querySelectorAll('a[href], button[data-page], [data-page]')
    );
    for (const ctrl of pageControls) {
      const pNum = extractPageNumFromElement(ctrl);
      if (pNum !== null) {
        if (maxDetectedPage === null || pNum > maxDetectedPage) {
          maxDetectedPage = pNum;
        }
        if (pNum === expectedPage + 1 && !isPaginationControlDisabled(ctrl)) {
          hasNextByContainer = true;
        }
      }

      const text = (ctrl.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const aria = (ctrl.getAttribute('aria-label') ?? '').toLowerCase();
      const rel = (ctrl.getAttribute('rel') ?? '').toLowerCase();
      if (
        (rel === 'next' || text === 'next' || text.startsWith('next ') || aria.includes('next')) &&
        !isPaginationControlDisabled(ctrl)
      ) {
        // Ensure `href` (if anchor) isn't pointing backwards or to `#` without data-page
        const href = ctrl.getAttribute('href') ?? '';
        if (href && href !== '#' && !href.startsWith('javascript:')) {
          hasNextByContainer = true;
        } else if (ctrl.hasAttribute('data-page')) {
          hasNextByContainer = true;
        }
      }
    }
  };

  for (const container of containers) {
    inspectScope(container);
  }

  // Fallback if Etsy changed pagination wrapper class/data-clg-id: check `<link rel="next">` or `a[href*="page=N+1"]`
  if (containers.length === 0) {
    const linkRelNext = doc.querySelector('link[rel="next"][href]');
    if (linkRelNext) {
      hasNextByContainer = true;
    }
    const explicitNextAnchors = Array.from(
      doc.querySelectorAll(
        `a[href*="page=${expectedPage + 1}"], a[data-page="${expectedPage + 1}"], button[data-page="${expectedPage + 1}"]`
      )
    );
    for (const el of explicitNextAnchors) {
      if (!isPaginationControlDisabled(el)) {
        hasNextByContainer = true;
        break;
      }
    }
  }

  const detectedPage = domActivePage ?? urlPageParam;

  const redirectedToPageOne =
    expectedPage > 1 &&
    ((domActivePage !== null && domActivePage === 1) ||
      (domActivePage === null && urlPageParam === 1));

  const repeatedContentDetected = Boolean(
    expectedPage > 1 &&
      previousPageSignature &&
      pageSignature.length > 0 &&
      pageSignature === previousPageSignature
  );

  let pageIdentityVerified = true;
  let mismatchReason: string | null = null;

  if (redirectedToPageOne) {
    pageIdentityVerified = false;
    mismatchReason = `Requested page ${expectedPage} redirected back to page 1`;
  } else if (domActivePage !== null && domActivePage !== expectedPage) {
    pageIdentityVerified = false;
    mismatchReason = `Pagination DOM indicates active page ${domActivePage}, expected ${expectedPage}`;
  } else if (urlPageParam !== null && urlPageParam !== expectedPage) {
    pageIdentityVerified = false;
    mismatchReason = `Actual URL page parameter (${urlPageParam}) does not match expected page (${expectedPage})`;
  } else if (repeatedContentDetected) {
    pageIdentityVerified = false;
    mismatchReason = `Page ${expectedPage} returned identical listing content signature as previous page`;
  }

  const hasNextPage =
    cardListingIds.length > 0 &&
    pageIdentityVerified &&
    hasNextByContainer &&
    (maxDetectedPage === null || expectedPage < maxDetectedPage || hasNextByContainer);

  return {
    expectedPage,
    detectedPage,
    pageIdentityVerified,
    redirectedToPageOne,
    repeatedContentDetected,
    hasNextPage,
    maxDetectedPage,
    pageSignature,
    mismatchReason,
  };
}
