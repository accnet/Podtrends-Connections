/**
 * Merch Research as the extension sees it: the Collector Sync API in memory, for tests and the benchmark.
 * Every request body and every answer is checked against the contract in docs/merch-research. The real server is the one
 * in the Merch Research repository; tests/e2e runs against that.
 */
import { createHash } from 'node:crypto';
import type { FetchLike } from '../../src/sync/sync-client';
import { apiProblems } from './contract';

export const TOKEN = `ptc_live_${'A'.repeat(32)}`;
export const BASE_URL = 'http://localhost:8100';

interface Ad { position: number; listing_id: number }
interface Page { page_scan_id: string; outcome: string; ads: Ad[]; scanned_at: string }
interface Batch { seq: number; sha256: string; pages: Page[]; own: number }
export interface FakeSession {
  id: string;
  status: 'open' | 'finalized' | 'voided';
  body: Record<string, unknown>;
  batches: Map<number, Batch>;
  finalized: Record<string, unknown> | null;
}
export interface SeenRequest { method: string; path: string; body: string | null; sha256: string | null }

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, readonly extra: Record<string, unknown> = {}, readonly headers: Record<string, string> = {}) {
    super(code);
  }
}

/** What to do with one request: `lose_answer` handles it and then drops the connection. */
export type Fault =
  | 'offline'
  | 'lose_answer'
  | { status: number; code: string; retryAfter?: number; extra?: Record<string, unknown> };

export class FakeMerchResearch {
  token = TOKEN;
  connectionId = '11111111-1111-4111-8111-111111111111';
  collectorId: string | null = null;
  manual = true;
  automatic = false;
  syntheticOnly = true;
  minimumVersion = '1.3.0';
  limits = { max_body_bytes: 1_000_000, max_pages: 50, max_observations: 1000 };
  acceptAfter = '2026-01-01T00:00:00.000Z';
  sessions = new Map<string, FakeSession>();
  /** Pages by id, stored once for ever. */
  pages = new Map<string, Page & { session: string }>();
  requests: SeenRequest[] = [];
  /** Asked for every request; the first fault that is returned applies. */
  fault: (request: SeenRequest, count: number) => Fault | undefined = () => undefined;

  get observations(): number {
    return [...this.pages.values()].reduce((sum, page) => sum + page.ads.length, 0);
  }

  sent(part: string): SeenRequest[] {
    return this.requests.filter((request) => `${request.method} ${request.path}`.includes(part));
  }

  fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? init.body : null;
    const request: SeenRequest = {
      method: init.method ?? 'GET',
      path: url.pathname.replace(/^.*\/collectors\/v1/, ''),
      body,
      sha256: headers.get('X-Content-SHA256'),
    };
    this.requests.push(request);
    if (init.credentials !== 'omit' || init.redirect !== 'error') throw new Error('unsafe request options');
    const fault = this.fault(request, this.requests.length);
    if (fault === 'offline') throw new TypeError('Failed to fetch');
    try {
      if (typeof fault === 'object') {
        throw new Refusal(fault.status, fault.code, fault.extra, fault.retryAfter ? { 'Retry-After': String(fault.retryAfter) } : {});
      }
      const [schema, answer] = this.handle(request, headers);
      const problems = schema ? apiProblems(schema, answer) : [];
      if (problems.length > 0) throw new Error(`fake server breaks the contract: ${problems.join('; ')}`);
      if (fault === 'lose_answer') throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify(answer), { status: 200 });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return new Response(JSON.stringify({ detail: `Refused: ${error.code}`, error_code: error.code, ...error.extra }), {
        status: error.status,
        headers: error.headers,
      });
    }
  };

  private parse(schema: string, text: string | null): Record<string, unknown> {
    const value = JSON.parse(text ?? 'null') as Record<string, unknown>;
    const problems = apiProblems(schema, value);
    if (problems.length > 0) throw new Refusal(422, 'invalid_payload', { fields: problems });
    return value;
  }

  private handle(request: SeenRequest, headers: Headers): [string | null, unknown] {
    if (headers.get('Authorization') !== `Bearer ${this.token}`) throw new Refusal(401, 'invalid_token');
    if (headers.get('X-Collector-Protocol') !== '1') throw new Refusal(426, 'unsupported_protocol');
    const { method, path } = request;
    if (path === '/hello' && method === 'POST') return ['Hello', this.hello(request.body)];
    if (!this.manual) throw new Refusal(403, 'sync_paused');
    const match = /^\/sessions\/([^/]+)(?:\/(finalize|batches\/(\d+)))?$/.exec(path);
    if (!match) throw new Error(`no such route: ${method} ${path}`);
    const id = decodeURIComponent(match[1]!);
    if (!match[2] && method === 'PUT') return ['Session', this.register(id, request.body)];
    const session = this.sessions.get(id);
    if (!session) throw new Refusal(404, 'session_not_found');
    if (!match[2] && method === 'GET') return ['Session', this.view(session, true)];
    if (match[2] === 'finalize' && method === 'POST') return ['Finalized', this.finalize(session, request.body)];
    return ['Receipt', this.batch(session, Number(match[3]), request)];
  }

  private hello(text: string | null) {
    const body = this.parse('HelloRequest', text);
    const number = (version: string) => version.split('.').reduce((sum, part) => sum * 1000 + Number.parseInt(part, 10), 0);
    if (number(String(body.extension_version)) < number(this.minimumVersion)) {
      throw new Refusal(426, 'extension_outdated', { minimum_extension_version: this.minimumVersion });
    }
    this.collectorId ??= String(body.collector_id);
    if (this.collectorId !== body.collector_id) throw new Refusal(409, 'collector_mismatch');
    return {
      connection_id: this.connectionId,
      platform: 'etsy',
      protocols: [1],
      contract_version: '1.1.0',
      minimum_extension_version: this.minimumVersion,
      server_time: new Date().toISOString(),
      limits: this.limits,
      accept_observations_after: this.acceptAfter,
      sync: { manual: this.manual, automatic: this.manual && this.automatic },
      config_version: 1,
      policy: { live_collection: !this.syntheticOnly, synthetic_only: this.syntheticOnly },
    };
  }

  private register(id: string, text: string | null) {
    const body = this.parse('SessionRequest', text);
    if (body.trigger === 'automatic' && !this.automatic) throw new Refusal(403, 'automatic_sync_disabled');
    const known = this.sessions.get(id);
    if (known) {
      const fields = ['market', 'started_at', 'data_class'].filter((name) => known.body[name] !== body[name]);
      if (fields.length > 0) throw new Refusal(409, 'session_conflict', { fields });
      if (known.status === 'open') known.body = body;
      return this.view(known);
    }
    const session: FakeSession = { id, status: 'open', body, batches: new Map(), finalized: null };
    this.sessions.set(id, session);
    return this.view(session);
  }

  private view(session: FakeSession, withBatches = false) {
    const { body } = session;
    return {
      session_id: session.id,
      status: session.status,
      collection_status: body.collection_status,
      market: body.market,
      data_class: body.data_class,
      trigger: body.trigger,
      started_at: body.started_at,
      planned_pages: body.planned_pages,
      finished_at: null,
      finalized_at: session.status === 'finalized' ? new Date().toISOString() : null,
      finalize_result: session.finalized,
      ...(withBatches
        ? {
            batches: [...session.batches.values()].map((batch) => ({
              seq: batch.seq,
              payload_sha256: batch.sha256,
              pages: batch.pages.length,
              observations: batch.pages.reduce((sum, page) => sum + page.ads.length, 0),
              warnings: {},
              imported_at: new Date().toISOString(),
            })),
          }
        : {}),
    };
  }

  private batch(session: FakeSession, seq: number, request: SeenRequest) {
    const raw = request.body ?? '';
    if (Buffer.byteLength(raw) > this.limits.max_body_bytes) throw new Refusal(413, 'payload_too_large');
    const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
    if (request.sha256 !== sha256) throw new Refusal(400, 'checksum_mismatch');
    const known = session.batches.get(seq);
    const receipt = (status: string, batch: Batch) => ({
      seq, status,
      pages: batch.pages.length,
      observations: batch.pages.reduce((sum, page) => sum + page.ads.length, 0),
      warnings: { captured_dropped: 0, pages_already_stored: batch.pages.length - batch.own },
      payload_sha256: sha256,
    });
    if (known) {
      if (known.sha256 !== sha256) throw new Refusal(409, 'batch_conflict');
      return receipt('duplicate', known);
    }
    if (session.status !== 'open') throw new Refusal(409, 'session_finalized');
    const { pages } = this.parse('Batch', raw) as unknown as { pages: Page[] };
    if (pages.length > this.limits.max_pages || pages.reduce((n, p) => n + p.ads.length, 0) > this.limits.max_observations) {
      throw new Refusal(422, 'invalid_payload', { fields: ['pages'] });
    }
    if (pages.some((page) => page.scanned_at < this.acceptAfter)) throw new Refusal(422, 'observation_too_old');
    for (const page of pages) {
      const stored = this.pages.get(page.page_scan_id);
      if (stored && (stored.session !== session.id || stored.scanned_at !== page.scanned_at)) {
        throw new Refusal(409, 'page_scan_conflict', { page_scan_ids: [page.page_scan_id] });
      }
    }
    const fresh = pages.filter((page) => !this.pages.has(page.page_scan_id));
    for (const page of fresh) this.pages.set(page.page_scan_id, { ...page, session: session.id });
    const batch: Batch = { seq, sha256, pages, own: fresh.length };
    session.batches.set(seq, batch);
    return receipt('imported', batch);
  }

  private finalize(session: FakeSession, text: string | null) {
    const body = this.parse('FinalizeRequest', text) as unknown as {
      expected: { batches: number[]; page_scans: number; observations: number; outcomes: Record<string, number> };
      abandoned: Array<{ seq: number }>;
    };
    if (session.status === 'finalized') return session.finalized;
    const missing = body.expected.batches.filter((seq) => !session.batches.has(seq));
    if (missing.length > 0) throw new Refusal(409, 'incomplete', { missing_batches: missing });
    if (body.abandoned.some(({ seq }) => session.batches.has(seq))) throw new Refusal(422, 'invalid_payload', { fields: ['abandoned'] });
    const mine = [...this.pages.values()].filter((page) => page.session === session.id);
    const stored = { page_scans: mine.length, observations: mine.reduce((sum, page) => sum + page.ads.length, 0) };
    const differences = Object.entries(stored).filter(([name, value]) => body.expected[name as keyof typeof stored] !== value);
    const outcomes = Object.entries(body.expected.outcomes).filter(([name, n]) => mine.filter((p) => p.outcome === name).length !== n);
    if (differences.length + outcomes.length > 0) {
      throw new Refusal(409, 'count_mismatch', { differences: Object.fromEntries([...differences, ...outcomes]) });
    }
    session.status = 'finalized';
    session.finalized = {
      status: 'finalized', expected: body.expected, received: stored, warnings: {}, coverage: null, abandoned: body.abandoned,
    };
    return session.finalized;
  }
}
