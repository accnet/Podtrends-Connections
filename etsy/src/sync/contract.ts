/**
 * The Merch Research Collector Sync API as this extension uses it.
 * Source of truth: docs/merch-research/collector-sync-api.v1.json (owned by Merch Research).
 * Nothing here touches the network or the database.
 */
import { z } from 'zod';

export const COLLECTOR_PROTOCOL = 1;
export const API_PREFIX = '/collectors/v1';
export const TOKEN_PATTERN = /^ptc_live_[0-9A-Za-z]{32}$/;
/** Merch Research accepts only these ids on a connection for synthetic data. */
const SYNTHETIC_RANGES: Array<[number, number]> = [
  [9_900_000_000_000, 9_900_999_999_999],
  [8_000_000_000_000_000, 8_099_999_999_999_999],
];

export const PAGE_OUTCOMES = [
  'ok_with_ads',
  'ok_no_ads',
  'incomplete',
  'blocked',
  'extraction_error',
  'skipped',
] as const;
export type PageOutcome = (typeof PAGE_OUTCOMES)[number];
export type DataClass = 'synthetic' | 'live';
export type SyncTrigger = 'manual' | 'automatic';

export interface AdPayload {
  position: number;
  listing_id: number;
  evidence?: string;
  captured?: {
    title?: string;
    price_text?: string;
    currency?: string;
    shop_name?: string;
    shop_id?: number;
    image_url?: string;
  };
}

export interface PagePayload {
  page_scan_id: string;
  target: { kind: 'category' | 'keyword'; category?: string; keyword?: string; sort: string };
  market: string;
  page_no: number;
  scanned_at: string;
  outcome: PageOutcome;
  organic_count?: number;
  error_code?: string;
  ads: AdPayload[];
}

export interface SessionPayload {
  market: string;
  started_at: string;
  collection_status: 'running' | 'completed' | 'stopped' | 'failed';
  trigger: SyncTrigger;
  data_class: DataClass;
  planned_pages: number;
  round_no: number;
  scan_mode: string;
  reporting_timezone: string;
  extension_version: string;
}

export interface FinalizePayload {
  collection_status: 'completed' | 'stopped' | 'failed';
  stop_reason?: string;
  finished_at: string;
  expected: {
    batches: number[];
    page_scans: number;
    observations: number;
    outcomes: Record<PageOutcome, number>;
  };
  abandoned: Array<{ seq: number; reason: string }>;
}

export const HelloAnswerSchema = z.object({
  connection_id: z.string(),
  platform: z.literal('etsy'),
  server_time: z.string(),
  contract_version: z.string().default('1.0.0'),
  limits: z.object({
    max_body_bytes: z.number().int().positive(),
    max_pages: z.number().int().positive(),
    max_observations: z.number().int().positive(),
  }),
  accept_observations_after: z.string(),
  sync: z.object({ manual: z.boolean(), automatic: z.boolean() }),
  policy: z.object({ live_collection: z.boolean(), synthetic_only: z.boolean() }),
});
export type HelloAnswer = z.infer<typeof HelloAnswerSchema>;

export const SessionAnswerSchema = z.object({
  status: z.enum(['open', 'finalized', 'voided', 'abandoned']),
  batches: z
    .array(z.object({ seq: z.number().int(), payload_sha256: z.string() }))
    .optional(),
});

export const BatchAnswerSchema = z.object({
  seq: z.number().int(),
  status: z.enum(['imported', 'duplicate']),
  payload_sha256: z.string(),
});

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

export function isSyntheticListingId(id: number): boolean {
  return SYNTHETIC_RANGES.some(([low, high]) => id >= low && id <= high);
}

// ------------------------------------------------------------------ configuration

/** What "Copy configuration" in Merch Research puts on the clipboard. `token` is present only right after it was made. */
const ConnectionConfigSchema = z.object({
  type: z.literal('merch-research-collector'),
  version: z.literal(1),
  platform: z.literal('etsy'),
  base_url: z.string(),
  token: z.string().regex(TOKEN_PATTERN).optional(),
});

export function parseConnectionConfig(text: string): { baseUrl: string; token: string | null } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('This is not a configuration copied from Merch Research');
  }
  const parsed = ConnectionConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('This is not a configuration for the Etsy Ads collector');
  }
  return { baseUrl: normalizeBaseUrl(parsed.data.base_url), token: parsed.data.token ?? null };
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
  invalid_token: 'The token is not valid. Copy the token again, or ask an administrator for a new one.',
  token_revoked: 'The token was revoked. Ask an administrator for a new connection or token.',
  token_expired: 'The token was replaced. Enter the new token.',
  connection_disabled: 'An administrator disabled this connection.',
  sync_paused: 'Sync is paused in Merch Research. Try again when it is switched on.',
  policy_not_approved: 'Collecting real Etsy data is not approved in Merch Research. Only synthetic data is accepted.',
  automatic_sync_disabled: 'Automatic sync is off in Merch Research. It was turned off here too; Sync Now still works.',
  collector_mismatch: 'The connection belongs to another installation. After a factory reset or a new browser profile, create a new connection.',
  collector_in_use: 'Another connection already serves this installation. Use that one, or have it revoked first.',
  unsupported_protocol: 'This extension version is too old for Merch Research. Update the extension.',
  unsupported_encoding: 'This extension version does not fit Merch Research. Update the extension.',
  extension_outdated: 'This extension version is too old for Merch Research. Update the extension.',
  clock_skew: 'The clock of this computer is wrong. Correct it and sync again.',
  host_permission_missing: 'The browser does not allow access to this address yet. Press Test connection and allow it.',
  not_configured: 'Enter the address and the token of the connection first.',
  bad_answer: 'The address answers, but not like Merch Research. Check the address.',
  wrong_data_class: 'This connection accepts synthetic data only and the session holds real Etsy listings. Nothing was sent.',
  wrong_region: 'Etsy showed prices in another currency than US dollars, so these are not the ads of the US market. Nothing was sent.',
  session_conflict: 'Merch Research knows this session with other values.',
  session_not_found: 'Another connection already sent this session.',
  page_scan_conflict: 'Merch Research already has other content for some pages of this session.',
  count_mismatch: 'Merch Research stored a different number of records. The data stays here; ask an administrator to look at the session.',
  checksum_mismatch: 'The data arrived damaged twice. Try again, and check the proxy or network if it keeps happening.',
  invalid_payload: 'Merch Research refused the content of this session. Report the fields shown below.',
  observation_too_old: 'The session is older than Merch Research accepts. Export it as a file if you still need it.',
  payload_too_large: 'One page is larger than Merch Research accepts.',
};

export function adviceFor(code: string, fallback: string): string {
  return ADVICE[code] ?? fallback;
}
