/**
 * Background Detail Collection Strategies for Chrome Manifest V3:
 *
 * 1. `sw_fetch_offscreen` (Primary):
 *    Service Worker performs lightweight HTML-only `fetch()` (no sub-resources, no images,
 *    no JS execution, no tab creation) and delegates HTML parsing to a single persistent
 *    Offscreen Document (`DOMParser`).
 *
 * 2. `offscreen_fetch` (Zero-HTML-IPC Variant):
 *    Service Worker coordinates queue and dispatches URL to the Offscreen Document, which
 *    fetches and parses inside one renderer process and returns compact JSON (~1.5 KB).
 *
 * 3. `background_tab` (Control Baseline):
 *    Opens an inactive background browser tab (`chrome.tabs.create({ active: false })`),
 *    extracts detail DOM via content script, and closes the tab. Used strictly as a
 *    benchmark control baseline when explicitly selected.
 */

import { DETAIL_STRATEGY } from '../shared/constants.js';
import { detectAccessRestriction } from '../shared/parsers/access-detector.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const textEncoder = new TextEncoder();

let offscreenCreationPromise = null;
let offscreenReady = false;

export async function ensureOffscreenDocument() {
  // Always await an in-progress creation + readiness handshake BEFORE checking hasDocument()!
  if (offscreenCreationPromise) {
    await offscreenCreationPromise;
    return;
  }

  if (offscreenReady && chrome.offscreen?.hasDocument) {
    const exists = await chrome.offscreen.hasDocument();
    if (exists) return;
    offscreenReady = false;
  }

  offscreenCreationPromise = (async () => {
    let alreadyExists = false;
    if (chrome.offscreen?.hasDocument) {
      alreadyExists = await chrome.offscreen.hasDocument();
    } else if (typeof clients !== 'undefined' && clients.matchAll) {
      const matched = await clients.matchAll();
      const targetUrl = chrome.runtime.getURL(OFFSCREEN_URL);
      alreadyExists = matched.some((c) => c.url === targetUrl);
    }

    if (!alreadyExists) {
      try {
        await chrome.offscreen.createDocument({
          url: OFFSCREEN_URL,
          reasons: ['DOM_PARSER'],
          justification: 'Parse Amazon product detail HTML strings into structured JSON via DOMParser.',
        });
      } catch (err) {
        if (!/Only a single offscreen document/i.test(err?.message || '')) {
          throw err;
        }
      }
    }

    // Wait until offscreen.js ES module finishes loading and registers its runtime.onMessage listener!
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      try {
        const ping = await chrome.runtime.sendMessage({
          target: 'offscreen-parser',
          type: 'OFFSCREEN_PING',
        });
        if (ping && ping.success) {
          offscreenReady = true;
          return;
        }
      } catch (_) {
        // Module still initializing
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('Offscreen parser failed readiness handshake');
  })().finally(() => {
    offscreenCreationPromise = null;
  });

  await offscreenCreationPromise;
}

export async function closeOffscreenDocumentSafe() {
  offscreenReady = false;
  try {
    if (chrome.offscreen?.hasDocument) {
      const exists = await chrome.offscreen.hasDocument();
      if (!exists) return;
    }
    await chrome.offscreen.closeDocument();
  } catch (_) {
    // Ignore if already closed
  }
}

/**
 * Strategy 1: Service Worker `fetch()` + Offscreen Document `DOMParser`.
 */
export async function executeSwFetchOffscreenStrategy({ url, asin, timeoutMs = 15000, externalSignal }) {
  const t0 = performance.now();
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });

    const html = await response.text();
    const tFetched = performance.now();
    const responseBytes = textEncoder.encode(html).byteLength;
    const httpStatus = response.status;
    const finalUrl = response.url || url;

    // Fast pre-check for HTTP 429 / 403 / 503 / CAPTCHA before IPC if non-200
    const quickAccess = detectAccessRestriction({
      httpStatus,
      url: finalUrl,
      html,
    });

    if (quickAccess.restricted) {
      return {
        ok: false,
        restricted: true,
        accessSignal: quickAccess.signal,
        httpStatus,
        responseBytes,
        fetchTimeMs: round2(tFetched - t0),
        parseTimeMs: 0,
        responseTimeMs: round2(performance.now() - t0),
        parsed: null,
        errorReason: quickAccess.reason,
        transient: false,
      };
    }

    if (httpStatus < 200 || httpStatus >= 300) {
      const transient = httpStatus === 500 || httpStatus === 502 || httpStatus === 504 || httpStatus === 408;
      return {
        ok: false,
        restricted: false,
        accessSignal: null,
        httpStatus,
        responseBytes,
        fetchTimeMs: round2(tFetched - t0),
        parseTimeMs: 0,
        responseTimeMs: round2(performance.now() - t0),
        parsed: null,
        errorReason: `HTTP ${httpStatus}`,
        transient,
      };
    }

    await ensureOffscreenDocument();
    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen-parser',
      type: 'OFFSCREEN_PARSE_DETAIL',
      html,
      httpStatus,
      url: finalUrl,
      asin,
    });

    const totalMs = round2(performance.now() - t0);
    if (!offscreenResp || !offscreenResp.success) {
      return {
        ok: false,
        restricted: false,
        accessSignal: null,
        httpStatus,
        responseBytes,
        fetchTimeMs: round2(tFetched - t0),
        parseTimeMs: 0,
        responseTimeMs: totalMs,
        parsed: null,
        errorReason: offscreenResp?.error || 'Offscreen DOMParser failure',
        transient: false,
      };
    }

    const parsed = offscreenResp.parsed;
    if (parsed.restricted) {
      return {
        ok: false,
        restricted: true,
        accessSignal: parsed.accessSignal,
        httpStatus,
        responseBytes,
        fetchTimeMs: round2(tFetched - t0),
        parseTimeMs: offscreenResp.parseTimeMs || 0,
        responseTimeMs: totalMs,
        parsed: null,
        errorReason: parsed.errorReason || 'Access restriction detected in parsed DOM',
        transient: false,
        memory: offscreenResp.memory || null,
      };
    }

    return {
      ok: true,
      restricted: false,
      accessSignal: null,
      httpStatus,
      responseBytes,
      fetchTimeMs: round2(tFetched - t0),
      parseTimeMs: offscreenResp.parseTimeMs || 0,
      responseTimeMs: totalMs,
      parsed,
      errorReason: null,
      transient: false,
      memory: offscreenResp.memory || null,
    };
  } catch (err) {
    const totalMs = round2(performance.now() - t0);
    const wasExternalStop = Boolean(externalSignal?.aborted);
    const isTimeout = !wasExternalStop && (err?.name === 'AbortError' || /aborted/i.test(err?.message || ''));
    return {
      ok: false,
      restricted: false,
      accessSignal: null,
      httpStatus: isTimeout ? 'TIMEOUT' : 'NET_ERR',
      responseBytes: 0,
      fetchTimeMs: totalMs,
      parseTimeMs: 0,
      responseTimeMs: totalMs,
      parsed: null,
      errorReason: wasExternalStop
        ? 'Aborted by job stop'
        : isTimeout
          ? `Timeout after ${timeoutMs}ms`
          : err?.message || 'Network fetch error',
      transient: !wasExternalStop,
      abortedByStop: wasExternalStop,
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Strategy 2: Offscreen Direct `fetch()` + `DOMParser` (avoids copying large HTML string over IPC).
 */
export async function executeOffscreenFetchStrategy({ url, asin, timeoutMs = 15000, externalSignal }) {
  const t0 = performance.now();
  if (externalSignal?.aborted) {
    return {
      ok: false,
      restricted: false,
      httpStatus: 'ABORTED',
      responseBytes: 0,
      responseTimeMs: 0,
      parsed: null,
      errorReason: 'Aborted by job stop',
      transient: false,
      abortedByStop: true,
    };
  }

  await ensureOffscreenDocument();
  const resp = await chrome.runtime.sendMessage({
    target: 'offscreen-parser',
    type: 'OFFSCREEN_FETCH_AND_PARSE_DETAIL',
    url,
    asin,
    timeoutMs,
  });

  if (!resp || !resp.success) {
    return {
      ok: false,
      restricted: false,
      accessSignal: null,
      httpStatus: resp?.isTimeout ? 'TIMEOUT' : 'NET_ERR',
      responseBytes: 0,
      fetchTimeMs: resp?.responseTimeMs || round2(performance.now() - t0),
      parseTimeMs: 0,
      responseTimeMs: resp?.responseTimeMs || round2(performance.now() - t0),
      parsed: null,
      errorReason: resp?.error || 'Offscreen fetch error',
      transient: true,
      memory: resp?.memory || null,
    };
  }

  const parsed = resp.parsed;
  if (parsed?.restricted) {
    return {
      ok: false,
      restricted: true,
      accessSignal: parsed.accessSignal,
      httpStatus: resp.httpStatus,
      responseBytes: resp.responseBytes || 0,
      fetchTimeMs: resp.fetchTimeMs || 0,
      parseTimeMs: resp.parseTimeMs || 0,
      responseTimeMs: resp.responseTimeMs || round2(performance.now() - t0),
      parsed: null,
      errorReason: parsed.errorReason || 'Access restricted',
      transient: false,
      memory: resp.memory || null,
    };
  }

  if (resp.httpStatus < 200 || resp.httpStatus >= 300) {
    const transient = [408, 500, 502, 504].includes(resp.httpStatus);
    return {
      ok: false,
      restricted: false,
      accessSignal: null,
      httpStatus: resp.httpStatus,
      responseBytes: resp.responseBytes || 0,
      fetchTimeMs: resp.fetchTimeMs || 0,
      parseTimeMs: resp.parseTimeMs || 0,
      responseTimeMs: resp.responseTimeMs || round2(performance.now() - t0),
      parsed: null,
      errorReason: `HTTP ${resp.httpStatus}`,
      transient,
      memory: resp.memory || null,
    };
  }

  return {
    ok: true,
    restricted: false,
    accessSignal: null,
    httpStatus: resp.httpStatus,
    responseBytes: resp.responseBytes || 0,
    fetchTimeMs: resp.fetchTimeMs || 0,
    parseTimeMs: resp.parseTimeMs || 0,
    responseTimeMs: resp.responseTimeMs || round2(performance.now() - t0),
    parsed,
    errorReason: null,
    transient: false,
    memory: resp.memory || null,
  };
}

/**
 * Strategy 3: Inactive Background Tab (`chrome.tabs.create({ active: false })`) — Control Baseline.
 */
export async function executeBackgroundTabStrategy({ url, asin, timeoutMs = 20000, externalSignal }) {
  const t0 = performance.now();
  let tabId = null;

  try {
    if (externalSignal?.aborted) {
      throw new Error('Aborted by job stop');
    }

    const tab = await chrome.tabs.create({ url, active: false });
    tabId = tab.id;

    // Wait for tab load complete or timeout
    await waitForTabComplete(tabId, timeoutMs, externalSignal);

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        html: document.documentElement ? document.documentElement.outerHTML : '',
        finalUrl: window.location.href,
      }),
    });

    const html = result?.html || '';
    const finalUrl = result?.finalUrl || url;
    const tLoaded = performance.now();
    const responseBytes = textEncoder.encode(html).byteLength;

    await ensureOffscreenDocument();
    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen-parser',
      type: 'OFFSCREEN_PARSE_DETAIL',
      html,
      httpStatus: 200,
      url: finalUrl,
      asin,
    });

    const totalMs = round2(performance.now() - t0);
    const parsed = offscreenResp?.parsed;

    if (parsed?.restricted) {
      return {
        ok: false,
        restricted: true,
        accessSignal: parsed.accessSignal,
        httpStatus: 200,
        responseBytes,
        fetchTimeMs: round2(tLoaded - t0),
        parseTimeMs: offscreenResp?.parseTimeMs || 0,
        responseTimeMs: totalMs,
        parsed: null,
        errorReason: parsed.errorReason || 'Access restriction in background tab',
        transient: false,
      };
    }

    if (!offscreenResp?.success || !parsed) {
      return {
        ok: false,
        restricted: false,
        accessSignal: null,
        httpStatus: 'PARSE_ERR',
        responseBytes,
        fetchTimeMs: round2(tLoaded - t0),
        parseTimeMs: 0,
        responseTimeMs: totalMs,
        parsed: null,
        errorReason: offscreenResp?.error || 'Failed parsing background tab HTML',
        transient: false,
      };
    }

    return {
      ok: true,
      restricted: false,
      accessSignal: null,
      httpStatus: 200,
      responseBytes,
      fetchTimeMs: round2(tLoaded - t0),
      parseTimeMs: offscreenResp.parseTimeMs || 0,
      responseTimeMs: totalMs,
      parsed,
      errorReason: null,
      transient: false,
      memory: offscreenResp.memory || null,
    };
  } catch (err) {
    const totalMs = round2(performance.now() - t0);
    const wasStop = Boolean(externalSignal?.aborted);
    const isTimeout = /timeout/i.test(err?.message || '');
    return {
      ok: false,
      restricted: false,
      accessSignal: null,
      httpStatus: isTimeout ? 'TIMEOUT' : 'TAB_ERR',
      responseBytes: 0,
      fetchTimeMs: totalMs,
      parseTimeMs: 0,
      responseTimeMs: totalMs,
      parsed: null,
      errorReason: err?.message || 'Background tab strategy failed',
      transient: !wasStop && isTimeout,
      abortedByStop: wasStop,
    };
  } finally {
    if (tabId !== null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        // Tab already closed
      }
    }
  }
}

