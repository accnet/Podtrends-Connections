import { openDB } from 'idb';
import JSZip from 'jszip';
import { beforeEach, describe, expect, it } from 'vitest';
import { MockBrowserAdapter } from '../../src/adapters/browser-adapter';
import { ScanEngine } from '../../src/engine/scan-engine';
import { buildExportArtifacts, buildZipExportBytes } from '../../src/pipeline/exporter';
import { DB_NAME, DB_VERSION, closeDb, deleteDatabaseSafely, getDb, resetDatabaseForTesting } from '../../src/storage/db';
import { executeSafeReset } from '../../src/storage/reset-manager';
import { getPendingSyncCount, getSettings, saveSettings } from '../../src/storage/repositories';
import { CollectorSyncClient } from '../../src/sync/sync-client';
import { getSyncJob, getSyncSession } from '../../src/sync/sync-store';
import { PACKAGE, packageProblems } from '../support/contract';
import { BASE_URL, FakeMerchResearch, TOKEN } from '../support/fake-merch-research';
import { seedSession } from '../support/seed';

/** Reads the exporter's CSV, quoted cells with commas and line breaks included. */
function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted && c === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === ',' || c === '\n')) {
      rows[rows.length - 1]!.push(cell);
      cell = '';
      if (c === '\n') rows.push([]);
    } else cell += c;
  }
  const [head, ...data] = rows.filter((row) => row.length > 0);
  return data.map((row) => Object.fromEntries(head!.map((name, i) => [name, row[i]!])));
}

beforeEach(async () => {
  await resetDatabaseForTesting();
});

describe('stored data', () => {
  it('drops the queue and the untrue labels of version 1.2 and keeps every record', async () => {
    await closeDb();
    await deleteDatabaseSafely();
    const old = await openDB(DB_NAME, 3, {
      upgrade(db) {
        for (const name of ['ad_observations', 'master_listings']) {
          db.createObjectStore(name, { keyPath: name === 'ad_observations' ? 'idempotency_key' : 'listing_id' }).createIndex('by_sync_status', 'sync_status');
        }
        db.createObjectStore('sync_queue', { keyPath: 'batch_id' }).createIndex('by_status', 'status');
        db.createObjectStore('kv_state', { keyPath: 'key' });
      },
    });
    const labels = ['synced', 'uploading', 'failed', 'local_only'];
    for (const label of labels) await old.put('ad_observations', { idempotency_key: label, sync_status: label });
    await old.put('master_listings', { listing_id: '1', sync_status: 'synced' });
    await old.put('sync_queue', { batch_id: 'old', status: 'uploading' });
    old.close();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(Object.fromEntries((await db.getAll('ad_observations')).map((o) => [o.idempotency_key, o.sync_status]))).toEqual({
      synced: 'ready_to_sync', uploading: 'ready_to_sync', failed: 'ready_to_sync', local_only: 'local_only',
    });
    expect((await db.get('master_listings', '1'))!.sync_status).toBe('ready_to_sync');
    expect([await db.count('sync_queue'), await db.count('sync_sessions')]).toEqual([0, 0]);
  });

  it('keeps identity and token when one stored setting cannot be read', async () => {
    const before = await saveSettings({ backend_enabled: true, backend_api_token: TOKEN });
    const db = await getDb();
    const record = (await db.getAll('kv_state')).find((r) => (r.value as { collector_id?: string } | null)?.collector_id)!;
    await db.put('kv_state', { ...record, value: { ...before, sync_max_retries: 'many', daily_page_budget: -1 } });
    const after = await getSettings();
    expect(after).toMatchObject({ collector_id: before.collector_id, backend_api_token: TOKEN, backend_enabled: true });
    expect(after.sync_max_retries).toBe(6);
  });
});

