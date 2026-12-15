# Etsy Ads Collector V1.2.0 — Technical Handoff Report for Merch Research Architect

- **Extension Version**: `1.2.0` (`SCHEMA_VERSION = 2`, `DB_VERSION = 3`, `EXTRACTOR_VERSION = "1.2.0"`)
- **Git Branch**: `feature/etsy-collector-deep-scan`
- **Machine-Readable Companion**: `EXTENSION-CONTEXT.json`
- **Primary Role**: Browser-based Etsy Advertised Listing Discovery, 250-Page Sequential Deep Scan & Passive Card Image/Metadata Collector feeding the **Merch Research** enrichment pipeline (`Etsy Bulk API v3`).

---

## 1. Current Architecture After V1.2 Refactor

The extension uses a single TypeScript + WXT + React 18 + Tailwind + `idb` + `zod` codebase targeting **Chrome/Chromium (MV3 Service Worker)** and **Firefox (MV2 Background Script)** via a unified `BrowserAdapter` (`src/adapters/browser-adapter.ts`).

```
┌────────────────────────────────────────────────────────────────────────────┐
│                        Extension UI (Popup & 8-Tab Dashboard)              │
│   src/entrypoints/popup/PopupApp.tsx · src/entrypoints/dashboard/*.tsx     │
└───────────────────────────────────┬────────────────────────────────────────┘
                                    │ Typed RPC (`RuntimeCommand` / `RuntimeResponse`)
                                    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                   Background Coordinator (`src/entrypoints/background.ts`) │
│  ┌──────────────────────────┐  ┌───────────────────┐  ┌─────────────────┐  │
│  │ ScanEngine & Scheduler   │  │ ResetManager      │  │ Sync & Exporter │  │
│  │ • 250p Sequential Jobs   │  │ • 3 Reset Tiers   │  │ • Manual Sync   │  │
│  │ • Checkpoints & Recovery │  │ • 14-Step Quiesce │  │ • 9-File ZIP v2 │  │
│  │ • Persistent Safety Lock │  │ • Crash Journal   │  │ • Zero Secrets  │  │
│  └────────────┬─────────────┘  └─────────┬─────────┘  └────────┬────────┘  │
│               └──────────────────────────┼─────────────────────┘           │
│                                          ▼                                 │
│               IndexedDB v3 (`etsy_ads_collector_db` — 13 Stores)           │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │ Dedicated Scanner Tab (`navigateTabAndWait`)
                                ▼
┌────────────────────────────────────────────────────────────────────────────┐
│            Content Script (`src/entrypoints/etsy.content.ts`)              │
│  • `page-extractor.ts`: Page Identity, Safety Signals & `PageScanRecord`   │
│  • `strategies.ts`: 5-Strategy Positive Ad Evidence (0% Organic FP)        │
│  • `image-extractor.ts`: Passive Card Image URLs & Sale Price Metadata     │
└────────────────────────────────────────────────────────────────────────────┘
```

**Separation of Responsibilities (Extension vs Merch Research Backend)**:
- **Extension**: Passively detects confirmed advertised cards across `/search`, `/c/`, and `/market/` pages (`1..250`), captures `listing_id` (string), verified card product `primary_image_url` / `image_urls`, passive card title/shop/price, `page_scans`, and `ad_observations`. Never visits listing detail pages, never downloads image binaries, and never holds Etsy API keys.
- **Merch Research Backend**: Ingests deduplicated listing IDs + observation history + passive card previews, schedules fresh snapshots through the **Etsy Bulk API v3 Worker** (`<= 100` IDs/call, `includes=Images`), and records authoritative `views`, `num_favorers`, taxonomy, and official images.

---

## 2. Sequential Deep Scan Engine (`src/engine/scan-engine.ts`, `src/engine/scheduler.ts`)

1. **Sequential Target Execution (`deep_scan` Default)**:
   - `buildRoundRunAndTasks()` sorts enabled targets by `sort_order ASC, priority DESC`, creates sequential parent `ScanJob` records **without upfront 250-page budget subtraction** (preventing downstream target starvation), and seeds **only Job 1's initial `ScanTask`**.
   - As each page finishes validly (`SUCCESS_WITH_ADS` or `SUCCESS_ZERO_ADS`) and `has_next_page === true`, `ScanEngine` lazily enqueues `page + 1` up to `configured_max_pages` (`250`).
   - Only when the active `ScanJob` terminates (`completed` at page 250 or `pagination_ended` early) does `ScanEngine` activate the next pending `ScanJob`.
2. **Immunity from Adaptive Truncation (`src/engine/adaptive-discovery.ts`)**:
   - `computeEffectiveMaxPages()` returns `target.configured_max_pages` (`250`) untouched whenever `target.scan_mode === 'deep_scan'` or `'tracking'`, even if `adaptive_discovery_enabled` (`max_pages_cap = 25`) is toggled on.
