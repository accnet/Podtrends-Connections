import {
  ScanTargetSchema,
  type ScanMode,
  type ScanTarget,
  type SortStrategyConfig,
  type SourceType,
  type TargetGroup,
} from '../types/schemas';

/** Sort strategies from two weights. Which weights a new target starts with is decided by `defaultSortWeights`. */
export function createDefaultSortStrategies(
  relevancyWeight = 100,
  mostRecentWeight = 0
): SortStrategyConfig[] {
  return [
    { mode: 'relevancy', weight: relevancyWeight, enabled: relevancyWeight > 0 },
    { mode: 'most_recent', weight: mostRecentWeight, enabled: mostRecentWeight > 0 },
    { mode: 'top_reviews', weight: 0, enabled: false },
    { mode: 'lowest_price', weight: 0, enabled: false },
    { mode: 'highest_price', weight: 0, enabled: false },
  ];
}

export interface SortWeights {
  relevancy: number;
  mostRecent: number;
}

/** A keyword search starts with the newest listings; a category page keeps Etsy's own order. */
export function defaultSortWeights(sourceType: SourceType): SortWeights {
  return sourceType === 'search' ? { relevancy: 0, mostRecent: 100 } : { relevancy: 100, mostRecent: 0 };
}

export function defaultSortStrategies(sourceType: SourceType): SortStrategyConfig[] {
  const { relevancy, mostRecent } = defaultSortWeights(sourceType);
  return createDefaultSortStrategies(relevancy, mostRecent);
}

export interface SeedDefinition {
  id: string;
  name: string;
  parent_category: Exclude<TargetGroup, 'Custom Targets'>;
  sort_order: number;
  enabled_by_default: boolean;
  overlap_parent_id: string | null;
  overlap_note: string | null;
  source_type: SourceType;
  category_url: string;
  url_verified: boolean;
  taxonomy_id: number | null;
  scan_mode: ScanMode;
  priority: number;
  max_pages: number;
  scan_frequency_minutes: number;
}

/**
 * Section 3 & 4: Curated 19 Core Print-on-Demand (POD) Targets across 4 Priority Groups.
 *
 * Design & Overlap Rules:
 * - Default `max_pages = 250`, `scan_mode = 'deep_scan'`, sort = newest first for keyword searches, `relevancy` for categories.
 * - 10 high-signal leaf POD targets are ENABLED by default so Deep Scan immediately focuses on core POD niches.
 * - 9 broad umbrella parents (`Clothing`, `Drinkware`, `Wall Art`) and secondary/seasonal targets
 *   (`Tank Tops`, `Pillows`, `Ornaments`, `Hats`, `Canvas Prints`, `Greeting Cards`) are DISABLED by default
 *   with explicit parent-child overlap advisories so operators do not waste 250-page budgets scanning redundant umbrellas.
 */
