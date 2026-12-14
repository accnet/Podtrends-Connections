export type SafetyBlockCode =
  | 'CAPTCHA_DETECTED'
  | 'HTTP_429_RATE_LIMIT'
  | 'HTTP_403_FORBIDDEN'
  | 'ACCESS_RESTRICTED'
  | 'AUTH_WALL';

export interface SafetyCheckResult {
  blocked: boolean;
  code: SafetyBlockCode | null;
  message: string | null;
}

/**
 * Passively inspects a rendered document for CAPTCHA challenges, anti-bot gates,
 * HTTP 429/403 blocks, or access restrictions (Section 20 Compliance & Safety).
 * Never attempts to solve, click, or bypass any gate.
 */
export function detectPageSafetySignal(doc: Document): SafetyCheckResult {
  // 1. Check known CAPTCHA / challenge iframes & containers
  const captchaSelectors = [
    'iframe[src*="captcha.com"]',
    'iframe[src*="captcha-delivery.com"]',
    'iframe[src*="datadome"]',
    'iframe[src*="recaptcha"]',
    'iframe[src*="hcaptcha"]',
    'iframe[src*="challenges.cloudflare.com"]',
    '#captcha-box',
    '[data-captcha-container]',
    '#dd-captcha',
  ];

  for (const sel of captchaSelectors) {
    if (doc.querySelector(sel)) {
      return {
        blocked: true,
        code: 'CAPTCHA_DETECTED',
        message: `Detected anti-bot/CAPTCHA challenge element (${sel}). Collection paused immediately.`,
      };
    }
  }

  const titleText = (doc.title ?? '').trim().toLowerCase();
  const bodyText = (doc.body?.textContent ?? '').slice(0, 4000).toLowerCase();
  const hasListingCards = Boolean(
    doc.querySelector('[data-listing-id], .v2-listing-card, a[href*="/listing/"]')
  );

  // Only flag text-based block pages when normal listing cards are absent
  if (!hasListingCards) {
    if (
      titleText.includes('verify you are a human') ||
      titleText.includes('pardon our interruption') ||
      bodyText.includes('please verify you are a human') ||
      bodyText.includes('complete the security check')
    ) {
      return {
        blocked: true,
        code: 'CAPTCHA_DETECTED',
        message: 'Security verification / human check page detected. Collection paused.',
      };
    }

    if (
      titleText.includes('429') ||
      titleText.includes('too many requests') ||
      bodyText.includes('http error 429') ||
      bodyText.includes('too many requests') ||
      bodyText.includes('rate limit exceeded')
    ) {
      return {
        blocked: true,
        code: 'HTTP_429_RATE_LIMIT',
        message: 'HTTP 429 Too Many Requests detected. Pausing collector to respect rate limits.',
      };
    }

    if (
      titleText.includes('403 forbidden') ||
      titleText.includes('access denied') ||
      bodyText.includes('access is temporarily restricted') ||
      bodyText.includes('ip address has been blocked')
    ) {
      return {
        blocked: true,
        code: 'HTTP_403_FORBIDDEN',
        message: 'HTTP 403 / Access Denied page detected. Pausing collector.',
      };
    }
  }

  return {
    blocked: false,
    code: null,
    message: null,
  };
}
