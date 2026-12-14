# Test Report — Etsy Ads Collector V1.1.0

- **Branch**: `refactor/etsy-ads-collector-v1.1`
- **Version**: `1.1.0` (`EXTRACTOR_VERSION = "1.1.0"`, `DB_VERSION = 2`, `API_CONTRACT_VERSION = "1.1"`)
- **Execution Environment**: AlmaLinux 9 (WSL2 Linux x86_64 kernel on Windows host), Node.js `v22.23.3`, pnpm `10.34.7`, Vitest `3.2.7` (`jsdom` + `fake-indexeddb`), WXT `0.19.29` (Vite `6.4.6`), and live Chromium browser UI verification.
- **Compliance Note**: Per Sections 8, 18, and 19, all automated extraction, pagination, rate-limit/CAPTCHA safety, and high-volume soak tests were executed exclusively against deterministic local HTML fixtures, synthetic datasets, and the local Merch Research mock server (`server/merch-research-adapter/mock-server.ts`) — zero unauthorized live requests were sent to `etsy.com`.

---

## 1. Automated Suite Summary

| Suite File | Scope | Tests | Status | Execution Time |
|---|---|---:|---|---:|
| `tests/unit/url-and-categories.test.ts` | Etsy URL builder, 5 sort modes, numeric listing ID extraction, 21 POD target seeding, CRUD & JSON import | 3 | **PASS** | ~14 ms |
| `tests/unit/dedup-and-bulk-api.test.ts` | 3-level deduplication (`ad_observations`, `daily_unique_listings`, `master_listings`), retention unsynced protection, Etsy Bulk API v3 `<= 100` batch planner & `null` views preservation | 3 | **PASS** | ~6 ms |
| `tests/regression/ads-extractor.test.ts` | Multi-strategy `/search` & `/c/` DOM extraction, `aria-hidden="true"` + `.wt-screen-reader-only`, split spans, localized badges, 0% false positives, `INVALID_PAGE` redirect bounce, `CAPTCHA_DETECTED` vs `ACCESS_RESTRICTED` | 6 | **PASS** | ~169 ms |
| `tests/integration/pipeline-recovery-sync.test.ts` | Multi-round Relevancy + Most Recent E2E collection, Tracking immutability, Discovery adaptive allocation preserving `configured_max_pages`, 7-file ZIP export, offline retry & idempotent Backend Sync + Bulk Refresh Worker, mid-run crash recovery & safety lock | 2 | **PASS** | ~827 ms |
| `tests/integration/v1-1-comprehensive.test.ts` | Dedicated verification of **all 25 mandatory V1.1 scenarios** (Section 18) including DB v1 → v2 non-destructive migration | 16 | **PASS** | ~4,288 ms |
| `tests/integration/ui-popup-dashboard.test.tsx` | Full React DOM rendering & RPC interaction across `PopupApp` and all 8 `DashboardApp` tabs (Light/Dark theme, Local Only state, Feasibility projection, Dry-Run Start/Stop, grouped Targets, Collected Ads) | 2 | **PASS** | ~5,910 ms |
| **Total** | **6 Test Suites** | **32** | **100% PASS (32/32)** | **~11.21 s** (test runtime) |

Static analysis checks:
- **TypeScript (`tsc --noEmit`)**: **0 errors**
- **ESLint (`pnpm lint`)**: **0 errors, 0 warnings**

---

## 2. Coverage Matrix — All 25 Mandatory Scenarios (Section 18)

