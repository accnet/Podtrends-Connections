import { computeOrderedWorkFingerprint } from '../adapters/redbubble/extractor';
import type {
  MissingFieldsSummary,
  PageCheckpointState,
  PageQualityReport,
  QualityGrade,
  RankingObservation,
  RankMethod,
  SnapshotQualitySummary,
} from '../types/models';

/**
 * Overlap >= 85% (or exact fingerprint match) indicates a duplicate page capture.
 * Overlap >= 35% indicates an anomalous search shard / sliding window shift where global rank is unverifiable.
 * Overlap >= 15% triggers a non-blocking cross-page overlap warning.
 */
export const DUPLICATE_PAGE_OVERLAP_THRESHOLD = 0.85;
export const HIGH_OVERLAP_UNVERIFIED_RANK_THRESHOLD = 0.35;
export const WARN_OVERLAP_THRESHOLD = 0.15;

export function emptyMissingFields(): MissingFieldsSummary {
  return {
    work_id: 0,
    title: 0,
    artist: 0,
    product_type: 0,
    product_variant: 0,
    product_url: 0,
    image_url: 0,
    price: 0,
  };
}

export function countMissingFields(
  records: Array<{
    work_id?: string;
    title?: string;
    artist?: string;
    product_type?: string;
    product_variant?: string;
    product_url?: string;
    image_url?: string;
    price?: number | null;
  }>,
): MissingFieldsSummary {
  const summary = emptyMissingFields();
  for (const r of records) {
    if (!r.work_id?.trim()) summary.work_id++;
    if (!r.title?.trim()) summary.title++;
    if (!r.artist?.trim()) summary.artist++;
    if (!r.product_type?.trim() || r.product_type === 'product') summary.product_type++;
    if (!r.product_variant?.trim()) summary.product_variant++;
    if (!r.product_url?.trim()) summary.product_url++;
    if (!r.image_url?.trim()) summary.image_url++;
    if (r.price === null || r.price === undefined || !Number.isFinite(r.price)) {
      summary.price++;
    }
  }
  return summary;
}

export interface PageMetaHint {
  page: number;
  hasNextPage?: boolean;
  domDeclaredPageSize?: number | null;
}

export interface SnapshotEvaluationResult {
  inferredPageSize: number | null;
  pageSizeConsistent: boolean;
  pageReports: Record<number, PageQualityReport>;
  snapshotSummary: SnapshotQualitySummary;
  updatedObservations: RankingObservation[];
}

/**
 * Infers the actual ranking table `page_size` WITHOUT hardcoding 84 or 90:
 * 1. Explicit DOM-declared page size if present and consistent with non-final pages.
 * 2. Empirical consensus across non-final completed pages (pages before the highest completed page,
 *    or pages known to have a `nextPageUrl`).
 */
export function inferRankingPageSize(params: {
  observationsByPage: Map<number, RankingObservation[]>;
  pageHints?: Record<number, PageMetaHint>;
}): {
  inferredPageSize: number | null;
  pageSizeConsistent: boolean;
} {
  const completedPages = Array.from(params.observationsByPage.keys()).sort(
    (a, b) => a - b,
  );
  if (completedPages.length === 0) {
    return { inferredPageSize: null, pageSizeConsistent: true };
  }

  const maxPage = completedPages[completedPages.length - 1]!;

  // Explicit DOM declaration check
  let declaredSize: number | null = null;
  if (params.pageHints) {
    for (const p of completedPages) {
      const d = params.pageHints[p]?.domDeclaredPageSize;
      if (typeof d === 'number' && d > 0) {
        declaredSize = d;
        break;
      }
    }
  }

  // When >= 2 pages are captured, pages strictly prior to maxPage are guaranteed non-final pages
  // (maxPage itself may be a shorter catalog tail page such as 82 items on page 20 after 90-item pages 1..19).
  // When only 1 page is captured, include it only if DOM explicitly confirmed hasNextPage === true.
  const nonFinalPages =
    completedPages.length >= 2
      ? completedPages.filter((p) => p < maxPage)
      : params.pageHints?.[maxPage]?.hasNextPage === true
        ? [maxPage]
        : [];

  if (nonFinalPages.length === 0) {
    // Only 1 page captured and it has no next page (or unknown): use declaredSize if available, else null
    return {
      inferredPageSize: declaredSize,
      pageSizeConsistent: true,
    };
  }

  const nonFinalCounts = nonFinalPages
    .map((p) => params.observationsByPage.get(p)?.length ?? 0)
    .filter((c) => c > 0);

  if (nonFinalCounts.length === 0) {
    return { inferredPageSize: declaredSize, pageSizeConsistent: true };
  }

  const uniqueCounts = Array.from(new Set(nonFinalCounts));
  if (uniqueCounts.length === 1) {
    const empiricalSize = uniqueCounts[0]!;
    const lastPageCount = params.observationsByPage.get(maxPage)?.length ?? 0;
    // Final page cannot exceed the full page size if page size is truly fixed
    if (lastPageCount > empiricalSize) {
      return {
        inferredPageSize: null,
        pageSizeConsistent: false,
      };
    }
    return {
      inferredPageSize: declaredSize && declaredSize === empiricalSize ? declaredSize : empiricalSize,
      pageSizeConsistent: true,
    };
  }

  return {
    inferredPageSize: null,
    pageSizeConsistent: false,
  };
}

