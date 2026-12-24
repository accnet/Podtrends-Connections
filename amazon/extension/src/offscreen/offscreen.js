/**
 * Offscreen Document worker for native Blink DOMParser HTML parsing
 * (and optional offscreen direct fetch+parse comparison strategy).
 */

import { parseProductDetailDocument } from '../shared/parsers/detail-parser.js';
import { parseListingDocument } from '../shared/parsers/listing-parser.js';
import { sampleSelfMemory } from '../shared/metrics.js';

const domParser = new DOMParser();
const textEncoder = new TextEncoder();

async function handleOffscreenFetchAndParse({ url, asin, timeoutMs = 15000 }) {
  const t0 = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });

    const html = await resp.text();
    const tFetched = performance.now();
    const responseBytes = textEncoder.encode(html).byteLength;

    const doc = domParser.parseFromString(html, 'text/html');
    const parsed = parseProductDetailDocument(doc, html, {
      httpStatus: resp.status,
      url: resp.url || url,
      requestedAsin: asin,
    });
    const tParsed = performance.now();

    return {
      success: true,
      httpStatus: resp.status,
      finalUrl: resp.url || url,
      responseBytes,
      fetchTimeMs: Math.round((tFetched - t0) * 100) / 100,
      parseTimeMs: Math.round((tParsed - tFetched) * 100) / 100,
      responseTimeMs: Math.round((tParsed - t0) * 100) / 100,
      parsed,
      memory: sampleSelfMemory(),
    };
  } catch (err) {
    const elapsed = Math.round((performance.now() - t0) * 100) / 100;
    const isTimeout = err && (err.name === 'AbortError' || /aborted/i.test(err.message || ''));
    return {
      success: false,
      isTimeout,
      error: isTimeout ? `Request timed out after ${timeoutMs}ms` : err?.message || String(err),
      responseTimeMs: elapsed,
      memory: sampleSelfMemory(),
    };
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen-parser') {
    return false;
  }

  if (message.type === 'OFFSCREEN_PING') {
    sendResponse({ success: true, memory: sampleSelfMemory() });
    return false;
  }

  if (message.type === 'OFFSCREEN_PARSE_DETAIL') {
    try {
      const t0 = performance.now();
      const html = message.html || '';
      const doc = domParser.parseFromString(html, 'text/html');
      const parsed = parseProductDetailDocument(doc, html, {
        httpStatus: message.httpStatus ?? 200,
        url: message.url || '',
        requestedAsin: message.asin || '',
      });
      const parseTimeMs = Math.round((performance.now() - t0) * 100) / 100;
      sendResponse({
        success: true,
        parsed,
        parseTimeMs,
        memory: sampleSelfMemory(),
      });
    } catch (err) {
      sendResponse({
        success: false,
        error: err?.message || String(err),
      });
    }
    return false;
  }

  if (message.type === 'OFFSCREEN_PARSE_LISTING') {
    try {
      const t0 = performance.now();
      const html = message.html || '';
      const doc = domParser.parseFromString(html, 'text/html');
      const parsed = parseListingDocument(doc, {
        pageUrl: message.pageUrl || 'https://www.amazon.com/s',
        httpStatus: message.httpStatus ?? 200,
      });
      const parseTimeMs = Math.round((performance.now() - t0) * 100) / 100;
      sendResponse({
        success: true,
        parsed,
        parseTimeMs,
      });
    } catch (err) {
      sendResponse({
        success: false,
        error: err?.message || String(err),
      });
    }
    return false;
  }

  if (message.type === 'OFFSCREEN_FETCH_AND_PARSE_DETAIL') {
    handleOffscreenFetchAndParse(message).then(sendResponse);
    return true;
  }

  return false;
});
