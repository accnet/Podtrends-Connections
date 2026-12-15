import { buildEtsyScanUrl } from '../categories/url-builder';
import type {
  CollectorSettings,
  ScanJob,
  ScanMode,
  ScanRun,
  ScanTarget,
  ScanTask,
  SortMode,
} from '../types/schemas';
import { isScannable } from '../categories/season';
import { generateId, getReportDateAndHour, nowUtcIso } from '../utils/time';
import { computeEffectiveMaxPages } from './adaptive-discovery';
import { nextBudgetShare } from './budget-share';

export interface TargetSortAllocation {
  sortMode: SortMode;
  allocatedPages: number;
}

/** The sorts a target is scanned with, strongest first. The target list shows the same ones. */
export function sortPoolForTarget(
  target: ScanTarget,
  settings: CollectorSettings
): Array<{ mode: SortMode; weight: number }> {
  const targetStrategies = target.sort_strategies.filter((s) => s.enabled && s.weight > 0);
  const pool: Array<{ mode: SortMode; weight: number }> =
    targetStrategies.length > 0
      ? targetStrategies.map((s) => ({ mode: s.mode, weight: s.weight }))
      : [{ mode: 'relevancy', weight: 100 }];

  // If operator enabled global Most Recent toggle and target didn't already include it
  if (settings.enable_most_recent_sort && !pool.some((p) => p.mode === 'most_recent')) {
    pool.push({
      mode: 'most_recent',
      weight: settings.default_most_recent_weight > 0 ? settings.default_most_recent_weight : 30,
    });
  }

  if (target.scan_mode === 'discovery') {
    if (settings.enable_top_reviews && !pool.some((p) => p.mode === 'top_reviews')) {
      pool.push({ mode: 'top_reviews', weight: 15 });
    }
    if (settings.enable_lowest_price && !pool.some((p) => p.mode === 'lowest_price')) {
      pool.push({ mode: 'lowest_price', weight: 10 });
    }
    if (settings.enable_highest_price && !pool.some((p) => p.mode === 'highest_price')) {
      pool.push({ mode: 'highest_price', weight: 10 });
    }
  }

  return pool.sort((a, b) => b.weight - a.weight);
}

/**
 * Sections 4, 5 & 6: Sort Strategy Allocation.
 *
 * - A target with one sort gives it every page, e.g. pages 1..250 in Deep Scan.
 * - `settings.enable_most_recent_sort` adds `most_recent` to targets whose own strategies lack it.
 */
export function allocateSortModesForTarget(
  target: ScanTarget,
  roundNumber: number,
  effectiveMaxPages: number,
  settings: CollectorSettings
): TargetSortAllocation[] {
  const pool = sortPoolForTarget(target, settings);

  // Single sort mode (the default for Deep Scan)
  if (pool.length <= 1) {
    return [{ sortMode: pool[0]?.mode ?? 'relevancy', allocatedPages: effectiveMaxPages }];
  }

  // Deep Scan or Tracking with multiple enabled sorts: run one consistent sort stream per session/round
  if (
    target.scan_mode === 'deep_scan' ||
    target.scan_mode === 'tracking' ||
    settings.sort_allocation_mode === 'round_rotation' ||
    effectiveMaxPages < 3
  ) {
    const picked = selectWeightedSortForRound(pool, roundNumber);
    return [{ sortMode: picked, allocatedPages: effectiveMaxPages }];
  }

  // Discovery mode with `page_budget_split` explicitly chosen
  const totalWeight = pool.reduce((s, p) => s + p.weight, 0) || 100;
  const allocations: TargetSortAllocation[] = [];
  let assigned = 0;

  pool.forEach((entry, idx) => {
    if (assigned >= effectiveMaxPages) return;
    const isLast = idx === pool.length - 1;
    const rawShare = Math.round((effectiveMaxPages * entry.weight) / totalWeight);
    const pages = isLast
      ? effectiveMaxPages - assigned
      : Math.min(effectiveMaxPages - assigned, Math.max(1, rawShare));
    if (pages > 0) {
      allocations.push({ sortMode: entry.mode, allocatedPages: pages });
      assigned += pages;
    }
  });

  return allocations.length > 0
    ? allocations
    : [{ sortMode: 'relevancy', allocatedPages: effectiveMaxPages }];
}

