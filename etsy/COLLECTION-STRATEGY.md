# Collection Strategy & POD Target Architecture (V1.2.0)

## 1. Executive Overview

Etsy Ads Collector V1.2.0 replaces shallow round-robin category sampling with a deterministic **250-Page Sequential Deep Scan** strategy engineered specifically for Print-on-Demand (POD) advertising intelligence and Merch Research integration.

Key architectural principles:

1. **Sequential Deep Scan by Default (`deep_scan`)**: Traverses each enabled target sequentially from `start_page` (`1`) up to `configured_max_pages` (`250`), moving to the next target only after the active target completes its page range or reaches a verified pagination end / budget / safety stop condition.
2. **Zero Unintended Adaptive Truncation**: `Adaptive Discovery` (`adaptive_discovery_enabled = false` by default, `max_pages_cap = 25`) is strictly isolated to targets explicitly assigned `scan_mode = 'discovery'`. Targets in `deep_scan` and `tracking` modes **always** retain their full `configured_max_pages` (`1..250`).
3. **One sort per target**: a keyword search uses `most_recent` (`order=date_desc`), a category page `relevancy` (`order=most_relevant`). Each target's weights can be changed. `enable_most_recent_sort` (off) adds `most_recent` as a second sort to targets that lack it, and rounds then rotate. How many ads Etsy shows on newest-first pages has not been measured yet (2026-12-16).
4. **Ads-Only Passive Card Collection**: Collects only listings with positive DOM/URL ad evidence (`visible_ad_label`, `screen_reader_ad_label`, `aria_ad_badge`, `data_ad_attribute`, `logging_ad_url`) and captures verified product image URLs directly from the listing card without opening listing detail pages.

---

## 2. Curated 19 POD Default Scan Targets

All 19 default targets (`src/categories/default-targets.ts`) use verified Etsy category, subcategory, and search URLs with `configured_max_pages = 250`, `scan_mode = 'deep_scan'`, and one sort: newest first for searches, relevancy for categories.

To prevent operators from burning 250-page budgets scanning redundant umbrella categories or off-season niches on initial startup, **10 high-signal non-overlapping leaf POD targets are enabled by default** and **9 umbrella/secondary targets are disabled by default**:

| Order | Group | Target Name | Target ID | Source Type | Default State | Verified URL |
|---:|---|---|---|---|---|---|
| 1 | Clothing | Clothing *(Parent Umbrella)* | `clothing` | `category` | Disabled | `https://www.etsy.com/c/clothing` |
| 2 | Clothing | **T-shirts** | `clothing-tshirts` | `search` | **Enabled** | `https://www.etsy.com/search?q=graphic+t-shirt&explicit=1` |
| 3 | Clothing | **Sweatshirts** | `clothing-sweatshirts` | `search` | **Enabled** | `https://www.etsy.com/search?q=sweatshirt&explicit=1` |
| 4 | Clothing | **Hoodies** | `clothing-hoodies` | `search` | **Enabled** | `https://www.etsy.com/search?q=hoodie&explicit=1` |
| 5 | Clothing | Tank Tops | `clothing-tank-tops` | `search` | Disabled | `https://www.etsy.com/search?q=tank+top&explicit=1` |
| 6 | Home & Living | **Mugs** | `home-mugs` | `subcategory` | **Enabled** | `https://www.etsy.com/c/home-and-living/kitchen-and-dining/drink-and-barware/drinkware/mugs` |
| 7 | Home & Living | Drinkware *(Parent Umbrella)* | `home-drinkware` | `subcategory` | Disabled | `https://www.etsy.com/c/home-and-living/kitchen-and-dining/drink-and-barware/drinkware` |
| 8 | Home & Living | **Tumblers** | `home-tumblers` | `search` | **Enabled** | `https://www.etsy.com/search?q=tumbler&explicit=1` |
| 9 | Home & Living | **Blankets** | `home-blankets` | `subcategory` | **Enabled** | `https://www.etsy.com/c/home-and-living/bedding/blankets-and-throws` |
| 10 | Home & Living | Pillows | `home-pillows` | `search` | Disabled | `https://www.etsy.com/search?q=throw+pillow&explicit=1` |
| 11 | Home & Living | Ornaments | `home-ornaments` | `search` | Disabled | `https://www.etsy.com/search?q=custom+ornament&explicit=1` |
| 12 | Accessories | **Tote Bags** | `acc-tote-bags` | `search` | **Enabled** | `https://www.etsy.com/search?q=canvas+tote+bag&explicit=1` |
| 13 | Accessories | Hats | `acc-hats` | `subcategory` | Disabled | `https://www.etsy.com/c/accessories/hats-and-caps` |
| 14 | Accessories | **Phone Cases** | `acc-phone-cases` | `search` | **Enabled** | `https://www.etsy.com/search?q=phone+case&explicit=1` |
| 15 | Art & Other POD | **Posters** | `art-posters` | `search` | **Enabled** | `https://www.etsy.com/search?q=art+poster+print&explicit=1` |
| 16 | Art & Other POD | Canvas Prints | `art-canvas-prints` | `search` | Disabled | `https://www.etsy.com/search?q=canvas+wall+art&explicit=1` |
| 17 | Art & Other POD | Wall Art *(Parent Umbrella)* | `art-wall-art` | `subcategory` | Disabled | `https://www.etsy.com/c/art-and-collectibles/prints` |
| 18 | Art & Other POD | **Stickers** | `paper-stickers` | `search` | **Enabled** | `https://www.etsy.com/search?q=vinyl+sticker&explicit=1` |
| 19 | Art & Other POD | Greeting Cards | `paper-greeting-cards` | `subcategory` | Disabled | `https://www.etsy.com/c/paper-and-party-supplies/paper/greeting-cards` |

