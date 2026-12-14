import { buildEtsyScanUrl } from '../categories/url-builder';
import type {
  CollectorSettings,
  ScanRun,
  ScanTarget,
  ScanTask,
  SortMode,
} from '../types/schemas';
import { generateId, nowUtcIso } from '../utils/time';

/**
 * Selects sort mode(s) for a given round number and target configuration.
 * - Round 1, 3, 5...: prefers highest-weight enabled sort (typically `relevancy` 70%)
 * - Round 2, 4, 6...: rotates to secondary enabled sort (`most_recent` 30%) so multi-round
 *   scans cover both Relevancy and Most Recent cleanly as specified in Section 7 & 9!
 */
export function selectSortModeForRound(
  target: ScanTarget,
  roundNumber: number,
  settings: CollectorSettings
): SortMode {
  const enabledFromTarget = target.sort_strategies.filter((s) => s.enabled && s.weight > 0);

  // Merge global optional sort flags if enabled in settings
  const pool: Array<{ mode: SortMode; weight: number }> =
    enabledFromTarget.length > 0
      ? [...enabledFromTarget]
      : [
          { mode: 'relevancy', weight: settings.default_relevancy_weight || 70 },
          { mode: 'most_recent', weight: settings.default_most_recent_weight || 30 },
        ];

  if (settings.enable_top_reviews && !pool.some((p) => p.mode === 'top_reviews')) {
    pool.push({ mode: 'top_reviews', weight: 15 });
  }
  if (settings.enable_lowest_price && !pool.some((p) => p.mode === 'lowest_price')) {
    pool.push({ mode: 'lowest_price', weight: 10 });
  }
  if (settings.enable_highest_price && !pool.some((p) => p.mode === 'highest_price')) {
    pool.push({ mode: 'highest_price', weight: 10 });
  }

  pool.sort((a, b) => b.weight - a.weight);

  // Tracking targets stay deterministic on their primary sort on odd rounds and secondary on even rounds
  const index = (roundNumber - 1) % pool.length;
  return pool[index]?.mode ?? 'relevancy';
}

export interface BuildRoundPlanOptions {
  targets: ScanTarget[];
  settings: CollectorSettings;
  roundNumber: number;
  reportDate: string;
  trigger: ScanRun['trigger'];
  modeFilter?: 'all' | 'discovery' | 'tracking';
  remainingPageBudget: number;
}

export function buildRoundRunAndTasks(options: BuildRoundPlanOptions): {
  run: ScanRun;
  tasks: ScanTask[];
} {
  const now = nowUtcIso();
  const runId = generateId(`run_r${options.roundNumber}`);

  const eligibleTargets = options.targets
    .filter((t) => {
      if (!t.enabled) return false;
      if (options.modeFilter && options.modeFilter !== 'all' && t.scan_mode !== options.modeFilter) {
        return false;
      }
      // Discovery targets respect adaptive cooldown; tracking targets NEVER skip for cooldown
      if (t.scan_mode === 'discovery' && t.cooldown_until && t.cooldown_until > now) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      // Tracking targets go first so consistent historical panel never starves under tight page budget
      if (a.scan_mode !== b.scan_mode) {
        return a.scan_mode === 'tracking' ? -1 : 1;
      }
      return b.priority - a.priority;
    });

  const tasks: ScanTask[] = [];
  let budgetLeft = Math.max(0, options.remainingPageBudget);

  for (const target of eligibleTargets) {
    if (budgetLeft <= 0) break;

    const sortMode = selectSortModeForRound(target, options.roundNumber, options.settings);
    const pagesToQueue = Math.min(target.max_pages, budgetLeft);

    for (let page = 1; page <= pagesToQueue; page++) {
      const targetUrl = buildEtsyScanUrl(target.category_url, sortMode, page);
      const dedupeSignature = `${target.id}:${sortMode}:p${page}`;

      tasks.push({
        task_id: generateId('tsk'),
        dedupe_signature: dedupeSignature,
        run_id: runId,
        round_number: options.roundNumber,
        scan_mode: target.scan_mode,
        category_id: target.id,
        category_name: target.name,
        source_type: target.source_type,
        target_url: targetUrl,
        sort_mode: sortMode,
        page_number: page,
        priority: target.priority,
        status: 'pending',
        attempt_count: 0,
        max_attempts: options.settings.max_task_retries,
        created_at: now,
        started_at: null,
        completed_at: null,
        duration_ms: null,
        ads_found: 0,
        organic_found: 0,
        unknown_found: 0,
        new_listings_found: 0,
        error_code: null,
        error_message: null,
      });

      budgetLeft -= 1;
    }
  }

  const hasTracking = tasks.some((t) => t.scan_mode === 'tracking');
  const hasDiscovery = tasks.some((t) => t.scan_mode === 'discovery');
  const scanMode: ScanRun['scan_mode'] =
    hasTracking && hasDiscovery ? 'mixed' : hasTracking ? 'tracking' : 'discovery';

  const run: ScanRun = {
    run_id: runId,
    round_number: options.roundNumber,
    scan_mode: scanMode,
    trigger: options.trigger,
    status: tasks.length > 0 ? 'running' : 'completed',
    report_date: options.reportDate,
    started_at: now,
    ended_at: tasks.length > 0 ? null : now,
    pages_scanned: 0,
    tasks_total: tasks.length,
    tasks_completed: 0,
    tasks_failed: 0,
    raw_ads_found: 0,
    unique_ads_found: 0,
    new_listings_found: 0,
    existing_listings_found: 0,
    duplicate_ads_found: 0,
    stop_reason: tasks.length > 0 ? null : 'NO_ELIGIBLE_TARGETS_OR_BUDGET_EXHAUSTED',
    sync_status: 'pending',
  };

  return { run, tasks };
}
