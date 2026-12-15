# Engineering Plan — Etsy Ads Collector V1.2 (Deep Scan, Image Extraction & Factory Reset)

- **Branch**: `feature/etsy-collector-deep-scan` (branched from verified V1.1.0, never auto-merged to `main` prior to verification)
- **Target Version**: `1.2.0` (`SCHEMA_VERSION = 2`, `DB_VERSION = 3`, `EXTRACTOR_VERSION = "1.2.0"`)
- **Primary Environment**: Linux (Chrome, Chromium, Firefox), with Windows Chrome/Firefox compatibility.

---

## 1. Codebase Audit Summary (Baseline V1.1.0 → V1.2.0)

### 1.1 Confirmed Working Foundations from V1.1.0 (Retained)
- **Ads-Only Detection (`src/extractor/strategies.ts`)**: Multi-strategy explicit badge verification (`aria-hidden="true"` visible badges, `.wt-screen-reader-only` `"Ad from shop ..."`, multi-span captions, ARIA labels, `data-is-ad`, `/aclick` logging URLs) with **0% false positives** on organic cards.
- **Pagination Identity Verifier (`src/extractor/pagination.ts`)**: Excludes top `.wt-action-group` filter toolbars, verifies `expected_page === detected_page`, detects silent redirects to Page 1 and repeated content signatures.
- **Tab Reuse Commit & Safety Lock (`src/adapters/browser-adapter.ts`, `src/engine/scan-engine.ts`)**: `navigateTabAndWait()` waits for URL commit, `TabClosedError(tabId, intentional)` prevents false stop errors, and `safety_lock_active` blocks alarms/starts when CAPTCHA or HTTP 403/429 occurs.

### 1.2 Identified Gaps Addressed in V1.2.0
1. **Default POD Target Selection & Overlap**: V1.1 enabled all 21 targets at `max_pages = 4..8` including non-core apparel (`Men's/Women's/Kids' Clothing`, `Home Decor`) and lacked `Clothing` (umbrella) and `Tumblers`. Parent categories (`Clothing`, `Drinkware`, `Wall Art`) heavily overlap child search targets if enabled simultaneously.
2. **Sequential Deep Scan (250 Pages) vs Upfront Round Budget Reservation**: V1.1 reserved `jobEffectivePages` upfront across `ScanJob`s (`budgetLeft -= jobEffectivePages`) and defaulted to `70/30` Relevancy/Most Recent splits. In 250-page Deep Scan mode, upfront reservation starves later targets if an earlier target ends pagination at page 35, and 70/30 splitting increases cross-sort duplication unless explicitly requested.
3. **Card Image URLs & Sale Price Metadata**: V1.1 only checked the first `img[src], img[data-src]`, missing responsive `srcset`, `<picture><source>`, `currentSrc`, image dimensions, multi-image carousels, `original_price`, `currency`, `discount`, and strict exclusion of shop avatars / placeholders / tracking pixels.
4. **First-Class `page_scans` Store & Image Coverage Metric**: V1.1 stored page diagnostics inside `scan_tasks` (which get pruned), lacking a dedicated `page_scans` history table (`page_scan_id`, `session_id`, `ads_count`, `organic_count`) and lacking O(1) `image_coverage` tracking across daily rollups and targets.
5. **3-Tier Reset & Maintenance**: V1.1 had retention pruning and log clearing, but lacked structured **Reset Settings**, **Clear Collection Data**, and **Factory Reset** with unsynced-data backup prompts, crash-recoverable reset journal, open-DB connection release, and strict preservation of active safety restrictions across resets.

---

## 2. Implementation Architecture

