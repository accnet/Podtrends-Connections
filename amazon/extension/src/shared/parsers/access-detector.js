/**
 * Detects CAPTCHA, HTTP 429, HTTP 403, HTTP 503 throttling, and Robot Check pages.
 * Strictly used to pause collection immediately and notify the user — NEVER to bypass.
 */

import { ACCESS_SIGNAL } from '../constants.js';

const CAPTCHA_MARKERS = [
  '/errors/validatecaptcha',
  'captchacharacters',
  'type the characters you see in this image',
  'enter the characters you see below',
];

const ROBOT_MARKERS = [
  'sorry, we just need to make sure you\'re not a robot',
  'not a robot',
];

/**
 * Amazon's notice to robots, in an HTML comment. Block pages carry it, but so does the plain "Page Not Found" page of a
 * deleted product (2026-12-29, B0BPYQCGZN: HTTP 404), where it says nothing about a block.
 */
const AUTOMATION_NOTICE_MARKERS = [
  'api-services-support@amazon.com',
  'automated access to amazon data',
];

const ACCESS_DENIED_MARKERS = [
  '<h1>access denied</h1>',
  '<title>access denied</title>',
  'request blocked',
  'you don\'t have permission to access',
];

function isCheckpointUrl(url) {
  try {
    return /^\/checkpoint(?:\/|$)/i.test(new URL(String(url || '')).pathname);
  } catch (_) {
    return false;
  }
}

/**
 * Inspects HTTP status, final URL, raw HTML string, and/or parsed Document
 * for access restrictions or rate-limiting signals.
 */
export function detectAccessRestriction({
  httpStatus = 200,
  url = '',
  html = '',
  doc = null,
} = {}) {
  if (httpStatus === 429) {
    return {
      restricted: true,
      signal: ACCESS_SIGNAL.HTTP_429,
      reason: 'HTTP 429 Too Many Requests',
    };
  }

  if (httpStatus === 403) {
    return {
      restricted: true,
      signal: ACCESS_SIGNAL.HTTP_403,
      reason: 'HTTP 403 Forbidden / Access Denied',
    };
  }

  const lowerUrl = String(url || '').toLowerCase();
  if (lowerUrl.includes('/errors/validatecaptcha') || lowerUrl.includes('validatecaptcha')) {
    return {
      restricted: true,
      signal: ACCESS_SIGNAL.CAPTCHA_PAGE,
      reason: 'Redirected to Amazon CAPTCHA validation page',
    };
  }

  // Amazon also answers a request with a redirect to `/checkpoint/continue?token=...`: a CAPTCHA page without the
  // `validateCaptcha` form (seen on 2026-12-24 at page 13 of Best Sellers MAIN).
  if (isCheckpointUrl(url)) {
    return {
      restricted: true,
      signal: ACCESS_SIGNAL.CAPTCHA_PAGE,
      reason: 'Redirected to an Amazon checkpoint (CAPTCHA) page',
    };
  }

  let sampleText = '';
  let titleText = '';

  if (doc) {
    titleText = (doc.title || '').toLowerCase();
    if (
      doc.querySelector('form[action*="validateCaptcha"]') ||
      doc.querySelector('#captchacharacters') ||
      doc.querySelector('input[name="amzn-r"][value]') && doc.querySelector('img[src*="captcha"]')
    ) {
      return {
        restricted: true,
        signal: ACCESS_SIGNAL.CAPTCHA_PAGE,
        reason: 'CAPTCHA challenge form detected in DOM',
      };
    }
    const bodyText = doc.body ? doc.body.textContent || '' : '';
    sampleText = (titleText + ' ' + bodyText.slice(0, 12000)).toLowerCase();
  } else if (html) {
    // Only need to inspect first ~25KB for challenge/error pages unless page is very small
    sampleText = String(html).slice(0, 30000).toLowerCase();
    const titleMatch = sampleText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    titleText = titleMatch ? titleMatch[1].trim() : '';
  }

  if (titleText.includes('robot check')) {
    return {
      restricted: true,
      signal: ACCESS_SIGNAL.ROBOT_CHECK,
      reason: 'Amazon Robot Check page title detected',
    };
  }

  // Only inspect short/non-product bodies or explicit CAPTCHA forms so normal book descriptions
  // mentioning the word "robot" never cause false positives!
  const hasRealAmazonShell = doc
    ? Boolean(
        doc.querySelector('#dp, #dp-container, #ppd, #search, .s-main-slot, #zg, #zg-right-col')
      )
    : /id=["'](?:dp|dp-container|ppd|search|zg|zg-right-col)["']|class=["'][^"']*s-main-slot/i.test(
        html
      );

  if (!hasRealAmazonShell) {
    for (const marker of CAPTCHA_MARKERS) {
      if (sampleText.includes(marker)) {
        return {
          restricted: true,
          signal: ACCESS_SIGNAL.CAPTCHA_PAGE,
          reason: `CAPTCHA challenge detected (${marker})`,
        };
      }
    }

    const isMissingPage = httpStatus === 404 || titleText.trim() === 'page not found';
    const robotMarkers = isMissingPage ? ROBOT_MARKERS : [...ROBOT_MARKERS, ...AUTOMATION_NOTICE_MARKERS];
    for (const marker of robotMarkers) {
      if (sampleText.includes(marker)) {
        return {
          restricted: true,
          signal: ACCESS_SIGNAL.ROBOT_CHECK,
          reason: `Automated access block detected (${marker})`,
        };
      }
    }

    for (const marker of ACCESS_DENIED_MARKERS) {
      if (sampleText.includes(marker)) {
        return {
          restricted: true,
          signal: ACCESS_SIGNAL.ACCESS_DENIED_BODY,
          reason: `Access denied page detected (${marker})`,
        };
      }
    }
  }

  if (httpStatus === 503) {
    const isDogPage =
      sampleText.includes('dogs of amazon') ||
      sampleText.includes('sorry! something went wrong');
    return {
      restricted: true,
      signal: isDogPage ? ACCESS_SIGNAL.DOG_ERROR_PAGE : ACCESS_SIGNAL.HTTP_503_THROTTLE,
      reason: isDogPage
        ? 'HTTP 503 Amazon throttle / error dog page'
        : 'HTTP 503 Service Unavailable (rate-limit / overload)',
    };
  }

  return {
    restricted: false,
    signal: ACCESS_SIGNAL.NONE,
    reason: null,
  };
}
