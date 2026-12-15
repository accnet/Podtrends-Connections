import { describe, expect, it } from 'vitest';
import { evaluateSnapshotQualityAndRanks } from '../src/core/quality-validator';
import { computeNextScheduleRunMs } from '../src/core/scheduler';
import { verifyPagePayloadBeforeWrite } from '../src/core/session-manager';
import type {
  CollectionSession,
  PageContext,
  RankingObservation,
  RawObservation,
  ScheduleJobConfig,
} from '../src/types/models';

function buildObsForPage(
  page: number,
  workIds: string[],
): RankingObservation[] {
  return workIds.map((wid, idx) => ({
    schema_version: '1.1',
    snapshot_id: 'rb_qual_test',
    captured_at: '2026-12-09T09:00:00.000Z',
    country: 'US',
    category: 't-shirts',
    sort_type: 'trending',
    page,
    position: idx + 1,
    rank: null,
    page_size: null,
    rank_method: '',
    work_id: wid,
    title: `Title ${wid}`,
    raw_title: `Title ${wid}`,
    artist: `Artist ${wid}`,
    artist_url: '',
    product_type: 't-shirt',
    product_variant: 'classic_tee',
    product_url: `https://www.redbubble.com/i/t-shirt/Slug/${wid}/lrcw`,
    image_url: `https://ih1.redbubble.net/image.${wid}/ssrco,classic_tee,600x600.jpg`,
    price: 19.99,
    currency: 'USD',
  }));
}

