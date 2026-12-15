# Data Model, Image Metadata & Storage Schema (`DB_VERSION = 4`)

## 1. IndexedDB Architecture Overview

Database name: `etsy_ads_collector_db`  
Current IndexedDB version: **`3`** (`src/storage/db.ts`)  
Payload schema version: **`SCHEMA_VERSION = 2`** (`src/types/schemas.ts`)

All `listing_id` values are stored, indexed, synced, and exported strictly as **numeric strings** (`"1748291044"`) to prevent IEEE-754 precision loss or leading-zero truncation in CSV/Excel pipelines. All timestamps are persisted in **UTC ISO-8601** (`Z`), while daily deduplication keys (`report_date`) and hourly rollups (`report_hour`) are computed deterministically in the configured IANA `reporting_timezone` (default `Asia/Ho_Chi_Minh`).

### Object Stores & Indexes (`DB_VERSION = 3`)

| Store Name | Primary Key (`keyPath`) | Indexes | Purpose |
|---|---|---|---|
| `master_listings` | `listing_id` | `by_last_seen_at`, `by_sync_status`, `by_first_report_date` | Deduplicated master listing table with verified passive card metadata & image URLs |
| `page_scans` | `page_scan_id` | `by_session_id`, `by_target_id`, `by_report_date` | First-class page scan audit record (`ads_count`, `organic_count`, `result`, `outcome`) |
| `ad_observations` | `idempotency_key` | `by_report_date`, `by_listing_id`, `by_sync_status`, `by_category_id`, `by_run_id` | Append-only advertised slot observation history (never stores organic listings) |
| `daily_unique_listings` | `key` (`${report_date}:${listing_id}`) | `by_report_date`, `by_listing_id` | Exact `COUNT DISTINCT listing_id` index per reporting day (`has_image` tracked) |
| `daily_rollups` | `report_date` | — | $O(1)$ pre-aggregated daily counters for Overview & Popup rendering |
| `run_unique_index` | `key` (`${run_id}:${listing_id}`) | `by_run_id` | Exact `Session Unique Ads` vs `Daily New Additions` separation |
| `scan_targets` | `id` | `by_scan_mode`, `by_priority` | Curated 19 POD targets + custom targets with 250-page checkpoints & image coverage |
| `scan_runs` | `run_id` | `by_report_date`, `by_status` | Collection session summaries (`session_id` aliases `run_id`) |
| `scan_jobs` | `job_id` | `by_run_id`, `by_status` | Sequential/lazy parent jobs (`target + sort + session`) |
| `scan_tasks` | `task_id` | `by_status`, `by_run_id`, `by_dedupe_signature`, `by_job_id` | Lazy per-page execution tasks with `PageDiagnostics` & explicit `SkipReason` |
| `sync_queue` | `batch_id` | `by_session_id` | Batches for Merch Research: exact body, SHA-256, number, `stored` / `confirmed` / `abandoned`. The body is dropped after the session is finalized |
| `sync_sessions` | `session_id` | `by_status` | Sync state per session: `pending`, `sending`, `waiting`, `synced`, `blocked`, `closed` |
| `error_logs` | `id` (`autoIncrement`) | `by_level`, `by_timestamp` | Sanitized operational & safety audit log |
| `kv_state` | `key` | — | `collector_settings`, `engine_runtime_state`, migration backup metadata |

---

## 2. Core Record Schemas

### A. Listing Record (`master_listings`)

Stores deduplicated listing metadata and verified card image URLs once per `listing_id` (preventing multi-image array duplication across millions of `ad_observations`).

