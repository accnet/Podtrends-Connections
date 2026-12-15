# Reset & Maintenance Architecture (V1.2.0)

## 1. Overview & Purpose

`Settings → 10. Advanced → Reset & Maintenance` (`src/storage/reset-manager.ts`, `src/entrypoints/dashboard/SettingsPanel.tsx`) provides three isolated operational reset tiers so operators and developers can reset configuration, clear local test runs, or perform a clean first-run Factory Reset safely without risking database corruption, orphaned background tabs, or accidental deletion of browser/backend data.

> **UI Placement Rule (Section 15)**: Factory Reset is strictly isolated inside `Dashboard → Settings → 10. Advanced → Reset & Maintenance` behind a pre-flight confirmation modal. It is **never** exposed in the extension Popup.

---

## 2. Three Isolated Reset Tiers

### Tier A — Reset Settings (`reset_settings`)

- **Restores**:
  - `collection_strategy = 'deep_scan'`
  - `default_max_pages_per_target = 250`
  - `daily_target_preset = '5000'`, `daily_unique_ads_target = 5000`, `daily_page_budget = 650`
  - `enable_most_recent_sort = false`, `default_relevancy_weight = 100`, `default_most_recent_weight = 0`
  - `adaptive_discovery_enabled = false`
  - `schedule_mode = 'manual'` (Automatic Collection OFF)
  - `auto_sync_enabled = false` (Manual Sync default)
  - UI theme & operational timing defaults
- **Preserves**:
  - All collected `master_listings`, `ad_observations`, `page_scans`, `daily_unique_listings`, `daily_rollups`, `scan_runs`, `scan_jobs`, `scan_tasks`, and `sync_queue`, `sync_sessions`
  - Configured `scan_targets` (a separate **`Restore Default Targets`** action is provided alongside `Reset Settings` to restore the 19 default POD targets independently)
  - Installation `collector_id` and Merch Research connection credentials (`backend_enabled`, `backend_base_url`, `backend_api_token`)

### Tier B — Clear Collection Data (`clear_collection_data`)

- **Deletes**:
  - `master_listings`, `ad_observations`, `page_scans`, `daily_unique_listings`, `daily_rollups`, `run_unique_index`, `scan_runs`, `scan_jobs`, `scan_tasks`, `sync_queue`, `sync_sessions`, and `error_logs`
  - Resets cumulative counters, adaptive scores, and page checkpoints (`current_page = 0`, `last_successful_page = 0`, `next_page = start_page`, `last_status = 'idle'`) on configured `scan_targets`
- **Preserves**:
  - User `CollectorSettings`
  - Configured & custom `scan_targets`
  - Merch Research backend connection URL & bearer token

### Tier C — Factory Reset (`factory_reset`)

- **Deletes All Application-Owned Local State**:
  - Drops and recreates the entire `EtsyAdsCollectorDB` IndexedDB database (`deleteDatabaseSafely()`)
  - Clears `browser.storage.local` and `browser.storage.session`
  - Clears extension-owned `etsy_ads_*` keys in `window.localStorage` and `window.sessionStorage`
  - Removes custom scan targets, collection sessions, tasks, observations, listings, image metadata, statistics, logs, sync outbox, local backend credentials, adaptive state, checkpoints, and all WebExtensions alarms
- **Reinitializes Clean First-Run State**:
  - Opens fresh `DB_VERSION = 4` IndexedDB schema
  - Seeds the 19 curated POD default targets (`10` core leaf targets enabled at `250` pages, `9` umbrella/secondary targets disabled)
  - Generates a fresh installation `collector_id` (`col_<uuid8>`). A connection of Merch Research belongs to one `collector_id`, so create a new connection after a Factory Reset
  - Sets `status = 'idle'` (or `'safety_paused'` if an active access restriction lock was engaged — see Section 4)
  - Sets `backend_enabled = false` (`Local Only`), `schedule_mode = 'manual'` (`Automatic Collection OFF`), `auto_sync_enabled = false` (`Automatic Sync OFF`), `first_run_pending = true`

---

## 3. Safe 14-Step Execution Lifecycle & Crash Recovery

`executeSafeReset()` (`src/storage/reset-manager.ts`) executes in strict deterministic order:

1. **Pre-Flight Preview (`GET_RESET_PREVIEW`)**: Calculates exact record counts to be deleted across all stores.
2. **Unsynced Data Warning**: Highlights `unsynced_records_count` (`local_only`, `ready_to_sync`, `queued`, `failed`, `retry_scheduled`) whenever `> 0`.
3. **1-Click Backup Export**: Allows the operator to download a full 9-file ZIP backup bundle before resetting.
4. **Explicit Operator Confirmation**: Rejects any RPC call where `confirmed !== true`.
5. **Write Crash-Recovery Journal**: Persists `etsy_ads_collector_reset_journal` before mutating stores so an unexpected browser shutdown mid-reset is detected and completed cleanly on next startup (`recoverInterruptedResetIfNeeded()`).
6. **Stop Scheduler Alarms**: Calls `adapter.clearAllAlarms()`.
7. **Quiesce Scan Runner**: Engages `engine.quiesceForReset()` (`isMaintenanceLocked = true`), awaits any in-flight task iteration, cancels pending tasks, and closes the extension-owned background scanner tab.
8. **Quiesce Sync Runner**: Calls `syncClient.quiesceForReset()` and awaits any in-flight HTTP batch upload so no worker writes to IndexedDB during deletion.
9. **Release Open IndexedDB Connections**: `closeDbConnection()` + `openDB` `blocking()` listener closes open handles immediately so `deleteDB('EtsyAdsCollectorDB')` never deadlocks on `onblocked`.
10. **Wipe Application-Owned Data**: Clears stores / drops database and clears extension-owned local/session storage.
11. **Reinitialize Schema & Defaults**: Recreates `DB_VERSION = 3`, seeds default POD targets, and saves clean default settings.
12. **Clear Reset Journal**: Removes `etsy_ads_collector_reset_journal`.
13. **Refresh Extension UI**: Reloads settings & overview state without starting any collection run.
14. **Audit Confirmation**: Writes a clean post-reset `FACTORY_RESET_COMPLETED` / `CLEAR_COLLECTION_DATA_COMPLETED` log entry and returns completion metadata to the operator.

---

## 4. Strict Data Boundaries & Compliance Guardrails

### What Factory Reset NEVER Deletes

- Browser cookies or Etsy user login sessions (`document.cookie`, `browser.cookies` permission is not even requested)
- Browser history, bookmarks, or browser profiles
- Other browser extensions' storage
- Data already synchronized to the **Merch Research Backend** (`observations`, master listings, snapshots, or server-side collector tokens)

### Anti-Evasion Safety Lock Preservation (Section 17C & 21)

Factory Reset exists strictly for application state testing and maintenance — **never** to bypass Etsy access controls or rate limits:

- Before executing any reset tier (and inside `etsy_ads_collector_reset_journal`), `extractPreservedSafety()` snapshots `safety_lock_active`, `safety_lock_code`, `safety_block_reason`, and `safety_locked_at`.
- If `CAPTCHA_DETECTED`, `HTTP_403_FORBIDDEN`, `HTTP_429_RATE_LIMIT`, or `ACCESS_RESTRICTED` was active prior to Factory Reset, the reinitialized runtime state immediately restores `safety_lock_active = true` and `status = 'safety_paused'`, continuing to block manual and scheduled collection until the operator verifies legitimate browser access and acknowledges the lock.
