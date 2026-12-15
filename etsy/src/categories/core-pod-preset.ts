import { ScanTargetSchema, type CollectorSettings, type ScanTarget } from '../types/schemas';
import { buildDefaultScanTargets, createDefaultSortStrategies } from './default-targets';

interface CoreTarget {
  id: string;
  query: string;
  pages: number;
  season?: { start: string; end: string };
}

/**
 * The few POD groups worth a daily scan. Page numbers are a starting point: no measured yield per page existed when they
 * were chosen. They are keywords, not Etsy categories, because categories such as Mugs mix in handmade goods.
 */
export const CORE_POD_TARGETS: readonly CoreTarget[] = [
  { id: 'clothing-tshirts', query: 'graphic t-shirt', pages: 60 },
  { id: 'clothing-sweatshirts', query: 'graphic sweatshirt', pages: 50 },
  { id: 'clothing-hoodies', query: 'graphic hoodie', pages: 30 },
  { id: 'home-mugs', query: 'custom mug', pages: 30 },
  { id: 'home-blankets', query: 'personalized blanket', pages: 20 },
  { id: 'home-ornaments', query: 'custom ornament', pages: 20, season: { start: '08-01', end: '12-15' } },
];

/**
 * The page budget decides when the day ends, not the number of ads: with `stop_on_target_reached` a good first group could
 * still end the day before the last one. 1,500 ads is the pace of the other presets (about 7.7 ads a page) for 190-210 pages.
 */
export const CORE_POD_SETTINGS = {
  collection_strategy: 'deep_scan',
  daily_page_budget: 250,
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