/**
 * Evaluates full Page Quality Validator metrics across all observations in a snapshot
 * and assigns evidence-based `rank`, `page_size`, and `rank_method` WITHOUT deduplicating
 * or dropping any raw ranking observations.
 */
export function evaluateSnapshotQualityAndRanks(params: {
  observations: RankingObservation[];
  pagesMap: Record<number, PageCheckpointState>;
  startPage: number;
  targetPages: number;
  pageHints?: Record<number, PageMetaHint>;
}): SnapshotEvaluationResult {
  // Clone and sort by page ASC, position ASC
  const sortedObs = params.observations
    .map((o) => ({ ...o }))
    .sort((a, b) => (a.page !== b.page ? a.page - b.page : a.position - b.position));

  const obsByPage = new Map<number, RankingObservation[]>();
  for (const obs of sortedObs) {
    const list = obsByPage.get(obs.page) ?? [];
    list.push(obs);
    obsByPage.set(obs.page, list);
  }

  const completedPages = Array.from(obsByPage.keys()).sort((a, b) => a - b);

  const { inferredPageSize, pageSizeConsistent } = inferRankingPageSize({
    observationsByPage: obsByPage,
    pageHints: params.pageHints,
  });

  // Precompute fingerprints and unique work sets per page
  const pageWorkSets = new Map<number, Set<string>>();
  const pageFingerprints = new Map<number, string>();
  for (const p of completedPages) {
    const list = obsByPage.get(p) ?? [];
    const orderedIds = list.map((o) => o.work_id).filter(Boolean);
    pageFingerprints.set(p, computeOrderedWorkFingerprint(orderedIds));
    pageWorkSets.set(p, new Set(orderedIds));
  }

  const highOverlapPairs: Array<{
    pageA: number;
    pageB: number;
    sharedWorks: number;
    overlapRatio: number;
  }> = [];

  for (let i = 0; i < completedPages.length; i++) {
    for (let j = i + 1; j < completedPages.length; j++) {
      const pA = completedPages[i]!;
      const pB = completedPages[j]!;
      const setA = pageWorkSets.get(pA)!;
      const setB = pageWorkSets.get(pB)!;
      const denom = Math.min(setA.size, setB.size);
      if (denom === 0) continue;

      let shared = 0;
      for (const w of setA) {
        if (setB.has(w)) shared++;
      }
      const ratio = Math.round((shared / denom) * 10000) / 10000;
      if (ratio >= WARN_OVERLAP_THRESHOLD) {
        highOverlapPairs.push({
          pageA: pA,
          pageB: pB,
          sharedWorks: shared,
          overlapRatio: ratio,
        });
      }
    }
  }

  const pageReports: Record<number, PageQualityReport> = {};
  const duplicatePageNumbers: number[] = [];
  let verifiedRankRecords = 0;
  let unverifiedRankRecords = 0;

  for (const p of completedPages) {
    const list = obsByPage.get(p) ?? [];
    const setP = pageWorkSets.get(p)!;
    const fp = pageFingerprints.get(p)!;
    const intraDuplicates = Math.max(0, list.length - setP.size);
    const missing = countMissingFields(list);
    const warnings: string[] = [];

    // Compare against all other pages for max_overlap, and specifically against PRIOR pages (q < p) for duplicate / rank validity
    const overlapByPage: Record<number, number> = {};
    let maxOverlapRatio = 0;
    let maxOverlapPage: number | null = null;

    let maxPriorOverlapRatio = 0;
    let maxPriorOverlapPage: number | null = null;
    let duplicateOfPage: number | null = null;

    for (const q of completedPages) {
      if (q === p) continue;
      const setQ = pageWorkSets.get(q)!;
      const denom = Math.min(setP.size, setQ.size);
      if (denom === 0) continue;

      let shared = 0;
      for (const w of setP) {
        if (setQ.has(w)) shared++;
      }
      const ratio = Math.round((shared / denom) * 10000) / 10000;
      if (shared > 0) {
        overlapByPage[q] = ratio;
      }

      if (ratio > maxOverlapRatio) {
        maxOverlapRatio = ratio;
        maxOverlapPage = q;
      }

      if (q < p) {
        if (ratio > maxPriorOverlapRatio) {
          maxPriorOverlapRatio = ratio;
          maxPriorOverlapPage = q;
        }
        if (
          duplicateOfPage === null &&
          (pageFingerprints.get(q) === fp || ratio >= DUPLICATE_PAGE_OVERLAP_THRESHOLD)
        ) {
          duplicateOfPage = q;
        }
      }
    }

    const isDuplicatePage = duplicateOfPage !== null;
    if (isDuplicatePage) {
      duplicatePageNumbers.push(p);
      warnings.push(
        `Duplicate of page ${duplicateOfPage} (${(maxPriorOverlapRatio * 100).toFixed(1)}% overlap).`,
      );
    } else if (maxPriorOverlapRatio >= HIGH_OVERLAP_UNVERIFIED_RANK_THRESHOLD) {
      warnings.push(
        `High cross-page overlap with page ${maxPriorOverlapPage} (${(maxPriorOverlapRatio * 100).toFixed(1)}%). Global rank suppressed.`,
      );
    } else if (maxOverlapRatio >= WARN_OVERLAP_THRESHOLD) {
      warnings.push(
        `Moderate overlap with page ${maxOverlapPage} (${(maxOverlapRatio * 100).toFixed(1)}%).`,
      );
    }

    if (intraDuplicates > 0) {
      warnings.push(`${intraDuplicates} intra-page duplicate Work ID(s).`);
    }
    if (missing.title > 0) warnings.push(`${missing.title} missing title(s).`);
    if (missing.artist > 0) warnings.push(`${missing.artist} missing artist(s).`);
    if (missing.price > 0) warnings.push(`${missing.price} missing price(s).`);
    if (missing.image_url > 0) warnings.push(`${missing.image_url} missing image URL(s).`);

    // Determine evidence-based RankMethod for page p
    let hasAllPriorPages = true;
    for (let prev = 1; prev < p; prev++) {
      if (!obsByPage.has(prev) || (obsByPage.get(prev)?.length ?? 0) === 0) {
        hasAllPriorPages = false;
        break;
      }
    }

    let priorPageSizesConsistent = true;
    let verifiedPriorPageSize: number | null = inferredPageSize;
    if (p > 1 && hasAllPriorPages) {
      const priorCounts = new Set<number>();
      for (let prev = 1; prev < p; prev++) {
        priorCounts.add(obsByPage.get(prev)!.length);
      }
      if (priorCounts.size === 1) {
        const onlyPriorSize = Array.from(priorCounts)[0]!;
        if (list.length > onlyPriorSize) {
          priorPageSizesConsistent = false;
        } else {
          verifiedPriorPageSize = onlyPriorSize;
        }
      } else {
        priorPageSizesConsistent = false;
      }
    }

    let rankMethod: RankMethod;
    let canAssignGlobalRank = false;
    let rankOffset = 0;

    if (isDuplicatePage) {
      rankMethod = 'unverified_duplicate_page';
    } else if (maxPriorOverlapRatio >= HIGH_OVERLAP_UNVERIFIED_RANK_THRESHOLD) {
      rankMethod = 'unverified_high_overlap';
    } else if (p === 1) {
      rankMethod = 'page_1_direct';
      canAssignGlobalRank = true;
      rankOffset = 0;
    } else if (!hasAllPriorPages) {
      rankMethod = 'unverified_missing_prior_page';
      warnings.push('Missing preceding page(s) before this page; global rank unverified.');
    } else if (!priorPageSizesConsistent || verifiedPriorPageSize === null) {
      rankMethod = 'unverified_inconsistent_page_size';
      warnings.push('Inconsistent preceding page counts; global rank unverified.');
    } else {
      rankMethod = 'cumulative_verified';
      canAssignGlobalRank = true;
      rankOffset = (p - 1) * verifiedPriorPageSize;
    }

    for (const obs of list) {
      obs.page_size = inferredPageSize;
      obs.rank_method = rankMethod;
      if (canAssignGlobalRank) {
        obs.rank = rankOffset + obs.position;
        verifiedRankRecords++;
      } else {
        obs.rank = null;
        unverifiedRankRecords++;
      }
    }

    let qualityGrade: QualityGrade = 'verified';
    if (isDuplicatePage || missing.work_id > 0 || list.length === 0) {
      qualityGrade = 'invalid';
    } else if (
      !canAssignGlobalRank ||
      intraDuplicates > 0 ||
      maxOverlapRatio >= WARN_OVERLAP_THRESHOLD ||
      missing.title > 0 ||
      missing.price > 0
    ) {
      qualityGrade = 'degraded';
    }

    pageReports[p] = {
      page: p,
      product_count: list.length,
      unique_work_ids: setP.size,
      intra_page_duplicates: intraDuplicates,
      page_fingerprint: fp,
      inferred_page_size: inferredPageSize,
      max_overlap_ratio: maxOverlapRatio,
      max_overlap_page: maxOverlapPage,
      overlap_by_page: overlapByPage,
      is_duplicate_page: isDuplicatePage,
      duplicate_of_page: duplicateOfPage,
      rank_consistent: canAssignGlobalRank,
      rank_method: rankMethod,
      missing_fields: missing,
      quality_grade: qualityGrade,
      warnings,
    };
  }

  // Snapshot-level aggregation
  const allWorkIds = new Set<string>();
  for (const obs of sortedObs) {
    if (obs.work_id) allWorkIds.add(obs.work_id);
  }
  const totalRecords = sortedObs.length;
  const uniqueWorks = allWorkIds.size;
  const duplicateRecords = Math.max(0, totalRecords - uniqueWorks);
  const duplicateRate =
    totalRecords > 0
      ? Math.round((duplicateRecords / totalRecords) * 10000) / 10000
      : 0;

  const expectedPages: number[] = [];
  for (let i = 0; i < params.targetPages; i++) {
    expectedPages.push(params.startPage + i);
  }
  const missingPageNumbers = expectedPages.filter((p) => !obsByPage.has(p));
  const failedPagesCount = Object.values(params.pagesMap).filter(
    (ps) => ps.status === 'failed' || ps.status === 'blocked',
  ).length;

  const isComplete =
    params.targetPages > 0 && missingPageNumbers.length === 0 && failedPagesCount === 0;
  const completenessRatio =
    params.targetPages > 0
      ? Math.min(
          1,
          Math.round((completedPages.length / params.targetPages) * 10000) / 10000,
        )
      : 0;

  const totalMissing = countMissingFields(sortedObs);
  const rankConsistent =
    totalRecords > 0 && unverifiedRankRecords === 0 && pageSizeConsistent;

  const snapshotWarnings: string[] = [];
  if (duplicatePageNumbers.length > 0) {
    snapshotWarnings.push(
      `Detected duplicate page(s): ${duplicatePageNumbers.join(', ')}.`,
    );
  }
  if (highOverlapPairs.length > 0) {
    const formatted = highOverlapPairs
      .slice(0, 5)
      .map(
        (pair) =>
          `P${pair.pageA}↔P${pair.pageB} (${pair.sharedWorks} works, ${(pair.overlapRatio * 100).toFixed(1)}%)`,
      )
      .join('; ');
    snapshotWarnings.push(`Cross-page overlap detected: ${formatted}.`);
  }
  if (!pageSizeConsistent) {
    snapshotWarnings.push('Non-final pages have inconsistent product counts.');
  }
  if (!isComplete && completedPages.length > 0) {
    snapshotWarnings.push(
      `Partial snapshot: ${completedPages.length}/${params.targetPages} target pages captured.`,
    );
  }

  let overallGrade: QualityGrade = 'verified';
  if (totalRecords === 0 || duplicatePageNumbers.length > 0) {
    overallGrade = 'invalid';
  } else if (
    !rankConsistent ||
    !isComplete ||
    duplicateRate >= 0.1 ||
    highOverlapPairs.length > 0
  ) {
    overallGrade = 'degraded';
  }

  const snapshotSummary: SnapshotQualitySummary = {
    grade: overallGrade,
    target_pages: params.targetPages,
    completed_pages: completedPages.length,
    failed_pages: failedPagesCount,
    missing_page_numbers: missingPageNumbers,
    is_complete: isComplete,
    completeness_ratio: completenessRatio,
    inferred_page_size: inferredPageSize,
    page_size_consistent: pageSizeConsistent,
    total_records: totalRecords,
    unique_works: uniqueWorks,
    duplicate_records: duplicateRecords,
    duplicate_rate: duplicateRate,
    duplicate_page_numbers: duplicatePageNumbers,
    high_overlap_pairs: highOverlapPairs,
    rank_consistent: rankConsistent,
    verified_rank_records: verifiedRankRecords,
    unverified_rank_records: unverifiedRankRecords,
    missing_fields_totals: totalMissing,
    warnings: snapshotWarnings,
  };

  return {
    inferredPageSize,
    pageSizeConsistent,
    pageReports,
    snapshotSummary,
    updatedObservations: sortedObs,
  };
}