| # | Mandatory Scenario | Verified Behavior & Assertions | Test Location | Status |
|---:|---|---|---|---|
| 1 | Valid page with 16 ads | Classified as `SUCCESS_WITH_ADS`; 16 ads extracted in visual slot order, 48 organic ignored; `valid_pages` and `pages_with_ads` incremented. | `v1-1-comprehensive.test.ts` (`Scenario 1 & 2`), `ads-extractor.test.ts` | **PASS** |
| 2 | Valid page with 0 ads | Classified as `SUCCESS_ZERO_ADS`; `zero_ads_pages` incremented, `extraction_errors = 0`, `target_health` stays `healthy` (never treated as error). | `v1-1-comprehensive.test.ts` (`Scenario 1 & 2`), `ads-extractor.test.ts` | **PASS** |
| 3 | Search page vs Category page differing DOM | `/search` (`aria-hidden="true"` visible badge + `.wt-screen-reader-only` `"Ad from shop ..."` + top `.wt-action-group` filter toolbar) and `/c/` (`[data-search-results] ol`) both extract 16/16 ads with `has_next_page = true`. | `v1-1-comprehensive.test.ts` (`Scenario 3`), `ads-extractor.test.ts` | **PASS** |
| 4 | Pagination from Page 1 to Page 2 | Only Page 1 task created initially; Page 2 child task spawned lazily on parent `ScanJob` after Page 1 completes validly with `has_next_page = true`. | `v1-1-comprehensive.test.ts` (`Scenario 4 & 5`) | **PASS** |
| 5 | Pagination to final page | Stops cleanly when final page has disabled `Next` control; run completes with `COMPLETED_PAGINATION_END` and `0` unnecessary skipped tasks for higher unvisited pages. | `v1-1-comprehensive.test.ts` (`Scenario 4 & 5`) | **PASS** |
| 6 | Pagination redirect back to Page 1 | Requesting `page=2` returning `actualUrl = ...page=1` is caught as `INVALID_PAGE` (`redirected_to_page_one = true`); **0 duplicate observations committed**; job finalized cleanly with `PAGINATION_END`. | `v1-1-comprehensive.test.ts` (`Scenario 6`), `ads-extractor.test.ts` | **PASS** |
| 7 | Target `configured_max_pages = 250` on mock data | Fixed `tracking` target retains full `250` effective page depth immune to `max_pages_cap = 25`; `discovery` target caps effective depth at `25` while preserving `configured_max_pages === 250` untouched in IndexedDB. | `v1-1-comprehensive.test.ts` (`Scenario 7`) | **PASS** |
| 8 | Daily page budget reached | Halts collection immediately upon reaching `daily_page_budget`; cancels remaining work with explicit `DAILY_PAGE_BUDGET_REACHED` and blocks subsequent rounds on the same reporting day. | `v1-1-comprehensive.test.ts` (`Scenario 8`) | **PASS** |
| 9 | Daily unique target reached | Halts collection upon reaching `daily_unique_ads_target`; finalizes run with `COMPLETED_DAILY_TARGET_REACHED` and marks remaining pending tasks `DAILY_TARGET_REACHED`. | `v1-1-comprehensive.test.ts` (`Scenario 9`) | **PASS** |
| 10 | Duplicate listing within same page | Same `listing_id` appearing in 2 ad slots on Page 1 records raw slot observations while deduplicating `newlyAddedToRoundUnique = 1` and `newlyAddedToDailyUnique = 1` (`duplicateObservationsToday = 1`). | `v1-1-comprehensive.test.ts` (`Scenario 10, 11 & 12`) | **PASS** |
| 11 | Duplicate listing across pages | Overlapping promoted listings between Page 1 and Page 2 increment `observed_count` and `duplicate_observations` without inflating `round_unique_ads` or `daily_unique_ads`. | `v1-1-comprehensive.test.ts` (`Scenario 10, 11 & 12`) | **PASS** |
| 12 | Duplicate listing across rounds | Round 1 (15 unique) + Round 2 (15 distinct in round: 10 seen in R1 + 5 new today) records `r2.round_unique_ads = 15` and `r2.daily_new_additions = 5`, with `daily_unique_ads = 20` (`15 + 15 != 20`, fixing the V1.0 bug). | `v1-1-comprehensive.test.ts` (`Scenario 10, 11 & 12`) | **PASS** |
| 13 | Browser restart recovery | Orphaned `running` task + active `ScanJob` checkpoint recovered on engine boot (`initializeAndRecover`), resuming remaining lazy pages without data loss. | `v1-1-comprehensive.test.ts` (`Scenario 13 & 14`), `pipeline-recovery-sync.test.ts` | **PASS** |
| 14 | Background service worker restart | Concurrent wakeup calls serialized via single-runner `active_runner_token` lock; prevents duplicate concurrent task execution. | `v1-1-comprehensive.test.ts` (`Scenario 13 & 14`) | **PASS** |
| 15 | Manual pause / resume | `pauseScan()` transitions state to `paused` and releases scanner tab cleanly; `resumeScan()` continues pending work from persisted checkpoint. | `v1-1-comprehensive.test.ts` (`Scenario 15 & 16`) | **PASS** |
| 16 | Manual stop | Transitions through `stopping` → `stopped`, cancels pending tasks with `OPERATOR_STOPPED`, sets `STOPPED_BY_OPERATOR`, and closes scanner tab intentionally with **0** false `"closed before completing load"` error logs. | `v1-1-comprehensive.test.ts` (`Scenario 15 & 16`), `ui-popup-dashboard.test.tsx` | **PASS** |
| 17 | Scanner tab closed externally | External `TabClosedError(id, false)` logs `SCAN_TAB_CLOSED_EXTERNALLY` warning, resets `scanner_tab_id`, retries task up to `max_attempts`, and succeeds cleanly on retry. | `v1-1-comprehensive.test.ts` (`Scenario 17`) | **PASS** |
| 18 | CAPTCHA detection | `CAPTCHA_DETECTED` outcome writes 0 observations, sets `safety_paused` + `safety_lock_active = true`, cancels pending navigations with `ACCESS_RESTRICTED`, and never falls back to other targets. | `v1-1-comprehensive.test.ts` (`Scenario 18, 19 & 20`), `ads-extractor.test.ts` | **PASS** |
| 19 | Safety pause persistence | Clicking `Stop` during `safety_paused` does **not** clear `safety_lock_active`; subsequent manual `startScan()` and unconfirmed `resumeScan(false)` remain strictly blocked until `acknowledgeSafetyLock()`. | `v1-1-comprehensive.test.ts` (`Scenario 18, 19 & 20`) | **PASS** |
| 20 | Scheduled alarm while safety pause active | `handleSchedulerTick()` exits immediately whenever `safety_lock_active === true`, never overriding an active CAPTCHA/403/429 lock. | `v1-1-comprehensive.test.ts` (`Scenario 18, 19 & 20`) | **PASS** |
| 21 | Midnight rollover (`Asia/Ho_Chi_Minh`) | `2026-12-14T16:59:30Z` (`23:59:30 ICT`) maps to `2026-12-14` (`New Master = 1`) while `2026-12-14T17:00:30Z` (`00:00:30 ICT`) maps to `2026-12-15` (`Existing Master = 1`, `observed_days_count = 2`). | `v1-1-comprehensive.test.ts` (`Scenario 21`) | **PASS** |
| 22 | Export large dataset & date-range | Multi-day `2026-12-14..2026-12-15` export of 1,200+ records (plus 20,000-record soak export) preserves leading-zero string `listing_id`, escapes RFC 4180 CSV quotes/newlines, and redacts Bearer tokens in `*_diagnostics.json`. | `v1-1-comprehensive.test.ts` (`Scenario 22`), `benchmarks/run-benchmark.ts` | **PASS** |
| 23 | Backend partial batch failure | Mock server rejecting 2 records via `rejected_items` while accepting 8 records marks batch `partial`, 8 items `synced`, and 2 items `failed` without re-uploading accepted records. | `v1-1-comprehensive.test.ts` (`Scenario 23 & 24`) | **PASS** |
| 24 | Sync retry idempotency & `local_only` mode | Local-only mode stores `sync_status = "local_only"` with `pendingSyncCount = 0`; enabling Backend Sync auto-promotes records to `ready_to_sync`; duplicate batch replay returns `deduped_count` with 0 duplicate backend insertions. | `v1-1-comprehensive.test.ts` (`Scenario 23 & 24`), `pipeline-recovery-sync.test.ts` | **PASS** |
| 25 | IndexedDB V1 → V2 migration | Opening authentic `DB_VERSION = 1` `EtsyAdsCollectorDB` populated with legacy V1 records upgrades automatically to `DB_VERSION = 2`, saves `v1_migration_backup_meta`, preserves all V1 data & `configured_max_pages = 250`, backfills `daily_rollups` & `round_unique_ads`, and normalizes legacy `'pending'` in Local Only mode. | `v1-1-comprehensive.test.ts` (`Scenario 25`) | **PASS** |

