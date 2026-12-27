/**
 * The Amazon Collector Sync API of Merch Research as this extension uses it (protocol 1).
 *
 * Shared protocol: docs/integrations/redbubble-collector/INTEGRATION-GUIDE.md sections 2-3 of Merch Research.
 * Amazon specifics: docs/integrations/amazon-collector/INTEGRATION-GUIDE.md of Merch Research.
 * Nothing here touches the network, chrome.* or the database, so every function can be tested in a plain page.
 */

import { ASIN_REGEX } from './constants.js';

export const COLLECTOR_PROTOCOL = 1;
export const API_PREFIX = '/collectors/v1';
export const PLATFORM = 'amazon';
export const TOKEN_PATTERN = /^ptc_live_[0-9A-Za-z]{32}$/;
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,199}$/;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value) => Number.isInteger(value) && value > 0;
const isTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));

// ------------------------------------------------------------------ ids

function randomToken(length, random = Math.random) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(random() * alphabet.length)];
  return out;
}

/** A stable id of this installation, made once. */
export function newCollectorId(random = Math.random) {
  return `amzc_${randomToken(24, random)}`;
}

/** One id per collection run, for example `amz_20261224T013000Z_ab12cd`. */
export function newSessionId(date = new Date(), random = Math.random) {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `amz_${iso}_${randomToken(6, random)}`;
}

// ------------------------------------------------------------------ address and configuration

/** Plain HTTP shows the token to everybody on the way, so it is only for this computer and private networks. */
export function isPrivateHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!parts) return false;
  const a = Number(parts[1]);
  const b = Number(parts[2]);
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** The base address without trailing slash, or an Error a person can act on. */
export function normalizeBaseUrl(input) {
  let url;
  try {
    url = new URL(String(input || '').trim());
  } catch (_) {
    throw new Error('Enter the full address, for example https://example.com/api');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The address must not contain a user name, password, query or fragment');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
    throw new Error('Use https://. Plain http:// is only allowed for this computer and private network addresses');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/collectors\/v1$/, '');
  return `${url.origin}${path}`;
}

/** Match pattern for the one host the extension asks permission for. Patterns cannot name a port. */
export function hostPermissionPattern(baseUrl) {
  const url = new URL(baseUrl);
  return `${url.protocol}//${url.hostname}/*`;
}

/** What "Copy configuration" in Merch Research puts on the clipboard. `token` is there only right after it was made. */
export function parseConnectionConfig(text) {
  let raw;
  try {
    raw = JSON.parse(String(text || ''));
  } catch (_) {
    throw new Error('This is not a configuration copied from Merch Research');
  }
  if (!isObject(raw) || raw.type !== 'merch-research-collector' || raw.version !== 1) {
    throw new Error('This is not a configuration copied from Merch Research');
  }
  if (raw.platform !== PLATFORM) {
    throw new Error('This configuration is for another collector. Copy it from Settings › Connections › Amazon');
  }
  const token = raw.token === undefined ? null : raw.token;
  if (typeof raw.base_url !== 'string' || (token !== null && (typeof token !== 'string' || !TOKEN_PATTERN.test(token)))) {
    throw new Error('The configuration is damaged. Copy it again');
  }
  return { baseUrl: normalizeBaseUrl(raw.base_url), token };
}

// ------------------------------------------------------------------ answers

/** The answer to `hello`, or null when it is not one of a Merch Research that serves Amazon. */
export function readHello(raw) {
  if (!isObject(raw) || raw.platform !== PLATFORM) return null;
  const { limits, sync, policy } = raw;
  const fits =
    isObject(limits) &&
    isCount(limits.max_body_bytes) &&
    isCount(limits.max_pages) &&
    isCount(limits.max_items_per_page) &&
    isCount(limits.max_details) &&
    isObject(sync) &&
    typeof sync.manual === 'boolean' &&
    typeof sync.automatic === 'boolean' &&
    isObject(policy) &&
    typeof policy.synthetic_only === 'boolean' &&
    isTime(raw.server_time);
  if (!fits) return null;
  const amazon = isObject(raw.amazon) ? raw.amazon : {};
  return {
    connection_id: typeof raw.connection_id === 'string' ? raw.connection_id : null,
    contract_version: typeof raw.contract_version === 'string' ? raw.contract_version : null,
    minimum_extension_version: typeof raw.minimum_extension_version === 'string' ? raw.minimum_extension_version : null,
    server_time: raw.server_time,
    limits: {
      max_body_bytes: limits.max_body_bytes,
      max_pages: limits.max_pages,
      max_items_per_page: limits.max_items_per_page,
      max_details: limits.max_details,
    },
    sync: { manual: sync.manual, automatic: sync.automatic },
    policy: { live_collection: Boolean(policy.live_collection), synthetic_only: policy.synthetic_only },
    data_class: policy.synthetic_only ? 'synthetic' : 'live',
    presets: isObject(amazon.presets) ? amazon.presets : null,
    cutoff: isObject(amazon.cutoff) ? amazon.cutoff : null,
    primary_enabled: amazon.primary_enabled === true,
    // null: this server does not offer the BSR update (contract before 1.1.0).
    bsr_refresh:
      isObject(amazon.bsr_refresh) && isCount(amazon.bsr_refresh.max_age_hours)
        ? { max_age_hours: amazon.bsr_refresh.max_age_hours }
        : null,
  };
}

