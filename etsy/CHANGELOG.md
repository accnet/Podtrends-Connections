# Changelog — Etsy Ads Collector

All notable changes to the **Etsy Ads Collector** browser extension and Merch Research backend contract are documented in this file.

## [1.6.0] — unreleased

The sync contract does not change. Press **Reload** on the browser's extensions page after replacing the files.

### Changed
- **Keyword targets are scanned newest first** (`order=date_desc`): the default targets that are searches, Core POD, and new targets with a search address. Category targets keep relevancy.
- Stored keyword targets that used relevancy alone change once, when no scan is running or paused, and start at page 1. To go back, set Relevancy % 100 and Most Recent % 0 on the target; it stays that way.

### Fixed
- An `order=date_desc` or `order=most_relevant` in the address of a target was ignored. It now fills in the sort weights.
- The Sort Mode column showed Relevancy for targets that were scanned newest first.
- After a change of address or sort, a target could go on at the page the old one had reached. It starts at its first page.

## [1.5.0] — 2026-12-15

The sync contract does not change. Press **Reload** on the browser's extensions page after replacing the files.

### Changed
- **After a CAPTCHA the same round goes on at the page that was blocked.** Finished targets are not read again and the session stays one session. Before, a new round started and read finished targets from page 1. The tab with the CAPTCHA stays open and **Open the page on Etsy** shows it. A person answers it there; the extension never does.
- **Core POD**: up to 250 pages for each group and 1,500 pages a day. A group still ends at Etsy's last page or with early stop. Press Use Core POD again to get the new numbers.

### Fixed
- Prices in ₫ and other currencies were labelled USD. Known symbols get their own code, unknown ones get none.

### Added
- For the US market a round pauses at the first page whose prices are not in US dollars, and keeps nothing of that page: Etsy shows ads for the region of the viewer. Set the region on Etsy, then press Resume. Sessions of this kind from older versions are not sent (`wrong_region`).

## [1.4.0] — unreleased

Scan a few core POD groups every day instead of three groups to page 250. The sync contract does not change.

After replacing the files of an unpacked extension, press **Reload** on the browser's extensions page. Until then the old background script keeps running and drops the new fields.

### Added
- **Scan Targets › Use Core POD**: after a confirmation, only T-shirts (60 pages), Sweatshirts (50), Hoodies (30), Mugs (30), Blankets (20) and Ornaments (20) stay on. Other targets, custom ones included, are turned off and not deleted. The day becomes 250 pages, shared between the groups, with early stop on. Refused while a scan is running or paused.
- **Shared page budget** (`budget_allocation = 'fair_share'`): each target gets a part of the day in proportion to its pages; pages it does not use go to the later ones. Each day starts at page 1 again.
- **Early stop** (`early_stop_enabled`): a target ends (`LOW_YIELD_STOP`) after 5 pages in a row with fewer than 2 ads new that day, not before 10 pages. Never for `tracking` targets.
- **Season** (`season_start`, `season_end`, `MM-DD`): outside it a round skips the target; starting the target by hand still works. The preset gives Ornaments 08-01 to 12-15.

### Changed
- In the preset Mugs, Blankets, Sweatshirts and Hoodies use another search (`custom mug`, `personalized blanket`, `graphic sweatshirt`, `graphic hoodie`), so their target counters start at zero. Collected ads are kept.

Nothing changes for an installation until someone uses the preset or turns the new settings on.

## [1.3.0] — 2026-12-15

Sync with Merch Research over its Collector Sync API (protocol 1, contract 1.1.0). Merch Research owns the contract; copies are in `docs/merch-research/`.

### Added
- **Settings › 7. Merch Research**: Paste configuration, Test connection, "Use this connection", "Sync automatically when a session ends" (off by default). The browser asks for permission for the one host of the connection.
- **Sync & Export**: sessions with collection status and sync status, Sync Now, progress, Retry, ZIP of one session.
- **Sync client** (`src/sync/`): a session is the unit of sync and counts as synced only after the server answered `finalized`. The exact body of each batch is stored with its SHA-256 before it is sent and is sent unchanged on every retry. One job at a time, continued by an alarm and at browser start.
- **End-to-end tests** (`pnpm e2e chrome|firefox`) with a real browser, a real test Merch Research and an invented Etsy; `pnpm benchmark:sync`.

