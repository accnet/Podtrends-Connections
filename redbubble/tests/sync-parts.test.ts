import { openDB } from 'idb';
import { extractCategoryAndQueryFromUrl } from '../src/adapters/redbubble/parsers';
import { beforeEach, describe, expect, it } from 'vitest';
import { DB_NAME, getDB, resetDBForTests } from '../src/storage/db';
import { deleteSession, getSessionObservations } from '../src/storage/repositories';
import { hostPermissionPattern, isSyntheticWorkId, normalizeBaseUrl, parseConnectionConfig } from '../src/sync/contract';
import { toFinalize, toPages, toSession } from '../src/sync/mapping';
import { planBatches } from '../src/sync/planner';
import { notSyncable } from '../src/sync/store';
import { createTestSnapshot } from '../src/sync/synthetic';
import type { CollectionSession } from '../src/types/models';
import { apiProblems } from './support/contract';
import { TOKEN } from './support/fake-merch-research';
import { FIRST, record } from './support/seed';

beforeEach(() => resetDBForTests());

describe('mapping', () => {
  it('keeps pages and positions in order and leaves out rows without a usable id', () => {
    const pages = toPages([
      record(FIRST, 2, 1), record(FIRST, 1, 2, { price: null, currency: '', rank: null }), record(FIRST, 1, 1),
      record(FIRST, 3, 1, { work_id: '' }), record(FIRST, 1, 3, { work_id: 'abc' }),
    ]);
    expect(pages.map((page) => [page.page_no, page.items.map((item) => item.position)])).toEqual([[1, [1, 2]], [2, [1]]]);
    expect(Object.keys(pages[0]!.items[1]!)).toEqual(['position', 'work_id', 'title', 'product_url', 'product_type', 'product_variant']);
    expect(apiProblems('Batch', { pages })).toEqual([]);
  });

  it('builds bodies that fit the contract', async () => {
    const id = await createTestSnapshot();
    const session = (await (await getDB()).get('sessions', id))!;
    const pages = toPages(await getSessionObservations(id));
    expect(pages.flatMap((page) => page.items).every((item) => isSyntheticWorkId(item.work_id))).toBe(true);
    expect(apiProblems('Batch', { pages })).toEqual([]);
    expect(apiProblems('SessionRequest', toSession(session, { trigger: 'manual', dataClass: 'synthetic', extensionVersion: '1.2.0' }))).toEqual([]);
    expect(apiProblems('FinalizeRequest', toFinalize(session, { batches: [0], pages: 3, observations: 60 }, []))).toEqual([]);
  });

  it('keeps one test snapshot', async () => {
    const first = await createTestSnapshot(new Date('2026-12-14T01:00:00Z'));
    const second = await createTestSnapshot(new Date('2026-12-14T02:00:00Z'));
    expect(await (await getDB()).getAllKeys('sessions')).toEqual([second]);
    expect(await getSessionObservations(first)).toEqual([]);
    await deleteSession(second);
  });
});

describe('which listings are sent', () => {
  it.each([
    ['https://www.redbubble.com/shop/t-shirts?iaCode=u-tees&sortOrder=trending', null],
    ['https://www.redbubble.com/shop?iaCode=u-tees&sortOrder=trending&includeMatureContent=true', null],
    ['https://www.redbubble.com/shop?iaCode=all-departments&sortOrder=trending', null],
    ['https://www.redbubble.com/shop/stickers?iaCode=all-stickers&sortOrder=trending', null],
    ['https://www.redbubble.com/shop/sweatshirts?iaCode=u-sweatshirts&sortOrder=trending', null],
    ['https://www.redbubble.com/shop/cat+dad?iaCode=u-tees&sortOrder=trending', 'search listing'],
    ['https://www.redbubble.com/shop?iaCode=u-tees&query=cat%20dad', 'search listing'],
    ['https://www.redbubble.com/shop/shirts?iaCode=u-tees', 'search listing'],
  ])('%s', (url, reason) => {
    const { category, query } = extractCategoryAndQueryFromUrl(new URL(url));
    expect(notSyncable({ status: 'completed', total_records: 5, schedule_id: null, category, query } as CollectionSession)).toBe(reason);
  });
});

describe('planner', () => {
  it('counts the bytes that are sent and never splits a page', () => {
    const pages = toPages(Array.from({ length: 40 }, (_, i) => record(FIRST, 1 + (i % 8), 1 + i, { title: `Mèo ${i} 猫` })));
    for (let maxBytes = 2500; maxBytes < 4000; maxBytes += 25) {
      const batches = [...planBatches(pages, { maxBytes, maxPages: 50, maxObservations: 1000 })];
      expect(batches.length).toBeGreaterThan(1);
      for (const batch of batches) {
        expect(new TextEncoder().encode(batch.body).length).toBe(batch.bytes);
        expect(batch.bytes).toBeLessThanOrEqual(maxBytes);
      }
      expect(batches.flatMap((batch) => JSON.parse(batch.body).pages)).toEqual(pages);
    }
  });
});

describe('address and configuration', () => {
  it('allows plain http only for private addresses', () => {
    expect(normalizeBaseUrl(' https://example.com/api/ ')).toBe('https://example.com/api');
    expect(normalizeBaseUrl('http://192.168.1.5:8100')).toBe('http://192.168.1.5:8100');
    expect(hostPermissionPattern('http://192.168.1.5:8100')).toBe('http://192.168.1.5/*');
    for (const bad of ['example.com', 'http://example.com', 'https://a:b@example.com', 'ftp://localhost', 'https://example.com/?x=1']) {
      expect(() => normalizeBaseUrl(bad)).toThrow();
    }
  });

  it('reads the copied configuration of Redbubble and refuses the one of Etsy', () => {
    const config = { type: 'merch-research-collector', version: 1, platform: 'redbubble', base_url: 'https://example.com/api', token: TOKEN };
    expect(parseConnectionConfig(JSON.stringify(config))).toEqual({ baseUrl: 'https://example.com/api', token: TOKEN });
    expect(parseConnectionConfig(JSON.stringify({ ...config, token: undefined })).token).toBeNull();
    expect(() => parseConnectionConfig(JSON.stringify({ ...config, platform: 'etsy' }))).toThrow('Redbubble');
    expect(() => parseConnectionConfig('hello')).toThrow('not a configuration');
  });
});

describe('upgrade from 1.1', () => {
  it('keeps the snapshots of database version 2 and offers them for sync', async () => {
    const old = await openDB(DB_NAME, 2, {
      upgrade(db) {
        const sessions = db.createObjectStore('sessions', { keyPath: 'snapshot_id' });
        sessions.createIndex('by_started_at', 'started_at');
        sessions.createIndex('by_status', 'status');
        db.createObjectStore('meta', { keyPath: 'key' });
      },
    });
    await old.put('sessions', { snapshot_id: FIRST, status: 'completed', total_records: 5, query: '', started_at: '2026-12-14T02:00:00Z' });
    old.close();
    const db = await getDB();
    const kept = (await db.get('sessions', FIRST)) as CollectionSession;
    expect(notSyncable(kept)).toBeNull();
    expect([...db.objectStoreNames]).toEqual(expect.arrayContaining(['sync_sessions', 'sync_queue']));
  });
});
