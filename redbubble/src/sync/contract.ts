/**
 * The Redbubble Collector Sync API of Merch Research as this extension uses it.
 * Source of truth: docs/merch-research/redbubble-collector-sync-api.v1.json (owned by Merch Research).
 * Nothing here touches the network or the database.
 */

export const COLLECTOR_PROTOCOL = 1;
export const API_PREFIX = '/collectors/v1';
export const TOKEN_PATTERN = /^ptc_live_[0-9A-Za-z]{32}$/;
/** Merch Research accepts only these work ids on a connection for synthetic data, and never on one for live data. */
export const SYNTHETIC_FIRST = 9_000_000_000_000;
const SYNTHETIC_LAST = 9_000_999_999_999;

export type DataClass = 'synthetic' | 'live';
export type SyncTrigger = 'manual' | 'automatic';

export interface ItemPayload {
  position: number;
  work_id: number;
  title: string;
  product_url: string;
  product_type?: string;
  product_variant?: string;
  image_url?: string;
  price?: number;
  currency?: string;
  rank?: number;
}

export interface PagePayload {
  page_no: number;
  captured_at: string;
  rank_method?: string;
  items: ItemPayload[];
}

export interface SessionPayload {
  market: string;
  category: string;
  sort_type: string;
  started_at: string;
  collection_status: 'completed' | 'failed';
  trigger: SyncTrigger;
  data_class: DataClass;
  planned_pages: number;
  extension_version: string;
}

export interface FinalizePayload {
  collection_status: 'completed' | 'failed';
  stop_reason?: string;
  finished_at: string;
  expected: { batches: number[]; pages: number; observations: number };
  abandoned: Array<{ seq: number; reason: string }>;
}

export interface HelloAnswer {
  connection_id: string;
  server_time: string;
  contract_version: string;
  limits: { max_body_bytes: number; max_pages: number; max_observations: number };
  accept_observations_after: string;
  sync: { manual: boolean; automatic: boolean };
  policy: { live_collection: boolean; synthetic_only: boolean };
}

export interface SessionAnswer {
  status: 'open' | 'finalized' | 'voided' | 'abandoned';
  batches: Array<{ seq: number; payload_sha256: string }>;
}

/** imported: stored now. duplicate: it was there already. checked: synthetic data, never stored. */
export type SnapshotResult = 'imported' | 'duplicate' | 'checked';

// ------------------------------------------------------------------ answers

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;

/** The answer to `hello`, or null when it is not one of a Merch Research that serves Redbubble. */
export function readHello(raw: unknown): HelloAnswer | null {
  if (!isObject(raw) || raw.platform !== 'redbubble') return null;
  const { limits, sync, policy } = raw;
  const fits =
    isObject(limits) && isCount(limits.max_body_bytes) && isCount(limits.max_pages) && isCount(limits.max_observations) &&
    isObject(sync) && typeof sync.manual === 'boolean' && typeof sync.automatic === 'boolean' &&
    isObject(policy) && typeof policy.synthetic_only === 'boolean' && typeof policy.live_collection === 'boolean' &&
    typeof raw.connection_id === 'string' && typeof raw.contract_version === 'string' &&
    typeof raw.server_time === 'string' && Number.isFinite(Date.parse(raw.server_time)) &&
    typeof raw.accept_observations_after === 'string' && Number.isFinite(Date.parse(raw.accept_observations_after));
  return fits ? (raw as unknown as HelloAnswer) : null;
}

export function readSessionAnswer(raw: unknown): SessionAnswer | null {
  if (!isObject(raw) || !['open', 'finalized', 'voided', 'abandoned'].includes(raw.status as string)) return null;
  const batches = raw.batches ?? [];
  if (!Array.isArray(batches) || !batches.every((b) => isObject(b) && Number.isInteger(b.seq) && typeof b.payload_sha256 === 'string')) return null;
  return { status: raw.status as SessionAnswer['status'], batches: batches as SessionAnswer['batches'] };
}

/** True when the server confirms exactly these bytes. */
export function confirmsBatch(raw: unknown, sha256: string): boolean {
  return isObject(raw) && (raw.status === 'imported' || raw.status === 'duplicate') && raw.payload_sha256 === sha256;
}

export function readFinalized(raw: unknown): SnapshotResult | null {
  if (!isObject(raw) || raw.status !== 'finalized' || !isObject(raw.snapshot)) return null;
  const status = raw.snapshot.status;
  return status === 'imported' || status === 'duplicate' || status === 'checked' ? status : null;
}

// ------------------------------------------------------------------ address

/** Plain HTTP shows the token to everybody on the way, so it is only for this computer and private networks. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!parts) return false;
  const [a, b] = [Number(parts[1]), Number(parts[2])];
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** The base address without trailing slash, or an Error a person can act on. */
export function normalizeBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('Enter the full address, for example https://example.com/api');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The address must not contain a user name, password, query or fragment');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
    throw new Error(
      'Use https://. Plain http:// is only allowed for this computer and private network addresses'
    );
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/collectors\/v1$/, '');
  return `${url.origin}${path}`;
}

