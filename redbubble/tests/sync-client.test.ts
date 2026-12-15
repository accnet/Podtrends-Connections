import { beforeEach, describe, expect, it } from 'vitest';
import { getDB, resetDBForTests } from '../src/storage/db';
import {
  applySnapshotRetention, assertNotSealed, deleteSession, getSession, listSessions, savePageCheckpoint,
} from '../src/storage/repositories';
import { ALARM_SYNC_CONTINUE, CollectorSyncClient } from '../src/sync/client';
import { handleSyncCommand, readSyncView } from '../src/sync/commands';
import {
  getBatches, getSyncConnection, getSyncJob, getSyncSettings, getSyncState, queueForAutomaticSync, saveSyncSettings, updateSyncState,
} from '../src/sync/store';
import { createTestSnapshot } from '../src/sync/synthetic';
import { BASE_URL, FakeMerchResearch, TOKEN, type Fault } from './support/fake-merch-research';
import { ARTIST, FIRST, FakeBrowser, SECOND, seedSnapshot } from './support/seed';

let server: FakeMerchResearch;
let browser: FakeBrowser;

async function sync(client = new CollectorSyncClient(browser), ids: string[] | null = null) {
  const { started } = await client.start('manual', ids);
  await client.idle();
  return { started, job: await getSyncJob() };
}

/** Faults in the order of matching requests: `undefined` lets one pass. */
function faults(part: string, ...list: Array<Fault | undefined>) {
  server.fault = (request) => (`${request.method} ${request.path}`.includes(part) ? list.shift() : undefined);
}

const statusOf = async (id: string) => (await getSyncState(id)).status;
const seqs = () => server.sent('/batches/').map((request) => request.path.split('/').pop());

beforeEach(async () => {
  await resetDBForTests();
  server = new FakeMerchResearch();
  browser = new FakeBrowser(server);
  await saveSyncSettings({ base_url: BASE_URL, token: TOKEN });
});

describe('Sync Now', () => {
  it('sends every ended snapshot, oldest first, and calls it synced after finalize', async () => {
    await seedSnapshot(SECOND, { pages: 2 });
    await seedSnapshot(FIRST);
    await seedSnapshot('rb_20261214_070000_cccc', { session: { status: 'running' } });
    const { job } = await sync();
    expect(job).toMatchObject({ active: false, snapshots_synced: 2, observations_synced: 20, problem: null });
    expect([...server.sessions.keys()]).toEqual([FIRST, SECOND]);
    expect(server.observations).toBe(20);
    expect(await getSyncState(FIRST)).toMatchObject({ status: 'synced', result: 'imported', pages: 3, observations: 12 });
    expect((await getBatches(FIRST)).every((batch) => batch.body === null && batch.status === 'confirmed')).toBe(true);
    expect(browser.alarms.has(ALARM_SYNC_CONTINUE)).toBe(false);
  });

  it('sends nothing when pressed again', async () => {
    await seedSnapshot(FIRST);
    await sync();
    server.requests = [];
    expect((await sync()).job).toMatchObject({ snapshots_synced: 0, problem: null });
    expect(server.requests.map((request) => request.path)).toEqual(['/hello']);
  });

  it('runs one sync when it is pressed twice at once', async () => {
    await seedSnapshot(FIRST);
    const client = new CollectorSyncClient(browser);
    const started = await Promise.all([client.start('manual'), client.start('manual')]);
    await client.idle();
    expect(started.map((s) => s.started).sort()).toEqual([false, true]);
    expect(server.sent('POST /hello')).toHaveLength(1);
  });

  it('never sends the name of an artist', async () => {
    // A page the parser did not understand keeps the whole preview text as title.
    await seedSnapshot(FIRST, { record: () => ({ title: `Item preview, Cats designed and sold by ${ARTIST}.` }) });
    await sync();
    expect(await statusOf(FIRST)).toBe('synced');
    expect(JSON.stringify(server.requests)).not.toMatch(/secret/i);
    expect(server.sent('/batches/')[0]!.body).toContain('"title":"Cats"');
  });

  it('leaves out batch tests, search listings and empty snapshots', async () => {
    await seedSnapshot(FIRST, { session: { schedule_id: '__batch_cf_test__' } });
    await seedSnapshot(SECOND, { session: { query: 'cats' } });
    await seedSnapshot('rb_20261214_070000_cccc', { pages: 0 });
    await sync();
    expect(server.sent('/sessions')).toEqual([]);
  });

  it('cuts a long snapshot into batches within the limits of hello', async () => {
    server.limits.max_pages = 10;
    await seedSnapshot(FIRST, { pages: 25 });
    await sync();
    expect(server.sent('/batches/').map((r) => JSON.parse(r.body!).pages.length)).toEqual([10, 10, 5]);
    expect(await getSyncState(FIRST)).toMatchObject({ pages: 25, observations: 100, batches: 3, batches_confirmed: 3 });
  });

  it('says so when the snapshot was there already, for example from a file', async () => {
    server.known.add(FIRST);
    await seedSnapshot(FIRST);
    await sync();
    expect(await getSyncState(FIRST)).toMatchObject({ status: 'synced', result: 'duplicate' });
  });
});