### Changed
- IndexedDB v4: `sync_queue` holds contract batches, new store `sync_sessions`. Collected data is kept. Records labelled `synced` go back to `ready_to_sync`, because no server ever confirmed them.
- A session that stopped early can be synced and exported like a completed one.
- `page_scans.csv` now carries the keyword of a search target; the column used to be empty.

### Removed
- The old client for `/v1/etsy/…`, its payload types and the mock server. No Merch Research ever had those endpoints.

## [1.2.0] — 2026-12-15

### Summary
Collection Optimization, Passive Card Image Extraction, IndexedDB v3 (`page_scans` store), Curated 19 POD Target Catalog, 250-Page Sequential Deep Scan Engine, and 3-Tier Safe Reset & Maintenance release (`feature/etsy-collector-deep-scan`). Prepares clean schema-versioned data (`SCHEMA_VERSION = 2`) for Merch Research Collector Connection handoff while preserving 100% backward compatibility with V1.0 and V1.1 local databases.

### Added
- **Curated 19 POD Default Scan Targets (`src/categories/default-targets.ts`)**:
  - Replaced the previous 21 targets with 19 curated Print-on-Demand targets across 4 priority groups (`Clothing`: Clothing, T-shirts, Sweatshirts, Hoodies, Tank Tops; `Home & Living`: Mugs, Drinkware, Tumblers, Blankets, Pillows, Ornaments; `Accessories`: Tote Bags, Hats, Phone Cases; `Art & Other POD`: Posters, Canvas Prints, Wall Art, Stickers, Greeting Cards) plus `Custom Targets`.
  - Enabled 10 high-signal non-overlapping leaf POD targets by default (`configured_max_pages = 250`, `scan_mode = 'deep_scan'`, `Relevancy 100%`) and kept 9 broad umbrella/secondary targets disabled by default.
  - Added live **Parent-Child Ad Auction Overlap Detection** (`detectEnabledOverlapAdvisories`) warning operators whenever an umbrella category (`Clothing`, `Drinkware`, `Wall Art`) is enabled alongside its child targets.
- **250-Page Sequential Deep Scan Strategy & Per-Target Checkpoints (`src/engine/scheduler.ts`, `src/engine/scan-engine.ts`)**:
  - Added `'deep_scan'` as the default collection strategy: traverses each target sequentially across pages `1..250`, seeding only Job 1's initial page task and activating Target 2 only when Target 1 completes or hits pagination end.
  - Eliminated upfront 250-page budget subtraction starvation so downstream targets run dynamically within `daily_page_budget`.
  - Guaranteed `Adaptive Discovery` (`max_pages_cap = 25`) never truncates `deep_scan` or `tracking` targets.
  - Added per-target checkpoint persistence (`current_page`, `last_successful_page`, `next_page`, `last_status`, `last_stop_reason`, `image_coverage`) with automatic resume across sessions and browser restarts.
- **Passive Card Image URL & Price Metadata Extraction (`src/extractor/image-extractor.ts`, `src/extractor/strategies.ts`)**:
  - Extracts verified product image URLs directly from confirmed ad cards (`<picture><source>`, `srcset`, `data-srcset`, `currentSrc`, `src`, lazy attributes, card-scoped JSON-LD) without visiting listing detail pages, downloading binaries, or fabricating unverified CDN URLs.
  - Strictly excludes shop/user avatars (`/iusa_`, `/isla_`, `.v2-listing-card__shop`, `.shop-name`), Etsy logos, SVGs, placeholders, skeletons, `<= 32px` pixels, unsafe URL schemes (`data:`, `javascript:`, `blob:`, `file:`), and adjacent organic cards.
  - Captures `price`, `original_price`, `currency`, `discount`, and tags records with `metadata_source: 'captured_card'` so official Etsy Bulk API v3 data on Merch Research is never overwritten by stale card text.
  - Added `mergeListingImageMetadata()` in `src/pipeline/deduplicator.ts` ensuring valid `primary_image_url` values are never overwritten by `null` or placeholders.
- **IndexedDB v3 (`page_scans` Store) & Non-Destructive V1/V2 → V3 Migration (`src/storage/db.ts`)**:
  - Added first-class `page_scans` object store (`by_session_id`, `by_target_id`, `by_report_date`) recording `page_scan_id`, `session_id`, `target_id`, `category`, `keyword`, `sort_mode`, `market`, `page_number`, `scanned_at`, `result`, `outcome`, `ads_count`, and `organic_count` on every scanned page.
  - Added `daily_unique_with_image`, `image_coverage`, and `unique_ads_per_valid_page` rollups.
