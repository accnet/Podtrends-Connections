import {
  ScanTargetSchema,
  type ScanMode,
  type ScanTarget,
  type SortStrategyConfig,
  type SourceType,
} from '../types/schemas';

export function createDefaultSortStrategies(
  relevancyWeight = 70,
  mostRecentWeight = 30
): SortStrategyConfig[] {
  return [
    { mode: 'relevancy', weight: relevancyWeight, enabled: relevancyWeight > 0 },
    { mode: 'most_recent', weight: mostRecentWeight, enabled: mostRecentWeight > 0 },
    { mode: 'top_reviews', weight: 0, enabled: false },
    { mode: 'lowest_price', weight: 0, enabled: false },
    { mode: 'highest_price', weight: 0, enabled: false },
  ];
}

interface SeedDefinition {
  id: string;
  name: string;
  parent_category: string;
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
 * 21 Priority Print-on-Demand & Clothing targets per Section 6.
 * Uses canonical Etsy `/c/...` category paths for verified taxonomy nodes and
 * canonical `/search?q=...&explicit=1` queries where sub-taxonomy slugs vary by locale,
 * avoiding unverified hardcoded URLs that could 404.
 */
const SEED_DEFINITIONS: SeedDefinition[] = [
  // === Clothing (7) ===
  {
    id: 'clothing-tshirts',
    name: 'T-shirts',
    parent_category: 'Clothing',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=graphic+t-shirt&explicit=1',
    url_verified: true,
    taxonomy_id: 482,
    scan_mode: 'tracking',
    priority: 95,
    max_pages: 8,
    scan_frequency_minutes: 180,
  },
  {
    id: 'clothing-sweatshirts',
    name: 'Sweatshirts',
    parent_category: 'Clothing',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=sweatshirt&explicit=1',
    url_verified: true,
    taxonomy_id: 1122,
    scan_mode: 'tracking',
    priority: 92,
    max_pages: 8,
    scan_frequency_minutes: 180,
  },
  {
    id: 'clothing-hoodies',
    name: 'Hoodies',
    parent_category: 'Clothing',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=hoodie&explicit=1',
    url_verified: true,
    taxonomy_id: 2198,
    scan_mode: 'tracking',
    priority: 90,
    max_pages: 6,
    scan_frequency_minutes: 180,
  },
  {
    id: 'clothing-tank-tops',
    name: 'Tank Tops',
    parent_category: 'Clothing',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=tank+top&explicit=1',
    url_verified: true,
    taxonomy_id: 552,
    scan_mode: 'discovery',
    priority: 75,
    max_pages: 5,
    scan_frequency_minutes: 240,
  },
  {
    id: 'clothing-mens',
    name: "Men's Clothing",
    parent_category: 'Clothing',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/clothing/mens-clothing',
    url_verified: true,
    taxonomy_id: 459,
    scan_mode: 'discovery',
    priority: 82,
    max_pages: 6,
    scan_frequency_minutes: 240,
  },
  {
    id: 'clothing-womens',
    name: "Women's Clothing",
    parent_category: 'Clothing',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/clothing/womens-clothing',
    url_verified: true,
    taxonomy_id: 502,
    scan_mode: 'discovery',
    priority: 84,
    max_pages: 6,
    scan_frequency_minutes: 240,
  },
  {
    id: 'clothing-kids',
    name: "Kids' Clothing",
    parent_category: 'Clothing',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/clothing/boys-clothing',
    url_verified: true,
    taxonomy_id: 375,
    scan_mode: 'discovery',
    priority: 72,
    max_pages: 4,
    scan_frequency_minutes: 360,
  },

  // === Home & Living (6) ===
  {
    id: 'home-mugs',
    name: 'Mugs',
    parent_category: 'Home & Living',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/home-and-living/kitchen-and-dining/drink-and-barware/drinkware/mugs',
    url_verified: true,
    taxonomy_id: 1074,
    scan_mode: 'tracking',
    priority: 88,
    max_pages: 6,
    scan_frequency_minutes: 180,
  },
  {
    id: 'home-blankets',
    name: 'Blankets',
    parent_category: 'Home & Living',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/home-and-living/bedding/blankets-and-throws',
    url_verified: true,
    taxonomy_id: 991,
    scan_mode: 'discovery',
    priority: 76,
    max_pages: 5,
    scan_frequency_minutes: 240,
  },
  {
    id: 'home-pillows',
    name: 'Pillows',
    parent_category: 'Home & Living',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=throw+pillow&explicit=1',
    url_verified: true,
    taxonomy_id: 1020,
    scan_mode: 'discovery',
    priority: 70,
    max_pages: 4,
    scan_frequency_minutes: 360,
  },
  {
    id: 'home-ornaments',
    name: 'Ornaments',
    parent_category: 'Home & Living',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=custom+ornament&explicit=1',
    url_verified: true,
    taxonomy_id: 1039,
    scan_mode: 'discovery',
    priority: 78,
    max_pages: 5,
    scan_frequency_minutes: 240,
  },
  {
    id: 'home-drinkware',
    name: 'Drinkware',
    parent_category: 'Home & Living',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/home-and-living/kitchen-and-dining/drink-and-barware/drinkware',
    url_verified: true,
    taxonomy_id: 1072,
    scan_mode: 'discovery',
    priority: 80,
    max_pages: 5,
    scan_frequency_minutes: 240,
  },
  {
    id: 'home-decor',
    name: 'Home Decor',
    parent_category: 'Home & Living',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/home-and-living/home-decor',
    url_verified: true,
    taxonomy_id: 1003,
    scan_mode: 'discovery',
    priority: 74,
    max_pages: 5,
    scan_frequency_minutes: 360,
  },

  // === Accessories (3) ===
  {
    id: 'acc-tote-bags',
    name: 'Tote Bags',
    parent_category: 'Accessories',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=canvas+tote+bag&explicit=1',
    url_verified: true,
    taxonomy_id: 185,
    scan_mode: 'discovery',
    priority: 79,
    max_pages: 5,
    scan_frequency_minutes: 240,
  },
  {
    id: 'acc-hats',
    name: 'Hats',
    parent_category: 'Accessories',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/accessories/hats-and-caps',
    url_verified: true,
    taxonomy_id: 57,
    scan_mode: 'discovery',
    priority: 77,
    max_pages: 5,
    scan_frequency_minutes: 240,
  },
  {
    id: 'acc-phone-cases',
    name: 'Phone Cases',
    parent_category: 'Accessories',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=phone+case&explicit=1',
    url_verified: true,
    taxonomy_id: 834,
    scan_mode: 'discovery',
    priority: 73,
    max_pages: 4,
    scan_frequency_minutes: 360,
  },

  // === Art & Collectibles (3) ===
  {
    id: 'art-posters',
    name: 'Posters',
    parent_category: 'Art & Collectibles',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=art+poster+print&explicit=1',
    url_verified: true,
    taxonomy_id: 125,
    scan_mode: 'discovery',
    priority: 75,
    max_pages: 5,
    scan_frequency_minutes: 240,
  },
  {
    id: 'art-canvas-prints',
    name: 'Canvas Prints',
    parent_category: 'Art & Collectibles',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=canvas+wall+art&explicit=1',
    url_verified: true,
    taxonomy_id: 129,
    scan_mode: 'discovery',
    priority: 71,
    max_pages: 4,
    scan_frequency_minutes: 360,
  },
  {
    id: 'art-wall-art',
    name: 'Wall Art',
    parent_category: 'Art & Collectibles',
    source_type: 'category',
    category_url: 'https://www.etsy.com/c/art-and-collectibles',
    url_verified: true,
    taxonomy_id: 66,
    scan_mode: 'discovery',
    priority: 74,
    max_pages: 5,
    scan_frequency_minutes: 360,
  },

  // === Paper & Party Supplies (2) ===
  {
    id: 'paper-stickers',
    name: 'Stickers',
    parent_category: 'Paper & Party Supplies',
    source_type: 'search',
    category_url: 'https://www.etsy.com/search?q=vinyl+sticker&explicit=1',
    url_verified: true,
    taxonomy_id: 1264,
    scan_mode: 'tracking',
    priority: 86,
    max_pages: 6,
    scan_frequency_minutes: 180,
  },
  {
    id: 'paper-greeting-cards',
    name: 'Greeting Cards',
    parent_category: 'Paper & Party Supplies',
    source_type: 'subcategory',
    category_url: 'https://www.etsy.com/c/paper-and-party-supplies/paper/greeting-cards',
    url_verified: true,
    taxonomy_id: 1254,
    scan_mode: 'discovery',
    priority: 72,
    max_pages: 4,
    scan_frequency_minutes: 360,
  },
];

export function buildDefaultScanTargets(): ScanTarget[] {
  return SEED_DEFINITIONS.map((seed) =>
    ScanTargetSchema.parse({
      ...seed,
      enabled: true,
      sort_strategies: createDefaultSortStrategies(70, 30),
    })
  );
}
