import {
  extractAdsFromDocument,
  type ExtractionContext,
  type PageExtractionResult,
} from '../extractor/page-extractor';

export interface ContentExtractRequest {
  type: 'ETSY_ADS_EXTRACT_PAGE';
  context: ExtractionContext;
  settleDelayMs?: number;
  scrollForLazyCards?: boolean;
}

export type ContentExtractResponse =
  | { ok: true; result: PageExtractionResult }
  | { ok: false; error: string };

async function waitForDomReadinessAndSettle(
  settleDelayMs: number,
  scrollForLazyCards: boolean
): Promise<void> {
  // Wait up to 3.5s if client-rendered `/search` grid has not mounted listing cards or empty banner yet
  const maxWaitMs = Math.max(1200, Math.min(4000, settleDelayMs * 2));
  const start = Date.now();

  while (Date.now() - start < maxWaitMs) {
    const hasCardsOrBanner = Boolean(
      document.querySelector(
        '.v2-listing-card, [data-listing-id], [data-behat-listing-card], [data-empty-results], #captcha-box, iframe[src*="captcha"]'
      )
    );
    if (hasCardsOrBanner) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  if (scrollForLazyCards && typeof window !== 'undefined' && document.body) {
    const totalHeight = Math.min(document.body.scrollHeight || 3500, 7500);
    const steps = 4;
    for (let i = 1; i <= steps; i++) {
      window.scrollTo({
        top: Math.floor((totalHeight * i) / steps),
        behavior: 'instant' as ScrollBehavior,
      });
      await new Promise((r) =>
        setTimeout(r, Math.max(120, Math.floor(settleDelayMs / (steps + 1))))
      );
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }

  if (settleDelayMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(settleDelayMs, 2500)));
  }
}

export default defineContentScript({
  matches: ['https://www.etsy.com/*', 'https://*.etsy.com/*'],
  runAt: 'document_idle',
  main() {
    const api =
      (globalThis as unknown as { browser?: typeof chrome; chrome?: typeof chrome }).browser ??
      chrome;

    api.runtime.onMessage.addListener(
      (
        rawMessage: unknown,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (res: ContentExtractResponse) => void
      ) => {
        const msg = rawMessage as Partial<ContentExtractRequest> | null;
        if (!msg || msg.type !== 'ETSY_ADS_EXTRACT_PAGE' || !msg.context) {
          return false;
        }

        const settleDelayMs = msg.settleDelayMs ?? 800;
        const scrollForLazyCards = msg.scrollForLazyCards ?? true;

        waitForDomReadinessAndSettle(settleDelayMs, scrollForLazyCards)
          .then(() => {
            const contextWithActualUrl: ExtractionContext = {
              ...msg.context!,
              actualUrl: window.location.href,
            };
            const result = extractAdsFromDocument(document, contextWithActualUrl);
            sendResponse({ ok: true, result });
          })
          .catch((err: unknown) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });

        return true;
      }
    );
  },
});