3. **Pagination Identity & Anti-Loop Verification (`src/extractor/pagination.ts`)**:
   - Excludes top `.wt-action-group` search filter bars above the listing grid.
   - Verifies committed tab URL, `<link rel="canonical">`, and active `[data-clg-id="WtPagination"] [aria-current="page"]` against `expected_page`. Silent redirects to Page 1 or consecutive repeated `page_signature` hashes return `INVALID_PAGE`, commit **zero** observations, and close pagination cleanly.
4. **Operational Defaults**:
   - Primary sort: `relevancy` (`100%`). `most_recent` is optional (`enable_most_recent_sort = false`).
   - Automatic Collection: **OFF** (`schedule_mode = 'manual'`).
   - Automatic Sync: **OFF** (`auto_sync_enabled = false`, `backend_enabled = false` `Local Only`).

---

## 3. Curated 19 POD Category & Search Targets (`src/categories/default-targets.ts`)

19 curated POD targets grouped into `Clothing` (5), `Home & Living` (6), `Accessories` (3), and `Art & Other POD` (5), plus user-defined `Custom Targets`:

- **10 Enabled by Default (`250` pages, `deep_scan`, `relevancy`)**: `T-shirts`, `Sweatshirts`, `Hoodies`, `Mugs`, `Tumblers`, `Blankets`, `Tote Bags`, `Phone Cases`, `Posters`, `Stickers`.
- **9 Disabled by Default (Umbrella Parents & Secondary/Seasonal)**: `Clothing` (`/c/clothing`), `Tank Tops`, `Drinkware`, `Pillows`, `Ornaments`, `Hats`, `Canvas Prints`, `Wall Art`, `Greeting Cards`.
- **Parent-Child Overlap Advisories**: `detectEnabledOverlapAdvisories()` warns operators when an umbrella parent (e.g., `Clothing`, ~83.4% ad overlap with leaf apparel targets) is enabled alongside its children.

---

## 4. Session & Safety Lifecycle (`src/types/schemas.ts`, `src/engine/scan-engine.ts`)

- **Runtime States**: `idle`, `running`, `paused`, `safety_paused`, `stopping`, `stopped`.
- **Session (`ScanRun`) Completion Reasons**: `COMPLETED_AS_PLANNED`, `COMPLETED_DAILY_TARGET_REACHED`, `COMPLETED_PAGE_BUDGET_REACHED`, `COMPLETED_PAGINATION_END`, `PARTIALLY_COMPLETED`, `STOPPED_BY_OPERATOR`, `STOPPED_ACCESS_RESTRICTED`, `FAILED`.
- **Target Checkpoint States (`TargetRunStatus`)**: `idle`, `running`, `completed`, `pagination_ended`, `budget_reached`, `operator_stopped`, `failed`, `safety_paused`. Unfinished targets (`next_page > 1`) automatically resume from `next_page` in the next session when `resume_unfinished_targets = true`.
- **Independent Persistent Safety Lock**: Any `CAPTCHA_DETECTED` or `ACCESS_RESTRICTED` (`HTTP 403`, `HTTP 429`, Sign-In Wall) engages `safety_lock_active = true`, halts collection immediately, cancels pending tasks with `ACCESS_RESTRICTED`, blocks scheduled alarms, and survives `Stop`, browser restarts, **and Factory Reset** until explicit operator access confirmation (`ACKNOWLEDGE_SAFETY_LOCK`).

---

## 5. IndexedDB v3 & Core Record Schemas (`src/storage/db.ts`, `src/types/schemas.ts`)

Database `etsy_ads_collector_db` (`DB_VERSION = 3`) maintains 13 object stores with non-destructive `V1 → V2 → V3` migration:

1. **Listing Record (`master_listings`, PK `listing_id`)**:
   - `listing_id` (numeric string), `listing_url`, `title`, `shop_id`, `shop_name`
   - `price`, `original_price`, `currency`, `discount`, `price_text`
   - `primary_image_url`, `image_urls` (string[], max 12), `image_width`, `image_height`, `image_source`, `image_observed_at`
   - `last_evidence`, `metadata_source` (`'captured_card' | 'official_api'`)
   - `first_seen_at`, `last_seen_at`, `first_report_date`, `last_report_date`, `first_session_id`, `last_session_id`, `observed_count`, `observed_days_count`, `categories`, `category_names`, `sort_modes`, `sync_status`
2. **Page Scan Record (`page_scans`, PK `page_scan_id = "${session_id}:${task_id}"`)**:
   - `page_scan_id`, `session_id`, `task_id`, `target_id`, `category`, `source_type`, `keyword`, `sort_mode`, `market`, `page_number`, `detected_page`, `expected_url`, `actual_url`, `scanned_at`, `report_date`, `result` (`ok` | `zero_ads` | `incomplete` | `error` | `invalid_page` | `network_error` | `restricted` | `captcha`), `outcome`, `ads_count`, `organic_count`, `unknown_count`, `has_next_page`, `duration_ms`, `extractor_version`, `error_reason`