describe('Page Quality Validator, Pre-Write Verification & 24/7 Scheduler Logic', () => {
  it('detects duplicate pages (>=85% overlap / identical fingerprint) and marks snapshot invalid', () => {
    const ids = Array.from({ length: 10 }, (_, i) => `${10000 + i}`);
    const p1 = buildObsForPage(1, ids);
    const p2Duplicate = buildObsForPage(2, ids);

    const res = evaluateSnapshotQualityAndRanks({
      observations: [...p1, ...p2Duplicate],
      pagesMap: {
        1: { page: 1, status: 'completed', record_count: 10, captured_at: '' },
        2: { page: 2, status: 'completed', record_count: 10, captured_at: '' },
      },
      startPage: 1,
      targetPages: 2,
    });

    expect(res.pageReports[2]?.is_duplicate_page).toBe(true);
    expect(res.pageReports[2]?.duplicate_of_page).toBe(1);
    expect(res.pageReports[2]?.rank_method).toBe('unverified_duplicate_page');
    expect(res.snapshotSummary.grade).toBe('invalid');
    expect(res.snapshotSummary.duplicate_page_numbers).toEqual([2]);
  });

  it('handles 84-card page sizes seamlessly without hardcoding and flags inconsistent non-final page sizes', () => {
    const p1 = buildObsForPage(
      1,
      Array.from({ length: 84 }, (_, i) => `${20000 + i}`),
    );
    const p2 = buildObsForPage(
      2,
      Array.from({ length: 84 }, (_, i) => `${30000 + i}`),
    );
    const p3Tail = buildObsForPage(
      3,
      Array.from({ length: 40 }, (_, i) => `${40000 + i}`),
    );

    const clean84 = evaluateSnapshotQualityAndRanks({
      observations: [...p1, ...p2, ...p3Tail],
      pagesMap: {
        1: { page: 1, status: 'completed', record_count: 84, captured_at: '' },
        2: { page: 2, status: 'completed', record_count: 84, captured_at: '' },
        3: { page: 3, status: 'completed', record_count: 40, captured_at: '' },
      },
      startPage: 1,
      targetPages: 3,
    });

    expect(clean84.inferredPageSize).toBe(84);
    expect(clean84.pageSizeConsistent).toBe(true);
    expect(clean84.snapshotSummary.grade).toBe('verified');
    expect(
      clean84.updatedObservations.find((o) => o.page === 3 && o.position === 1)
        ?.rank,
    ).toBe(169);

    // Now simulate inconsistent non-final page 2 having 70 cards while page 3 also has 70 cards
    const p2Short = buildObsForPage(
      2,
      Array.from({ length: 70 }, (_, i) => `${30000 + i}`),
    );
    const inconsistent = evaluateSnapshotQualityAndRanks({
      observations: [...p1, ...p2Short, ...p3Tail],
      pagesMap: {
        1: { page: 1, status: 'completed', record_count: 84, captured_at: '' },
        2: { page: 2, status: 'completed', record_count: 70, captured_at: '' },
        3: { page: 3, status: 'completed', record_count: 40, captured_at: '' },
      },
      startPage: 1,
      targetPages: 3,
    });

    expect(inconsistent.pageSizeConsistent).toBe(false);
    expect(inconsistent.pageReports[3]?.rank_method).toBe(
      'unverified_inconsistent_page_size',
    );
    expect(
      inconsistent.updatedObservations.find((o) => o.page === 3)?.rank,
    ).toBeNull();

    // Verify live tail-page case (e.g. pages 1..2 have 90 items, final page 3 has 82 items even if hasNextPage hint was noisy)
    const p1_90 = buildObsForPage(
      1,
      Array.from({ length: 90 }, (_, i) => `${50000 + i}`),
    );
    const p2_90 = buildObsForPage(
      2,
      Array.from({ length: 90 }, (_, i) => `${60000 + i}`),
    );
    const p3_82 = buildObsForPage(
      3,
      Array.from({ length: 82 }, (_, i) => `${70000 + i}`),
    );
    const tail82Eval = evaluateSnapshotQualityAndRanks({
      observations: [...p1_90, ...p2_90, ...p3_82],
      pagesMap: {
        1: { page: 1, status: 'completed', record_count: 90, captured_at: '' },
        2: { page: 2, status: 'completed', record_count: 90, captured_at: '' },
        3: { page: 3, status: 'completed', record_count: 82, captured_at: '' },
      },
      startPage: 1,
      targetPages: 3,
      pageHints: {
        1: { page: 1, hasNextPage: true },
        2: { page: 2, hasNextPage: true },
        3: { page: 3, hasNextPage: true }, // Even with noisy hint, maxPage tail <= 90 must keep page_size = 90!
      },
    });
    expect(tail82Eval.inferredPageSize).toBe(90);
    expect(tail82Eval.pageSizeConsistent).toBe(true);
  });

  it('rejects pre-write payloads when category, sort, market, or DOM pagination indicator mismatches session', () => {
    const mockSession = {
      country: 'US',
      category: 't-shirts',
      sort_type: 'trending',
    } as CollectionSession;

    const validObs: RawObservation[] = [
      {
        position: 1,
        work_id: '186505468',
        title: 'Clean',
        raw_title: 'Clean',
        artist: 'Art',
        artist_url: '',
        product_type: 't-shirt',
        product_variant: 'classic_tee',
        product_url: 'https://www.redbubble.com/i/t-shirt/Slug/186505468/lrcw',
        image_url: 'https://ih1.redbubble.net/image.1.jpg',
        price: 18,
        currency: 'USD',
      },
    ];

    const baseCtx: PageContext = {
      source: 'redbubble',
      url: 'https://www.redbubble.com/shop/t-shirts?sortOrder=trending&page=2',
      isTrendingPage: true,
      country: 'US',
      currency: 'USD',
      category: 't-shirts',
      query: '',
      sort_type: 'trending',
      page: 2,
      domActivePage: 2,
      domDeclaredPageSize: null,
      hasNextPage: true,
      verifiedFields: [],
      unverifiedFields: [],
    };

    expect(
      verifyPagePayloadBeforeWrite(mockSession, baseCtx, validObs).ok,
    ).toBe(true);

    expect(
      verifyPagePayloadBeforeWrite(
        mockSession,
        { ...baseCtx, category: 'stickers' },
        validObs,
      ).ok,
    ).toBe(false);

    expect(
      verifyPagePayloadBeforeWrite(
        mockSession,
        { ...baseCtx, domActivePage: 1 },
        validObs,
      ).ok,
    ).toBe(false);

    expect(
      verifyPagePayloadBeforeWrite(
        mockSession,
        { ...baseCtx, country: 'DE' },
        validObs,
      ).ok,
    ).toBe(false);
  });

  it('calculates persistent Ubuntu 24/7 schedule next run timestamps accurately', () => {
    const nowMs = Date.parse('2026-12-09T10:00:00.000Z');
    const intervalJob: ScheduleJobConfig = {
      id: 's1',
      name: 'T-Shirts 6h',
      enabled: true,
      source: 'redbubble',
      target_url:
        'https://www.redbubble.com/shop/t-shirts?iaCode=u-tees&sortOrder=trending',
      category_label: 'T-Shirts',
      sort_type: 'trending',
      target_pages: 20,
      interval_type: 'interval_minutes',
      interval_minutes: 360,
      daily_time_utc: '02:00',
      auto_export_format: 'zip',
      retention_max_snapshots: 50,
      source_permission_confirmed: true,
      created_at: '2026-12-09T00:00:00.000Z',
      updated_at: '2026-12-09T00:00:00.000Z',
      last_run_at: '2026-12-09T08:00:00.000Z',
      last_snapshot_id: null,
      last_status: null,
      next_run_at: null,
    };

    // 08:00 + 6h = 14:00 (> 10:00 now) -> preserves exact schedule cadence across browser restart!
    expect(new Date(computeNextScheduleRunMs(intervalJob, nowMs)).toISOString()).toBe(
      '2026-12-09T14:00:00.000Z',
    );

    const dailyJob: ScheduleJobConfig = {
      ...intervalJob,
      interval_type: 'daily_time',
      daily_time_utc: '03:30',
    };
    // 03:30 today already passed at 10:00 -> rolls to tomorrow 03:30 UTC
    expect(new Date(computeNextScheduleRunMs(dailyJob, nowMs)).toISOString()).toBe(
      '2026-12-10T03:30:00.000Z',
    );
  });
});
