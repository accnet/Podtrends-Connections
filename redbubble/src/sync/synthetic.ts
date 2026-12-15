/** A made-up snapshot to try the way to Merch Research before real data is allowed. It goes through the normal sync. */
import { getDB } from '../storage/db';
import { deleteSession, generateSnapshotId, listSessions } from '../storage/repositories';
import { EXTRACTOR_VERSION, SCHEMA_VERSION, type CollectionSession, type RankingObservation } from '../types/models';
import { SYNTHETIC_FIRST } from './contract';

const PAGES = 3;
const PER_PAGE = 20;

/** Stores a new test snapshot in place of the last one and returns its id. */
export async function createTestSnapshot(now = new Date()): Promise<string> {
  for (const old of (await listSessions()).filter((session) => session.synthetic)) await deleteSession(old.snapshot_id);

  const id = generateSnapshotId();
  const at = now.toISOString();
  const pages: CollectionSession['pages'] = {};
  const records: RankingObservation[] = [];
  for (let page = 1; page <= PAGES; page += 1) {
    pages[page] = { page, status: 'completed', record_count: PER_PAGE, captured_at: at };
    for (let position = 1; position <= PER_PAGE; position += 1) {
      const number = (page - 1) * PER_PAGE + position;
      const workId = String(SYNTHETIC_FIRST + number);
      records.push({
        schema_version: SCHEMA_VERSION, snapshot_id: id, captured_at: at, country: 'US', category: 't-shirts', sort_type: 'trending',
        page, position, rank: number, page_size: PER_PAGE, rank_method: 'page_1_direct', work_id: workId,
        title: `Sample Design ${number}`, raw_title: `Sample Design ${number}`, artist: '', artist_url: '',
        product_type: 't-shirt', product_variant: 'classic_tee',
        product_url: `https://www.redbubble.com/i/t-shirt/Sample-Design-${number}-by-sample-artist/${workId}/SAMPLE`,
        image_url: '', price: 20, currency: 'USD',
      });
    }
  }
  const session: CollectionSession = {
    snapshot_id: id, source: 'redbubble', country: 'US', category: 't-shirts', query: '', sort_type: 'trending',
    capture_mode: 'current_page', schedule_id: null, status: 'completed', block_reason: null, started_at: at, updated_at: at,
    finished_at: at, start_page: 1, target_pages: PAGES, current_page: PAGES, last_url: '', tab_id: null,
    total_records: records.length, unique_works: records.length, duplicate_count: 0, extractor_version: EXTRACTOR_VERSION,
    synthetic: true, pages,
  };
  const tx = (await getDB()).transaction(['sessions', 'observations'], 'readwrite');
  await tx.objectStore('sessions').put(session);
  for (const record of records) await tx.objectStore('observations').put(record);
  await tx.done;
  return id;
}