```json
{
  "listing_id": "1748291044",
  "listing_url": "https://www.etsy.com/listing/1748291044/retro-mountain-tshirt",
  "title": "Retro Mountain Graphic T-shirt",
  "shop_id": "50012",
  "shop_name": "AlpinePOD",
  "price": "24.99",
  "original_price": "31.24",
  "currency": "USD",
  "discount": "20% off",
  "price_text": "$24.99",
  "primary_image_url": "https://i.etsystatic.com/44/r/il/11/1748291044/il_794xN.1748291044.jpg",
  "image_url": "https://i.etsystatic.com/44/r/il/11/1748291044/il_794xN.1748291044.jpg",
  "image_urls": [
    "https://i.etsystatic.com/44/r/il/11/1748291044/il_794xN.1748291044.jpg",
    "https://i.etsystatic.com/44/r/il/11/1748291044/il_340x270.1748291044.jpg"
  ],
  "image_width": 794,
  "image_height": null,
  "image_source": "srcset",
  "image_observed_at": "2026-12-15T06:00:00.000Z",
  "last_evidence": "screen_reader_ad_label",
  "metadata_source": "captured_card",
  "first_seen_at": "2026-12-15T06:00:00.000Z",
  "last_seen_at": "2026-12-15T09:15:00.000Z",
  "first_report_date": "2026-12-15",
  "last_report_date": "2026-12-15",
  "first_session_id": "run_20261215_1_a1b2",
  "last_session_id": "run_20261215_2_c3d4",
  "observed_count": 3,
  "observed_days_count": 1,
  "categories": ["clothing-tshirts"],
  "category_names": ["T-shirts"],
  "sort_modes": ["relevancy"],
  "sync_status": "local_only"
}
```

### B. Page Scan Record (`page_scans`)

Uses deterministic `page_scan_id = "${session_id}:${task_id}"` so task retries are idempotent while distinct sessions scanning the same page at different times produce separate historical `page_scans` rows.

```json
{
  "page_scan_id": "run_20261215_1_a1b2:tsk_clothing-tshirts_p12",
  "session_id": "run_20261215_1_a1b2",
  "task_id": "tsk_clothing-tshirts_p12",
  "target_id": "clothing-tshirts",
  "category": "T-shirts",
  "source_type": "search",
  "keyword": "graphic t-shirt",
  "sort_mode": "relevancy",
  "market": "US",
  "page_number": 12,
  "detected_page": 12,
  "expected_url": "https://www.etsy.com/search?q=graphic+t-shirt&explicit=1&order=most_relevant&page=12",
  "actual_url": "https://www.etsy.com/search?q=graphic+t-shirt&explicit=1&order=most_relevant&page=12",
  "scanned_at": "2026-12-15T06:12:00.000Z",
  "report_date": "2026-12-15",
  "result": "ok",
  "outcome": "SUCCESS_WITH_ADS",
  "ads_count": 16,
  "organic_count": 48,
  "unknown_count": 0,
  "has_next_page": true,
  "duration_ms": 1420,
  "extractor_version": "1.2.0",
  "error_reason": null
}
```

### C. Ad Observation Record (`ad_observations`)

```json
{
  "schema_version": 2,
  "idempotency_key": "run_20261215_1_a1b2:tsk_clothing-tshirts_p12:1748291044:5",
  "observation_id": "run_20261215_1_a1b2:tsk_clothing-tshirts_p12:1748291044:5",
  "page_scan_id": "run_20261215_1_a1b2:tsk_clothing-tshirts_p12",
  "session_id": "run_20261215_1_a1b2",
  "listing_id": "1748291044",
  "listing_url": "https://www.etsy.com/listing/1748291044/retro-mountain-tshirt",
  "source_type": "search",
  "category_id": "clothing-tshirts",
  "category_name": "T-shirts",
  "source_url": "https://www.etsy.com/search?q=graphic+t-shirt&explicit=1&order=most_relevant&page=12",
  "sort_mode": "relevancy",
  "page_number": 12,
  "position": 5,
  "ad_position": 2,
  "is_ad": true,
  "ad_detection_evidence": "screen_reader_ad_label",
  "evidence": "screen_reader_ad_label",
  "observed_at": "2026-12-15T06:12:00.000Z",
  "report_date": "2026-12-15",
  "report_hour": 13,
  "market": "US",
  "run_id": "run_20261215_1_a1b2",
  "task_id": "tsk_clothing-tshirts_p12",
  "collector_id": "col_a1b2c3d4",
  "extractor_version": "1.2.0",
  "title": "Retro Mountain Graphic T-shirt",
  "shop_id": "50012",
  "shop_name": "AlpinePOD",
  "price_text": "$24.99",
  "image_url": "https://i.etsystatic.com/44/r/il/11/1748291044/il_794xN.1748291044.jpg",
  "sync_status": "local_only"
}
```

---

## 3. Passive Card Image Extraction & Update Rules (`src/extractor/image-extractor.ts`)

1. **Sources Inspected (Scoped Strictly to Confirmed Ad Card DOM)**:
   - `<picture><source srcset="...">` (`picture_source`)
   - `<img srcset="...">` and `data-srcset` (`srcset`)
   - `img.currentSrc` (`current_src`)
   - `<img src="...">` (`img_src`)
   - Lazy attributes: `data-src`, `data-lazy-src`, `data-original`, `data-image-url`, `data-src-delay` (`lazy_attr`)
   - Card-scoped `<script type="application/ld+json">` (`structured_data`)