3. **Ad Observation Record (`ad_observations`, PK `idempotency_key = "${run_id}:${task_id}:${listing_id}:${position}"`)**:
   - `schema_version: 2`, `idempotency_key`, `observation_id`, `page_scan_id`, `session_id`, `listing_id` (numeric string), `listing_url`, `source_type`, `category_id`, `category_name`, `source_url`, `sort_mode`, `page_number`, `position`, `ad_position`, `is_ad: true`, `ad_detection_evidence`, `evidence`, `observed_at`, `report_date`, `report_hour`, `market`, `run_id`, `task_id`, `collector_id`, `extractor_version`, lightweight `title`/`shop_id`/`shop_name`/`price_text`/`image_url`, `sync_status`. *(Multi-image arrays live strictly on `master_listings` to prevent observation bloat.)*

---

## 6. Passive Card Image Extraction (`src/extractor/image-extractor.ts`, `src/pipeline/deduplicator.ts`)

- **Sources**: `<picture><source srcset>`, `<img srcset>` / `data-srcset`, `img.currentSrc`, `<img src>`, lazy attributes (`data-src`, `data-lazy-src`, `data-original`, `data-image-url`), and card-scoped JSON-LD.
- **Resolution Ranking**: Parses width/density descriptors (`794w`, `2x`) and Etsy `/il_<W>x<H|N>.` dimensions without ever modifying or guessing unverified CDN URLs.
- **Exclusions**: Rejects `.v2-listing-card__shop`, `.shop-name`, `/iusa_`, `/isla_` shop avatars, Etsy logos, `.svg`, skeletons/placeholders, `<= 32px` tracking pixels, `data:`/`javascript:`/`blob:`/`file:` URLs, and neighbor organic cards.
- **Merge Guarantees**: `mergeListingImageMetadata()` deduplicates `image_urls`, never overwrites a valid `primary_image_url` with `null`/placeholder, and never overwrites `metadata_source === 'official_api'` fields with captured card strings.

---

## 7. Sync & Export Architecture (`src/pipeline/sync-client.ts`, `src/pipeline/exporter.ts`)

- **7-State Sync Machine**: `local_only` (default when `backend_enabled = false`), `ready_to_sync`, `queued`, `uploading`, `synced`, `retry_scheduled`, `failed`.
- **Manual Sync Default**: Even when `backend_enabled = true`, background alarm uploads only run if the operator explicitly checks `auto_sync_enabled`; otherwise uploads occur via Manual `Sync Now` (`TRIGGER_SYNC_NOW`).
- **Draft Collector Connection Endpoints** (`server/merch-research-adapter/mock-server.ts`):
  - `POST /api/collectors/etsy/ads/observations/batch` (idempotent batch ingest with `accepted_keys` / `rejected_items` partial-batch acknowledgement)
  - `POST /api/collectors/etsy/ads/runs/report`
  - `POST /api/collectors/etsy/ads/heartbeat`
- **9-File Export v2 Bundle (`SCHEMA_VERSION = 2`)**:
  - `*_listings.csv` (includes `primary_image_url`, RFC-4180 escaped JSON array `image_urls`, `image_count`, `image_observed_at`, `metadata_source`)
  - `*_observations.csv`
  - `*_page_scans.csv`
  - `*_sessions.csv` (plus backward-compatible `*_runs.csv`)
  - `*_categories.csv`
  - `*_errors.csv`
  - `*_manifest.json` (`schema_version: 2`, `extension_version: "1.2.0"`, `collector_type`, `session_ids`, `image_coverage`, `file_counts`, `dataset_descriptions`)
  - `*_diagnostics.json` (all bearer tokens/secrets redacted)

---

## 8. Safe 3-Tier Reset Architecture (`src/storage/reset-manager.ts`)

`Settings → 10. Advanced → Reset & Maintenance` implements:
- **A. Reset Settings** (+ independent **Restore Default Targets**): Restores default strategy/budget/schedule while keeping collected data, custom targets, `collector_id`, and backend credentials.
- **B. Clear Collection Data**: Wipes local collection stores & target checkpoints while preserving user settings, custom targets, and backend credentials.
- **C. Factory Reset**: Quiesces alarms, scan runner, sync runner, and scanner tab; closes open IndexedDB handles (`onblocked` safe); drops & recreates `DB_VERSION = 3`; clears extension local/session storage; reseeds 19 POD targets; generates a new `collector_id`; sets `Idle` + `Local Only` + `Auto Collection OFF` + `Auto Sync OFF`; recovers cleanly via `etsy_ads_collector_reset_journal` if interrupted by browser close; **never touches browser cookies, Etsy sessions, or already-synced Merch Research backend data**; and **preserves active CAPTCHA / access restriction safety locks**.