export function selectWeightedSortForRound(
  pool: Array<{ mode: SortMode; weight: number }>,
  roundNumber: number
): SortMode {
  if (pool.length === 0) return 'relevancy';
  if (pool.length === 1) return pool[0]!.mode;

  const totalWeight = pool.reduce((s, p) => s + p.weight, 0) || 100;
  const primary = pool[0]!;
  const secondary = pool[1]!;

  if (roundNumber === 1) return primary.mode;
  if (roundNumber === 2 && secondary.weight / totalWeight >= 0.2) {
    return secondary.mode;
  }

  const slot = ((roundNumber - 1) * 37) % totalWeight;
  let acc = 0;
  for (const item of pool) {
    acc += item.weight;
    if (slot < acc) return item.mode;
  }
  return primary.mode;
}

export function selectSortModeForRound(
  target: ScanTarget,
  roundNumber: number,
  settings: CollectorSettings
): SortMode {
  const pool = target.sort_strategies
    .filter((s) => s.enabled && s.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  return selectWeightedSortForRound(
    pool.length > 0
      ? pool
      : [
          { mode: 'relevancy', weight: settings.default_relevancy_weight || 100 },
          ...(settings.enable_most_recent_sort
            ? [{ mode: 'most_recent' as const, weight: settings.default_most_recent_weight || 30 }]
            : []),
        ],
    roundNumber
  );
}

/** Pages a job asks for, from its first page to the last one without the shared budget. */
export function wantedPages(job: ScanJob): number {
  return (job.requested_max_pages ?? job.effective_max_pages) - job.start_page + 1;
}

/** The job cut to its share of `remainingPages`, or null when nothing is left for it. `waiting` starts with the job. */
export function withBudgetShare(waiting: ScanJob[], remainingPages: number): ScanJob | null {
  const job = waiting[0];
  if (!job) return null;
  const share = nextBudgetShare(remainingPages, waiting.map(wantedPages));
  if (share < 1) return null;
  return {
    ...job,
    requested_max_pages: job.requested_max_pages ?? job.effective_max_pages,
    effective_max_pages: job.start_page + share - 1,
  };
}

export interface BuildRoundPlanOptions {
  targets: ScanTarget[];
  settings: CollectorSettings;
  roundNumber: number;
  scheduledRoundIndex?: number | null;
  reportDate: string;
  trigger: ScanRun['trigger'];
  modeFilter?: 'all' | ScanMode;
  targetIds?: string[];
  remainingPageBudget: number;
}

function wasScannedOn(target: ScanTarget, reportDate: string, timeZone: string): boolean {
  return (
    target.last_scanned_at !== null &&
    getReportDateAndHour(target.last_scanned_at, timeZone).reportDate === reportDate
  );
}

export function createPageTaskFromJob(
  job: ScanJob,
  pageNumber: number,
  maxAttempts: number,
  now = nowUtcIso()
): ScanTask {
  const targetUrl = buildEtsyScanUrl(job.base_url, job.sort_mode, pageNumber);
  const dedupeSignature = `${job.run_id}:${job.category_id}:${job.sort_mode}:p${pageNumber}`;

  return {
    task_id: generateId('tsk'),
    job_id: job.job_id,
    dedupe_signature: dedupeSignature,
    run_id: job.run_id,
    round_number: job.round_number,
    scan_mode: job.scan_mode,
    category_id: job.category_id,
    category_name: job.category_name,
    source_type: job.source_type,
    target_url: targetUrl,
    actual_url: null,
    sort_mode: job.sort_mode,
    sort_order: job.sort_order,
    page_number: pageNumber,
    detected_page: null,
    priority: job.priority,
    status: 'pending',
    outcome: null,
    skip_reason: null,
    attempt_count: 0,
    max_attempts: maxAttempts,
    created_at: now,
    started_at: null,
    completed_at: null,
    duration_ms: null,
    ads_found: 0,
    organic_found: 0,
    unknown_found: 0,
    new_listings_found: 0,
    diagnostics: null,
    error_code: null,
    error_message: null,
  };
}

/**
 * Sections 4, 5 & 7: Sequential Deep Scan Session & Lazy Job Planner.
 *
 * - Orders targets deterministically by `sort_order ASC` then `priority DESC`.
 * - Does NOT subtract 250 upfront from `remainingPageBudget` when creating `ScanJob`s! That way,
 *   if Target 1 (`configured_max_pages = 250`) reaches Etsy pagination end at Page 38, Target 2
 *   immediately receives the remaining 612 pages of `daily_page_budget` instead of being starved!
 * - Supports checkpoint resume (`target.next_page`) when an unfinished target was stopped by budget or operator.
 * - Seeds ONLY the FIRST eligible job's starting page `ScanTask` initially so targets execute
 *   strictly sequentially (`Target 1 pages 1..250` -> `Target 2 pages 1..250`) without creating
 *   unnecessary skipped Page-1 tasks on later targets!
 */
export function buildRoundRunAndTasks(options: BuildRoundPlanOptions): {
  run: ScanRun;
  jobs: ScanJob[];
  tasks: ScanTask[];
} {
  const now = nowUtcIso();
  const runId = generateId(`ses_r${options.roundNumber}`);
  const explicitIds =
    options.targetIds && options.targetIds.length > 0
      ? new Set(options.targetIds)
      : null;

  const eligibleTargets = options.targets
    .filter((t) => {
      if (explicitIds) {
        return explicitIds.has(t.id);
      }
      if (!isScannable(t, options.reportDate)) return false;
      if (
        options.modeFilter &&
        options.modeFilter !== 'all' &&
        t.scan_mode !== options.modeFilter
      ) {
        return false;
      }
      if (
        t.scan_mode === 'discovery' &&
        options.settings.adaptive_discovery_enabled &&
        t.cooldown_until &&
        t.cooldown_until > now
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const orderDiff = (a.sort_order ?? 100) - (b.sort_order ?? 100);
      if (orderDiff !== 0) return orderDiff;
      return b.priority - a.priority;
    });

  const fairShare = options.settings.budget_allocation === 'fair_share';
  let jobs: ScanJob[] = [];
  const tasks: ScanTask[] = [];
  const maxSessionBudget = Math.max(0, options.remainingPageBudget);
  let theoreticalMaxPagesSum = 0;

  if (maxSessionBudget > 0) {
    for (const target of eligibleTargets) {
      const configuredMax = target.configured_max_pages ?? target.max_pages;
      const rawEffectiveMax = computeEffectiveMaxPages(target, options.settings);
      const allocations = allocateSortModesForTarget(
        target,
        options.roundNumber,
        rawEffectiveMax,
        options.settings
      );

      for (const alloc of allocations) {
        if (alloc.allocatedPages <= 0) continue;

        const baseStartPage = Math.max(1, target.start_page ?? 1);
        const canResumeFromCheckpoint =
          options.settings.resume_unfinished_targets &&
          // With shares nearly every target may end unfinished. The first pages matter most, so each day starts there.
          (!fairShare || wasScannedOn(target, options.reportDate, options.settings.reporting_timezone)) &&
          target.next_page > baseStartPage &&
          target.next_page <= alloc.allocatedPages &&
          (target.last_status === 'budget_reached' ||
            target.last_status === 'operator_stopped' ||
            target.last_status === 'safety_paused' ||
            target.last_status === 'running');

        const initialPage = canResumeFromCheckpoint ? target.next_page : baseStartPage;
        const maxPagesThisJob = Math.min(
          alloc.allocatedPages,
          initialPage + maxSessionBudget - 1
        );
        if (maxPagesThisJob < initialPage) continue;

        const jobId = `${runId}:${target.id}:${alloc.sortMode}`;
        const job: ScanJob = {
          job_id: jobId,
          run_id: runId,
          round_number: options.roundNumber,
          category_id: target.id,
          category_name: target.name,
          parent_category: target.parent_category,
          source_type: target.source_type,
          scan_mode: target.scan_mode,
          base_url: target.category_url,
          sort_mode: alloc.sortMode,
          sort_order: target.sort_order ?? 100,
          priority: target.priority,
          start_page: initialPage,
          configured_max_pages: configuredMax,
          effective_max_pages: maxPagesThisJob,
          requested_max_pages: null,
          next_page_to_scan: initialPage + 1,
          attempted_pages: 0,
          valid_pages: 0,
          consecutive_low_yield: 0,
          skipped_remaining_pages: 0,
          ads_found: 0,
          last_page_signature: null,
          status: 'pending',
          skip_reason: null,
          stop_reason: null,
          created_at: now,
          updated_at: now,
        };

        jobs.push(job);
        theoreticalMaxPagesSum += maxPagesThisJob - initialPage + 1;
      }
    }
  }

  if (fairShare) {
    const shared: ScanJob[] = [];
    let remaining = maxSessionBudget;
    for (let i = 0; i < jobs.length; i++) {
      const job = withBudgetShare(jobs.slice(i), remaining);
      if (!job) break;
      shared.push(job);
      remaining -= job.effective_max_pages - job.start_page + 1;
    }
    jobs = shared;
  }

  // Seed ONLY the first job's initial page task so Deep Scan runs sequentially target-by-target!
  if (jobs.length > 0) {
    const firstJob = jobs[0]!;
    firstJob.status = 'running';
    tasks.push(
      createPageTaskFromJob(
        firstJob,
        firstJob.start_page,
        options.settings.max_task_retries,
        now
      )
    );
  }

  const plannedPages = Math.min(maxSessionBudget, theoreticalMaxPagesSum);

  const modesInSession = new Set(jobs.map((j) => j.scan_mode));
  const scanMode: ScanRun['scan_mode'] =
    modesInSession.size === 1
      ? (Array.from(modesInSession)[0] ?? 'deep_scan')
      : modesInSession.size > 1
        ? 'mixed'
        : options.settings.collection_strategy;

  const defaultSync = options.settings.backend_enabled ? 'ready_to_sync' : 'local_only';

  const run: ScanRun = {
    run_id: runId,
    round_number: options.roundNumber,
    scheduled_round_index: options.scheduledRoundIndex ?? null,
    scan_mode: scanMode,
    trigger: options.trigger,
    status: tasks.length > 0 ? 'running' : 'completed',
    completion_reason: tasks.length > 0 ? null : 'COMPLETED_AS_PLANNED',
    report_date: options.reportDate,
    started_at: now,
    ended_at: tasks.length > 0 ? null : now,
    duration_ms: 0,
    planned_targets: new Set(jobs.map((j) => j.category_id)).size,
    completed_targets: 0,
    planned_pages: plannedPages,
    attempted_pages: 0,
    valid_pages: 0,
    pages_with_ads: 0,
    zero_ads_pages: 0,
    pages_scanned: 0,
    skipped_pages: 0,
    restricted_pages: 0,
    error_pages: 0,
    tasks_total: tasks.length,
    tasks_completed: 0,
    tasks_failed: 0,
    raw_ads_found: 0,
    round_unique_ads: 0,
    daily_new_additions: 0,
    unique_ads_found: 0,
    new_listings_found: 0,
    existing_listings_found: 0,
    duplicate_ads_found: 0,
    images_captured_count: 0,
    stop_reason: tasks.length > 0 ? null : 'NO_ELIGIBLE_TARGETS_OR_BUDGET_EXHAUSTED',
    sync_status: defaultSync,
  };

  return { run, jobs, tasks };
}