describe('factory reset', () => {
  it('stops a running sync, clears this computer only, and makes a new installation', async () => {
    const server = new FakeMerchResearch();
    const adapter = new MockBrowserAdapter();
    const before = await saveSettings({ backend_enabled: true, backend_base_url: BASE_URL, backend_api_token: TOKEN });
    server.limits.max_pages = 1;
    await seedSession('ses_first_');
    let reached: () => void;
    const hanging = new Promise<void>((resolve) => (reached = resolve));
    const syncClient = new CollectorSyncClient({
      adapter,
      fetch: async (input, init) => {
        if (!input.includes('/batches/1')) return server.fetch(input, init);
        reached();
        return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    });
    await syncClient.start('manual');
    await hanging;
    const result = await executeSafeReset({ tier: 'factory_reset', confirmed: true, engine: new ScanEngine(adapter), syncClient, adapter });

    expect(result.ok).toBe(true);
    expect(syncClient.isRunning).toBe(false);
    expect(await getSyncJob()).toBeNull();
    const db = await getDb();
    expect(await Promise.all((['scan_runs', 'sync_queue', 'sync_sessions'] as const).map((name) => db.count(name)))).toEqual([0, 0, 0]);
    const after = await getSettings();
    expect(after).toMatchObject({ backend_enabled: false, backend_api_token: '', auto_sync_enabled: false });
    expect(after.collector_id).not.toBe(before.collector_id);
    expect(server.observations).toBe(4); // what Merch Research had stays
    expect(server.requests.every((r) => ['POST', 'PUT', 'GET'].includes(r.method))).toBe(true);

    // The old connection belongs to the old installation.
    await saveSettings({ backend_enabled: true });
    expect(await syncClient.testConnection({ baseUrl: BASE_URL, token: TOKEN })).toMatchObject({ problem: { code: 'collector_mismatch' } });
  });

  it('keeps the connection when only collected data is cleared', async () => {
    const adapter = new MockBrowserAdapter();
    const server = new FakeMerchResearch();
    await saveSettings({ backend_enabled: true, backend_base_url: BASE_URL, backend_api_token: TOKEN });
    const syncClient = new CollectorSyncClient({ adapter, fetch: server.fetch });
    await seedSession('ses_first_');
    await syncClient.start('manual');
    await syncClient.idle();
    await executeSafeReset({ tier: 'clear_collection_data', confirmed: true, engine: new ScanEngine(adapter), syncClient, adapter });
    await seedSession('ses_second', { startedAt: '2026-12-14T06:00:00.000Z' });
    await syncClient.start('manual');
    await syncClient.idle();
    expect((await getSyncSession('ses_second')).status).toBe('synced');
    expect(server.observations).toBe(24);
  });
});

describe('export', () => {
  it('writes exactly the columns of the package schema, without the token', async () => {
    await saveSettings({ backend_enabled: true, backend_base_url: BASE_URL, backend_api_token: TOKEN });
    await seedSession('ses_first_', {
      pages: 4,
      page: (i) => (i === 3 ? { result: 'network_error', outcome: 'NETWORK_ERROR', ads_count: 0, organic_count: 0, keyword: null, detected_page: null } : {}),
    });
    await seedSession('ses_second', { startedAt: '2026-12-14T06:00:00.000Z' });
    const artifacts = await buildExportArtifacts({ startDate: '2026-12-14', endDate: '2026-12-14' });
    expect(packageProblems('manifest', artifacts.manifest)).toEqual([]);
    const datasets = PACKAGE['x-datasets'] as Record<string, { required: boolean; row?: { properties: object } }>;
    for (const [name, dataset] of Object.entries(datasets)) {
      const file = Object.keys(artifacts.files).find((f) => f.endsWith(`_${name}.csv`))!;
      if (!dataset.required) { expect(file).toBeDefined(); continue; }
      const rows = parseCsv(artifacts.files[file]!);
      expect(Object.keys(rows[0]!)).toEqual(Object.keys(dataset.row!.properties));
      expect(rows.flatMap((row) => packageProblems(name, row))).toEqual([]);
      expect((artifacts.manifest.record_counts as Record<string, number>)[name]).toBe(rows.length);
    }
    expect(artifacts.files[Object.keys(artifacts.files).find((f) => f.endsWith('_page_scans.csv'))!]!.split('\n')[4]).toContain(',graphic t-shirt,');

    const zip = await JSZip.loadAsync(await buildZipExportBytes(artifacts));
    const texts = await Promise.all(Object.values(zip.files).map((file) => file.async('string')));
    expect(texts).toHaveLength(9);
    expect(texts.some((text) => text.includes(TOKEN.slice(9)))).toBe(false);
    expect(texts.some((text) => text.includes('[CONFIGURED_REDACTED]'))).toBe(true);
  });

  it('exports one session with everything that belongs to it', async () => {
    await seedSession('ses_first_');
    await seedSession('ses_midnight', { startedAt: '2026-12-14T23:59:58.000Z', firstListing: 100, page: (i) => ({ report_date: i > 1 ? '2026-12-15' : '2026-12-14' }) });
    const one = await buildExportArtifacts({ sessionId: 'ses_midnight' });
    expect(one.manifest).toMatchObject({ record_counts: { observations: 12, page_scans: 3, sessions: 1 } });
    const nextDay = await buildExportArtifacts({ reportDate: '2026-12-15' });
    expect(nextDay.manifest).toMatchObject({ record_counts: { page_scans: 1, sessions: 1 } });
    expect(await getPendingSyncCount()).toBe(0);
  });
});