---

## 9. Empirical Benchmark Results (`benchmarks/latest-results.json`)

- **250-Page Sequential Deep Scan**: `250 / 250` pages completed (`4,000` raw ads, `1,759` unique listings, `100%` image coverage) in `6,556 ms` (`26.23 ms/page`), completely unaffected by active `25`-page Discovery cap.
- **Ads + Image Extractor (200 x 64-card pages = 12,800 cards)**: `100%` search & category ad recall (`3,200 / 3,200`), `0%` false positives (`0 / 9,600` organic), `100%` pagination verification, `63.11 ms` p50 / `73.79 ms` p95.
- **20,000-Observation Soak + Export v2 + Sync**: `5,627 obs/sec` ingestion, `582.22 ms` 9-file Export v2 build (`12.73 MB`), `4,599 obs/sec` sync upload, stable heap (`144 MB → 223 MB → 153 MB`).
- **1,000,000 Observations + 100,000 Listings Scale Tier**: Overview $O(1)$ rollup read = **`0.08 ms`** (vs `479.69 ms` V1.0 day scan); Collected Ads Page 1 cursor read = **`2.08 ms`** (vs `1,111.82 ms` V1.0 `getAll` sort).

---

## 10. Known Limitations & Pending Architect Decisions

1. **Final Collector Connection Pairing Protocol**: The extension currently supports Bearer-token authenticated JSON batch sync (`src/pipeline/sync-client.ts`) and full offline 9-file ZIP/CSV v2 export. Before enabling live automatic backend sync in production, confirm with Merch Research Architect:
   - Whether `POST /api/collectors/etsy/ads/observations/batch` should accept `primary_image_url` + `image_urls[]` inline per unique listing summary inside the batch envelope (recommended to avoid repeating `image_urls[]` on every observation row).
   - Whether collector onboarding uses one-time pairing codes or pre-issued `collector_token` credentials.
2. **Passive Card Image Ceiling**: Etsy search/category cards typically expose 1 primary image (occasionally 2–4 responsive `srcset` widths). Authoritative multi-angle gallery images (`includes=Images`) remain the responsibility of Merch Research's Etsy Bulk API v3 worker.
3. **Browser Runtime Verification Scope**: Automated Vitest (`38/38`), 1M-observation scale benchmarks, Chrome MV3 & Firefox MV2 builds, and Windows Headless Chrome CDP UI flows are verified; native GUI Firefox (`geckodriver`) and live production `etsy.com` scraping were intentionally not executed in automated tests per compliance policy.

---

## 11. Key Source File Reference

| Module | Path |
|---|---|
| Zod Schemas (`SCHEMA_VERSION = 2`) | `src/types/schemas.ts` |
| Curated 19 POD Targets & Overlap Detector | `src/categories/default-targets.ts` |
| Etsy URL Builder & Parser | `src/categories/url-builder.ts` |
| Passive Card Image URL Extractor | `src/extractor/image-extractor.ts` |
| Multi-Strategy Ad Card Classifier | `src/extractor/strategies.ts` |
| Pagination Identity & Anti-Loop Analyzer | `src/extractor/pagination.ts` |
| Document Extractor & `PageScanRecord` Builder | `src/extractor/page-extractor.ts` |
| Sequential Deep Scan Engine & Safety Lock | `src/engine/scan-engine.ts` |
| Sequential Job Planner & Checkpoint Resume | `src/engine/scheduler.ts` |
| Adaptive Discovery (Isolated to `discovery`) | `src/engine/adaptive-discovery.ts` |
| Daily Budget & Yield Feasibility | `src/engine/feasibility.ts` |
| IndexedDB v3 & V1→V2→V3 Migration | `src/storage/db.ts` |
| Deduplicator & Non-Destructive Image Merge | `src/pipeline/deduplicator.ts` |
| Indexed Cursor Repositories | `src/storage/repositories.ts` |
| 3-Tier Safe Reset & Crash Journal Manager | `src/storage/reset-manager.ts` |
| 9-File CSV/JSON/ZIP Exporter v2 | `src/pipeline/exporter.ts` |
| Backend Sync Outbox Client | `src/pipeline/sync-client.ts` |
| Scan Targets UI (5 POD Groups) | `src/entrypoints/dashboard/TargetsPanel.tsx` |
| Dashboard UI (Overview, Collected Ads, Export) | `src/entrypoints/dashboard/DashboardApp.tsx` |
| Settings & Reset Maintenance UI | `src/entrypoints/dashboard/SettingsPanel.tsx` |
| Minimal Operational Popup UI | `src/entrypoints/popup/PopupApp.tsx` |