function waitForTabComplete(tabId, timeoutMs, externalSignal) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete' && !settled) {
        cleanup();
        resolve();
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId && !settled) {
        cleanup();
        reject(new Error('Background tab closed unexpectedly'));
      }
    };

    const onAbort = () => {
      if (!settled) {
        cleanup();
        reject(new Error('Aborted by job stop'));
      }
    };

    const timer = setTimeout(() => {
      if (!settled) {
        cleanup();
        reject(new Error(`Background tab timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (externalSignal) externalSignal.addEventListener('abort', onAbort, { once: true });

    // Check immediately in case local/fast page already completed before listener attached
    chrome.tabs.get(tabId).then((t) => {
      if (t && t.status === 'complete' && !settled) {
        cleanup();
        resolve();
      }
    }).catch(() => {});
  });
}

export async function executeDetailStrategy(strategy, params) {
  switch (strategy) {
    case DETAIL_STRATEGY.OFFSCREEN_FETCH:
      return executeOffscreenFetchStrategy(params);
    case DETAIL_STRATEGY.BACKGROUND_TAB:
      return executeBackgroundTabStrategy(params);
    case DETAIL_STRATEGY.SW_FETCH_OFFSCREEN:
    default:
      return executeSwFetchOffscreenStrategy(params);
  }
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
