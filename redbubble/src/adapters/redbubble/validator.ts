import type {
  BlockReason,
  PageContext,
  PageValidationResult,
} from '../../types/models';
import {
  extractCategoryAndQueryFromUrl,
  inferCountryFromCurrency,
  normalizeSortType,
  parsePriceAndCurrency,
  parseRedbubbleProductUrl,
} from './parsers';
import { extractRedbubbleNextPageUrl } from './extractor';

const DISALLOWED_PATH_PREFIXES = [
  '/i/',
  '/shop/ap/',
  '/shop/p/',
  '/cart',
  '/checkout',
  '/myaccount',
  '/account',
  '/auth',
  '/login',
  '/signup',
  '/portfolio',
];

export function isRedbubbleHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === 'redbubble.com' || host.endsWith('.redbubble.com');
}

export function isCollectibleListingPath(url: URL): boolean {
  const rawPath = url.pathname.toLowerCase();
  const normalizedPath = rawPath.replace(/^\/[a-z]{2}(?:-[a-z]{2,3})?(?=\/)/, '');

  if (normalizedPath === '/shop/trends' || normalizedPath === '/shop/trends/') {
    return false;
  }

  for (const prefix of DISALLOWED_PATH_PREFIXES) {
    if (normalizedPath.startsWith(prefix)) {
      return false;
    }
  }

  return (
    normalizedPath === '/shop' ||
    normalizedPath.startsWith('/shop/') ||
    normalizedPath.startsWith('/g/') ||
    normalizedPath.startsWith('/explore/') ||
    /^\/people\/[^/]+\/shop\/?$/.test(normalizedPath)
  );
}

export function detectPageBlock(doc: Document): {
  blocked: boolean;
  reason: BlockReason;
  message: string;
} {
  const title = (doc.title || '').trim();
  const html = doc.documentElement?.innerHTML || '';
  const bodyText = (doc.body?.textContent || '').trim();

  const hasCfDom = Boolean(
    doc.querySelector(
      '#challenge-running, #challenge-form, #cf-wrapper, #cf-please-wait, .cf-turnstile, script[src*="/cdn-cgi/challenge-platform/"], iframe[src*="challenges.cloudflare.com"]',
    ),
  );
  const hasCfScript = html.includes('window._cf_chl_opt') || html.includes('__cf_chl_');
  const hasCfTitle =
    /just a moment|attention required! \| cloudflare|checking your browser/i.test(title);

  if (hasCfDom || hasCfScript || hasCfTitle) {
    return {
      blocked: true,
      reason: 'cloudflare_challenge',
      message: 'Cloudflare security challenge detected. Collection stopped immediately.',
    };
  }

  const hasCaptchaDom = Boolean(
    doc.querySelector(
      '.g-recaptcha, .h-captcha, #px-captcha, iframe[src*="recaptcha"], iframe[src*="hcaptcha.com"], [data-testid*="captcha" i]',
    ),
  );
  if (hasCaptchaDom || /verify you are human|complete the security check/i.test(title)) {
    return {
      blocked: true,
      reason: 'captcha',
      message: 'CAPTCHA / human verification challenge detected. Collection stopped immediately.',
    };
  }

  const hasAnyProductAnchors = Array.from(
    doc.querySelectorAll('a[href*="/i/"], a[href*="/shop/ap/"], a[href*="/works/"]'),
  ).some((a) => parseRedbubbleProductUrl(a.getAttribute('href') || '') !== null);

  if (!hasAnyProductAnchors) {
    if (
      /429\s+too\s+many\s+requests|too\s+many\s+requests|rate\s+limit\s+exceeded/i.test(
        `${title}\n${bodyText.slice(0, 1500)}`,
      )
    ) {
      return {
        blocked: true,
        reason: 'rate_limited',
        message: 'Rate limiting (HTTP 429 / Too Many Requests) detected. Collection stopped.',
      };
    }

    if (
      /access\s+denied|403\s+forbidden|error\s+403|you don't have permission to access/i.test(
        `${title}\n${bodyText.slice(0, 1500)}`,
      )
    ) {
      return {
        blocked: true,
        reason: 'access_denied',
        message: 'Access Denied (HTTP 403) detected. Collection stopped.',
      };
    }
  }

  return { blocked: false, reason: null, message: '' };
}

