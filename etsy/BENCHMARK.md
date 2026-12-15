# Benchmark Report — Etsy Ads Collector V1.2.0

Generated from reproducible empirical execution of `benchmarks/run-benchmark.ts` (`benchmarks/latest-results.json`) on `2026-12-15T05:48:25Z` (`Node.js v22.23.3`, `linux x64` WSL2).

> **Compliance Notice (Section 21)**: All benchmarks were executed offline using realistic Etsy `/search` and `/c/` HTML DOM fixtures and synthetic IndexedDB v3 datasets up to **100,000 Master Listings** and **1,000,000 Ad Observations**. No unauthorized live requests were sent to `etsy.com`, and `40,000 unique ads/day` is treated strictly as a local storage/UI architecture capacity target rather than a claimed live network scraping rate.

---

## 1. 250-Page Sequential Deep Scan Benchmark

Simulates a full 250-page Deep Scan (`clothing-tshirts`, 16 ads/page = 4,000 raw observations) while `adaptive_discovery_enabled = true` (`max_pages_cap = 25`) is active to verify immunity from adaptive truncation:

| Metric | Measured Result |
|---|---:|
| Target Configured Max Pages | `250` |
| Active Adaptive Cap (`Discovery` only) | `25` |
| **Pages Completed (`deep_scan`)** | **`250 / 250` (Zero truncation)** |
| **Raw Ad Observations Collected** | **`4,000`** |
| **Unique Advertised Listings** | **`1,759`** |
| Within-Target Duplicate Rate | `56.03%` |
| Verified Card Image Coverage | `100.0%` |
| Full 250-Page Engine + DB v3 Ingestion Time | `6,556 ms` (`26.23 ms/page`) |

---

## 2. Ads + Passive Image Extractor & Pagination Accuracy (12,800 Cards)

Evaluated across `200` full 64-card pages (`100` `/search` pages with `aria-hidden="true"` + `.wt-screen-reader-only` + top `.wt-action-group` filter bars, and `100` `/c/` category pages):

| Metric | V1.0 Baseline | V1.2.0 Measured |
|---|---:|---:|
| Search Page Ads Recall (`1,600` expected) | `0.0%` (`0`) | **`100.0%` (`1,600`)** |
| Category Page Ads Recall (`1,600` expected) | `100.0%` (`1,600`) | **`100.0%` (`1,600`)** |
| Organic False-Positive Rate (`9,600` organic cards) | `0.0%` | **`0.0%` (`0`)** |
| Pagination Identity & Next-Page Accuracy (`200` pages) | `0.0%` on `/search` | **`100.0%` (`200 / 200`)** |
| Image Capture Recall on Image-Bearing Ad Cards (`1,600` cards) | Basic `src` only | **`100.0%` (`1,600 / 1,600`)** |
| DOM Parse + Ad Classification + Image Extraction Latency (p50 / p95) | — | **`63.11 ms` / `73.79 ms`** |

*(Note: In the 4-variant synthetic fixture mix, 2 badge-only variants intentionally omit `<img>` tags to test missing-image resilience, yielding `1,600 / 3,200 = 50%` overall fixture image ratio and `100%` recall on cards containing image markup.)*

---

## 3. Sequential Queue Planning, Soak, Export v2 & Sync Throughput

### Queue Planning & Crash Recovery (`19` Curated POD Targets, `10` Enabled Leaf Targets)

| Metric | V1.0 Eager Queue | V1.2.0 Sequential Lazy Queue |
|---|---:|---:|
| Upfront Page Tasks Created at Session Start | `606` | **`1`** (Job 1 Page 1 only) |
| Sequential Parent `ScanJob`s Planned | `0` | **`10`** |
| Unexplained Generic `SKIPPED` Tasks | `586 / round` | **`0`** |
| Session Planning Latency | ~45 ms | **`0.48 ms`** |
| Crash Recovery Checkpoint Latency | — | **`2.77 ms`** |

### 20,000-Observation Pipeline Soak + 9-File Export v2 + Manual Sync

| Metric | Measured V1.2.0 Result |
|---|---:|
| Pages Ingested (`16` ads/page) | `1,250` pages (`20,000` raw observations) |
| Deduplicated Unique Listings (`image_coverage = 100%`) | `13,400` unique (`33.0%` duplicate rate) |
| Rollup vs IndexedDB `COUNT DISTINCT` Exact Match | **`true` (`100%` consistent)** |
| IndexedDB v3 Atomic Ingestion Throughput | **`5,627 observations/sec`** (`3,554 ms`) |
| 9-File Export v2 Bundle Build (`12.73 MB` w/ JSON `image_urls`) | **`582.22 ms`** |
| Backend Sync Upload (`80` batches x `250` obs) | **`4,599 observations/sec`** (`4,348.69 ms`) |
| Heap Stability (Start → Peak Mid-Soak → Post-GC) | **`144.17 MB` → `223.46 MB` → `153.02 MB`** |

---

## 4. IndexedDB v3 High-Scale Latency Tiers (10K → 100K Listings + 1,000,000 Observations)

| Scale Tier | Overview $O(1)$ Rollup (`V1.2`) | Legacy Day Scan (`V1.0`) | Collected Ads Page 1 (`V1.2` Cursor) | Legacy Full `getAll` + Sort (`V1.0`) | Category + Sync Filtered Page 1 (`V1.2`) |
|---|---:|---:|---:|---:|---:|
| **10,000 Listings** | `0.17 ms` | — | **`2.23 ms`** | `85.59 ms` | `10.95 ms` |
| **40,000 Listings** | `0.13 ms` | — | **`1.43 ms`** | `405.74 ms` | `26.00 ms` |
| **100,000 Listings** | `0.15 ms` | — | **`1.41 ms`** | `943.18 ms` | `69.01 ms` |
| **100,000 Listings + 1,000,000 Observations** | **`0.08 ms`** | `479.69 ms` | **`2.08 ms`** | `1,111.82 ms` | `89.01 ms` |

---

## 5. Sort Mode & Parent-Child POD Category Overlap Analysis

1. **Relevancy vs Most Recent (250-Page Auction Pool)**:
   - Simulated 250-page auction pools show **`84.1%` overlap** between `Relevancy` and `Most Recent` because active Etsy Ads campaigns remain pinned across both sort orders.
   - **Recommendation**: Keep **`Relevancy (100%)`** as the default sort for Deep Scan (`enable_most_recent_sort = false` by default) to maximize unique category coverage per daily page budget.
2. **Parent Umbrella vs Leaf POD Targets**:
   - Broad `/c/clothing` exhibits **`83.4%` ad overlap** with leaf targets (`T-shirts`, `Sweatshirts`, `Hoodies`) while introducing non-POD apparel noise; sibling `Sweatshirts` vs `Hoodies` overlap is modest (`19.3%`).
   - **Recommendation**: Keep umbrella parents (`Clothing`, `Drinkware`, `Wall Art`) disabled by default and scan the 10 curated leaf POD targets sequentially.
