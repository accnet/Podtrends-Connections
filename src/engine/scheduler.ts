import { buildEtsyScanUrl } from '../categories/url-builder';
import type {
  CollectorSettings,
  ScanJob,
  ScanRun,
  ScanTarget,
  ScanTask,
  SortMode,
} from '../types/schemas';
import { generateId, nowUtcIso } from '../utils/time';
import { computeEffectiveMaxPages } from './adaptive-discovery';

export interface TargetSortAllocation {
  sortMode: SortMode;
  allocatedPages: number;
}

/**
 * Section 11: Explicit, Testable Sort Strategy Allocation.
 *
 * - Fixed `tracking` targets: Use deterministic primary configured sort (`relevancy`) on odd rounds
 *   or exact configured sort without dynamic drift, keeping full `configured_max_pages`.
 * - `discovery` targets:
 *   - In `page_budget_split` mode (default): splits `effective_max_pages` across enabled sort modes
 *     by their percentage weights (e.g. 70% Relevancy / 30% Most Recent -> 10 pages = 7 Relevancy + 3 Most Recent).
 *     When `effective_max_pages < 3`, uses weighted round schedule (`rounds 1,2,3 = relevancy`, `round 4 = most_recent` -> 75/25 ~ 70/30)
 *     so even shallow targets respect the 70/30 mix across daily rounds!
 *   - In `round_rotation` mode: selects one sort per round proportional to weights.
 */
export function allocateSortModesForTarget(
  target: ScanTarget,
  roundNumber: number,
  effectiveMaxPages: number,
  settings: CollectorSettings
): TargetSortAllocation[] {
  const baseStrategies = target.sort_strategies.filter((s) => s.enabled && s.weight > 0);
  const pool: Array<{ mode: SortMode; weight: number }> =
    baseStrategies.length > 0
      ? baseStrategies.map((s) => ({ mode: s.mode, weight: s.weight }))
      : [
          { mode: 'relevancy', weight: settings.default_relevancy_weight || 70 },
          { mode: 'most_recent', weight: settings.default_most_recent_weight || 30 },
        ];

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

  pool.sort((a, b) => b.weight - a.weight);

  // Fixed Tracking targets remain reproducible per round (single consistent sort stream per round)
  if (target.scan_mode === 'tracking') {
    const picked = selectWeightedSortForRound(pool, roundNumber);
    return [{ sortMode: picked, allocatedPages: effectiveMaxPages }];
  }

  if (
    settings.sort_allocation_mode === 'round_rotation' ||
    effectiveMaxPages < 3 ||
    pool.length <= 1
  ) {
    const picked = selectWeightedSortForRound(pool, roundNumber);
    return [{ sortMode: picked, allocatedPages: effectiveMaxPages }];
  }

  // Proportional Page Budget Split (e.g. 70% Relevancy, 30% Most Recent within the round!)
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

  // Deterministic 10-slot Bresenham schedule matching weights (e.g. 70/30 -> 7 relevancy, 3 most_recent; round 1=rel, round 2=rec, round 3=rel, round 4=rel...)
  const totalWeight = pool.reduce((s, p) => s + p.weight, 0) || 100;
  const primary = pool[0]!;
  const secondary = pool[1]!;

  // Guarantee Round 2 covers secondary sort when weight >= 20% so 2-round schedules observe both modes,
  // while 4+ round schedules converge to exact weight ratio (e.g., Rounds 1,3,4 = Relevancy [75%], Round 2 = Most Recent [25%]).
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

// Backward-compatible helper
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
          { mode: 'relevancy', weight: settings.default_relevancy_weight },
          { mode: 'most_recent', weight: settings.default_most_recent_weight },
        ],
    roundNumber
  );
}

export interface BuildRoundPlanOptions {
  targets: ScanTarget[];
  settings: CollectorSettings;
  roundNumber: number;
  scheduledRoundIndex?: number | null;
  reportDate: string;
  trigger: ScanRun['trigger'];
  modeFilter?: 'all' | 'discovery' | 'tracking';
  remainingPageBudget: number;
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
 * Section 6: Lazy Parent-Job + Initial Page-1 Task Planner.
 *
 * Instead of pre-creating 600+ tasks upfront (which caused 1,409 skipped tasks in V1.0),
 * creates one `ScanJob` per `(target, sortMode)` and ONLY enqueues **Page 1** initially.
 * Subsequent pages (`2..effective_max_pages`) are lazily spawned one-by-one by `ScanEngine`
 * ONLY after the current page completes validly with `has_next_page === true`!
 */
export function buildRoundRunAndTasks(options: BuildRoundPlanOptions): {
  run: ScanRun;
  jobs: ScanJob[];
  tasks: ScanTask[];
} {
  const now = nowUtcIso();
  const runId = generateId(`run_r${options.roundNumber}`);

  const eligibleTargets = options.targets
    .filter((t) => {
      if (!t.enabled) return false;
      if (
        options.modeFilter &&
        options.modeFilter !== 'all' &&
        t.scan_mode !== options.modeFilter
      ) {
        return false;
      }
      if (t.scan_mode === 'discovery' && t.cooldown_until && t.cooldown_until > now) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (a.scan_mode !== b.scan_mode) {
        return a.scan_mode === 'tracking' ? -1 : 1;
      }
      return b.priority - a.priority;
    });

  const jobs: ScanJob[] = [];
  const tasks: ScanTask[] = [];
  let budgetLeft = Math.max(0, options.remainingPageBudget);
  let plannedPagesTotal = 0;

  for (const target of eligibleTargets) {
    if (budgetLeft <= 0) break;

    const configuredMax = target.configured_max_pages ?? target.max_pages;
    const rawEffectiveMax = computeEffectiveMaxPages(target, options.settings);
    const allocations = allocateSortModesForTarget(
      target,
      options.roundNumber,
      rawEffectiveMax,
      options.settings
    );

    for (const alloc of allocations) {
      if (budgetLeft <= 0) break;

      const jobEffectivePages = Math.min(alloc.allocatedPages, budgetLeft);
      if (jobEffectivePages <= 0) continue;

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
        priority: target.priority,
        configured_max_pages: configuredMax,
        effective_max_pages: jobEffectivePages,
        next_page_to_scan: 2, // Page 1 is seeded right below; Page 2+ spawned lazily!
        attempted_pages: 0,
        valid_pages: 0,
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
      tasks.push(
        createPageTaskFromJob(job, 1, options.settings.max_task_retries, now)
      );

      plannedPagesTotal += jobEffectivePages;
      budgetLeft -= jobEffectivePages;
    }
  }

  const hasTracking = jobs.some((j) => j.scan_mode === 'tracking');
  const hasDiscovery = jobs.some((j) => j.scan_mode === 'discovery');
  const scanMode: ScanRun['scan_mode'] =
    hasTracking && hasDiscovery ? 'mixed' : hasTracking ? 'tracking' : 'discovery';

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
    planned_pages: plannedPagesTotal,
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
    stop_reason: tasks.length > 0 ? null : 'NO_ELIGIBLE_TARGETS_OR_BUDGET_EXHAUSTED',
    sync_status: defaultSync,
  };

  return { run, jobs, tasks };
}