/** Match pattern for the one host that the extension asks permission for. Patterns cannot name a port. */
export function hostPermissionPattern(baseUrl: string): string {
  const url = new URL(baseUrl);
  return `${url.protocol}//${url.hostname}/*`;
}

export function isSyntheticWorkId(id: number): boolean {
  return id >= SYNTHETIC_FIRST && id <= SYNTHETIC_LAST;
}

// ------------------------------------------------------------------ configuration

/** What "Copy configuration" in Merch Research puts on the clipboard. `token` is present only right after it was made. */
export function parseConnectionConfig(text: string): { baseUrl: string; token: string | null } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('This is not a configuration copied from Merch Research');
  }
  if (!isObject(raw) || raw.type !== 'merch-research-collector' || raw.version !== 1) {
    throw new Error('This is not a configuration copied from Merch Research');
  }
  if (raw.platform !== 'redbubble') {
    throw new Error('This configuration is for another collector. Copy it from Settings › Connections › Redbubble');
  }
  const { token = null } = raw;
  if (typeof raw.base_url !== 'string' || (token !== null && (typeof token !== 'string' || !TOKEN_PATTERN.test(token)))) {
    throw new Error('The configuration is damaged. Copy it again');
  }
  return { baseUrl: normalizeBaseUrl(raw.base_url), token };
}

// ------------------------------------------------------------------ errors

/** A refused or failed request. `details` holds ids, field names and counts, never payload text or the token. */
export class SyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
    readonly retryAfterMs: number | null = null,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'SyncError';
  }
}

/** retry: same bytes later. stop_all: nobody can sync now. stop_session: this session needs a person. */
export type ErrorDecision = 'retry' | 'stop_all' | 'stop_session';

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

export function decideError(error: SyncError): ErrorDecision {
  if (STOP_ALL.has(error.code)) return 'stop_all';
  if (error.code === 'network' || error.status === 429 || error.status >= 500) return 'retry';
  return 'stop_session';
}

/** What a person can do about an error. */
const ADVICE: Record<string, string> = {
  network: 'Merch Research could not be reached. Check that the server runs and that the address is right. The data stays here.',
  store_unavailable: 'Merch Research is temporarily unavailable. The data stays here; try again later.',
  rate_limited: 'Merch Research asked to slow down. The sync continues by itself.',
  invalid_token: 'The token is not valid. Copy the configuration again, or ask an administrator for a new token.',
  token_revoked: 'The token was revoked. Ask an administrator for a new connection or token.',
  token_expired: 'The token was replaced. Enter the new token.',
  connection_disabled: 'An administrator disabled this connection.',
  sync_paused: 'Redbubble sync is paused or switched off in Merch Research. Try again when it is on.',
  policy_not_approved: 'Collecting real Redbubble data is not approved in Merch Research. Only synthetic data is accepted.',
  automatic_sync_disabled: 'Automatic sync is off in Merch Research. It was turned off here too; Sync Now still works.',
  collector_mismatch: 'The connection belongs to another installation. For a new browser profile, create a new connection.',
  collector_in_use: 'Another connection already serves this installation. Use that one, or have it revoked first.',
  unsupported_protocol: 'This extension version is too old for Merch Research. Update the extension.',
  unsupported_encoding: 'This extension version does not fit Merch Research. Update the extension.',
  extension_outdated: 'This extension version is too old for Merch Research. Update the extension.',
  clock_skew: 'The clock of this computer is wrong. Correct it and sync again.',
  host_permission_missing: 'The browser does not allow access to this address yet. Press Test connection and allow it.',
  not_configured: 'Enter the address and the token of the connection first.',
  bad_answer: 'The address answers, but not like Merch Research for Redbubble. Check the address and the connection.',
  wrong_data_class: 'The snapshot holds another kind of data than this connection accepts. Nothing was sent.',
  session_conflict: 'Merch Research knows this snapshot with other values.',
  session_not_found: 'Another connection already sent this snapshot.',
  page_scan_conflict: 'Merch Research already has other content for some pages of this snapshot.',
  snapshot_conflict: 'Merch Research already stored this snapshot with other content, for example from a file.',
  snapshot_rejected: 'The snapshot does not pass the import rules of Merch Research.',
  session_too_large: 'The snapshot holds more products than Merch Research accepts.',
  query_not_supported: 'Merch Research takes category listings only, not search results.',
  count_mismatch: 'Merch Research received a different number of records. The data stays here; ask an administrator to look at it.',
  checksum_mismatch: 'The data arrived damaged twice. Try again, and check the proxy or network if it keeps happening.',
  invalid_payload: 'Merch Research refused the content of this snapshot. Report the fields shown below.',
  observation_too_old: 'The snapshot is older than Merch Research keeps. It was not sent.',
  payload_too_large: 'One page is larger than Merch Research accepts.',
};

export function adviceFor(code: string, fallback: string): string {
  return ADVICE[code] ?? fallback;
}
