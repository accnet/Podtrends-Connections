/**
 * Collection presets and request pacing.
 *
 * The presets are the two Amazon lists the Merch Research Best Sale pipeline reads. Merch Research sends the current
 * values in `hello.amazon.presets`; the copies below are used only while the server cannot be reached.
 * Nothing here touches the network or the database.
 */

export const SESSION_KIND = Object.freeze({
  BEST_SELLERS_MAIN: 'best_sellers_main',
  NEW_ARRIVALS_90D: 'new_arrivals_90d',
});

/**
 * Not a preset: a run that reads only the products Merch Research names, to update their BSR (1.2.0).
 * It opens no list page and can never be the day's snapshot.
 */
export const BSR_REFRESH_KIND = 'bsr_refresh';

/** While a BSR update runs, its readings are sent each time this many more products were read (1.3.0). */
export const BSR_SYNC_EVERY = 100;

/**
 * A BSR update pauses after this many products in a row without a BSR (1.3.1): Amazon then leaves the rank out of its
 * pages. Products that really have none stand together too, at most 15 in a row in the New Arrivals runs of 2026-12.
 */
export const BSR_MISSING_BEFORE_PAUSE = 25;

/**
 * Products of Best Sellers MAIN nearly always have a BSR (6,970 of 6,974 on 2026-12-27). One without it is read again
 * at the end of the run, and this many among the last ones read pause it (1.3.2): Amazon first leaves the rank out of
 * some pages only.
 */
export const BSR_MAIN_WINDOW = 20;
export const BSR_MAIN_MISSING_BEFORE_PAUSE = 5;

/**
 * A BSR update reads slowly (1.3.2): on 2026-12-28 Amazon left the rank out after 3-5 minutes at 74 products a minute
 * (4 workers, 0.8-1.6 s pause).
 */
export const BSR_DEFAULT_WORKERS = 1;
const BSR_PAUSE_MIN_MS = 1500;
const BSR_PAUSE_MAX_MS = 3000;

/** Products one worker reads in a minute: about 2 s for the page (live runs of 2026-12) and the pause above. */
const READS_PER_WORKER_MINUTE = 14;

export function estimateReadMs(products, workers) {
  return (products / (READS_PER_WORKER_MINUTE * Math.max(1, workers))) * 60000;
}

export const PRESET_LABELS = Object.freeze({
  [SESSION_KIND.BEST_SELLERS_MAIN]: 'Best Sellers MAIN',
  [SESSION_KIND.NEW_ARRIVALS_90D]: 'New Arrivals 90D',
  [BSR_REFRESH_KIND]: 'Update BSR',
});

/** Equal to the values of the Amazon integration guide (Merch Research), section 2. */
export const BUILT_IN_PRESETS = Object.freeze({
  [SESSION_KIND.BEST_SELLERS_MAIN]: Object.freeze({
    source_url:
      'https://www.amazon.com/s?i=fashion-novelty&bbn=12035955011&rh=p_6%3AATVPDKIKX0DER&s=exact-aware-popularity-rank&hidden-keywords=shirt',
    page_start: 1,
    page_end: 200,
    crawl_profile_key: 'best_sellers_main',
    zipcode: '93210',
  }),
  [SESSION_KIND.NEW_ARRIVALS_90D]: Object.freeze({
    source_url:
      'https://www.amazon.com/s?i=fashion-novelty&bbn=12035955011&rh=p_6%3AATVPDKIKX0DER%2Cp_n_date_first_available_absolute%3A15196853011&s=exact-aware-popularity-rank&hidden-keywords=shirt',
    page_start: 1,
    page_end: 40,
    crawl_profile_key: 'best_sellers',
    zipcode: '93210',
  }),
});

/**
 * A 200-page run reads about 9,600 rows and 7,200 unique ASINs. The caps of a preset run are raised to at least
 * these values so that the run is never cut short by the extension's own safety limits.
 */
export const PRESET_MIN_REQUESTS = 10000;
export const PRESET_MIN_LISTINGS = 12000;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPageNumber = (value) => Number.isInteger(value) && value >= 1 && value <= 400;