### Phase 1 — Curated POD Targets & Sequential 250-Page Deep Scan
- Replace default seeds in `src/categories/default-targets.ts` with **19 curated POD targets** across 4 priority groups (`Clothing`, `Home & Living`, `Accessories`, `Art & Other POD`) plus `Custom Targets`:
  - **10 core leaf POD targets enabled by default** (`T-shirts`, `Sweatshirts`, `Hoodies`, `Mugs`, `Tumblers`, `Blankets`, `Tote Bags`, `Phone Cases`, `Posters`, `Stickers`) at `configured_max_pages = 250`, `scan_mode = 'deep_scan'`, primary sort `relevancy`.
  - **9 umbrella/secondary targets disabled by default** (`Clothing`, `Tank Tops`, `Drinkware`, `Pillows`, `Ornaments`, `Hats`, `Canvas Prints`, `Wall Art`, `Greeting Cards`) with parent-child overlap metadata so operators choose deliberately.
- Simplify collection strategies to `deep_scan` (default, 250 pages sequential, immune to adaptive cap), `discovery` (optional adaptive), and `tracking` (optional fixed panel).
- Default Automatic Collection (`schedule_mode = 'manual'`) and Automatic Sync (`auto_sync_enabled = false`) to **OFF**, and `Most Recent` sort to **optional (OFF by default)**.
- Upgrade `ScanEngine` to activate jobs sequentially (`Target 1 pages 1..250` → `Target 2 pages 1..250`) without upfront budget starvation, persisting per-page target checkpoints (`current_page`, `last_successful_page`, `next_page`, `last_status`, `last_stop_reason`).

### Phase 2 — Passive Card Image URL & Metadata Extraction (`src/extractor/image-extractor.ts`)
- Extract verified product images strictly from confirmed ad card DOM (`img.currentSrc`, `img[src]`, `srcset`, `<picture><source>`, lazy attributes, card-scoped JSON-LD).
- Rank candidates by verified resolution without mutating/guessing CDN URLs; reject shop avatars, icons, SVGs, placeholders, skeletons, `<= 32px` pixels, and non-`http(s)` schemes.
- Extract `price`, `original_price`, `currency`, `discount`, and tag records with `metadata_source = 'captured_card'`.
- Enforce non-destructive image merge rules in `deduplicator.ts` (deduplicate `image_urls`, never overwrite a valid `primary_image_url` with `null` or placeholder).

### Phase 3 — IndexedDB v3 (`page_scans`), Image Coverage & 3-Tier Reset (`src/storage/reset-manager.ts`)
- Non-destructive `DB_VERSION = 3` upgrade adding `page_scans` object store (`by_session_id`, `by_target_id`, `by_report_date`) and `by_session_id` / `by_page_scan_id` on `ad_observations`.
- Track `image_coverage` across `daily_rollups`, `scan_targets`, `Overview`, `Collected Ads`, and `manifest.json`.
- Implement 14-step `ResetManager` supporting **Reset Settings**, **Clear Collection Data**, and **Factory Reset** with quiescence locking, alarm teardown, scanner tab closure, crash-recovery journal, fresh `collector_id` generation on Factory Reset, and **mandatory preservation of active CAPTCHA / access restriction safety locks**.

### Phase 4 — Operational UI, Export v2 & Architect Deliverables
- Update `TargetsPanel`, `DashboardApp` (`Overview`, `Collected Ads` with lazy thumbnails & missing-image/session/date filters), `PopupApp` (no Factory Reset in Popup), and `SettingsPanel` (`Advanced -> Reset & Maintenance`).
- Update `exporter.ts` to emit `listings.csv` (with `primary_image_url`, JSON-serialized `image_urls`, `image_count`, `image_observed_at`), `observations.csv`, `page_scans.csv`, `sessions.csv`, and `manifest.json` (zero secrets).
- Execute comprehensive Collection, Image, Factory Reset, Cross-Browser Build, and Synthetic 250-Page Benchmark suites, and generate `COLLECTION-STRATEGY.md`, `DATA-SCHEMA.md`, `FACTORY-RESET.md`, `TEST-REPORT.md`, `BENCHMARK.md`, `CHANGELOG.md`, `EXTENSION-REPORT-FOR-ARCHITECT.md`, and `EXTENSION-CONTEXT.json`.
