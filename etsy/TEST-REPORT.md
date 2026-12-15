# Verification & Test Report — Etsy Ads Collector V1.2.0

- **Branch**: `feature/etsy-collector-deep-scan`
- **Version**: `1.2.0` (`DB_VERSION = 3`, `SCHEMA_VERSION = 2`, `EXTRACTOR_VERSION = "1.2.0"`)
- **Execution Date**: `2026-12-15`

---

## 1. Automated Verification Summary

| Check | Command | Result | Details |
|---|---|---|---|
| TypeScript Strict Check | `tsc --noEmit` | **PASS** | 0 type errors across `src`, `tests`, `server`, `benchmarks` |
| ESLint Static Analysis | `eslint src tests server benchmarks` | **PASS** | 0 errors, 0 warnings |
| Vitest Full Suite | `vitest run` | **PASS (`38 / 38`)** | 8 test files, 38 unit + regression + integration + UI tests passed |
| Synthetic Scale Benchmark | `pnpm benchmark` | **PASS** | 250-page Deep Scan (`4,000` ads), 200-page Extractor, 20K Soak, 1M Observations |
| Chrome MV3 Production Build | `pnpm zip:chrome` | **PASS** | `dist/chrome` + `dist/packages/etsy-ads-collector-chrome-v1.2.0.zip` |
| Firefox MV2 Production Build | `pnpm zip:firefox` | **PASS** | `dist/firefox` + `dist/packages/etsy-ads-collector-firefox-v1.2.0.zip` |
| Live Headless Chrome CDP UI | `verify-ui-cdp-v12.ps1` | **PASS** | Verified Dashboard 8 tabs, 5 POD Target groups, lazy thumbnails, Reset UI & Popup |

---

## 2. Section 20 Requirement Coverage Matrix

### A. Collection & 250-Page Deep Scan Tests (`tests/integration/v1-2-deep-scan-and-reset.test.ts`, `tests/integration/v1-1-comprehensive.test.ts`)

| Required Scenario | Status | Verification Evidence |
|---|---|---|
| Valid category target (`/c/...`) | **PASS** | Verified `/c/` `<ol>` container extraction, pagination & `page_scans` persistence |
| Valid search target (`/search?q=...`) | **PASS** | Verified `aria-hidden` + `.wt-screen-reader-only` ad badges & top filter bar immunity |
| **Target with 250 pages on synthetic fixtures** | **PASS** | Scanned pages `1..250` sequentially (`4,000` raw ads, `250` `page_scans`), immune to Adaptive `25`-page cap |
| Pagination end before 250 pages | **PASS** | Stops cleanly with `pagination_ended` / `COMPLETED_PAGINATION_END` and 0 wasted tasks |
| Silent redirect to Page 1 | **PASS** | Detects `expected_page !== detected_page` (`INVALID_PAGE`), commits 0 duplicate ads |
| Repeated page content detection | **PASS** | Detects identical consecutive `page_signature` (`repeated_content_detected = true`) |
| Valid page with 16 ads / `<16` ads / `0` ads | **PASS** | `SUCCESS_WITH_ADS` (16 & 6 ads) and `SUCCESS_ZERO_ADS` (0 ads without false error) |
| Organic listings never misclassified as ads | **PASS** | **0% false positives** across 9,600+ organic cards including `"Sponsored"` in product titles |
| Duplicate listings across pages & across categories | **PASS** | Preserves raw observation history while deduplicating `Daily Unique Ads` across categories |
| Resume from per-target checkpoint | **PASS** | Stops at page 5 on `budget_reached` (`next_page = 6`), resumes directly at pages `6..7` in next session |
| Daily page budget & unique target reached | **PASS** | Halts politely with `DAILY_PAGE_BUDGET_REACHED` / `DAILY_TARGET_REACHED` |
| Safety pause (`CAPTCHA` / HTTP `403` / `429`) | **PASS** | Halts immediately, sets `safety_lock_active = true`, blocks manual & scheduled starts until verified |

### B. Passive Card Image Extraction Tests (`tests/unit/image-extractor.test.ts`)