---

## 3. Browser UI & Cross-Browser Verification

### 3.1 Chrome / Chromium Live Browser Verification
- Built production MV3 bundle (`dist/chrome` and `dist/packages/etsy-ads-collector-chrome-v1.1.0.zip`, `259 KB`).
- Verified `PopupApp` (`popup.html`) and all 8 tabs of `DashboardApp` (`dashboard.html`) both in automated React DOM integration tests (`tests/integration/ui-popup-dashboard.test.tsx`) and live Chromium browser rendering via DevTools automation.

### 3.2 Firefox Build & Extension Testing Methodology
- Built production Firefox WebExtension bundle (`dist/firefox` and `dist/packages/etsy-ads-collector-firefox-v1.1.0.zip`, `259 KB`) with explicit `browser_specific_settings.gecko.id = "etsy-ads-collector@merch-research.internal"` and `strict_min_version = "115.0"`.
- Cross-browser API compatibility verified through `src/adapters/browser-adapter.ts` (`webextension-polyfill` `browser.*` Promise namespace优先, MV2 event-page & MV3 background compatibility, and Blob `URL.createObjectURL` download handling).
- **Recommended Automated/Manual Firefox Extension E2E Strategy**:
  - Playwright's stock Firefox build patches Juggler and does not support loading arbitrary WebExtensions via `--load-extension` in the same way Chromium does.
  - For Firefox live browser verification, use **`web-ext run --source-dir dist/firefox --firefox-binary <path>`** (for local temporary installation) or **Selenium WebDriver (`geckodriver`) `installAddon(zipPath, true)`** / Firefox Developer Edition / Firefox ESR with `xpinstall.signatures.required = false` for unpacked/unsigned CI runs, and AMO `unlisted` self-signing for production operators.

### 3.3 OS Verification Matrix (Honest Reporting per Section 18 & 20)

| Environment | Verification Scope Completed | Status |
|---|---|---|
| **Linux (AlmaLinux 9 x86_64 via WSL2)** | Full Node.js `v22.23.3` TypeScript typecheck, ESLint, all 32 Vitest unit/regression/integration/UI tests, 1,000,000-observation IndexedDB scale benchmark, and production WXT Chrome & Firefox builds (`dist/chrome`, `dist/firefox`, `dist/packages/*.zip`). | **Verified** |
| **Windows Host (`Windows 10/11` Chrome Browser)** | Live Chrome browser rendering & interactive UI verification of built `dist/chrome/popup.html` and `dist/chrome/dashboard.html` via Chrome DevTools browser automation. Full native Windows Node/PowerShell CLI test execution & unpacked `chrome://extensions` live `etsy.com` crawling were **not** executed on live Etsy (no live scraping permission granted). | **Partially Verified (Live Chrome UI Verified; Live Etsy Crawl Not Executed)** |
