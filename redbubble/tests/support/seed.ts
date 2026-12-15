import { getDB } from '../../src/storage/db';
import type { SyncPlatform } from '../../src/sync/client';
import { EXTRACTOR_VERSION, SCHEMA_VERSION, type CollectionSession, type RankingObservation } from '../../src/types/models';
import type { FakeMerchResearch } from './fake-merch-research';

export const FIRST = 'rb_20261214_020000_aaaa';
export const SECOND = 'rb_20261214_050000_bbbb';
export const ARTIST = 'Very Secret Artist';

export function record(id: string, page: number, position: number, over: Partial<RankingObservation> = {}): RankingObservation {
  const number = (page - 1) * 10 + position;
  return {
    schema_version: SCHEMA_VERSION, snapshot_id: id, captured_at: `2026-12-14T02:0${page % 10}:00.000Z`, country: 'US',
    category: 't-shirts', sort_type: 'trending', page, position, rank: number, page_size: 10, rank_method: 'page_1_direct',
    work_id: String(170_000_000 + number), title: `Sample Design ${number}`,
    raw_title: `Item preview, Sample Design ${number} designed and sold by ${ARTIST}.`, artist: ARTIST,
    artist_url: 'https://www.redbubble.com/people/very-secret/shop', product_type: 't-shirt', product_variant: 'classic_tee',
    product_url: `https://www.redbubble.com/i/t-shirt/Sample-Design-${number}-by-sample/${170_000_000 + number}/LRCW`,
    image_url: '', price: 20.5, currency: 'USD', ...over,
  };
}

export interface SeedOptions {
  pages?: number;
  perPage?: number;
  session?: Partial<CollectionSession>;
  record?: (page: number, position: number) => Partial<RankingObservation>;
}

export async function seedSnapshot(id: string, { pages = 3, perPage = 4, session = {}, record: over }: SeedOptions = {}): Promise<void> {
  const records: RankingObservation[] = [];
  for (let page = 1; page <= pages; page += 1) {
    for (let position = 1; position <= perPage; position += 1) records.push(record(id, page, position, over?.(page, position)));
  }
  const [, day, time] = id.split('_') as [string, string, string];
  const at = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}.000Z`;
  const db = await getDB();
  await db.put('sessions', {
    snapshot_id: id, source: 'redbubble', country: 'US', category: 't-shirts', query: '', sort_type: 'trending',
    capture_mode: 'multi_auto', schedule_id: null, status: 'completed', block_reason: null, started_at: at, updated_at: at,
    finished_at: at, start_page: 1, target_pages: pages, current_page: pages, last_url: '', tab_id: null,
    total_records: records.length, unique_works: records.length, duplicate_count: 0, extractor_version: EXTRACTOR_VERSION, pages: {},
    ...session,
  } as CollectionSession);
  for (const row of records) await db.put('observations', row);
}

/** A browser in memory with a clock that only moves when the client sleeps. */
export class FakeBrowser implements SyncPlatform {
  alarms = new Map<string, chrome.alarms.AlarmCreateInfo>();
  sleeps: number[] = [];
  clock = Date.now();
  permission = true;
  extensionVersion = '1.2.0';
  browser = 'chrome';
  fetch: SyncPlatform['fetch'];
  constructor(server: FakeMerchResearch) { this.fetch = server.fetch; }
  hasHostPermission = async () => this.permission;
  setAlarm = async (name: string, info: chrome.alarms.AlarmCreateInfo) => { this.alarms.set(name, info); };
  clearAlarm = async (name: string) => { this.alarms.delete(name); };
  now = () => this.clock;
  sleep = async (ms: number) => { this.sleeps.push(ms); this.clock += ms; };
  random = () => 0.5;
}