export const POD_SEED_DEFINITIONS: SeedDefinition[] = [
  // === Priority 1: Clothing (5) ===
  {
    id: 'clothing',
    name: 'Clothing',
    parent_category: 'Clothing',
    sort_order: 1,
    enabled_by_default: false,
    overlap_parent_id: null,
    overlap_note:
      'Broad parent category (/c/clothing); overlaps ~65-80% with T-shirts, Sweatshirts, Hoodies, and Tank Tops.',
    source_type: 'category',
    category_url: 'https://www.etsy.com/c/clothing',
    url_verified: true,
    taxonomy_id: 374,
    scan_mode: 'deep_scan',
    priority: 85,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },
  {
    id: 'clothing-tshirts',
    name: 'T-shirts',
    parent_category: 'Clothing',
    sort_order: 2,
    enabled_by_default: true,
    overlap_parent_id: 'clothing',
    overlap_note: 'Core POD apparel leaf target; overlaps with broad Clothing parent if both are enabled.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=graphic+t-shirt&explicit=1',
    url_verified: true,
    taxonomy_id: 482,
    scan_mode: 'deep_scan',
    priority: 98,
    max_pages: 250,
    scan_frequency_minutes: 180,
  },
  {
    id: 'clothing-sweatshirts',
    name: 'Sweatshirts',
    parent_category: 'Clothing',
    sort_order: 3,
    enabled_by_default: true,
    overlap_parent_id: 'clothing',
    overlap_note: 'Core POD apparel leaf target; overlaps with Clothing parent and partially (~18%) with Hoodies.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=sweatshirt&explicit=1',
    url_verified: true,
    taxonomy_id: 1122,
    scan_mode: 'deep_scan',
    priority: 96,
    max_pages: 250,
    scan_frequency_minutes: 180,
  },
  {
    id: 'clothing-hoodies',
    name: 'Hoodies',
    parent_category: 'Clothing',
    sort_order: 4,
    enabled_by_default: true,
    overlap_parent_id: 'clothing',
    overlap_note: 'Core POD apparel leaf target; overlaps with Clothing parent.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=hoodie&explicit=1',
    url_verified: true,
    taxonomy_id: 2198,
    scan_mode: 'deep_scan',
    priority: 94,
    max_pages: 250,
    scan_frequency_minutes: 180,
  },
  {
    id: 'clothing-tank-tops',
    name: 'Tank Tops',
    parent_category: 'Clothing',
    sort_order: 5,
    enabled_by_default: false,
    overlap_parent_id: 'clothing',
    overlap_note: 'Secondary/warm-season POD apparel target; enable during spring/summer campaigns.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=tank+top&explicit=1',
    url_verified: true,
    taxonomy_id: 552,
    scan_mode: 'deep_scan',
    priority: 80,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },

  // === Priority 2: Home & Living (6) ===
  {
    id: 'home-mugs',
    name: 'Mugs',
    parent_category: 'Home & Living',
    sort_order: 6,
    enabled_by_default: true,
    overlap_parent_id: 'home-drinkware',
    overlap_note: 'Core POD drinkware leaf target; overlaps with parent Drinkware category.',
    source_type: 'subcategory',
    category_url:
      'https://www.etsy.com/c/home-and-living/kitchen-and-dining/drink-and-barware/drinkware/mugs',
    url_verified: true,
    taxonomy_id: 1074,
    scan_mode: 'deep_scan',
    priority: 92,
    max_pages: 250,
    scan_frequency_minutes: 180,
  },
  {
    id: 'home-drinkware',
    name: 'Drinkware',
    parent_category: 'Home & Living',
    sort_order: 7,
    enabled_by_default: false,
    overlap_parent_id: null,
    overlap_note: 'Parent subcategory; overlaps ~70% with Mugs and Tumblers.',
    source_type: 'subcategory',
    category_url:
      'https://www.etsy.com/c/home-and-living/kitchen-and-dining/drink-and-barware/drinkware',
    url_verified: true,
    taxonomy_id: 1072,
    scan_mode: 'deep_scan',
    priority: 79,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },
  {
    id: 'home-tumblers',
    name: 'Tumblers',
    parent_category: 'Home & Living',
    sort_order: 8,
    enabled_by_default: true,
    overlap_parent_id: 'home-drinkware',
    overlap_note: 'High-volume laser/sublimation POD drinkware target; overlaps with parent Drinkware.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=tumbler&explicit=1',
    url_verified: true,
    taxonomy_id: 2094,
    scan_mode: 'deep_scan',
    priority: 90,
    max_pages: 250,
    scan_frequency_minutes: 180,
  },
  {
    id: 'home-blankets',
    name: 'Blankets',
    parent_category: 'Home & Living',
    sort_order: 9,
    enabled_by_default: true,
    overlap_parent_id: null,
    overlap_note: null,
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/home-and-living/bedding/blankets-and-throws',
    url_verified: true,
    taxonomy_id: 991,
    scan_mode: 'deep_scan',
    priority: 88,
    max_pages: 250,
    scan_frequency_minutes: 240,
  },
  {
    id: 'home-pillows',
    name: 'Pillows',
    parent_category: 'Home & Living',
    sort_order: 10,
    enabled_by_default: false,
    overlap_parent_id: null,
    overlap_note: 'Secondary home textile POD target; disabled by default.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=throw+pillow&explicit=1',
    url_verified: true,
    taxonomy_id: 1020,
    scan_mode: 'deep_scan',
    priority: 76,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },
  {
    id: 'home-ornaments',
    name: 'Ornaments',
    parent_category: 'Home & Living',
    sort_order: 11,
    enabled_by_default: false,
    overlap_parent_id: null,
    overlap_note: 'Seasonal Q4 holiday POD target; enable during Q3-Q4 peak.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=custom+ornament&explicit=1',
    url_verified: true,
    taxonomy_id: 1039,
    scan_mode: 'deep_scan',
    priority: 78,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },

  // === Priority 3: Accessories (3) ===
  {
    id: 'acc-tote-bags',
    name: 'Tote Bags',
    parent_category: 'Accessories',
    sort_order: 12,
    enabled_by_default: true,
    overlap_parent_id: null,
    overlap_note: null,
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=canvas+tote+bag&explicit=1',
    url_verified: true,
    taxonomy_id: 185,
    scan_mode: 'deep_scan',
    priority: 86,
    max_pages: 250,
    scan_frequency_minutes: 240,
  },
  {
    id: 'acc-hats',
    name: 'Hats',
    parent_category: 'Accessories',
    sort_order: 13,
    enabled_by_default: false,
    overlap_parent_id: null,
    overlap_note: 'Secondary embroidery/patch POD target; disabled by default.',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/accessories/hats-and-caps',
    url_verified: true,
    taxonomy_id: 57,
    scan_mode: 'deep_scan',
    priority: 77,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },
  {
    id: 'acc-phone-cases',
    name: 'Phone Cases',
    parent_category: 'Accessories',
    sort_order: 14,
    enabled_by_default: true,
    overlap_parent_id: null,
    overlap_note: null,
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=phone+case&explicit=1',
    url_verified: true,
    taxonomy_id: 834,
    scan_mode: 'deep_scan',
    priority: 84,
    max_pages: 250,
    scan_frequency_minutes: 240,
  },

  // === Priority 4: Art & Other POD (5) ===
  {
    id: 'art-posters',
    name: 'Posters',
    parent_category: 'Art & Other POD',
    sort_order: 15,
    enabled_by_default: true,
    overlap_parent_id: 'art-wall-art',
    overlap_note: 'Core POD print target; overlaps with broad Wall Art parent.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=art+poster+print&explicit=1',
    url_verified: true,
    taxonomy_id: 125,
    scan_mode: 'deep_scan',
    priority: 85,
    max_pages: 250,
    scan_frequency_minutes: 240,
  },
  {
    id: 'art-canvas-prints',
    name: 'Canvas Prints',
    parent_category: 'Art & Other POD',
    sort_order: 16,
    enabled_by_default: false,
    overlap_parent_id: 'art-wall-art',
    overlap_note: 'Secondary wall decor POD target; overlaps with Wall Art parent.',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=canvas+wall+art&explicit=1',
    url_verified: true,
    taxonomy_id: 129,
    scan_mode: 'deep_scan',
    priority: 75,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },
  {
    id: 'art-wall-art',
    name: 'Wall Art',
    parent_category: 'Art & Other POD',
    sort_order: 17,
    enabled_by_default: false,
    overlap_parent_id: null,
    overlap_note: 'Broad umbrella category; overlaps ~60-75% with Posters and Canvas Prints.',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/art-and-collectibles/prints',
    url_verified: true,
    taxonomy_id: 121,
    scan_mode: 'deep_scan',
    priority: 73,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },
  {
    id: 'paper-stickers',
    name: 'Stickers',
    parent_category: 'Art & Other POD',
    sort_order: 18,
    enabled_by_default: true,
    overlap_parent_id: null,
    overlap_note: null,
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=vinyl+sticker&explicit=1',
    url_verified: true,
    taxonomy_id: 1264,
    scan_mode: 'deep_scan',
    priority: 87,
    max_pages: 250,
    scan_frequency_minutes: 180,
  },
  {
    id: 'paper-greeting-cards',
    name: 'Greeting Cards',
    parent_category: 'Art & Other POD',
    sort_order: 19,
    enabled_by_default: false,
    overlap_parent_id: null,
    overlap_note: 'Secondary stationery POD target; disabled by default.',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/paper-and-party-supplies/paper/greeting-cards',
    url_verified: true,
    taxonomy_id: 1254,
    scan_mode: 'deep_scan',
    priority: 72,
    max_pages: 250,
    scan_frequency_minutes: 360,
  },
];