describe('what can go wrong on the way', () => {
  it('sends the same bytes again when the answer to a stored batch was lost', async () => {
    await seedSnapshot(FIRST);
    faults('/batches/', 'lose_answer');
    await sync();
    const [first, second] = server.sent('/batches/');
    expect([second!.body, second!.sha256]).toEqual([first!.body, first!.sha256]);
    expect(server.observations).toBe(12);
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('accepts that finalize was done when its answer was lost', async () => {
    await seedSnapshot(FIRST);
    faults('/finalize', 'lose_answer');
    await sync();
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('continues after the worker was stopped between two batches', async () => {
    server.limits.max_pages = 2;
    await seedSnapshot(FIRST, { pages: 6 });
    let reached: () => void;
    const dead = new Promise<void>((resolve) => (reached = resolve));
    const stuck = new FakeBrowser(server);
    stuck.alarms = browser.alarms;
    stuck.fetch = async (input, init) => {
      const answer = await server.fetch(input, init);
      if (!input.includes('/batches/1')) return answer;
      reached();
      return new Promise<Response>(() => undefined);
    };
    await new CollectorSyncClient(stuck).start('manual');
    await dead;
    expect((await getSyncJob())!.active).toBe(true);
    expect(browser.alarms.has(ALARM_SYNC_CONTINUE)).toBe(true); // wakes the next worker

    const next = new CollectorSyncClient(browser);
    await next.resumeIfNeeded();
    await next.idle();
    expect(seqs()).toEqual(['0', '1', '1', '2']);
    expect(server.observations).toBe(24);
    expect(await getSyncJob()).toMatchObject({ active: false, snapshots_synced: 1 });
  });

  it('waits for an alarm while the server is away, then goes on', async () => {
    await seedSnapshot(FIRST);
    server.fault = () => 'offline';
    const client = new CollectorSyncClient(browser);
    const { job } = await sync(client);
    expect(browser.sleeps).toEqual([5000, 10000]);
    expect(job).toMatchObject({ active: true, problem: { code: 'network' } });
    const due = Date.parse(job!.next_retry_at!);
    expect(browser.alarms.get(ALARM_SYNC_CONTINUE)).toEqual({ when: due });
    const asked = server.requests.length;
    await client.resumeIfNeeded();
    await client.idle();
    expect(server.requests).toHaveLength(asked);
    server.fault = () => undefined;
    browser.clock = due + 1;
    await client.resumeIfNeeded();
    await client.idle();
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('gives up after five failures, keeps everything and tries at once when asked', async () => {
    await seedSnapshot(FIRST);
    server.fault = () => ({ status: 503, code: 'store_unavailable' });
    const client = new CollectorSyncClient(browser);
    await sync(client);
    for (let i = 0; i < 5 && (await getSyncJob())!.active; i += 1) {
      browser.clock = Date.parse((await getSyncJob())!.next_retry_at!) + 1;
      await client.resumeIfNeeded();
      await client.idle();
    }
    expect(await getSyncJob()).toMatchObject({ active: false, problem: { code: 'not_reachable' } });
    expect(server.requests).toHaveLength(5);
    server.fault = () => undefined;
    await sync(client);
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it.each([[429, 'rate_limited'], [503, 'store_unavailable']])('waits as long as a %i asks', async (status, code) => {
    await seedSnapshot(FIRST);
    faults('/batches/', { status, code, retryAfter: 7 });
    await sync();
    expect(browser.sleeps).toEqual([7000]);
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('stops when the token is revoked halfway, and goes on with a new one', async () => {
    server.limits.max_pages = 1;
    await seedSnapshot(FIRST);
    faults('/batches/', undefined, { status: 401, code: 'token_revoked' });
    expect((await sync()).job).toMatchObject({ active: false, problem: { code: 'token_revoked' } });
    expect(await getSyncConnection()).toMatchObject({ ok: false, problem: { code: 'token_revoked' } });
    expect((await getBatches(FIRST)).map((b) => b.status)).toEqual(['confirmed', 'stored', 'stored']);
    server.token = TOKEN.replace(/A$/, 'B');
    await saveSyncSettings({ token: server.token });
    server.requests = [];
    await sync();
    expect(seqs()).toEqual(['1', '2']);
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('sends what the server says is missing', async () => {
    server.limits.max_pages = 1;
    await seedSnapshot(FIRST);
    let dropped = false;
    browser.fetch = async (input, init) => {
      if (input.endsWith('/finalize') && !dropped) {
        dropped = true;
        server.pages.delete(`${FIRST}/2`);
        server.sessions.get(FIRST)!.batches.delete(1);
      }
      return server.fetch(input, init);
    };
    expect((await sync()).job!.snapshots_synced).toBe(1);
    expect(server.observations).toBe(12);
  });

  it('blocks a snapshot whose counts differ, sends the others, and retries on demand', async () => {
    await seedSnapshot(FIRST);
    await seedSnapshot(SECOND);
    faults(`${FIRST}/finalize`, { status: 409, code: 'count_mismatch', extra: { differences: { observations: 1 } } });
    const client = new CollectorSyncClient(browser);
    await sync(client);
    expect(await statusOf(SECOND)).toBe('synced');
    expect(await getSyncState(FIRST)).toMatchObject({ status: 'blocked', problem: { code: 'count_mismatch', details: { differences: { observations: 1 } } } });
    await sync(client);
    expect(await statusOf(FIRST)).toBe('blocked'); // Sync Now leaves it alone
    await client.retry();
    await client.idle();
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('closes a snapshot that an administrator removed', async () => {
    await seedSnapshot(FIRST);
    faults('/finalize', { status: 503, code: 'store_unavailable', retryAfter: 60 });
    const client = new CollectorSyncClient(browser);
    await sync(client);
    expect(await statusOf(FIRST)).toBe('waiting');
    server.sessions.get(FIRST)!.status = 'voided';
    browser.clock += 61_000;
    await client.resumeIfNeeded();
    await client.idle();
    expect(await getSyncState(FIRST)).toMatchObject({ status: 'closed', problem: { code: 'voided' } });
  });

  it('registers again when the session expired', async () => {
    await seedSnapshot(FIRST);
    faults('/batches/', { status: 410, code: 'session_expired' });
    await sync();
    expect(server.sent(`PUT /sessions/${FIRST}`).filter((r) => !r.path.includes('batches'))).toHaveLength(2);
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('makes smaller batches when one is too large for the way there', async () => {
    await seedSnapshot(FIRST, { pages: 8 });
    faults('/batches/', { status: 413, code: 'payload_too_large' });
    await sync();
    const { batches } = server.sessions.get(FIRST)!;
    expect(batches.size).toBeGreaterThan(1);
    expect(batches.has(0)).toBe(false);
    expect(JSON.parse(server.sent('/finalize')[0]!.body!).abandoned).toEqual([{ seq: 0, reason: 'payload_too_large' }]);
    expect(server.observations).toBe(32);
  });

  it('gives its batch a new number when the server holds other content under the old one', async () => {
    await seedSnapshot(FIRST);
    let blocked = true;
    browser.fetch = async (input, init) => {
      const answer = await server.fetch(input, init);
      if (blocked && input.endsWith(FIRST) && init.method === 'PUT') {
        blocked = false;
        server.sessions.get(FIRST)!.batches.set(0, { seq: 0, sha256: 'f'.repeat(64), pages: [], own: 0 });
      }
      return answer;
    };
    await sync();
    expect([...server.sessions.get(FIRST)!.batches.keys()]).toEqual([0, 1]);
    expect(server.observations).toBe(12);
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('leaves snapshots alone that are too old; only a person can ask for one again', async () => {
    server.acceptAfter = '2026-12-14T03:00:00.000Z';
    await seedSnapshot(FIRST);
    const client = new CollectorSyncClient(browser);
    await sync(client);
    expect(await getSyncState(FIRST)).toMatchObject({ status: 'closed', problem: { code: 'observation_too_old' } });
    await client.retry();
    await client.idle();
    expect(server.sent('/sessions')).toEqual([]);
    server.acceptAfter = '2026-12-01T00:00:00.000Z';
    await client.retry([FIRST]);
    await client.idle();
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('does not call a batch sent when the server confirms other bytes', async () => {
    await seedSnapshot(FIRST);
    browser.fetch = async (input, init) => {
      const answer = await server.fetch(input, init);
      if (!input.includes('/batches/')) return answer;
      return new Response(JSON.stringify({ ...(await answer.json()), payload_sha256: '0'.repeat(64) }), { status: 200 });
    };
    expect((await sync()).job).toMatchObject({ problem: { code: 'bad_answer' }, snapshots_synced: 0 });
    expect((await getBatches(FIRST)).map((batch) => batch.status)).toEqual(['stored']);
  });

  it('reports other answers without sending data to them', async () => {
    await seedSnapshot(FIRST);
    browser.fetch = async () => new Response('<html>hi</html>', { status: 200 });
    expect((await sync()).job).toMatchObject({ active: false, problem: { code: 'bad_answer' } });
  });
});

describe('connection', () => {
  const client = () => new CollectorSyncClient(browser);

  it('tests address, token and permission without sending data', async () => {
    await seedSnapshot(FIRST);
    expect(await client().testConnection()).toMatchObject({
      ok: true, base_url: BASE_URL, data_class: 'live', contract_version: '1.0.0', manual_allowed: true, automatic_allowed: false,
    });
    expect(server.requests.map((r) => r.path)).toEqual(['/hello']);
    expect(JSON.parse(server.requests[0]!.body!).collector_id).toMatch(/^col_rb_/);
  });

  it.each([
    ['invalid_token', { token: TOKEN.replace(/A$/, 'C') }, {}],
    ['invalid_token', { token: 'short' }, {}],
    ['not_configured', { token: '' }, {}],
    ['bad_address', { base_url: 'http://podtrends.example' }, {}],
    ['extension_outdated', {}, { minimumVersion: '9.0.0' }],
    ['collector_mismatch', {}, { collectorId: 'col_somebody_else' }],
  ])('says %s', async (code, settings, state) => {
    Object.assign(server, state);
    await saveSyncSettings(settings);
    expect(await client().testConnection()).toMatchObject({ ok: false, problem: { code } });
  });

  it('needs the permission for the address', async () => {
    browser.permission = false;
    await seedSnapshot(FIRST);
    expect((await sync()).job).toMatchObject({ active: false, problem: { code: 'host_permission_missing' } });
    expect(server.requests).toEqual([]);
  });

  it('sends nothing while sync is paused', async () => {
    await seedSnapshot(FIRST);
    server.manual = false;
    expect((await sync()).job).toMatchObject({ active: false, problem: { code: 'sync_paused' } });
    expect(server.sent('/sessions')).toEqual([]);
  });

  it('keeps the token away from the screen and from another server', async () => {
    const done = client();
    expect(JSON.stringify(await handleSyncCommand(done, { type: 'MR_GET_STATE' }))).not.toContain(TOKEN);
    expect((await readSyncView()).token_hint).toBe('AAAA');
    await expect(handleSyncCommand(done, { type: 'MR_SAVE', baseUrl: 'https://other.example/api', token: '' })).rejects.toThrow('Enter the token');
    expect((await getSyncSettings()).base_url).toBe(BASE_URL);
    await handleSyncCommand(done, { type: 'MR_SAVE', baseUrl: `${BASE_URL}/api/`, token: '' });
    expect(await getSyncSettings()).toMatchObject({ base_url: `${BASE_URL}/api`, token: TOKEN });
  });
});

describe('real and made-up data', () => {
  it('sends a test snapshot only to a connection for synthetic data, and it is checked, not stored', async () => {
    const client = new CollectorSyncClient(browser);
    await client.testConnection();
    await expect(handleSyncCommand(client, { type: 'MR_SEND_TEST_SNAPSHOT' })).rejects.toThrow('synthetic');
    server.syntheticOnly = true;
    await seedSnapshot(FIRST);
    await client.testConnection();
    await handleSyncCommand(client, { type: 'MR_SEND_TEST_SNAPSHOT' });
    await client.idle();
    const test = (await listSessions()).find((session) => session.synthetic)!;
    expect(await getSyncState(test.snapshot_id)).toMatchObject({ status: 'synced', result: 'checked', observations: 60 });
    await sync(client);
    expect([...server.sessions.keys()]).toEqual([test.snapshot_id]); // the real one stays here
    expect(await statusOf(FIRST)).toBe('pending');
  });

  it('never sends a test snapshot to a connection for real data', async () => {
    const id = await createTestSnapshot();
    await sync();
    expect(server.sent('/sessions')).toEqual([]);
    await (await getDB()).put('sessions', { ...(await getSession(id))!, synthetic: undefined });
    await sync();
    expect(await getSyncState(id)).toMatchObject({ status: 'blocked', problem: { code: 'wrong_data_class' } });
    expect(server.sent('/sessions')).toEqual([]);
  });
});

describe('automatic sync', () => {
  it('needs the switch here and the permission there', async () => {
    await seedSnapshot(FIRST);
    const client = new CollectorSyncClient(browser);
    expect((await getSyncSettings()).automatic).toBe(false);
    expect((await client.start('automatic')).started).toBe(false);
    await saveSyncSettings({ automatic: true });
    await client.start('automatic');
    await client.idle();
    expect(await getSyncJob()).toMatchObject({ problem: { code: 'automatic_sync_disabled' } });
    expect((await getSyncSettings()).automatic).toBe(false);
    server.automatic = true;
    await saveSyncSettings({ automatic: true });
    await client.start('automatic');
    await client.idle();
    expect(JSON.parse(server.sent(`PUT /sessions/${FIRST}`)[0]!.body!).trigger).toBe('automatic');
    expect(await statusOf(FIRST)).toBe('synced');
  });

  it('sends complete snapshots only, and asks nobody when nothing waits', async () => {
    server.automatic = true;
    await saveSyncSettings({ automatic: true });
    await seedSnapshot(FIRST, { session: { status: 'failed', block_reason: 'challenge' } as never });
    expect((await new CollectorSyncClient(browser).start('automatic')).started).toBe(false);
    expect(server.requests).toEqual([]);
    await sync(); // a person may send it
    expect(JSON.parse(server.sent('/finalize')[0]!.body!)).toMatchObject({ collection_status: 'failed', stop_reason: 'challenge' });
  });

  it('keeps a queued snapshot when old ones are cleaned up', async () => {
    await saveSyncSettings({ automatic: true });
    await seedSnapshot(FIRST);
    await queueForAutomaticSync((await getSession(FIRST))!);
    await seedSnapshot(SECOND);
    await seedSnapshot('rb_20261214_070000_cccc');
    expect(await applySnapshotRetention(1)).toBe(1);
    expect((await listSessions()).map((s) => s.snapshot_id)).toEqual(['rb_20261214_070000_cccc', FIRST]);
  });
});

describe('a snapshot that was sent', () => {
  it('takes no more pages', async () => {
    await seedSnapshot(FIRST);
    await expect(assertNotSealed(FIRST)).resolves.toBeUndefined();
    await sync();
    await expect(assertNotSealed(FIRST)).rejects.toThrow('already sent');
    await expect(savePageCheckpoint({ snapshotId: FIRST, page: 4, url: '', hasNextPage: false, rawObservations: [] }))
      .rejects.toThrow('already sent');
    expect((await getSession(FIRST))!.total_records).toBe(12);
  });

  it('can be deleted with its sync rows, but not while it is being sent', async () => {
    await seedSnapshot(FIRST);
    await sync();
    await updateSyncState(FIRST, { status: 'sending' });
    await expect(deleteSession(FIRST)).rejects.toThrow('being sent');
    await updateSyncState(FIRST, { status: 'synced' });
    await deleteSession(FIRST);
    expect(await getBatches(FIRST)).toEqual([]);
    expect(await (await getDB()).count('sync_sessions')).toBe(0);
  });
});
