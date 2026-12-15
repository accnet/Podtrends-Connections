/**
 * Merch Research as the extension sees it: the Collector Sync API for Redbubble in memory, for tests.
 * Every request body and every answer is checked against the contract in docs/merch-research.
 */
import { createHash } from 'node:crypto';
import type { FetchLike } from '../../src/sync/client';
import { apiProblems } from './contract';

export const TOKEN = `ptc_live_${'A'.repeat(32)}`;
export const BASE_URL = 'http://localhost:8100';

interface Page { page_no: number; captured_at: string; items: Array<{ work_id: number }> }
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
  syntheticOnly = false;
  minimumVersion = '1.2.0';
  limits = { max_body_bytes: 1_000_000, max_pages: 50, max_observations: 1000 };
  acceptAfter = '2026-01-01T00:00:00.000Z';
  sessions = new Map<string, FakeSession>();
  /** Snapshots that came from a file before. */
  known = new Set<string>();
  /** Pages by session and number, stored once. */
  pages = new Map<string, Page & { session: string }>();
  requests: SeenRequest[] = [];
  /** Asked for every request; the first fault that is returned applies. */
  fault: (request: SeenRequest, count: number) => Fault | undefined = () => undefined;

  get observations(): number {
    return [...this.pages.values()].reduce((sum, page) => sum + page.items.length, 0);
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
      platform: 'redbubble',
      protocols: [1],
      contract_version: '1.0.0',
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
    if (String(body.started_at) < this.acceptAfter) throw new Refusal(422, 'observation_too_old');
    if (body.data_class !== (this.syntheticOnly ? 'synthetic' : 'live')) throw new Refusal(403, 'policy_not_approved');
    const known = this.sessions.get(id);
    if (known) {
      const fields = ['market', 'category', 'sort_type', 'started_at', 'data_class'].filter((name) => known.body[name] !== body[name]);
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
      category: body.category,
      sort_type: body.sort_type,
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
              observations: batch.pages.reduce((sum, page) => sum + page.items.length, 0),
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
      observations: batch.pages.reduce((sum, page) => sum + page.items.length, 0),
      warnings: { pages_already_stored: batch.pages.length - batch.own },
      payload_sha256: sha256,
    });
    if (known) {
      if (known.sha256 !== sha256) throw new Refusal(409, 'batch_conflict');
      return receipt('duplicate', known);
    }
    if (session.status !== 'open') throw new Refusal(409, 'session_finalized');
    const { pages } = this.parse('Batch', raw) as unknown as { pages: Page[] };
    if (pages.length > this.limits.max_pages || pages.reduce((n, p) => n + p.items.length, 0) > this.limits.max_observations) {
      throw new Refusal(422, 'invalid_payload', { fields: ['pages'] });
    }
    const key = (page: Page) => `${session.id}/${page.page_no}`;
    const conflicts = pages.filter((page) => {
      const stored = this.pages.get(key(page));
      return stored && JSON.stringify({ ...stored, session: undefined }) !== JSON.stringify(page);
    });
    if (conflicts.length > 0) throw new Refusal(409, 'page_scan_conflict', { pages: conflicts.map((page) => page.page_no) });
    const fresh = pages.filter((page) => !this.pages.has(key(page)));
    for (const page of fresh) this.pages.set(key(page), { ...page, session: session.id });
    const batch: Batch = { seq, sha256, pages, own: fresh.length };
    session.batches.set(seq, batch);
    return receipt('imported', batch);
  }

  private finalize(session: FakeSession, text: string | null) {
    const body = this.parse('FinalizeRequest', text) as unknown as {
      expected: { batches: number[]; pages: number; observations: number };
      abandoned: Array<{ seq: number }>;
    };
    if (session.status === 'finalized') return session.finalized;
    const missing = body.expected.batches.filter((seq) => !session.batches.has(seq));
    if (missing.length > 0) throw new Refusal(409, 'incomplete', { missing_batches: missing });
    if (body.abandoned.some(({ seq }) => session.batches.has(seq))) throw new Refusal(422, 'invalid_payload', { fields: ['abandoned'] });
    const mine = [...this.pages.values()].filter((page) => page.session === session.id);
    const stored = { pages: mine.length, observations: mine.reduce((sum, page) => sum + page.items.length, 0) };
    const differences = Object.entries(stored).filter(([name, value]) => body.expected[name as keyof typeof stored] !== value);
    if (differences.length > 0) throw new Refusal(409, 'count_mismatch', { differences: Object.fromEntries(differences) });
    session.status = 'finalized';
    session.finalized = {
      status: 'finalized', expected: body.expected, received: stored, warnings: [], coverage: null,
      snapshot: {
        status: this.known.has(session.id) ? 'duplicate' : this.syntheticOnly ? 'checked' : 'imported',
        rows: stored.observations, works: new Set(mine.flatMap((page) => page.items.map((item) => item.work_id))).size, rows_rejected: 0,
      },
      abandoned: body.abandoned,
    };
    return session.finalized;
  }
}