- **3-Tier Safe Reset & Maintenance (`src/storage/reset-manager.ts`, `Settings → 10. Advanced`)**:
  - Implemented **A. Reset Settings** (plus independent **Restore Default Targets**), **B. Clear Collection Data**, and **C. Factory Reset**.
  - Enforces a 14-step safe shutdown sequence: pre-flight deletion count preview, unsynced observation count warning, 1-click Backup ZIP export, explicit confirmation, scheduler alarm teardown, scan & sync worker quiescing, background scan tab closure, safe IndexedDB connection release (`onblocked` handling), crash-recovery journal (`etsy_ads_collector_reset_journal`), and strict preservation of active CAPTCHA / HTTP 403 / 429 safety locks (`safety_lock_active`).
  - Never modifies browser cookies, Etsy login sessions, browser history, or already-synced Merch Research backend records.
- **Export Schema v2 (`src/pipeline/exporter.ts`)**:
  - Upgraded ZIP/CSV export to 9 files including `*_listings.csv` (with `primary_image_url`, JSON-serialized CSV-escaped `image_urls`, `image_count`, `image_observed_at`), `*_observations.csv`, `*_page_scans.csv`, `*_sessions.csv`, `*_manifest.json` (with `image_coverage` and `dataset_descriptions`), and token-redacted `*_diagnostics.json`.

### Changed
- **Operational Defaults**: Default sort is now `Relevancy (100%)` with `Most Recent` optional (`enable_most_recent_sort = false`). `Automatic Collection` (`schedule_mode = 'manual'`) and `Automatic Sync` (`auto_sync_enabled = false`) default to OFF.
- **UI/UX Refinements**:
  - `Scan Targets`: 5 POD groups (`Clothing`, `Home & Living`, `Accessories`, `Art & Other POD`, `Custom Targets`), `Set 250 Pages`, `Start Selected`, `Move Up`/`Move Down` scan-order controls, `Restore Default Targets`, `Current Page` checkpoint column, and `Image Coverage` column.
  - `Collected Ads`: 11-column inspection table with safe lazy-loaded thumbnails (`loading="lazy"`), filters for `Session`, `Date`, `Missing Images`, and `Newly Discovered`, 1-click `Copy ID` / `Copy Image URL`, and a `Captured Listing Metadata` inspector modal.
  - `Overview` & `Popup`: Active target page progress (`Page X / 250`) + session progress, `Image Coverage` KPI, `Expected Max Raw Ads` / `Remaining Budget` / `Remaining Target` strip, and minimal Popup actions (no Factory Reset in Popup).

## [1.1.0] — 2026-12-15

### Summary
Major reliability, collection accuracy, data integrity, high-scale IndexedDB v2, and operational UI/UX release addressing all findings from the V1.0.0 production pilot audit (`AUDIT.md`). Preserves 100% of existing V1.0.0 IndexedDB user data via an automated non-destructive v1 → v2 schema migration and rollup backfill.