/** The answer of GET /bsr-targets: the ASINs to read, in the server's order and each one once; null when unusable. */
export function readBsrTargets(raw) {
  if (!isObject(raw) || !Array.isArray(raw.asins)) return null;
  return {
    asins: [...new Set(raw.asins.filter((asin) => typeof asin === 'string' && ASIN_REGEX.test(asin)))],
    max_age_hours: isCount(raw.max_age_hours) ? raw.max_age_hours : null,
    main: Number.isInteger(raw.main) ? raw.main : null,
    new_arrivals: Number.isInteger(raw.new_arrivals) ? raw.new_arrivals : null,
    snapshot_captured_at: isTime(raw.snapshot_captured_at) ? raw.snapshot_captured_at : null,
  };
}

/** `status` and `batches` of a session answer (PUT or GET), or null. */
export function readSessionAnswer(raw) {
  if (!isObject(raw) || !['open', 'finalized', 'voided', 'abandoned'].includes(raw.status)) return null;
  const batches = raw.batches === undefined || raw.batches === null ? [] : raw.batches;
  if (!Array.isArray(batches)) return null;
  return {
    status: raw.status,
    batches: batches
      .filter((b) => isObject(b) && Number.isInteger(b.seq))
      .map((b) => ({ seq: b.seq, payload_sha256: typeof b.payload_sha256 === 'string' ? b.payload_sha256 : null })),
    snapshot: readSnapshot(raw.snapshot),
  };
}

/**
 * True when the server keeps exactly these bytes. The Amazon guide does not list `payload_sha256` in the batch answer;
 * when the server sends it, it must equal ours.
 */
export function confirmsBatch(raw, sha256) {
  if (!isObject(raw) || (raw.status !== 'imported' && raw.status !== 'duplicate')) return false;
  return raw.payload_sha256 === undefined || raw.payload_sha256 === null || raw.payload_sha256 === sha256;
}

/** The verdict block of finalize and GET session. */
export function readSnapshot(raw) {
  if (!isObject(raw)) return null;
  return {
    eligible: raw.eligible === true,
    reasons: Array.isArray(raw.reasons) ? raw.reasons.filter((r) => typeof r === 'string') : [],
    business_day: typeof raw.business_day === 'string' ? raw.business_day : null,
    primary: typeof raw.primary === 'string' ? raw.primary : null,
    detail_coverage: typeof raw.detail_coverage === 'number' ? raw.detail_coverage : null,
  };
}

// ------------------------------------------------------------------ from local records to the API

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const clean = (value) => (typeof value === 'string' ? value.replace(CONTROL, ' ') : value);

/** One page of `page_messages` as the API wants it: PageMessage without the session fields. */
export function toPagePayload(pm) {
  return {
    page_number: pm.page_number,
    crawl_time: pm.crawl_time,
    source_url: clean(pm.source_url || ''),
    status: pm.status,
    error: clean(pm.error || ''),
    items: (pm.items || []).map((it) => ({
      position: it.position ?? null,
      asin: it.asin,
      title: clean(it.title || ''),
      image_url: clean(it.image_url || ''),
      product_url: clean(it.product_url || ''),
      is_sponsored: Boolean(it.is_sponsored),
      rating: it.rating ?? null,
      review_count: it.review_count ?? null,
      bought_past_month: it.bought_past_month ?? null,
    })),
  };
}

/** One `session_details` record as the API wants it. */
export function toDetailPayload(dr) {
  return {
    asin: dr.asin,
    captured_at: dr.captured_at,
    detail_status: dr.detail_status,
    confirmed_asin: dr.confirmed_asin ?? null,
    date_first_available: dr.date_first_available ?? null,
    bsr_rank: dr.bsr_rank ?? null,
    bsr_category: clean(dr.bsr_category ?? null),
    sub_bsrs: (dr.sub_bsrs || []).map((s) => ({ category: clean(s.category), rank: s.rank })),
    image_url: dr.image_url ?? null,
    artwork_url: dr.artwork_url ?? null,
    rating: dr.rating ?? null,
    review_count: dr.review_count ?? null,
  };
}

