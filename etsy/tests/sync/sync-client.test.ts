import { beforeEach, describe, expect, it } from 'vitest';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
import { getDb, resetDatabaseForTesting } from '../../src/storage/db';
import { getPendingSyncCount, getSettings, saveSettings } from '../../src/storage/repositories';
import { ALARM_SYNC_CONTINUE, CollectorSyncClient, type SyncClientOptions } from '../../src/sync/sync-client';
import { getSessionBatches, getSyncConnection, getSyncJob, getSyncSession } from '../../src/sync/sync-store';
import { BASE_URL, FakeMerchResearch, TOKEN, type Fault } from '../support/fake-merch-research';
import { SYNTHETIC_ID, seedSession } from '../support/seed';

let server: FakeMerchResearch;
let adapter: MockBrowserAdapter;
let clock: number;
let sleeps: number[];

function client(options: Partial<SyncClientOptions> = {}): CollectorSyncClient {
  return new CollectorSyncClient({
    fetch: server.fetch,
    adapter,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    random: () => 0.5,
    ...options,
  });
}

async function sync(sender = client(), ids: string[] | null = null) {
  const { started } = await sender.start('manual', ids);
  await sender.idle();
  return { started, job: await getSyncJob() };
}

/** Faults in the order of matching requests: `undefined` lets one pass. */
function faults(part: string, ...list: Array<Fault | undefined>) {
  server.fault = (request) => (`${request.method} ${request.path}`.includes(part) ? list.shift() : undefined);
}

async function statuses() {
  return (await (await getDb()).getAll('sync_sessions')).map((s) => [s.session_id, s.status]);
}

beforeEach(async () => {
  await resetDatabaseForTesting();
  server = new FakeMerchResearch();
  adapter = new MockBrowserAdapter();
  clock = Date.now();
  sleeps = [];
  await saveSettings({ backend_enabled: true, backend_base_url: BASE_URL, backend_api_token: TOKEN });
});

describe('Sync Now', () => {
  it('sends every ended session, oldest first, and calls it synced after finalize', async () => {
    await seedSession('ses_second', { startedAt: '2026-12-14T05:00:00.000Z', pages: 2 });
    await seedSession('ses_first_', { startedAt: '2026-12-14T02:00:00.000Z' });
    await seedSession('ses_running', { startedAt: '2026-12-14T07:00:00.000Z', ended: false });
    expect(await getPendingSyncCount()).toBe(32);

    const { job } = await sync();

    expect(job).toMatchObject({ active: false, sessions_synced: 2, observations_synced: 20, problem: null });
    expect([...server.sessions.keys()]).toEqual(['ses_first_', 'ses_second']);
    expect(server.observations).toBe(20);
    expect(await statuses()).toEqual([['ses_first_', 'synced'], ['ses_second', 'synced']]);
    expect(await getPendingSyncCount()).toBe(12); // the running scan
    expect((await getSessionBatches('ses_first_')).every((b) => b.body === null && b.status === 'confirmed')).toBe(true);
    expect(adapter.alarms.has(ALARM_SYNC_CONTINUE)).toBe(false);
  });

  it('sends no batch when pressed again', async () => {
    await seedSession('ses_first_');
    await sync();
    const before = server.sent('/batches/').length;
    const { job } = await sync();
    expect(server.sent('/batches/')).toHaveLength(before);
    expect(job).toMatchObject({ sessions_synced: 0, problem: null });
  });

  it('runs one sync when it is pressed twice at once', async () => {
    await seedSession('ses_first_');
    const sender = client();
    const started = await Promise.all([sender.start('manual'), sender.start('manual')]);
    await sender.idle();
    expect(started.map((s) => s.started).sort()).toEqual([false, true]);
    expect(server.sent('POST /hello')).toHaveLength(1);
  });

  it('sends only the session that was asked for', async () => {
    await seedSession('ses_first_');
    await seedSession('ses_second', { startedAt: '2026-12-14T05:00:00.000Z' });
    await sync(client(), ['ses_second']);
    expect([...server.sessions.keys()]).toEqual(['ses_second']);
  });

  it('cuts a long session into batches within the limits of hello', async () => {
    server.limits = { max_body_bytes: 1_000_000, max_pages: 10, max_observations: 1000 };
    await seedSession('ses_first_', { pages: 25 });
    await sync();
    expect(server.sent('/batches/').map((r) => JSON.parse(r.body!).pages.length)).toEqual([10, 10, 5]);
    expect(await getSyncSession('ses_first_')).toMatchObject({ pages: 25, observations: 100, batches: 3, batches_confirmed: 3 });
  });

  it('sends failed pages too, and closes a session that read nothing', async () => {
    await seedSession('ses_blocked', {
      pages: 3,
      page: (i) => (i === 2 ? { result: 'captcha', outcome: 'CAPTCHA_DETECTED', ads_count: 0, organic_count: 0, keyword: null } : {}),
      run: { status: 'stopped', completion_reason: 'STOPPED_ACCESS_RESTRICTED' },
    });
    await seedSession('ses_empty_', { pages: 0, startedAt: '2026-12-14T06:00:00.000Z' });
    await sync();
    const finalize = JSON.parse(server.sent('/finalize')[0]!.body!);
    expect(finalize).toMatchObject({ collection_status: 'stopped', expected: { page_scans: 3, outcomes: { ok_with_ads: 2, blocked: 1 } } });
    expect((await getSyncSession('ses_empty_')).status).toBe('closed');
    expect(server.sessions.has('ses_empty_')).toBe(false);
  });
});

