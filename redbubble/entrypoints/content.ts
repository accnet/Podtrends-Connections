import { redbubbleAdapter } from '../src/adapters/redbubble/adapter';
import { extractRedbubblePageWithDiagnostics } from '../src/adapters/redbubble/extractor';
import type {
  ActionResponse,
  BackgroundRequest,
  ContentScriptRequest,
} from '../src/core/messaging';
import type {
  PageExtractionPayload,
  PageValidationResult,
} from '../src/types/models';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureLazyImageAttributesHydrated(): Promise<void> {
  const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('img'));
  const needsHydration = imgs.some((img) => {
    const src = img.getAttribute('src') || '';
    const dataSrc = img.getAttribute('data-src') || '';
    const srcset =
      img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
    return (!src || src.startsWith('data:image/')) && !dataSrc && !srcset;
  });

  if (!needsHydration) return;

  const originalY = window.scrollY;
  const maxScroll = Math.min(document.documentElement.scrollHeight, 6000);
  const step = Math.max(600, window.innerHeight);

  for (let y = step; y <= maxScroll; y += step) {
    window.scrollTo({ top: y, behavior: 'instant' as ScrollBehavior });
    await sleep(60);
  }
  window.scrollTo({ top: originalY, behavior: 'instant' as ScrollBehavior });
  await sleep(80);
}

/**
 * Waits until:
 * 1. URL + DOM pagination indicator match (`validation.valid` — guards against incomplete SPA pagination).
 * 2. Product cards exist outside site chrome (`observations.length > 0`).
 * 3. Grid fingerprint differs from `disallowFingerprint` (guards against reading previous page's stale DOM).
 * 4. Two consecutive polls ~180ms apart produce the exact same fingerprint (guards against half-mounted grids).
 */
async function waitForStableListingDom(options: {
  maxWaitMs?: number;
  expectedPage?: number;
  disallowFingerprint?: string;
} = {}): Promise<void> {
  const maxWaitMs = options.maxWaitMs ?? 5000;
  const start = Date.now();
  let nudgedScroll = false;
  let previousStableCandidateFp = '';

  while (Date.now() - start < maxWaitMs) {
    const currentUrl = new URL(window.location.href);
    const validation = redbubbleAdapter.validatePage(document, currentUrl);

    if (validation.blocked) {
      return;
    }

    if (!validation.isCollectibleListing) {
      return;
    }

    // Wait if DOM pagination pill hasn't caught up to URL page yet, or expectedPage hasn't arrived
    if (
      !validation.valid ||
      !validation.context ||
      (typeof options.expectedPage === 'number' &&
        validation.context.page !== options.expectedPage)
    ) {
      await sleep(200);
      continue;
    }

    const { observations, diagnostics } = extractRedbubblePageWithDiagnostics(
      document,
      validation.context,
    );

    if (
      observations.length > 0 &&
      (!options.disallowFingerprint ||
        diagnostics.domFingerprint !== options.disallowFingerprint)
    ) {
      if (diagnostics.domFingerprint === previousStableCandidateFp) {
        return;
      }
      previousStableCandidateFp = diagnostics.domFingerprint;
      await sleep(180);
      continue;
    }

    if (!nudgedScroll && Date.now() - start > 1400) {
      nudgedScroll = true;
      const y = window.scrollY;
      window.scrollTo({ top: y + 300, behavior: 'instant' as ScrollBehavior });
      await sleep(80);
      window.scrollTo({ top: y, behavior: 'instant' as ScrollBehavior });
    }

    await sleep(220);
  }
}

export default defineContentScript({
  matches: ['*://*.redbubble.com/*'],
  runAt: 'document_end',
  main() {
    let lastReportedHref = '';
    let lastExtractedPageNum: number | null = null;
    let lastExtractedFingerprint = '';
    let routeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const notifyPageReady = async (retryAttempt = 0) => {
      const currentHref = window.location.href;
      if (currentHref === lastReportedHref) return;

      await waitForStableListingDom({
        maxWaitMs: 4500,
        disallowFingerprint: lastExtractedFingerprint || undefined,
      });

      let validation: PageValidationResult;
      try {
        validation = redbubbleAdapter.validatePage(
          document,
          new URL(window.location.href),
        );
      } catch {
        return;
      }

      if (validation.valid || validation.blocked) {
        lastReportedHref = window.location.href;
      } else if (validation.isCollectibleListing && retryAttempt < 2) {
        // Listing grid is still hydrating after navigation; retry instead of locking lastReportedHref prematurely
        setTimeout(() => {
          void notifyPageReady(retryAttempt + 1);
        }, 1500);
        return;
      } else {
        lastReportedHref = window.location.href;
      }

      const msg: BackgroundRequest = {
        type: 'BG_CONTENT_PAGE_READY',
        url: window.location.href,
        validation,
      };
      try {
        chrome.runtime.sendMessage(msg, () => {
          void chrome.runtime.lastError;
        });
      } catch {
        // Ignore if extension context invalidated
      }
    };

    chrome.runtime.onMessage.addListener(
      (
        request: ContentScriptRequest,
        _sender,
        sendResponse: (
          res: ActionResponse<PageValidationResult | PageExtractionPayload>,
        ) => void,
      ) => {
        if (!request || typeof request !== 'object' || !('type' in request)) {
          return false;
        }

        if (request.type === 'CS_INSPECT_PAGE') {
          try {
            const url = new URL(window.location.href);
            const validation = redbubbleAdapter.validatePage(document, url);
            if (validation.valid && validation.context) {
              const count = redbubbleAdapter.extractObservations(
                document,
                validation.context,
              ).length;
              if (count === 0) {
                const collected = redbubbleAdapter.collectPage(document, url);
                sendResponse({ ok: true, data: collected.validation });
                return false;
              }
            }
            sendResponse({ ok: true, data: validation });
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return false;
        }

        if (request.type === 'CS_EXTRACT_PAGE') {
          (async () => {
            try {
              const currentUrl = new URL(window.location.href);
              const currentPageGuess = Number.parseInt(
                currentUrl.searchParams.get('page') || '1',
                10,
              );
              const effectiveDisallowFp =
                request.disallowFingerprint ??
                (lastExtractedPageNum !== null &&
                lastExtractedPageNum !== currentPageGuess &&
                lastExtractedFingerprint
                  ? lastExtractedFingerprint
                  : undefined);

              await waitForStableListingDom({
                maxWaitMs: 5000,
                expectedPage: request.expectedPage,
                disallowFingerprint: effectiveDisallowFp,
              });
              await ensureLazyImageAttributesHydrated();

              const payload = redbubbleAdapter.collectPage(
                document,
                new URL(window.location.href),
              );

              if (
                payload.validation.valid &&
                payload.observations.length > 0 &&
                payload.domDiagnostics
              ) {
                lastExtractedPageNum = payload.context.page;
                lastExtractedFingerprint = payload.domDiagnostics.domFingerprint;
              }

              sendResponse({ ok: true, data: payload });
            } catch (err) {
              sendResponse({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
          return true;
        }

        return false;
      },
    );

    const scheduleRouteCheck = () => {
      if (window.location.href === lastReportedHref) return;
      if (routeDebounceTimer) clearTimeout(routeDebounceTimer);
      routeDebounceTimer = setTimeout(() => {
        void notifyPageReady();
      }, 450);
    };

    window.addEventListener('popstate', scheduleRouteCheck);
    const observer = new MutationObserver(() => {
      if (window.location.href !== lastReportedHref) {
        scheduleRouteCheck();
      }
    });

    if (document.documentElement) {
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
    }

    void notifyPageReady();
  },
});
