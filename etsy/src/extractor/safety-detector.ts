export type SafetyBlockCode =
  | 'CAPTCHA_DETECTED'
  | 'HTTP_429_RATE_LIMIT'
  | 'HTTP_403_FORBIDDEN'
  | 'ACCESS_RESTRICTED'
  | 'AUTH_WALL';

export interface SafetyCheckResult {
  blocked: boolean;
  isCaptcha: boolean;
  code: SafetyBlockCode | null;
  message: string | null;
}

/**
 * Passively inspects a rendered document for CAPTCHA challenges, anti-bot gates,
 * HTTP 429/403 blocks, or access restrictions.
 * Never attempts to solve, click, or bypass any gate.
 */
export function detectPageSafetySignal(doc: Document): SafetyCheckResult {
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
        isCaptcha: true,
        code: 'CAPTCHA_DETECTED',
        message: `Detected anti-bot/CAPTCHA challenge element (${sel}). Collection halted immediately.`,
      };
    }
  }

  const titleText = (doc.title ?? '').trim().toLowerCase();
  const bodyText = (doc.body?.textContent ?? '').slice(0, 5000).toLowerCase();
  const hasListingCards = Boolean(
    doc.querySelector(
      '[data-listing-id], .v2-listing-card, [data-behat-listing-card], a[href*="/listing/"]'
    )
  );

  if (!hasListingCards) {
    if (
      titleText.includes('verify you are a human') ||
      titleText.includes('pardon our interruption') ||
      bodyText.includes('please verify you are a human') ||
      bodyText.includes('complete the security check') ||
      bodyText.includes('enable javascript and cookies to continue')
    ) {
      return {
        blocked: true,
        isCaptcha: true,
        code: 'CAPTCHA_DETECTED',
        message: 'Security verification / human check page detected. Collection halted.',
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
        isCaptcha: false,
        code: 'HTTP_429_RATE_LIMIT',
        message: 'HTTP 429 Too Many Requests detected. Collection halted to respect rate limits.',
      };
    }

    if (
      titleText.includes('403 forbidden') ||
      titleText.includes('access denied') ||
      bodyText.includes('access is temporarily restricted') ||
      bodyText.includes('ip address has been blocked') ||
      bodyText.includes('you have been blocked')
    ) {
      return {
        blocked: true,
        isCaptcha: false,
        code: 'HTTP_403_FORBIDDEN',
        message: 'HTTP 403 / Access Denied page detected. Collection halted.',
      };
    }

    if (
      (titleText.includes('sign in') || bodyText.includes('sign in to continue')) &&
      !bodyText.includes('search')
    ) {
      return {
        blocked: true,
        isCaptcha: false,
        code: 'AUTH_WALL',
        message: 'Mandatory authentication wall detected. Collection halted.',
      };
    }
  }

  return {
    blocked: false,
    isCaptcha: false,
    code: null,
    message: null,
  };
}