### Parent-Child Ad Auction Overlap Analysis

Etsy's promoted listing auction matches broad parent taxonomy nodes against high-converting leaf listings:

- **`Clothing` vs `T-shirts` / `Sweatshirts` / `Hoodies` / `Tank Tops`**: ~65–83% of POD ads appearing in `/c/clothing` already bid on `graphic t-shirt`, `sweatshirt`, or `hoodie`, while the remaining ~17–35% include non-POD tailored apparel (dresses, vintage denim, knitwear).
- **`Drinkware` vs `Mugs` / `Tumblers`**: ~70% overlap; scanning `Mugs` and `Tumblers` directly yields higher POD density and cleaner niche attribution.
- **`Wall Art` vs `Posters` / `Canvas Prints`**: ~60–75% overlap.

Whenever an operator enables an umbrella parent alongside one or more of its enabled child targets, `detectEnabledOverlapAdvisories()` (`src/categories/default-targets.ts`) automatically displays a live **Parent-Child Overlap Notice** in the `Scan Targets` panel so the operator can make an informed budget choice.

---

### Core POD preset (1.4.0, depth changed in 1.5.0)

With 250 pages per target and 650 pages a day, the first two or three targets can use the whole day, every day. **Scan Targets › Use Core POD** (`src/categories/core-pod-preset.ts`) scans these groups instead:

| Order | Target | Search | Max pages | Season |
|---:|---|---|---:|---|
| 1 | T-shirts | `graphic t-shirt` | 250 | |
| 2 | Sweatshirts | `graphic sweatshirt` | 250 | |
| 3 | Hoodies | `graphic hoodie` | 250 | |
| 4 | Mugs | `custom mug` | 250 | |
| 5 | Blankets | `personalized blanket` | 250 | |
| 6 | Ornaments | `custom ornament` | 250 | 08-01 to 12-15 |

All six are keyword searches, so they are scanned newest first. 250 is the most a target may have, not what to expect: on 2026-12-15 Etsy ended all three complete passes at page 20. A group ends with Etsy's last page, or after 5 pages in a row with fewer than 2 new ads.

The preset also sets 1,500 pages a day, so that no group is cut for another, `budget_allocation = 'fair_share'` and early stop, and turns off "stop once the daily unique target is met", because that could end the day before the last group.

---

## 3. Collection Strategies

### A. Deep Scan (`deep_scan` — Default)

- Orders enabled targets deterministically by `sort_order ASC, priority DESC`.
- Creates sequential parent `ScanJob` records for eligible targets **without upfront 250-page budget subtraction** (preventing Targets 4–10 from being starved at job planning time if Target 1 ends pagination naturally at page 40).
- Seeds **only** Target 1's initial `ScanTask` (`start_page` or resumed `next_page`).
- As each page succeeds (`SUCCESS_WITH_ADS` or `SUCCESS_ZERO_ADS`) and `has_next_page === true`, `ScanEngine` lazily spawns `page + 1` up to `configured_max_pages` (`250`).
- Only when Target 1 finishes (`completed` or `pagination_ended`) does `ScanEngine` activate Target 2's initial page task.

### B. Discovery Scan (`discovery` — Optional)

- Designed for broad horizontal exploration when the operator explicitly enables `Adaptive Discovery` in Settings.
- Allocates page depth dynamically using decoupled **Target Health** (`target_health_score`) and empirical-Bayes **Discovery Score** (`discovery_score`, shrinkage prior `K = 5` valid pages), bounded by `max_pages_cap`.

### C. Tracking Scan (`tracking` — Optional)

- Fixed panel longitudinal monitoring of specific targets across days to measure multi-day ad persistence (`observed_days_count`).
- Completely immune to Adaptive Discovery score adjustments or page caps.

---

## 4. Per-Target Checkpoints, Pagination Verification & Stop Conditions

Every `ScanTarget` persists live checkpoint state in IndexedDB (`scan_targets` store) after every completed page:

- `configured_max_pages` (`1..250`, default `250`)
- `current_page`
- `last_successful_page`
- `next_page`
- `attempted_pages` & `valid_pages`
- `raw_ads_collected`, `unique_ads_collected`, `duplicate_rate`, `image_coverage`
- `last_status`: `idle` | `running` | `completed` | `pagination_ended` | `budget_reached` | `operator_stopped` | `failed` | `safety_paused`
- `last_stop_reason`

### Pagination Integrity Checks (`src/extractor/page-extractor.ts` & `src/engine/scan-engine.ts`)

1. **URL & DOM Page Identity Verification**: Compares requested `page_number` against actual committed tab URL, `<link rel="canonical">`, and active `[data-clg-id="WtPagination"] [aria-current="page"]`. If Etsy redirects `page=18` back to `page=1`, the page is classified `INVALID_PAGE` (`redirected_to_page_one = true`), **zero** duplicate observations are committed, and the target terminates cleanly with `PAGINATION_END`.
2. **Repeated Page Signature Detection**: Computes a deterministic card-ID signature (`page_signature`) on each page and compares against `job.last_page_signature`. If navigation fails silently and renders identical listing cards as the previous page, extraction halts with `repeated_content_detected = true` (`INVALID_PAGE`).
3. **Checkpoint Resume**: If a 250-page target stops at page 120 because `Daily Page Budget` was reached (`last_status = 'budget_reached'`, `next_page = 121`) or the browser restarted, the next session automatically resumes that target at **page 121** (`121..250`) when `resume_unfinished_targets = true`, resetting `next_page = 1` once the target reaches `250` or `pagination_ended`.
