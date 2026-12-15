import { ScanTargetSchema, type CollectorSettings, type ScanTarget } from '../types/schemas';
import { buildDefaultScanTargets, createDefaultSortStrategies } from './default-targets';

interface CoreTarget {
  id: string;
  query: string;
  pages: number;
  season?: { start: string; end: string };
}

/** The deepest page a target may have. Etsy ends a search earlier (page 20 on 2026-12-15), and the group ends with it. */
const MAX_PAGES = 250;

/**
 * The few POD groups worth a daily scan. They are keywords, not Etsy categories, because categories such as Mugs mix in handmade goods.
 */
export const CORE_POD_TARGETS: readonly CoreTarget[] = [
  { id: 'clothing-tshirts', query: 'graphic t-shirt', pages: MAX_PAGES },
  { id: 'clothing-sweatshirts', query: 'graphic sweatshirt', pages: MAX_PAGES },
  { id: 'clothing-hoodies', query: 'graphic hoodie', pages: MAX_PAGES },
  { id: 'home-mugs', query: 'custom mug', pages: MAX_PAGES },
  { id: 'home-blankets', query: 'personalized blanket', pages: MAX_PAGES },
  { id: 'home-ornaments', query: 'custom ornament', pages: MAX_PAGES, season: { start: '08-01', end: '12-15' } },
];

/**
 * The page budget decides when the day ends, not the number of ads: with `stop_on_target_reached` a good first group could
 * still end the day before the last one. The budget holds every group at its deepest, so no group is cut for another.
 */
export const CORE_POD_SETTINGS = {
  collection_strategy: 'deep_scan',
  daily_page_budget: CORE_POD_TARGETS.length * MAX_PAGES,
  daily_target_preset: 'custom',
  daily_unique_ads_target: 1500,
  stop_on_target_reached: false,
  budget_allocation: 'fair_share',
  early_stop_enabled: true,
  early_stop_min_pages: 10,
  early_stop_low_pages: 5,
  early_stop_min_new_ads: 2,
} as const satisfies Partial<CollectorSettings>;

function searchUrl(query: string): string {
  return `https://www.etsy.com/search?${new URLSearchParams({ q: query, explicit: '1' }).toString()}`;
}

/**
 * The whole target list after the preset: the core groups first and on, everything else off but kept. A group whose search
 * changes starts with empty counters, because its old yield belongs to another search; collected ads are not touched.
 */
export function buildCorePodTargets(current: ScanTarget[]): ScanTarget[] {
  const seeds = new Map(buildDefaultScanTargets().map((t) => [t.id, t]));
  const byId = new Map(current.map((t) => [t.id, t]));
  const coreIds = new Set(CORE_POD_TARGETS.map((t) => t.id));

  const core = CORE_POD_TARGETS.map((spec, index) => {
    const url = searchUrl(spec.query);
    const existing = byId.get(spec.id);
    const base = existing?.category_url === url ? existing : seeds.get(spec.id)!;
    return ScanTargetSchema.parse({
      ...base,
      enabled: true,
      sort_order: index + 1,
      source_type: 'search',
      category_url: url,
      scan_mode: 'deep_scan',
      start_page: 1,
      next_page: 1,
      max_pages: spec.pages,
      configured_max_pages: spec.pages,
      season_start: spec.season?.start ?? null,
      season_end: spec.season?.end ?? null,
      sort_strategies: createDefaultSortStrategies(100, 0),
    });
  });

  const others = current
    .filter((t) => !coreIds.has(t.id))
    .map((t, index) => ({ ...t, enabled: false, sort_order: core.length + index + 1 }));

  return [...core, ...others];
}