export interface CategoryOverlapAdvisory {
  parentId: string;
  parentName: string;
  enabledChildren: string[];
  message: string;
}

/**
 * Detects when an operator simultaneously enables an umbrella parent target (e.g. `Clothing`)
 * and one or more of its child targets (e.g. `T-shirts`, `Sweatshirts`, `Hoodies`), reporting
 * expected ad-auction overlap so the operator can avoid redundant 250-page scans.
 */
export function detectEnabledOverlapAdvisories(
  targets: ScanTarget[]
): CategoryOverlapAdvisory[] {
  const enabledById = new Map(targets.filter((t) => t.enabled).map((t) => [t.id, t]));
  const childrenByParent = new Map<string, string[]>();

  for (const t of targets) {
    if (!t.enabled || !t.overlap_parent_id) continue;
    if (enabledById.has(t.overlap_parent_id)) {
      const list = childrenByParent.get(t.overlap_parent_id) ?? [];
      list.push(t.name);
      childrenByParent.set(t.overlap_parent_id, list);
    }
  }

  const advisories: CategoryOverlapAdvisory[] = [];
  for (const [parentId, children] of childrenByParent.entries()) {
    const parent = enabledById.get(parentId);
    if (!parent) continue;
    advisories.push({
      parentId,
      parentName: parent.name,
      enabledChildren: children,
      message: `"${parent.name}" is enabled alongside child target(s) [${children.join(', ')}]. High ad auction overlap (~60-80%) may increase duplicate rate; consider disabling the parent umbrella or child targets.`,
    });
  }
  return advisories;
}

export function buildDefaultScanTargets(): ScanTarget[] {
  return POD_SEED_DEFINITIONS.map((seed) => {
    const { enabled_by_default, ...rest } = seed;
    return ScanTargetSchema.parse({
      ...rest,
      is_custom: false,
      enabled: enabled_by_default,
      start_page: 1,
      configured_max_pages: seed.max_pages,
      sort_strategies: defaultSortStrategies(seed.source_type),
    });
  });
}