function readDomActivePageNumber(doc: Document): number | null {
  const activeSelectors = [
    '[aria-current="page"]',
    '[data-testid*="pagination" i] [aria-current="true"]',
    'nav[aria-label*="pagination" i] [aria-current="true"]',
  ];

  for (const sel of activeSelectors) {
    const el = doc.querySelector(sel);
    const txt = el?.textContent?.trim() || '';
    if (/^\d+$/.test(txt)) {
      const parsed = Number.parseInt(txt, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }
  return null;
}

function readDomDeclaredPageSize(doc: Document, nextDataJsonStr: string): number | null {
  // 1. Check __NEXT_DATA__ for explicit pageSize / perPage
  if (nextDataJsonStr) {
    const m = nextDataJsonStr.match(/"(?:pageSize|perPage|resultsPerPage)"\s*:\s*(\d{2,3})/);
    if (m?.[1]) {
      const val = Number.parseInt(m[1], 10);
      if (val >= 10 && val <= 250) return val;
    }
  }

  // 2. Check visible result range header e.g. "Showing 1-84 of 10,000 results" or "1 – 90 of ..."
  const summaryNodes = Array.from(
    doc.querySelectorAll('[data-testid*="result-count" i], [data-testid*="results-summary" i]'),
  );
  for (const node of summaryNodes) {
    const txt = node.textContent?.trim() || '';
    const rangeMatch = txt.match(/\b1\s*[-–]\s*(\d{2,3})\s+of\b/i);
    if (rangeMatch?.[1]) {
      const val = Number.parseInt(rangeMatch[1], 10);
      if (val >= 10 && val <= 250) return val;
    }
  }

  return null;
}

export function extractRedbubblePageContext(doc: Document, url: URL): PageContext {
  const verifiedFields: string[] = [];
  const unverifiedFields: string[] = [];

  const domActivePage = readDomActivePageNumber(doc);
  let page = 1;
  const pageParam = url.searchParams.get('page');
  if (pageParam && /^\d+$/.test(pageParam)) {
    page = Math.max(1, Number.parseInt(pageParam, 10));
    verifiedFields.push('page');
  } else if (domActivePage !== null) {
    page = domActivePage;
    verifiedFields.push('page');
  } else {
    page = 1;
    verifiedFields.push('page');
  }

  const { category, query, localeCountryHint } = extractCategoryAndQueryFromUrl(url);
  verifiedFields.push('category');

  let sortType = '';
  const urlSort = url.searchParams.get('sortOrder') || url.searchParams.get('sort') || '';
  if (urlSort) {
    sortType = normalizeSortType(urlSort);
    verifiedFields.push('sort_type');
  } else {
    const sortSelect = doc.querySelector<HTMLSelectElement>(
      'select[name*="sort" i], select[id*="sort" i], [data-testid*="sort" i] select',
    );
    if (sortSelect && sortSelect.value) {
      sortType = normalizeSortType(sortSelect.value);
      verifiedFields.push('sort_type');
    } else {
      const sortTrigger = doc.querySelector(
        '[data-testid*="sort" i] [aria-selected="true"], [data-testid*="sort" i] [aria-pressed="true"], [data-testid="ds-sort-dropdown"] button',
      );
      if (sortTrigger?.textContent) {
        sortType = normalizeSortType(sortTrigger.textContent);
        if (sortType) verifiedFields.push('sort_type');
      }
    }
  }

  let nextDataCountry = '';
  let nextDataCurrency = '';
  let nextDataSort = '';
  let nextDataJsonSlice = '';
  const nextDataEl = doc.getElementById('__NEXT_DATA__');
  if (nextDataEl?.textContent) {
    try {
      const parsed = JSON.parse(nextDataEl.textContent) as Record<string, unknown>;
      nextDataJsonSlice = JSON.stringify(parsed).slice(0, 30000);
      const countryMatch = nextDataJsonSlice.match(
        /"(?:countryCode|userCountry|country)"\s*:\s*"([A-Z]{2})"/,
      );
      if (countryMatch?.[1]) nextDataCountry = countryMatch[1];
      const currencyMatch = nextDataJsonSlice.match(
        /"(?:currencyCode|currency)"\s*:\s*"([A-Z]{3})"/,
      );
      if (currencyMatch?.[1]) nextDataCurrency = currencyMatch[1];
      const sortMatch = nextDataJsonSlice.match(/"sortOrder"\s*:\s*"([a-zA-Z_-]+)"/);
      if (sortMatch?.[1]) nextDataSort = normalizeSortType(sortMatch[1]);
    } catch {
      // Ignore malformed script tag
    }
  }

  const domDeclaredPageSize = readDomDeclaredPageSize(doc, nextDataJsonSlice);

  if (!sortType && nextDataSort) {
    sortType = nextDataSort;
    verifiedFields.push('sort_type');
  }

  if (!sortType) {
    sortType = 'unknown';
    unverifiedFields.push('sort_type');
  }

  let country = '';
  let currency = '';

  const countryAttrEl = doc.querySelector(
    '[data-country-code], [data-testid*="country" i], button[aria-label*="country" i], button[aria-label*="location" i]',
  );
  const explicitCountryCode =
    countryAttrEl?.getAttribute('data-country-code') ||
    countryAttrEl?.textContent?.trim().match(/\b([A-Z]{2})\b/)?.[1] ||
    '';

  if (explicitCountryCode && /^[A-Z]{2}$/.test(explicitCountryCode)) {
    country = explicitCountryCode;
    verifiedFields.push('country');
  } else if (nextDataCountry) {
    country = nextDataCountry;
    verifiedFields.push('country');
  } else if (localeCountryHint) {
    country = localeCountryHint;
    verifiedFields.push('country');
  }

  const currencyMeta =
    doc
      .querySelector('meta[property="og:price:currency"], meta[property="product:price:currency"]')
      ?.getAttribute('content')
      ?.trim()
      .toUpperCase() || '';
  const currencyBtnText =
    doc
      .querySelector('[data-testid*="currency" i], button[aria-label*="currency" i]')
      ?.textContent?.trim() || '';
  const currencyCodeMatch = currencyBtnText.match(
    /\b(USD|CAD|AUD|EUR|GBP|NZD|JPY|CHF|SEK|PLN|MXN|SGD)\b/,
  );

  if (currencyMeta && /^[A-Z]{3}$/.test(currencyMeta)) {
    currency = currencyMeta;
    verifiedFields.push('currency');
  } else if (currencyCodeMatch?.[1]) {
    currency = currencyCodeMatch[1];
    verifiedFields.push('currency');
  } else if (nextDataCurrency) {
    currency = nextDataCurrency;
    verifiedFields.push('currency');
  } else {
    const priceNode = doc.querySelector('[data-testid*="price" i], [class*="price" i]');
    if (priceNode?.textContent) {
      const sampled = parsePriceAndCurrency(priceNode.textContent);
      if (sampled.currency) {
        currency = sampled.currency;
        verifiedFields.push('currency');
      }
    }
  }

  if (!country && currency) {
    const inferred = inferCountryFromCurrency(currency);
    if (inferred) {
      country = inferred;
      unverifiedFields.push('country');
    }
  }

  if (!country) {
    country = 'unknown';
    if (!unverifiedFields.includes('country')) {
      unverifiedFields.push('country');
    }
  }

  if (!currency) {
    currency = 'USD';
    unverifiedFields.push('currency');
  }

  const nextPageUrl = extractRedbubbleNextPageUrl(doc, url, page + 1);
  const includeMatureParam = url.searchParams.get('includeMatureContent');
  const includeMatureContent =
    includeMatureParam?.toLowerCase() === 'true' || includeMatureParam === '1';

  return {
    source: 'redbubble',
    url: url.href,
    isTrendingPage: sortType === 'trending',
    country,
    currency,
    category,
    query,
    sort_type: sortType,
    include_mature_content: includeMatureContent,
    page,
    domActivePage,
    domDeclaredPageSize,
    hasNextPage: nextPageUrl !== null,
    verifiedFields,
    unverifiedFields,
  };
}

export function validateRedbubblePage(
  doc: Document,
  url: URL,
): PageValidationResult {
  if (!isRedbubbleHost(url)) {
    return {
      valid: false,
      isSupportedMarketplace: false,
      isCollectibleListing: false,
      isTrending: false,
      blocked: false,
      blockReason: 'invalid_page',
      message: 'Current tab is not a Redbubble page.',
      context: null,
    };
  }

  const blockCheck = detectPageBlock(doc);
  if (blockCheck.blocked) {
    return {
      valid: false,
      isSupportedMarketplace: true,
      isCollectibleListing: false,
      isTrending: false,
      blocked: true,
      blockReason: blockCheck.reason,
      message: blockCheck.message,
      context: null,
    };
  }

  if (!isCollectibleListingPath(url)) {
    const normalizedPath = url.pathname
      .toLowerCase()
      .replace(/^\/[a-z]{2}(?:-[a-z]{2,3})?(?=\/)/, '');
    const isTrendsHub =
      normalizedPath === '/shop/trends' || normalizedPath === '/shop/trends/';

    return {
      valid: false,
      isSupportedMarketplace: true,
      isCollectibleListing: false,
      isTrending: false,
      blocked: false,
      blockReason: 'invalid_page',
      message: isTrendsHub
        ? 'This is the Redbubble Trends keyword hub (/shop/trends). Click a trending topic or click "Open Trending Grid" below to collect products.'
        : 'Open a Redbubble Shop / Trending listing page (product detail pages are excluded by design).',
      context: null,
    };
  }

  const context = extractRedbubblePageContext(doc, url);

  // Verify URL page number matches DOM pagination active page indicator when present
  if (
    context.domActivePage !== null &&
    context.domActivePage !== context.page
  ) {
    return {
      valid: false,
      isSupportedMarketplace: true,
      isCollectibleListing: true,
      isTrending: context.isTrendingPage,
      blocked: false,
      blockReason: 'stale_dom',
      message: `Pagination mismatch: URL requests page ${context.page} while DOM pagination is still on page ${context.domActivePage} (SPA transition in progress).`,
      context,
    };
  }

  const message = context.isTrendingPage
    ? `Redbubble Trending ready (${context.category}, page ${context.page}).`
    : `Redbubble listing detected (sort: ${context.sort_type}). Switch sortOrder=trending for Trending research or capture as ${context.sort_type}.`;

  return {
    valid: true,
    isSupportedMarketplace: true,
    isCollectibleListing: true,
    isTrending: context.isTrendingPage,
    blocked: false,
    blockReason: null,
    message,
    context,
  };
}