2. **Strict Exclusions**:
   - Rejects any element inside `.v2-listing-card__shop`, `.shop-name`, `[data-shop-avatar]`, `[class*="avatar"]`, `[class*="shop-icon"]`, `[class*="seller-badge"]`, or `[class*="etsy-logo"]`.
   - Rejects Etsy shop/user avatar CDN prefixes (`/iusa_<W>x<H>`, `/isla_<W>x<H>`), `.svg` icons, placeholders/skeletons (`blank.gif`, `spacer.gif`, `placeholder`, `skeleton`, `1x1`), dimensions `<= 32px`, tracking pixels, and unsafe schemes (`data:`, `javascript:`, `blob:`, `file:`).
   - Never mutates or fabricates unverified CDN URLs and never downloads image binaries into IndexedDB.
3. **Non-Destructive Merge Rules (`mergeListingImageMetadata` in `src/pipeline/deduplicator.ts`)**:
   - Deduplicates `image_urls` (up to 12 verified URLs per listing), promoting the highest-resolution verified product image to `primary_image_url`.
   - **Never** overwrites an existing valid `primary_image_url` with `null` or a placeholder.
   - Respects `metadata_source === 'official_api'` so captured card text never overwrites fresher authoritative Etsy Bulk API v3 fields.

---

## 4. Non-Destructive Database Migrations (`V1 → V2 → V3 → V4`)

- **V1 → V2**: Creates `scan_jobs`, `daily_rollups`, `run_unique_index`; records `v1_migration_backup_meta` in `kv_state`; backfills daily rollups and normalizes legacy `'pending'` sync status in Local Only mode to `'local_only'`.
- **V2 → V3**: Creates `page_scans` object store (`by_session_id`, `by_target_id`, `by_report_date`); upgrades existing `master_listings` in-place with `primary_image_url`, `image_urls`, `metadata_source: 'captured_card'`; upgrades existing `scan_targets` with 250-page checkpoint fields (`current_page`, `last_successful_page`, `next_page`, `last_status`, `image_coverage`) and `daily_rollups` with `daily_unique_with_image` without losing a single existing record.
- **V3 → V4**: Recreates `sync_queue` for the contract of Merch Research and adds `sync_sessions`. Collected data stays. Labels of the old protocol (`synced`, `queued`, `uploading`, `failed`, `retry_scheduled`) go back to `ready_to_sync`, because no server ever confirmed them.

---

## 5. Export Bundle Format (`SCHEMA_VERSION = 2`)

The machine-readable form is `docs/merch-research/etsy-ads-export-package.v2.json`; Merch Research imports the same package through its file import.

Full ZIP export (`src/pipeline/exporter.ts`) produces 9 sanitized files (zero tokens/credentials):

1. `<prefix>_<date>_listings.csv` — includes `primary_image_url`, RFC-4180 CSV-escaped JSON array `image_urls`, `image_count`, `image_width`, `image_height`, `image_source`, `image_observed_at`, `price`, `original_price`, `currency`, `discount`, `metadata_source`.
2. `<prefix>_<date>_observations.csv` — includes `observation_id`, `page_scan_id`, `session_id`, `listing_id` (string), `position`, `ad_position`, `evidence`, `observed_at`.
3. `<prefix>_<date>_page_scans.csv` — all `page_scans` records for the date/range.
4. `<prefix>_<date>_sessions.csv` — session summaries including `images_captured_count` and `completion_reason`.
5. `<prefix>_<date>_runs.csv` — backward-compatible V1.1 run summary alias.
6. `<prefix>_<date>_categories.csv` — per-target metrics including `image_coverage_pct`, `current_page`, `last_successful_page`, `last_status`.
7. `<prefix>_<date>_errors.csv` — sanitized operational/error log rows.
8. `<prefix>_<date>_manifest.json` — `schema_version: 2`, `extension_version: "1.5.0"`, `collector_type: "etsy_ads_browser_extension"`, `session_ids`, `exported_at`, `market`, `image_coverage`, `file_counts`, `dataset_descriptions`.
9. `<prefix>_<date>_diagnostics.json` — token-redacted target, session, storage, and log diagnostics.