| Required Scenario | Status | Verification Evidence |
|---|---|---|
| Image from `img[src]` | **PASS** | Captures URL, `width`, `height`, `image_source = 'img_src'` |
| Image from `img.currentSrc` | **PASS** | Captures browser-selected `currentSrc` (`image_source = 'current_src'`) |
| Responsive `srcset` | **PASS** | Selects highest-resolution verified descriptor (`680w`/`794w`) without mutating CDN URLs |
| `<picture><source srcset>` & lazy attributes | **PASS** | Supports `picture source`, `data-src`, `data-lazy-src`, `data-srcset` |
| Missing image | **PASS** | Sets `primary_image_url = null`, `image_urls = []`, supports `missingImagesOnly` filter |
| Multiple & duplicate image URLs | **PASS** | Preserves unique card gallery URLs while deduplicating identical URLs |
| Placeholder / skeleton / `<= 32px` tracking pixel | **PASS** | Rejects `blank.gif`, `skeleton-placeholder.gif`, and `1x1` tracking pixels |
| Invalid / unsafe image URL schemes | **PASS** | Rejects `javascript:`, `data:`, `blob:`, `file:`, and `.svg` assets |
| Shop avatar & adjacent organic card exclusion | **PASS** | Rejects `/iusa_`, `/isla_`, `.v2-listing-card__shop img`, and neighbor organic card images |
| Existing valid image never overwritten by `null` | **PASS** | `mergeListingImageMetadata` preserves valid `primary_image_url` when later card lacks image |
| CSV/JSON/ZIP export contains image metadata | **PASS** | Verified `primary_image_url`, RFC-4180 escaped JSON `image_urls`, `image_count`, `image_observed_at`, and `manifest.json` `image_coverage` |

### C. 3-Tier Reset & Maintenance Tests (`tests/integration/v1-2-deep-scan-and-reset.test.ts`)

| Required Scenario | Status | Verification Evidence |
|---|---|---|
| `Reset Settings` preserves collected data & credentials | **PASS** | Restores defaults while keeping all 32 observations, custom target, and bearer token |
| `Clear Collection Data` preserves settings & connection | **PASS** | Wipes listings/observations/page_scans/sessions/checkpoints while keeping settings, custom target & token |
| `Factory Reset` wipes all application-owned data | **PASS** | Drops IndexedDB, clears extension local/session storage & `etsy_ads_*` window keys, wipes custom targets & local credentials |
| `Factory Reset` recreates 19 default POD targets & DB v3 | **PASS** | Reopens `DB_VERSION = 3`, seeds 19 POD targets (10 enabled), generates fresh `collector_id` |
| `Factory Reset` with active scan, sync & unsynced data | **PASS** | Previews unsynced count, stops scan/sync runners, closes scan tab, cancels tasks cleanly |
| Interrupted reset recovery after browser restart | **PASS** | `recoverInterruptedResetIfNeeded()` detects `etsy_ads_collector_reset_journal` and finishes clean reset |
| Open IndexedDB connection during `deleteDatabase` | **PASS** | `openDB` `blocking()` listener releases open handle without deadlock |
| Zero stale scheduler alarms & zero stale checkpoints | **PASS** | `adapter.alarms.size === 0`, all target checkpoints at `0`, `schedule_mode = 'manual'` |
| Does NOT auto-start collection after reset | **PASS** | Remains in `idle` (or `safety_paused`) with 0 sessions started |
| Does NOT delete synced backend data or browser cookies | **PASS** | `backend.observationsByKey.size === 16` and `document.cookie` / unrelated `localStorage` untouched |
| **Safety restrictions NOT bypassed after Factory Reset** | **PASS** | Active `safety_lock_active` (`CAPTCHA_DETECTED` / `HTTP_429_RATE_LIMIT`) survives Factory Reset & crash recovery |

---

## 3. Cross-Platform & Cross-Browser Verification Matrix (Honest Disclosure)

| Environment | Build / Bundle Status | Runtime Verification Status | Notes |
|---|---|---|---|
| **Linux (WSL2 Ubuntu x64) — Node / JSDOM / IndexedDB v3** | **Verified** | **Verified (`38/38` Vitest + `1M` Benchmark)** | Primary automated test & build environment |
| **Windows 10/11 — Chrome (`chrome.exe` v130+ Headless CDP)** | **Verified (`dist/chrome`)** | **Verified (Live CDP UI & Dry-Run Deep Scan)** | Verified all 8 Dashboard tabs, 5 POD groups, lazy thumbnails, Reset UI & Popup |
| **Linux — Chrome / Chromium** | **Verified (`dist/chrome` MV3)** | **Build & MV3 Manifest Verified** | Shared MV3 bundle verified via WXT/Vite build + Windows Chrome CDP execution |
| **Linux & Windows — Firefox** | **Verified (`dist/firefox` MV2)** | **Build & MV2 Manifest Verified (Not GUI-Executed)** | Native Firefox GUI binary / `geckodriver` is not installed in this workspace; `webextension-polyfill` + MV2 background bundle compiled cleanly with 0 errors |