/** `collection_status` of the API for a local job. Null while the run has not ended. */
export function collectionStatusOf(job) {
  if (!job || !job.isFinished) return null;
  // The run ended because its tab could not be read, not because the list ended.
  if (job.status === 'completed' && job.stopReason === 'NAVIGATION_ERROR') return 'failed';
  if (job.status === 'completed') return 'completed';
  if (job.status === 'stopped') return 'stopped';
  return 'failed';
}

/**
 * The fields of a session that cannot change once registered. Built once, at the first registration, and stored.
 */
export function buildRegistration({ job, dataClass }) {
  const preset = job.preset || {};
  const zipcode = /^\d{5}$/.test(job.zipcode || '') ? job.zipcode : preset.zipcode;
  return {
    kind: job.kind,
    market: 'US',
    data_class: dataClass,
    started_at: job.startedAt,
    source_url: preset.source_url || job.initialUrl,
    zipcode,
    crawl_profile_key: preset.crawl_profile_key || job.crawlProfileKey,
    page_start: preset.page_start ?? job.pageStart,
    page_end: preset.page_end ?? job.pageEnd,
    crawl_job_id: job.jobId,
  };
}

export function buildSessionBody({ registration, job, trigger, extensionVersion }) {
  return {
    ...registration,
    trigger,
    finished_at: job.isFinished ? job.endedAt || null : null,
    collection_status: collectionStatusOf(job) || 'running',
    extension_version: extensionVersion,
  };
}

export function buildFinalizeBody({ job, batches }) {
  const status = collectionStatusOf(job);
  return {
    collection_status: status,
    finished_at: job.endedAt,
    stop_reason: status === 'completed' ? null : String(job.stopReason || '').slice(0, 64) || null,
    expected: {
      batches: batches.map((b) => b.seq).sort((a, b) => a - b),
      pages: batches.reduce((sum, b) => sum + b.pages, 0),
      items: batches.reduce((sum, b) => sum + b.items, 0),
      details: batches.reduce((sum, b) => sum + b.details, 0),
    },
  };
}

// ------------------------------------------------------------------ batches

const encoder = new TextEncoder();
const byteLength = (text) => encoder.encode(text).length;

/**
 * Cuts pages and details into batch bodies within `hello.limits`. A page is never split. Pages come first, then
 * details. An entry that is too large alone still gets its own batch: the server has the last word.
 *
 * Returns `[{ body, bytes, pages, items, details, page_numbers, page_times, detail_asins, detail_times }]`.
 */
export function planBatches({ pages = [], details = [] }, limits) {
  const maxBytes = limits.max_body_bytes;
  const maxPages = limits.max_pages;
  const maxDetails = limits.max_details;
  const out = [];
  let current = null;

  const open = () => ({ pageParts: [], detailParts: [], bytes: 0, items: 0, page_numbers: [], page_times: [], detail_asins: [], detail_times: [] });
  const sizeOf = (batch, extraPageBytes, extraDetailBytes) => {
    const pageBytes = batch.pageParts.reduce((s, p) => s + p.bytes, 0) + extraPageBytes;
    const detailBytes = batch.detailParts.reduce((s, p) => s + p.bytes, 0) + extraDetailBytes;
    const pageCount = batch.pageParts.length + (extraPageBytes ? 1 : 0);
    const detailCount = batch.detailParts.length + (extraDetailBytes ? 1 : 0);
    // {"pages":[a,b],"details":[c]}
    return 25 + pageBytes + detailBytes + Math.max(0, pageCount - 1) + Math.max(0, detailCount - 1);
  };
  const close = () => {
    if (!current || (current.pageParts.length === 0 && current.detailParts.length === 0)) return;
    const body = `{"pages":[${current.pageParts.map((p) => p.text).join(',')}],"details":[${current.detailParts
      .map((p) => p.text)
      .join(',')}]}`;
    out.push({
      body,
      bytes: byteLength(body),
      pages: current.pageParts.length,
      items: current.items,
      details: current.detailParts.length,
      page_numbers: current.page_numbers,
      page_times: current.page_times,
      detail_asins: current.detail_asins,
      detail_times: current.detail_times,
    });
    current = null;
  };

  for (const page of pages) {
    const text = JSON.stringify(page);
    const bytes = byteLength(text);
    if (!current) current = open();
    const full =
      current.pageParts.length + 1 > maxPages || sizeOf(current, bytes, 0) > maxBytes;
    if (full && (current.pageParts.length > 0 || current.detailParts.length > 0)) {
      close();
      current = open();
    }
    current.pageParts.push({ text, bytes });
    current.items += page.items.length;
    current.page_numbers.push(page.page_number);
    current.page_times.push(page.crawl_time);
  }
  for (const detail of details) {
    const text = JSON.stringify(detail);
    const bytes = byteLength(text);
    if (!current) current = open();
    const full =
      current.detailParts.length + 1 > maxDetails || sizeOf(current, 0, bytes) > maxBytes;
    if (full && (current.pageParts.length > 0 || current.detailParts.length > 0)) {
      close();
      current = open();
    }
    current.detailParts.push({ text, bytes });
    current.detail_asins.push(detail.asin);
    current.detail_times.push(detail.captured_at);
  }
  close();
  return out;
}