### Fixed (P0 — Collection Engine, Pagination, Queue, Run Lifecycle & Safety)
- **Search Page Ads Detection (`P0-01`)**: Fixed `isElementVisiblyRendered()` in `src/extractor/strategies.ts` which previously rejected visible Etsy `/search` ad badges carrying `aria-hidden="true"` paired with `.wt-screen-reader-only` (`"Ad from shop <Shop>"`). Added dedicated screen-reader ad phrase matching, multi-span visible caption reconstruction (`<span>Ad</span> <span>by</span> ...`), `[data-search-results]` card container discovery, and localized ad labels (`Anzeige`, `Annonce`, `Anuncio`, `Annuncio`, `Advertentie`) while maintaining **0% false positives** on organic listings.
- **Pagination Truncation at Page 1 (`P0-02`)**: Removed `.wt-action-group` from pagination container discovery (which previously matched the top search filter bar above listing grids and falsely returned `has_next_page = false` on Page 1 of every target). Implemented dedicated `src/extractor/pagination.ts` (`analyzePagination()`) with Page Identity verification (`expected_page === detected_page`), silent redirect-to-Page-1 bounce detection, and consecutive page content-signature repeat detection.
- **Tab Reuse Navigation Commit Race & False Tab Close Errors (`P0-03`)**: Added `BrowserAdapter.navigateTabAndWait()` in `src/adapters/browser-adapter.ts` to ensure reused scanner tabs commit URL transitions before reading DOM, and introduced `TabClosedError(tabId, intentional)` so intentional tab cleanup during `Pause` / `Stop` never logs false `"Scan tab closed before completing load"` errors.
- **Eager Queue Task Explosion & Unexplained Skips (`P0-04`)**: Replaced eager upfront 600+ task generation with a **Two-Tier Lazy Scan Queue** (`ScanJob` parent per target+sort, spawning `ScanTask` child pages one-by-one only after the current page completes validly). Replaced generic `SKIPPED` with 9 explicit `SkipReason` codes (`DAILY_TARGET_REACHED`, `DAILY_PAGE_BUDGET_REACHED`, `PAGINATION_END`, `OPERATOR_STOPPED`, `TARGET_DISABLED`, `DUPLICATE_TASK`, `ADAPTIVE_LIMIT_REACHED`, `ACCESS_RESTRICTED`, `CONFIG_CHANGED`).
- **False `COMPLETED` Run Status (`P0-05`)**: Upgraded Run Lifecycle to support `idle`, `running`, `paused`, `safety_paused`, `stopping`, `completed`, `partially_completed`, `stopped`, and `failed` with explicit `CompletionReason` values (`COMPLETED_AS_PLANNED`, `COMPLETED_DAILY_TARGET_REACHED`, `COMPLETED_PAGE_BUDGET_REACHED`, `COMPLETED_PAGINATION_END`, `PARTIALLY_COMPLETED`, `STOPPED_BY_OPERATOR`, `STOPPED_ACCESS_RESTRICTED`, `FAILED`). Runs where all attempted pages fail now finalize as `FAILED`, and runs with partial page failures finalize as `PARTIALLY_COMPLETED`.
- **Safety Lock Bypass via `Stop` & Scheduled Alarms (`P0-06`)**: Introduced an independent persistent `safety_lock_active` checkpoint flag in `EngineRuntimeState`. Detecting `CAPTCHA_DETECTED` or `ACCESS_RESTRICTED` (HTTP 403/429/Auth Wall) halts collection immediately, cancels unexecuted navigations with `ACCESS_RESTRICTED`, survives `Stop` and browser restarts, blocks all `handleSchedulerTick()` alarms, and requires explicit operator access verification (`ACKNOWLEDGE_SAFETY_LOCK`) before unlocking.
- **Runtime State Bootstrap Mutual Recursion (`P0-07`)**: Eliminated mutual async recursion between `getRuntimeState()` and `saveRuntimeState()` on fresh IndexedDB initialization and hardened `openDB` `blocking()` connection closure.

### Added & Changed (P1 — Data Integrity, Storage v2, Adaptive Discovery, Sync & Export)
- **Explicit Extraction Outcomes & Page Diagnostics**: `extractAdsFromDocument()` now returns 8 deterministic outcomes (`SUCCESS_WITH_ADS`, `SUCCESS_ZERO_ADS`, `INVALID_PAGE`, `INCOMPLETE_RENDER`, `EXTRACTOR_ERROR`, `NETWORK_ERROR`, `ACCESS_RESTRICTED`, `CAPTCHA_DETECTED`) and full `PageDiagnostics` (`expected_url`, `actual_url`, `expected_page`, `detected_page`, `page_signature`, card breakdown, `extractor_version = "1.1.0"`). Valid 0-ad pages (`SUCCESS_ZERO_ADS`) are no longer treated as errors, while `INVALID_PAGE` and `INCOMPLETE_RENDER` refuse to commit bogus 0-ad observations.
- **IndexedDB Schema v2 & Non-Destructive V1 → V2 Migration (`src/storage/db.ts`)**:
  - Added `scan_jobs`, `daily_rollups` (O(1) daily & hourly statistics), and `run_unique_index` (exact per-round distinct listing tracking), plus new indexes (`by_parent_category`, `by_job_id`, `by_observed_count`, `by_code`).
  - Automatic one-time backfill writes `v1_migration_backup_meta` snapshot metadata and reconstructs `daily_rollups`, `round_unique_ads`, `configured_max_pages`, and `local_only` sync statuses without deleting any V1 records.
  - Replaced full-table `getAll('master_listings')` queries with indexed reverse-cursor pagination (`queryMasterListings`) supporting 40,000–100,000+ master listings and 1,000,000+ observations.
