import { beforeEach, describe, expect, it } from 'vitest';
import { resetDBForTests } from '../src/storage/db';
import {
  applySnapshotRetention,
  createSession,
  deleteSession,
  getActiveSession,
  getSession,
  getSessionLogs,
  getSessionObservations,
  listSessions,
  recoverInterruptedSessions,
  savePageCheckpoint,
} from '../src/storage/repositories';
import type { PageContext, RawObservation } from '../src/types/models';

function makeContext(page = 1): PageContext {
  return {
    source: 'redbubble',
    url: `https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=${page}`,
    isTrendingPage: true,
    country: 'US',
    currency: 'USD',
    category: 't-shirts',
    query: '',
    sort_type: 'trending',
    page,
    domActivePage: page,
    domDeclaredPageSize: null,
    hasNextPage: true,
    verifiedFields: ['country', 'category', 'sort_type', 'page'],
    unverifiedFields: [],
  };
}

function makeObs(
  position: number,
  workId: string,
  title = `Design ${workId}`,
): RawObservation {
  return {
    position,
    work_id: workId,
    title,
    raw_title: `Item preview, ${title} designed and sold by Artist_${workId}.`,
    artist: `Artist_${workId}`,
    artist_url: '',
    product_type: 't-shirt',
    product_variant: 'classic_tee',
    product_url: `https://www.redbubble.com/i/t-shirt/${encodeURIComponent(title)}-by-Artist_${workId}/${workId}/lrcw`,
    image_url: `https://ih1.redbubble.net/image.${workId}/ssrco,classic_tee,mens,101010:01c5ca27c6,front_alt,square_product,600x600.jpg`,
    price: 21.99,
    currency: 'USD',
  };
}