/** Lower-case hex SHA-256 of the UTF-8 bytes of `text`. */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ errors

/** A refused or failed request. `details` holds ids, field names and counts, never payload text or the token. */
export class SyncError extends Error {
  constructor(code, message, status = 0, retryAfterMs = null, details = {}) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.details = details || {};
  }
}

const STOP_ALL = new Set([
  'invalid_token',
  'token_revoked',
  'token_expired',
  'connection_disabled',
  'sync_paused',
  'policy_not_approved',
  'automatic_sync_disabled',
  'collector_mismatch',
  'collector_in_use',
  'unsupported_protocol',
  'unsupported_encoding',
  'extension_outdated',
  'clock_skew',
  'host_permission_missing',
  'not_configured',
  'bad_answer',
  'bad_address',
  'not_reachable',
]);

/** retry: same bytes later. stop_all: nobody can sync now. stop_session: this session needs a person. */
export function decideError(error) {
  if (STOP_ALL.has(error.code)) return 'stop_all';
  if (error.code === 'network' || error.status === 408 || error.status === 429 || error.status >= 500) return 'retry';
  return 'stop_session';
}

const ADVICE = {
  network: 'Merch Research could not be reached. Check that the server runs and that the address is right. The data stays here.',
  store_unavailable: 'Merch Research is temporarily unavailable. The data stays here; the sync tries again by itself.',
  rate_limited: 'Merch Research asked to slow down. The sync continues by itself.',
  invalid_token: 'The token is not valid. Copy the configuration again, or ask an administrator for a new token.',
  token_revoked: 'The token was revoked. Ask an administrator for a new connection or token.',
  token_expired: 'The token was replaced. Enter the new token.',
  connection_disabled: 'An administrator disabled this connection.',
  sync_paused: 'Amazon sync is paused or switched off in Merch Research. Try again when it is on.',
  policy_not_approved: 'Live Amazon collection is not opened in Merch Research (Settings › Connections › Amazon).',
  automatic_sync_disabled: 'Automatic sync is off in Merch Research. It was turned off here too; Sync now still works.',
  collector_mismatch: 'The connection belongs to another installation. For a new browser profile, create a new connection.',
  collector_in_use: 'Another connection already serves this installation. Use that one, or have it revoked first.',
  unsupported_protocol: 'Update required: this extension version does not fit Merch Research.',
  unsupported_encoding: 'Update required: this extension version does not fit Merch Research.',
  extension_outdated: 'Update required: this extension version is too old for Merch Research.',
  clock_skew: 'The clock of this computer is wrong. Correct it and sync again.',
  host_permission_missing: 'The browser does not allow access to this address yet. Press Test connection and allow it.',
  not_configured: 'Enter the address and the token of the connection first.',
  bad_answer: 'The address answers, but not like Merch Research for Amazon. Check the address and the connection.',
  bad_address: 'The address is not valid.',
  session_conflict: 'Merch Research knows this session with other values.',
  session_not_found: 'Another connection already sent this session.',
  session_too_large: 'The session holds more pages or products than Merch Research accepts.',
  batch_conflict: 'Merch Research holds other content under the same batch number. Nothing was overwritten.',
  count_mismatch: 'Merch Research counted a different number of records. The data stays here; ask an administrator to look at it.',
  incomplete: 'Merch Research is missing some batches.',
  checksum_mismatch: 'The data arrived damaged twice. Try again, and check the proxy or network if it keeps happening.',
  invalid_payload: 'Merch Research refused the content of this session. Report the fields shown below.',
  observation_too_old: 'The session is older than Merch Research accepts (7 days).',
  payload_too_large: 'One batch is larger than Merch Research accepts.',
  local_data_missing: 'The collected data of this run is no longer in this browser.',
};

export function adviceFor(code, fallback) {
  return ADVICE[code] || fallback;
}