describe('what can go wrong on the way', () => {
  it('sends the same bytes again when the answer to a stored batch was lost', async () => {
    await seedSession('ses_first_');
    faults('/batches/', 'lose_answer');
    await sync();
    const [first, second] = server.sent('/batches/');
    expect(second!.body).toBe(first!.body);
    expect(second!.sha256).toBe(first!.sha256);
    expect(server.observations).toBe(12);
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('accepts that finalize was done when its answer was lost', async () => {
    await seedSession('ses_first_');
    faults('/finalize', 'lose_answer');
    await sync();
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('continues after the worker was stopped between two batches', async () => {
    server.limits.max_pages = 2;
    await seedSession('ses_first_', { pages: 6 });
    // The first worker never gets an answer to its second batch: nothing in it runs after that.
    let reached: () => void;
    const dead = new Promise<void>((resolve) => (reached = resolve));
    const stuck = client({
      fetch: async (input, init) => {
        if (input.includes('/batches/1')) {
          await server.fetch(input, init);
          reached();
          return new Promise<Response>(() => undefined);
        }
        return server.fetch(input, init);
      },
    });
    await stuck.start('manual');
    await dead;
    expect((await getSyncJob())!.active).toBe(true);
    expect(adapter.alarms.has(ALARM_SYNC_CONTINUE)).toBe(true); // what wakes the browser's next worker
    expect(server.observations).toBe(16);

    const next = client();
    await next.resumeIfNeeded();
    await next.idle();

    expect(server.sent('/batches/').map((r) => r.path.split('/').pop())).toEqual(['0', '1', '1', '2']);
    expect(server.observations).toBe(24);
    expect(await getSyncJob()).toMatchObject({ active: false, sessions_synced: 1 });
    expect(adapter.alarms.has(ALARM_SYNC_CONTINUE)).toBe(false);
  });

  it('waits for an alarm while the server is away, then goes on', async () => {
    await seedSession('ses_first_');
    server.fault = () => 'offline';
    const sender = client();
    const { job } = await sync(sender);
    expect(sleeps).toEqual([5000, 10000]);
    expect(job).toMatchObject({ active: true, problem: { code: 'network' } });
    const due = Date.parse(job!.next_retry_at!);
    expect(adapter.alarms.get(ALARM_SYNC_CONTINUE)!.scheduledTime).toBe(due);
    const asked = server.requests.length;
    await sender.resumeIfNeeded(); // a browser start before the time is up
    await sender.idle();
    expect(server.requests).toHaveLength(asked);

    server.fault = () => undefined;
    clock = due + 1;
    await sender.resumeIfNeeded();
    await sender.idle();
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('tries at once when a person asks during the wait', async () => {
    await seedSession('ses_first_');
    let away = true;
    server.fault = () => (away ? 'offline' : undefined);
    const waiting = await sync();
    expect(waiting.job).toMatchObject({ active: true, sessions_synced: 0 });
    expect(waiting.job!.next_retry_at).not.toBeNull();
    away = false;
    const { started, job } = await sync();
    expect(started).toBe(true);
    expect(job).toMatchObject({ active: false, sessions_synced: 1, problem: null });
    expect(server.observations).toBe(12);
  });

  it('gives up after the set number of failures and keeps everything', async () => {
    await saveSettings({ sync_max_retries: 2 });
    await seedSession('ses_first_');
    server.fault = () => ({ status: 503, code: 'store_unavailable' });
    const { job } = await sync();
    expect(job).toMatchObject({ active: false, problem: { code: 'not_reachable' } });
    expect(await getPendingSyncCount()).toBe(12);
    server.fault = () => undefined;
    await sync();
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it.each([[429, 'rate_limited'], [503, 'store_unavailable']])('waits as long as a %i asks', async (status, code) => {
    await seedSession('ses_first_');
    faults('/batches/', { status, code, retryAfter: 7 });
    await sync();
    expect(sleeps).toEqual([7000]);
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('stops when the token is revoked halfway, and goes on with a new one', async () => {
    server.limits.max_pages = 1;
    await seedSession('ses_first_');
    faults('/batches/', undefined, { status: 401, code: 'token_revoked' });
    const { job } = await sync();
    expect(job).toMatchObject({ active: false, problem: { code: 'token_revoked' } });
    expect(await getSyncConnection()).toMatchObject({ ok: false, problem: { code: 'token_revoked' } });
    expect((await getSessionBatches('ses_first_')).map((b) => [b.status, b.body !== null])).toEqual([
      ['confirmed', true], ['stored', true], ['stored', true],
    ]);
    server.token = TOKEN.replace(/A$/, 'B');
    await saveSettings({ backend_api_token: server.token });
    server.requests = [];
    await sync();
    expect(server.sent('/batches/').map((r) => r.path.split('/').pop())).toEqual(['1', '2']);
    expect(server.observations).toBe(12);
  });

  it('sends what the server says is missing', async () => {
    server.limits.max_pages = 1;
    await seedSession('ses_first_');
    const original = server.fetch;
    let dropped = false;
    const { job } = await sync(client({
      fetch: async (input, init) => {
        if (input.endsWith('/finalize') && !dropped) {
          dropped = true; // the server lost a batch
          const session = server.sessions.get('ses_first_')!;
          for (const page of session.batches.get(1)!.pages) server.pages.delete(page.page_scan_id);
          session.batches.delete(1);
        }
        return original(input, init);
      },
    }));
    expect(job!.sessions_synced).toBe(1);
    expect(server.observations).toBe(12);
  });

  it('blocks a session whose counts differ, sends the others, and retries on demand', async () => {
    await seedSession('ses_first_');
    await seedSession('ses_second', { startedAt: '2026-12-14T05:00:00.000Z' });
    faults('ses_first_/finalize', { status: 409, code: 'count_mismatch', extra: { differences: { observations: 1 } } });
    const sender = client();
    await sync(sender);
    expect(await statuses()).toEqual([['ses_first_', 'blocked'], ['ses_second', 'synced']]);
    expect((await getSyncSession('ses_first_')).problem).toMatchObject({ code: 'count_mismatch', details: { differences: { observations: 1 } } });
    expect((await getSessionBatches('ses_first_')).every((b) => b.body !== null)).toBe(true);
    await sync(sender);
    expect((await getSyncSession('ses_first_')).status).toBe('blocked'); // Sync Now leaves it alone
    expect(await sender.retryFailed()).toMatchObject({ retried: 1, started: true });
    await sender.idle();
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('sends nothing when the server already has the session, for example from a file', async () => {
    await seedSession('ses_first_');
    await sync();
    const db = await getDb();
    await db.clear('sync_sessions');
    await db.clear('sync_queue');
    server.requests = [];
    await sync();
    expect(server.sent('/batches/')).toEqual([]);
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('closes a session that an administrator removed', async () => {
    await seedSession('ses_first_');
    faults('/finalize', { status: 503, code: 'store_unavailable', retryAfter: 60 });
    const sender = client();
    await sync(sender);
    server.sessions.get('ses_first_')!.status = 'voided';
    clock += 61_000;
    await sender.resumeIfNeeded();
    await sender.idle();
    expect(await getSyncSession('ses_first_')).toMatchObject({ status: 'closed', problem: { code: 'voided' } });
  });

  it('registers again when the session expired', async () => {
    await seedSession('ses_first_');
    faults('/batches/', { status: 410, code: 'session_expired' });
    await sync();
    expect(server.sent('PUT /sessions/ses_first_').filter((r) => !r.path.includes('batches'))).toHaveLength(2);
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('makes smaller batches when one is too large for the way there', async () => {
    await seedSession('ses_first_', { pages: 8 });
    faults('/batches/', { status: 413, code: 'payload_too_large' });
    await sync();
    const session = server.sessions.get('ses_first_')!;
    expect(session.batches.size).toBeGreaterThan(1);
    expect(session.batches.has(0)).toBe(false);
    expect(JSON.parse(server.sent('/finalize')[0]!.body!).abandoned).toEqual([{ seq: 0, reason: 'payload_too_large' }]);
    expect(server.observations).toBe(32);
  });

  it('gives its batch a new number when the server holds other content under the old one', async () => {
    await seedSession('ses_first_');
    let blocked = true;
    const original = server.fetch;
    const sender = client({
      fetch: async (input, init) => {
        const answer = await original(input, init);
        if (blocked && input.endsWith('/sessions/ses_first_') && init.method === 'PUT') {
          blocked = false;
          server.sessions.get('ses_first_')!.batches.set(0, { seq: 0, sha256: 'f'.repeat(64), pages: [], own: 0 });
        }
        return answer;
      },
    });
    await sync(sender);
    expect([...server.sessions.get('ses_first_')!.batches.keys()]).toEqual([0, 1]);
    expect(server.observations).toBe(12);
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });

  it('does not send a session that is too old, and keeps it', async () => {
    server.acceptAfter = '2026-12-14T03:00:00.000Z';
    await seedSession('ses_first_');
    await sync();
    expect(await getSyncSession('ses_first_')).toMatchObject({ status: 'blocked', problem: { code: 'observation_too_old' } });
    expect(server.sent('/sessions')).toEqual([]);
    expect(await getPendingSyncCount()).toBe(12);
  });

  it('reports other answers without sending data to them', async () => {
    await seedSession('ses_first_');
    const { job } = await sync(client({ fetch: async () => new Response('<html>hi</html>', { status: 200 }) }));
    expect(job).toMatchObject({ active: false, problem: { code: 'bad_answer' } });
  });
});

describe('connection', () => {
  it('tests address, token and permissions without sending data', async () => {
    await seedSession('ses_first_');
    const result = await client().testConnection({ baseUrl: `${BASE_URL}/`, token: ` ${TOKEN} ` });
    expect(result).toMatchObject({ ok: true, base_url: BASE_URL, data_class: 'synthetic', contract_version: '1.1.0', manual_allowed: true, automatic_allowed: false });
    expect(server.requests.map((r) => r.path)).toEqual(['/hello']);
    expect(JSON.stringify(await getSyncConnection())).not.toContain(TOKEN);
  });

  it.each([
    ['invalid_token', { token: TOKEN.replace(/A$/, 'C') }, {}],
    ['invalid_token', { token: 'short' }, {}],
    ['not_configured', { token: '' }, {}],
    ['bad_address', { baseUrl: 'http://podtrends.example' }, {}],
    ['extension_outdated', {}, { minimumVersion: '9.0.0' }],
    ['collector_mismatch', {}, { collectorId: 'col_somebody_else' }],
  ])('says %s', async (code, target, state) => {
    Object.assign(server, state);
    expect(await client().testConnection({ baseUrl: BASE_URL, token: TOKEN, ...target })).toMatchObject({ ok: false, problem: { code } });
  });

  it('needs the permission for the address', async () => {
    adapter.hostPermissionGranted = false;
    await seedSession('ses_first_');
    expect((await sync()).job).toMatchObject({ active: false, problem: { code: 'host_permission_missing' } });
    expect(server.requests).toEqual([]);
  });

  it('does nothing while sync is paused, or in local-only mode', async () => {
    await seedSession('ses_first_');
    server.manual = false;
    expect((await sync()).job).toMatchObject({ active: false, problem: { code: 'sync_paused' } });
    expect(server.sent('/sessions')).toEqual([]);
    await saveSettings({ backend_enabled: false });
    expect((await sync()).started).toBe(false);
  });

  it('never sends real listings to a connection for synthetic data', async () => {
    await seedSession('ses_real__', { listingBase: 1_400_000_000 });
    await sync();
    expect(await getSyncSession('ses_real__')).toMatchObject({ status: 'blocked', problem: { code: 'wrong_data_class' } });
    expect(server.requests.map((r) => r.path)).toEqual(['/hello']);
    expect(SYNTHETIC_ID).toBeGreaterThan(1_400_000_000);
  });

  it('does not send a US session whose prices are in another currency', async () => {
    await seedSession('ses_vietnam', { priceText: '₫370102' });
    await seedSession('ses_us______', { firstListing: 50 });
    await sync();
    expect(await getSyncSession('ses_vietnam')).toMatchObject({ status: 'blocked', problem: { code: 'wrong_region' } });
    expect(server.sent('/sessions').filter((r) => r.path.includes('ses_vietnam'))).toEqual([]);
    expect(await getSyncSession('ses_us______')).toMatchObject({ status: 'synced' });
  });
});

describe('automatic sync', () => {
  it('needs the switch here and the permission there', async () => {
    await seedSession('ses_first_');
    const sender = client();
    expect((await getSettings()).auto_sync_enabled).toBe(false);
    expect((await sender.start('automatic')).started).toBe(false);

    await saveSettings({ auto_sync_enabled: true });
    await sender.start('automatic');
    await sender.idle();
    expect(await getSyncJob()).toMatchObject({ problem: { code: 'automatic_sync_disabled' } });
    expect((await getSettings()).auto_sync_enabled).toBe(false);
    expect(server.sent('/sessions')).toEqual([]);

    server.automatic = true;
    await saveSettings({ auto_sync_enabled: true });
    await sender.start('automatic');
    await sender.idle();
    expect(JSON.parse(server.sent('PUT /sessions/ses_first_')[0]!.body!).trigger).toBe('automatic');
    expect((await getSyncSession('ses_first_')).status).toBe('synced');
  });
});