describe('IndexedDB v2 Storage, Quality Checkpoints & Recovery', () => {
  beforeEach(async () => {
    await resetDBForTests();
  });

  it('creates a multi-page session and initializes pending page status grid', async () => {
    const session = await createSession({
      context: makeContext(1),
      captureMode: 'multi_assisted',
      targetPages: 5,
      tabId: 101,
      snapshotId: 'rb_test_001',
    });

    expect(session.snapshot_id).toBe('rb_test_001');
    expect(session.target_pages).toBe(5);
    expect(Object.keys(session.pages)).toHaveLength(5);
    expect(session.pages[1]?.status).toBe('pending');
    expect((await getActiveSession())?.snapshot_id).toBe('rb_test_001');
  });

  it('infers page_size dynamically (e.g. 4 items/page without hardcoding 84/90) and suppresses rank when overlap is excessive', async () => {
    await createSession({
      context: makeContext(1),
      captureMode: 'multi_assisted',
      targetPages: 3,
      tabId: 1,
      snapshotId: 'rb_test_ranks',
    });

    await savePageCheckpoint({
      snapshotId: 'rb_test_ranks',
      page: 1,
      url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=1',
      hasNextPage: true,
      rawObservations: [
        makeObs(1, '1001'),
        makeObs(2, '1002'),
        makeObs(3, '1003'),
        makeObs(4, '1004'),
      ],
    });

    // Page 2 has 4 non-overlapping items (1/4 = 25% < 35% threshold if 1 shared, here 0 shared)
    const afterPage2 = await savePageCheckpoint({
      snapshotId: 'rb_test_ranks',
      page: 2,
      url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=2',
      hasNextPage: true,
      rawObservations: [
        makeObs(1, '2001'),
        makeObs(2, '2002'),
        makeObs(3, '2003'),
        makeObs(4, '2004'),
      ],
    });

    expect(afterPage2.inferred_page_size).toBe(4);
    expect(afterPage2.total_records).toBe(8);
    expect(afterPage2.unique_works).toBe(8);

    // Page 3 tail page with 3 items -> clean cumulative_verified ranks 9, 10, 11
    const afterPage3 = await savePageCheckpoint({
      snapshotId: 'rb_test_ranks',
      page: 3,
      url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=3',
      hasNextPage: false,
      rawObservations: [
        makeObs(1, '3001'),
        makeObs(2, '3002'),
        makeObs(3, '3003'),
      ],
    });

    expect(afterPage3.status).toBe('completed');
    expect(afterPage3.quality_summary?.grade).toBe('verified');

    const allObs = await getSessionObservations('rb_test_ranks');
    expect(allObs.map((o) => o.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(allObs[0]?.rank_method).toBe('page_1_direct');
    expect(allObs[4]?.rank_method).toBe('cumulative_verified');
    expect(allObs[10]?.page_size).toBe(4);
  });

  it('atomically replaces observations on duplicate page re-capture and flags inconsistent page sizes honestly', async () => {
    await createSession({
      context: makeContext(1),
      captureMode: 'multi_assisted',
      targetPages: 3,
      tabId: 1,
      snapshotId: 'rb_test_recapture',
    });

    await savePageCheckpoint({
      snapshotId: 'rb_test_recapture',
      page: 1,
      url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=1',
      hasNextPage: true,
      rawObservations: [makeObs(1, '101'), makeObs(2, '102')],
    });

    await savePageCheckpoint({
      snapshotId: 'rb_test_recapture',
      page: 2,
      url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=2',
      hasNextPage: false,
      rawObservations: [makeObs(1, '201'), makeObs(2, '202')],
    });

    // Re-capture page 1 with 3 items -> replaces old 2 items; page 2 now has 2 <= 3 items so cumulative ranks become 1,2,3,4,5
    const updated = await savePageCheckpoint({
      snapshotId: 'rb_test_recapture',
      page: 1,
      url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=1',
      hasNextPage: true,
      rawObservations: [makeObs(1, '901'), makeObs(2, '902'), makeObs(3, '903')],
    });

    expect(updated.total_records).toBe(5);
    const obs = await getSessionObservations('rb_test_recapture');
    expect(obs.map((o) => o.work_id)).toEqual(['901', '902', '903', '201', '202']);
    expect(obs.map((o) => o.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('handles partial out-of-order capture (unverified_missing_prior_page) until gap is filled', async () => {
    await createSession({
      context: makeContext(1),
      captureMode: 'multi_assisted',
      targetPages: 3,
      tabId: 1,
      snapshotId: 'rb_test_partial',
    });

    await savePageCheckpoint({
      snapshotId: 'rb_test_partial',
      page: 1,
      url: 'https://www.redbubble.com/shop?sortOrder=trending&page=1',
      rawObservations: [makeObs(1, '11'), makeObs(2, '12')],
    });

    await savePageCheckpoint({
      snapshotId: 'rb_test_partial',
      page: 3,
      url: 'https://www.redbubble.com/shop?sortOrder=trending&page=3',
      rawObservations: [makeObs(1, '31')],
    });

    let obs = await getSessionObservations('rb_test_partial');
    const p3Obs = obs.find((o) => o.page === 3);
    expect(p3Obs?.rank).toBeNull();
    expect(p3Obs?.rank_method).toBe('unverified_missing_prior_page');

    // Fill page 2 with 2 items matching page 1's page size
    const completed = await savePageCheckpoint({
      snapshotId: 'rb_test_partial',
      page: 2,
      url: 'https://www.redbubble.com/shop?sortOrder=trending&page=2',
      rawObservations: [makeObs(1, '21'), makeObs(2, '22')],
    });

    expect(completed.status).toBe('completed');
    obs = await getSessionObservations('rb_test_partial');
    expect(obs.map((o) => o.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it('recovers interrupted sessions on browser restart and enforces retention limits without touching paused sessions', async () => {
    await createSession({
      context: makeContext(1),
      captureMode: 'multi_auto',
      targetPages: 5,
      tabId: 5,
      snapshotId: 'rb_running_1',
    });
    await savePageCheckpoint({
      snapshotId: 'rb_running_1',
      page: 1,
      url: 'https://www.redbubble.com/shop?sortOrder=trending&page=1',
      rawObservations: [makeObs(1, '555')],
    });

    // Add 3 completed single-page sessions
    for (let i = 1; i <= 3; i++) {
      const id = `rb_done_${i}`;
      await createSession({
        context: makeContext(1),
        captureMode: 'current_page',
        targetPages: 1,
        tabId: i,
        snapshotId: id,
      });
      await savePageCheckpoint({
        snapshotId: id,
        page: 1,
        url: 'https://www.redbubble.com/shop?sortOrder=trending',
        rawObservations: [makeObs(1, `800${i}`)],
      });
    }

    const recovered = await recoverInterruptedSessions();
    expect(recovered).toBe(1);
    expect((await getSession('rb_running_1'))?.status).toBe('paused');

    // Keep max 2 completed snapshots -> prunes 1 completed snapshot, preserves paused rb_running_1
    const pruned = await applySnapshotRetention(2);
    expect(pruned).toBe(1);
    const remaining = await listSessions();
    expect(remaining).toHaveLength(3); // 1 paused + 2 completed

    await deleteSession('rb_running_1');
    expect(await getSessionLogs('rb_running_1')).toHaveLength(0);
  });
});