/** One preset of `hello.amazon.presets`, or null when it does not have the expected shape. */
export function readPreset(raw) {
  if (!isObject(raw)) return null;
  const { source_url: sourceUrl, page_start: pageStart, page_end: pageEnd } = raw;
  if (typeof sourceUrl !== 'string' || !isPageNumber(pageStart) || !isPageNumber(pageEnd) || pageEnd < pageStart) {
    return null;
  }
  try {
    const url = new URL(sourceUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  } catch (_) {
    return null;
  }
  const zipcode = typeof raw.zipcode === 'string' && /^\d{5}$/.test(raw.zipcode) ? raw.zipcode : null;
  const profile = typeof raw.crawl_profile_key === 'string' ? raw.crawl_profile_key : null;
  if (!zipcode || !profile) return null;
  return {
    source_url: sourceUrl,
    page_start: pageStart,
    page_end: pageEnd,
    crawl_profile_key: profile,
    zipcode,
  };
}

/**
 * The presets to use: those of the last successful hello, each one falling back to the built-in copy.
 * `origin` tells where a preset came from: `server` or `built_in`.
 */
export function effectivePresets(helloPresets = null) {
  const out = {};
  for (const kind of Object.values(SESSION_KIND)) {
    const fromServer = isObject(helloPresets) ? readPreset(helloPresets[kind]) : null;
    out[kind] = fromServer
      ? { ...fromServer, kind, origin: 'server' }
      : { ...BUILT_IN_PRESETS[kind], kind, origin: 'built_in' };
  }
  return out;
}

// ------------------------------------------------------------------ request pacing

const REAL_AMAZON_HOSTS = new Set(['amazon.com', 'www.amazon.com']);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Worker cap and pause between requests for the host a run reads.
 *
 * - amazon.com: at most 10 workers (2 by default) and a random 0.8-1.6 s pause per worker before every request
 *   after its first one (integration guide, section 7). A live 136-page run at 4 workers (2026-12-25, 5,153 detail
 *   requests) met no block; nothing above 4 was measured, hence `workersAfterBlock`.
 *   A BSR update pauses longer (`BSR_PAUSE_MIN_MS`, `BSR_PAUSE_MAX_MS`).
 * - The local mock server (127.0.0.1 / localhost): 1-50 workers and no pause, for tests and benchmarks.
 * - Any other host is treated like amazon.com.
 *
 * `workersAfterBlock`: after the first access block of a run (CAPTCHA, 429, 403, 503) the run goes on with at most
 * this many workers until it ends, on every host.
 */
export const WORKERS_AFTER_BLOCK = 4;

export function requestLimitsForUrl(url, kind = null) {
  let host = '';
  try {
    host = new URL(String(url || '')).hostname.toLowerCase();
  } catch (_) {
    host = '';
  }
  if (LOCAL_HOSTS.has(host)) {
    return {
      host,
      local: true,
      maxWorkers: 50,
      defaultWorkers: 2,
      workersAfterBlock: WORKERS_AFTER_BLOCK,
      pauseMinMs: 0,
      pauseMaxMs: 0,
    };
  }
  return {
    host,
    local: false,
    real: REAL_AMAZON_HOSTS.has(host),
    maxWorkers: 10,
    defaultWorkers: 2,
    workersAfterBlock: WORKERS_AFTER_BLOCK,
    pauseMinMs: kind === BSR_REFRESH_KIND ? BSR_PAUSE_MIN_MS : 800,
    pauseMaxMs: kind === BSR_REFRESH_KIND ? BSR_PAUSE_MAX_MS : 1600,
  };
}

/** The most workers a run may use on this host; `blocked` = the run already met an access block. */
export function workerCapFor(url, { blocked = false } = {}) {
  const limits = requestLimitsForUrl(url);
  return blocked ? Math.min(limits.maxWorkers, limits.workersAfterBlock) : limits.maxWorkers;
}

/** The worker count a run may use on this host. */
export function capWorkers(requested, url, { blocked = false } = {}) {
  const limits = requestLimitsForUrl(url);
  const n = Number.parseInt(requested, 10);
  const wanted = Number.isNaN(n) ? limits.defaultWorkers : n;
  return Math.min(workerCapFor(url, { blocked }), Math.max(1, wanted));
}

/** A random pause in milliseconds for this host, 0 when the host needs none. `random` is injectable for tests. */
export function pauseBeforeRequestMs(url, random = Math.random, kind = null) {
  const { pauseMinMs, pauseMaxMs } = requestLimitsForUrl(url, kind);
  if (!pauseMaxMs) return 0;
  return Math.round(pauseMinMs + (pauseMaxMs - pauseMinMs) * random());
}
