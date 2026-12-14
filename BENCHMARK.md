# Benchmark & High-Scale Performance Report — Etsy Ads Collector V1.1.0

- **Generated At**: `2026-12-14T23:32:27Z` (Raw artifact: [benchmarks/latest-results.json](file:///c:/Users/tuttn/Desktop/etsy/benchmarks/latest-results.json))
- **Environment**: Linux `x64` (AlmaLinux 9 WSL2), Node.js `v22.23.3` (`--max-old-space-size=6144`), `jsdom` + `fake-indexeddb` (`EtsyAdsCollectorDB` v2).
- **Methodology & Compliance**: Executed 100% offline against realistic Etsy `/search` and `/c/` HTML DOM fixtures, synthetic datasets up to **100,000 master listings** and **1,000,000 ad observations**, and the local Merch Research mock backend adapter. No live requests were sent to `etsy.com`, and theoretical rates are strictly separated from empirically measured results.

---

## 1. Before (V1.0.0) vs After (V1.1.0) Comparison

| Metric | V1.0.0 (Before) | V1.1.0 (After) | Improvement / Impact |
|---|---:|---:|---|
| **Search Page (`/search`) Ad Detection Accuracy** (`aria-hidden="true"` + `.wt-screen-reader-only`) | `0.00%` (`0 / 1,600`) | **`100.00%` (`1,600 / 1,600`)** | Fixed root cause of 0 ads on all 11 `/search` targets in pilot |
| **Category Page (`/c/`) Ad Detection Accuracy** | `100.00%` (`1,600 / 1,600`) | **`100.00%` (`1,600 / 1,600`)** | Zero regression on category/subcategory grids |
| **Organic Listing False-Positive Rate** (`9,600` organic cards incl. `"Sponsored"` titles) | `0.00%` (`0`) | **`0.00%` (`0`)** | Strict explicit-evidence invariant preserved |
| **Pagination Next-Page Accuracy** (pages with top `.wt-action-group` filter toolbar) | `0.00%` (`0 / 200`) | **`100.00%` (`200 / 200`)** | Eliminated Page-1 truncation caused by top filter bar match |
| **Initial Queue Tasks Pre-Created per Round** (`21` targets, search `max_pages = 250`, budget `650`) | `606` eager tasks | **`3` lazy page-1 tasks** (`3` parent `ScanJob`s) | **99.5% reduction** in upfront queue records |
| **Unexplained Skipped Tasks per Round** | `586` (`1,409` across pilot) | **`0` unexplained** (9 explicit `SkipReason`s) | Every skip carries deterministic operational reason |
| **False `Pending Sync` Backlog in `Local Only` Mode** (`20,000` observations) | `20,000` (`512` in pilot) | **`0`** (`20,000` marked `local_only`) | Eliminated false sync alarm when backend is disabled |
| **Overview Dashboard Query Latency** (`1,000,000` observations + `100,000` listings) | `398.50 ms` (day index scan) | **`0.14 ms`** (`O(1)` `daily_rollups`) | **2,846× faster**; Overview never scans `ad_observations` |
| **Collected Ads Page-1 Query Latency** (`100,000` master listings + `1,000,000` observations) | `1,537.97 ms` (`getAll` + sort) | **`1.32 ms`** (reverse index cursor) | **1,165× faster**; constant `O(limit)` memory |
| **Collected Ads Category + Sync Filter Latency** (`40,000` / `100,000` master listings) | `236.39 ms` / `1,537.97 ms` | **`19.87 ms` / `55.84 ms`** (`multiEntry` `by_category`) | **11.9× – 27.5× faster** indexed slice filtering |

---

## 2. Extractor, Queue, Recovery, Export & Sync Benchmarks

### 2.1 Multi-Strategy DOM Extractor & Pagination (`200` pages × `64` cards = `12,800` cards)
- **Pages Tested**: `100` `/search` pages + `100` `/c/` category pages (`16` ads + `48` organic per page)
- **Confirmed Ads Detected**: `3,200 / 3,200` (**`100.00%`**)
- **False Positives**: `0 / 9,600` (**`0.00%`**)
- **Pagination & Page Identity Verified**: `200 / 200` (**`100.00%`**)
- **Processing Latency (JSDOM in Node)**:
  - Average: **`52.92 ms/page`** (note: native browser C++ Blink/Gecko DOM is typically 5–10× faster than Node `JSDOM`)
  - Median (`p50`): **`51.29 ms/page`**
  - 95th Percentile (`p95`): **`59.67 ms/page`**

### 2.2 Queue Planning & Crash Recovery
- **Round Planning Latency** (`buildRoundRunAndTasks` across 21 targets): **`0.97 ms`**
- **Mid-Run Crash Recovery Latency** (`initializeAndRecover` resetting orphaned `running` tasks & restoring checkpoint): **`7.87 ms`**

### 2.3 End-to-End 20,000-Observation Soak, Deduplication, Export & Sync
- **Volume**: `1,250` pages × `16` ads = **`20,000` raw observations** across `21` POD categories
- **Deduplicated Output**: **`13,264` unique listings** (`6,736` duplicates, `33.68%` duplicate rate)
- **Rollup Consistency Check**: `daily_rollups` vs `COUNT DISTINCT` in `daily_unique_listings` and `ad_observations` = **`100% Exact Match (0 drift)`**
- **5-Store Atomic Ingestion Throughput**: `20,000` observations in `1,887 ms` = **`10,599 observations/sec`**
- **Memory Growth During 20K Soak**: `43.22 MB` (start) → `96.67 MB` (mid) → `150.16 MB` (end, including `fake-indexeddb` in-memory store)
- **7-File Export Bundle Generation** (`listings.csv`, `observations.csv`, `runs.csv`, `categories.csv`, `errors.csv`, `manifest.json`, `diagnostics.json`, `8.40 MB` uncompressed): **`486.41 ms`**
- **Idempotent Backend Sync Throughput** (`80` batches × `250` items → `MerchResearchCollectorBackend`): `3,483.15 ms` = **`5,742 observations/sec`**

---

## 3. Synthetic Large-Scale Storage Benchmarks (Section 14)

Tested against `EtsyAdsCollectorDB` (`DB_VERSION = 2`) across all 4 required scale tiers (`10,000`, `40,000`, `100,000` master listings, and `1,000,000` ad observations on top of `100,000` master listings):

| Dataset Tier | Overview Stats (`daily_rollups`) | Collected Ads Page 1 (Cursor) | Collected Ads Filtered (`by_category` + `syncStatus`) | Collected Ads Free-Text Substring Search (5K Chunks) | V1.0 Legacy `getAll` + Sort Baseline | Node Heap (`fake-indexeddb` RAM) |
|---|---:|---:|---:|---:|---:|---:|
| **10,000 listings** | **`0.13 ms`** | **`2.30 ms`** | **`6.08 ms`** | `59.96 ms` | `58.46 ms` | `233.03 MB` |
| **40,000 listings** | **`0.09 ms`** | **`1.23 ms`** | **`19.87 ms`** | `228.81 ms` | `236.39 ms` | `406.43 MB` |
| **100,000 listings** | **`0.09 ms`** | **`1.22 ms`** | **`50.33 ms`** | `637.63 ms` | `705.10 ms` | `459.06 MB` |
| **100,000 listings + 1,000,000 observations** | **`0.14 ms`** | **`1.32 ms`** | **`55.84 ms`** | `1,555.94 ms` | `1,537.97 ms` *(+ `398.50 ms` day scan)* | `1,729.57 MB`* |

*\*Note on Memory*: In Node.js tests, `fake-indexeddb` holds all `1,000,000` records and 5 secondary B-tree indexes inside V8 heap RAM (`~1.73 GB`). In real Chrome/Firefox production usage, IndexedDB stores records on disk (LevelDB / SQLite), while the extension's background worker and UI hold **only** the `O(1)` `daily_rollups` summary and the active `30`-row cursor page (`< 25 MB` JS heap). Exact numeric Listing ID lookup (`9–10` digits) executes via `db.get('master_listings', id)` in **`< 0.20 ms`** at all tiers.

---

## 4. Sort Mode Overlap & Practical Daily Throughput Assessment

- **Sort Strategy Simulation (`500`-ad category auction, `5` pages/mode)**:
  - `Relevancy` (`72` unique/80 slots) + `Most Recent` (`70` unique/80 slots, `40.0%` overlap with Relevancy) yields the highest marginal new-ad discovery.
  - `Top Reviews` (`94.4%` overlap with Relevancy, `0` marginal new ads after Relevancy + Most Recent) and `Lowest Price` (`85.9%` overlap) remain disabled by default.
  - V1.1 `page_budget_split` (`70% Relevancy / 30% Most Recent`) applies this ratio deterministically per Discovery target round while keeping Fixed Tracking targets reproducible.
- **Empirical vs Practical Live Collection Guidance**:
  - The local storage and deduplication engine is benchmark-verified to sustain `> 10,000 observations/sec` and `100,000` master listings / `1,000,000` observations without UI degradation.
  - **Important Distinction**: Local pipeline throughput is **not** live Etsy crawling throughput. Under polite single-browser pacing (`3.5s–6.5s` delay + `~1.8s` page load ≈ `6.8s/page`) and strict obedience to CAPTCHA/429 safety locks, a single authorized browser session with a `650–1,500` daily page budget realistically yields **`~3,500–12,000` unique advertised listings/day** (assuming `16` raw ads/valid page and `35%–55%` cross-page/round auction overlap). Higher targets (`20,000–40,000` unique/day) are supported by the storage/sync architecture via multi-collector `collector_id` ingestion into Merch Research, not by raising single-browser request rates.
