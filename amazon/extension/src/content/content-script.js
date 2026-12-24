/**
 * Content Script injected into Amazon US Best Sale / Search / Category pages (and local mock server).
 * Dynamically imports the shared V1 ES module listing parser.
 */

(function initAmazonCollectorContentScript() {
  if (window.__AMAZON_COLLECTOR_CS_LOADED__) {
    return;
  }
  window.__AMAZON_COLLECTOR_CS_LOADED__ = true;

  let parserModulePromise = null;

  function loadListingParser() {
    if (!parserModulePromise) {
      const url = chrome.runtime.getURL('src/shared/parsers/listing-parser.js');
      parserModulePromise = import(url);
    }
    return parserModulePromise;
  }

  async function waitForListingDomReady(timeoutMs = 4500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hasCards = Boolean(
        document.querySelector(
          '[data-component-type="s-search-result"], .s-result-item[data-asin], #gridItemRoot, .zg-grid-general-faceout[data-asin], li.octopus-pc-item'
        )
      );
      const hasChallenge = Boolean(
        document.querySelector('form[action*="validateCaptcha"], #captchacharacters')
      );
      const hasNoResults = Boolean(
        document.querySelector('.s-no-outline, [data-component-type="s-ZeroResults"]')
      );

      if (hasCards || hasChallenge || hasNoResults) {
        return;
      }
      if (document.readyState === 'complete') {
        await new Promise((r) => setTimeout(r, 120));
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === 'CS_PING') {
      sendResponse({
        ok: true,
        url: window.location.href,
        title: document.title,
        readyState: document.readyState,
      });
      return false;
    }

    if (message.type === 'CS_READ_ZIPCODE') {
      (async () => {
        try {
          const { detectDeliveryZipcode } = await loadListingParser();
          sendResponse({ ok: true, zipcode: detectDeliveryZipcode(document), url: window.location.href });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || String(err) });
        }
      })();
      return true;
    }

    if (message.type === 'CS_EXTRACT_LISTINGS') {
      (async () => {
        try {
          await waitForListingDomReady(message.waitReadyMs ?? 3500);
          const { parseListingDocument } = await loadListingParser();
          const parsed = parseListingDocument(document, {
            pageUrl: window.location.href,
            crawlTime: new Date().toISOString(),
            crawlProfileKey: message.crawlProfileKey || '',
            overridePageNumber: message.overridePageNumber || null,
          });
          sendResponse({
            success: true,
            data: parsed,
          });
        } catch (err) {
          sendResponse({
            success: false,
            error: err?.message || String(err),
          });
        }
      })();
      return true;
    }

    return false;
  });
})();