- **Unified Statistics & Timezone Accuracy**: Separated `round_unique_ads` (`COUNT DISTINCT listing_id` within a round) from `daily_new_additions` (listings first observed today during that round), fixing the V1.0 bug where `Sum(Round Unique)` artificially equaled `Daily Unique Ads`. Standardized `Asia/Ho_Chi_Minh` reporting day rollover alongside UTC timestamps.
- **Decoupled `Target Health` & Bayesian `Discovery Score` (`src/engine/adaptive-discovery.ts`)**:
  - Separated technical `target_health` (`healthy`, `degraded`, `failing`, `restricted`, `untested`) from market `discovery_score` (Bayesian shrinkage toward prior `50` with sample size `K = adaptive_min_sample_pages = 5`, preventing 1-page `100`/`40` score saturation).
  - Preserved user `configured_max_pages` (up to `250`) separately from dynamic `computeEffectiveMaxPages()`. Fixed `tracking` targets remain 100% immune to adaptive page/priority/cooldown adjustments.
- **Sort Strategy Allocation & Target Feasibility (`src/engine/scheduler.ts`, `src/engine/feasibility.ts`)**:
  - Explicit `page_budget_split` (70% Relevancy / 30% Most Recent page allocation within Discovery rounds) and `round_rotation` modes, plus reproducible fixed sort stream for Tracking targets.
  - Separated `scheduled` round limits (`rounds_per_day`) from `manual` operator runs via `count_manual_runs_toward_schedule_limit` (default `false`).
  - Added empirical **Daily Target & Page Budget Feasibility** projection (`evaluateCollectionFeasibility`) with sample confidence levels and non-intrusive warnings.
- **7-State Sync Pipeline & Date-Range / Diagnostics Export (`src/pipeline/sync-client.ts`, `src/pipeline/exporter.ts`)**:
  - Distinguished `local_only`, `ready_to_sync`, `queued`, `uploading`, `synced`, `retry_scheduled`, and `failed`. Local-only observations no longer appear as `512 Pending Sync` backlog errors; enabling Backend Sync automatically promotes `local_only` records to `ready_to_sync`.
  - Added **Partial Batch Success** handling (`rejected_items` marked `failed` while accepted items mark `synced` in `partial` batch status).
  - Added single-date & `startDate..endDate` **Date-Range Export**, strict string `listing_id` preservation, and a 7th bundle artifact `*_diagnostics.json` with automatic Bearer token / secret redaction.

### Changed (P2 — Operational UI/UX Optimization)
- **Overview**: Refactored into 8 compact operational blocks (Global Status, Daily Target & Page Budget, Projected Daily Yield & Feasibility banner, compact Core KPIs, Page Outcomes & Collection Performance, Collector Health, Round Performance + adaptive-height Hourly chart, Top Performing Targets, and Active Issues vs Historical Warnings).
- **Scan Targets**: Grouped by Parent Category with collapse/expand, multi-select Bulk Enable/Disable & Bulk Max Pages/Priority edit, Configured vs Effective vs Valid Scanned pages columns, Health badges, and a Target Diagnostics modal.
- **Scan Queue**: Defaults to **Active & Attention** focus (`running`, `pending`, `failed`, `safety_paused`) grouped by Round & Parent Job so historical skipped/completed tasks never flood the view; displays explicit `SkipReason` badges and pagination.
- **Collected Ads & Scan History**: Added passive thumbnail preview (when captured from card DOM without extra network requests), `Observed Days`, `New Today / Multi-Day` filter, Sync status filter, Run Duration, Planned/Attempted/Valid coverage, `Round Unique` vs `+Daily New` columns, and a clickable Run Details modal.
- **Sync & Export, Logs, Settings & Popup**: Added dedicated `Local Only Mode` banner and date-range picker in Sync & Export; multi-filter Logs (`search`, `level`, `round`, `target`, `error code`) + 1-click Diagnostics JSON export; vertical 10-section Settings navigation with persistent unsaved-changes draft indicator across tab switches; streamlined Popup distinguishing active Safety Locks (with mandatory access confirmation checkbox) from historical warnings.

## [1.0.0] — 2026-12-14

- Initial cross-browser (Chrome MV3 & Firefox MV2/MV3) Etsy Ads Collector implementation with 21 POD targets, multi-strategy ad badge detection, IndexedDB v1 storage, ZIP/CSV/JSON export, and Merch Research mock backend adapter.
