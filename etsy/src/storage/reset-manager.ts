import { getBrowserAdapter, type BrowserAdapter } from '../adapters/browser-adapter';
import type { ScanEngine } from '../engine/scan-engine';
import type { CollectorSyncClient } from '../sync/sync-client';
import type { EngineRuntimeState } from '../types/schemas';
import { generateId, nowUtcIso } from '../utils/time';
import { deleteDatabaseSafely, getDb } from './db';
import {
  appendLog,
  createDefaultRuntimeState,
  createDefaultSettings,
  ensureSeedScanTargets,
  getAllScanTargets,
  getRuntimeState,
  getSettings,
  getStorageDiagnostics,
  saveRuntimeState,
  saveSettings,
} from './repositories';

export type ResetTier = 'reset_settings' | 'clear_collection_data' | 'factory_reset';

export const RESET_JOURNAL_STORAGE_KEY = 'etsy_ads_collector_reset_journal';

export interface PreservedSafetyRestriction {
  safety_lock_active: boolean;
  safety_lock_code: string | null;
  safety_block_reason: string | null;
  safety_locked_at: string | null;
}

export interface ResetJournalRecord {
  tier: ResetTier;
  started_at: string;
  step: string;
  preserved_safety: PreservedSafetyRestriction;
}

export interface ResetPreviewSummary {
  tier: ResetTier;
  will_delete: {
    listings: number;
    observations: number;
    page_scans: number;
    sessions: number;
    tasks_and_jobs: number;
    sync_batches: number;
    logs: number;
    custom_targets: number;
    settings: boolean;
    credentials: boolean;
  };
  unsynced_records_count: number;
  has_active_scan_or_tasks: boolean;
  has_pending_sync_batches: boolean;
  safety_lock_will_be_preserved: boolean;
  safety_lock_reason: string | null;
}

export interface ResetExecutionResult {
  ok: boolean;
  tier: ResetTier;
  completed_at: string;
  new_collector_id: string;
  blocked_connection_handled: boolean;
  preserved_safety_lock: boolean;
  recovered_from_interrupted_reset: boolean;
  steps_completed: string[];
}

function readWindowResetJournal(): ResetJournalRecord | null {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const raw = globalThis.localStorage.getItem(RESET_JOURNAL_STORAGE_KEY);
      if (raw) return JSON.parse(raw) as ResetJournalRecord;
    }
  } catch {
    // Ignore restricted environments
  }
  return null;
}

function writeWindowResetJournal(record: ResetJournalRecord | null): void {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (record) {
        globalThis.localStorage.setItem(RESET_JOURNAL_STORAGE_KEY, JSON.stringify(record));
      } else {
        globalThis.localStorage.removeItem(RESET_JOURNAL_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore restricted environments
  }
}

function clearAppOwnedWindowStorage(): void {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < globalThis.localStorage.length; i++) {
        const k = globalThis.localStorage.key(i);
        if (k && k !== RESET_JOURNAL_STORAGE_KEY && k.startsWith('etsy_ads_')) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        globalThis.localStorage.removeItem(k);
      }
    }
    if (typeof globalThis.sessionStorage !== 'undefined') {
      globalThis.sessionStorage.clear();
    }
  } catch {
    // Ignore restricted environments
  }
}

function extractPreservedSafety(runtime: EngineRuntimeState): PreservedSafetyRestriction {
  const isLocked =
    runtime.safety_lock_active ||
    runtime.status === 'safety_paused' ||
    runtime.status === 'paused_safety';
  return {
    safety_lock_active: isLocked,
    safety_lock_code: isLocked ? (runtime.safety_lock_code ?? 'ACCESS_RESTRICTED') : null,
    safety_block_reason: isLocked
      ? (runtime.safety_block_reason ??
        'Active access restriction preserved across reset. Confirm Etsy access before resuming collection.')
      : null,
    safety_locked_at: isLocked ? (runtime.safety_locked_at ?? nowUtcIso()) : null,
  };
}

/**
 * Computes an exact pre-flight summary of what a reset tier will delete, how many
 * unsynced records exist, and whether an active safety restriction will be preserved.
 */
export async function getResetPreviewSummary(tier: ResetTier): Promise<ResetPreviewSummary> {
  const [diag, runtime, targets, db] = await Promise.all([
    getStorageDiagnostics(),
    getRuntimeState(),
    getAllScanTargets(),
    getDb(),
  ]);

  const syncStates = await db.getAll('sync_sessions');
  const openSyncs = syncStates.filter((s) => s.status !== 'synced' && s.status !== 'closed').length;
  const customTargets = targets.filter((t) => t.is_custom || t.parent_category === 'Custom Targets').length;
  const preservedSafety = extractPreservedSafety(runtime);

  const isDataWipe = tier === 'clear_collection_data' || tier === 'factory_reset';

  return {
    tier,
    will_delete: {
      listings: isDataWipe ? diag.counts.master_listings : 0,
      observations: isDataWipe ? diag.counts.ad_observations : 0,
      page_scans: isDataWipe ? diag.counts.page_scans : 0,
      sessions: isDataWipe ? diag.counts.scan_runs : 0,
      tasks_and_jobs: isDataWipe ? diag.counts.scan_tasks + diag.counts.scan_jobs : 0,
      sync_batches: isDataWipe ? diag.counts.sync_queue : 0,
      logs: isDataWipe ? diag.counts.error_logs : 0,
      custom_targets: tier === 'factory_reset' ? customTargets : 0,
      settings: tier === 'reset_settings' || tier === 'factory_reset',
      credentials: tier === 'factory_reset',
    },
    unsynced_records_count: diag.counts.unsynced_observations,
    has_active_scan_or_tasks:
      runtime.status === 'running' ||
      runtime.status === 'paused' ||
      diag.counts.scan_tasks > 0,
    has_pending_sync_batches: openSyncs > 0,
    safety_lock_will_be_preserved: preservedSafety.safety_lock_active,
    safety_lock_reason: preservedSafety.safety_block_reason,
  };
}

/**
 * Sections 17, 18 & 21: Safe 14-Step Reset & Maintenance Executor.
 *
 * Strictly enforces:
 * 1. Stops scheduler, alarms, scan runner, sync runner, pending tasks, and scanner tab BEFORE touching DB.
 * 2. Closes open IndexedDB connections (`deleteDatabaseSafely`) to prevent blocked deletions.
 * 3. Writes a crash-recovery journal before wiping stores so an interrupted browser restart finishes cleanly.
 * 4. NEVER clears browser cookies, Etsy sessions, history, other extensions, or backend server records.
 * 5. NEVER allows Factory Reset to bypass an active CAPTCHA / HTTP 403 / 429 safety restriction!
 * 6. NEVER auto-starts a scan session after reset (`schedule_mode = 'manual'`, `status = idle | safety_paused`).
 */
export async function executeSafeReset(options: {
  tier: ResetTier;
  confirmed: boolean;
  engine: ScanEngine;
  syncClient: CollectorSyncClient;
  adapter?: BrowserAdapter;
}): Promise<ResetExecutionResult> {
  if (!options.confirmed) {
    throw new Error('Explicit operator confirmation is required before executing a reset.');
  }

  const adapter = options.adapter ?? getBrowserAdapter();
  const steps: string[] = [];
  let blockedConnectionHandled = false;

  const runtimeBefore = await getRuntimeState();
  const settingsBefore = await getSettings();
  const preservedSafety = extractPreservedSafety(runtimeBefore);

  // =========================================================================
  // Tier A: Reset Settings (preserves collected data, targets & credentials!)
  // =========================================================================
  if (options.tier === 'reset_settings') {
    await options.engine.pauseForMaintenance();
    steps.push('stopped_scheduler_and_paused_runners');

    await adapter.clearAllAlarms();
    steps.push('cleared_alarms');

    const freshDefaults = createDefaultSettings();
    const restored = await saveSettings({
      ...freshDefaults,
      // Preserve installation identity & backend connection credentials per Section 17A
      collector_id: settingsBefore.collector_id,
      backend_enabled: settingsBefore.backend_enabled,
      backend_base_url: settingsBefore.backend_base_url,
      backend_api_token: settingsBefore.backend_api_token,
      first_run_pending: false,
    });
    steps.push('restored_default_settings_preserved_data_and_credentials');

    await saveRuntimeState({
      ...preservedSafety,
      status: preservedSafety.safety_lock_active
        ? 'safety_paused'
        : runtimeBefore.status === 'running'
          ? 'paused'
          : runtimeBefore.status,
      last_reset_at: nowUtcIso(),
    });

    await appendLog(
      'info',
      'maintenance',
      'RESET_SETTINGS_COMPLETED',
      'Restored default collection settings while preserving collected data, scan targets, and backend credentials.'
    );

    options.engine.resumeAfterMaintenance();
    await options.engine.ensureMaintenanceAlarmsOnly();
    // The alarms were cleared above; a sync that waits for its next try needs its own back.
    await options.syncClient.resumeIfNeeded();

    return {
      ok: true,
      tier: 'reset_settings',
      completed_at: nowUtcIso(),
      new_collector_id: restored.collector_id,
      blocked_connection_handled: false,
      preserved_safety_lock: preservedSafety.safety_lock_active,
      recovered_from_interrupted_reset: false,
      steps_completed: steps,
    };
  }

  // =========================================================================
  // Shared Shutdown Sequence (Steps 5–10 of Section 18) for Clear Data & Factory Reset
  // =========================================================================
  const journal: ResetJournalRecord = {
    tier: options.tier,
    started_at: nowUtcIso(),
    step: 'quiescing_workers',
    preserved_safety: preservedSafety,
  };
  await adapter.setLocalStorage(RESET_JOURNAL_STORAGE_KEY, journal);
  writeWindowResetJournal(journal);

  try {
    // Steps 5, 6, 8, 9: Stop scheduler alarms, stop scan runner, cancel pending tasks, close scanner tab
    await adapter.clearAllAlarms();
    steps.push('stopped_scheduler_alarms');

    await options.engine.quiesceForReset();
    steps.push('stopped_scan_runner_cancelled_tasks_closed_scan_tab');

    // Step 7: Stop sync runner and await any in-flight HTTP upload
    await options.syncClient.quiesceForReset();
    steps.push('stopped_sync_runner');

    // =======================================================================
    // Tier B: Clear Collection Data (preserves user settings, targets & connection!)
    // =======================================================================
    if (options.tier === 'clear_collection_data') {
      journal.step = 'clearing_collection_stores';
      await adapter.setLocalStorage(RESET_JOURNAL_STORAGE_KEY, journal);
      writeWindowResetJournal(journal);

      const db = await getDb();
      const targetsBefore = await getAllScanTargets();

      const tx = db.transaction(
        [
          'master_listings',
          'ad_observations',
          'page_scans',
          'daily_unique_listings',
          'daily_rollups',
          'run_unique_index',
          'scan_runs',
          'scan_jobs',
          'scan_tasks',
          'sync_queue',
          'sync_sessions',
          'kv_state',
          'error_logs',
          'scan_targets',
        ],
        'readwrite'
      );

      await Promise.all([
        tx.objectStore('master_listings').clear(),
        tx.objectStore('ad_observations').clear(),
        tx.objectStore('page_scans').clear(),
        tx.objectStore('daily_unique_listings').clear(),
        tx.objectStore('daily_rollups').clear(),
        tx.objectStore('run_unique_index').clear(),
        tx.objectStore('scan_runs').clear(),
        tx.objectStore('scan_jobs').clear(),
        tx.objectStore('scan_tasks').clear(),
        tx.objectStore('sync_queue').clear(),
        tx.objectStore('sync_sessions').clear(),
        tx.objectStore('kv_state').delete('sync_job'),
        tx.objectStore('error_logs').clear(),
      ]);

      // Reset cumulative statistics, checkpoints, and adaptive history on configured targets while keeping user's target configs!
      const tStore = tx.objectStore('scan_targets');
      for (const t of targetsBefore) {
        await tStore.put({
          ...t,
          adaptive_allocated_pages: null,
          detected_available_pages: null,
          current_page: 0,
          last_successful_page: 0,
          next_page: t.start_page ?? 1,
          last_status: 'idle',
          last_stop_reason: null,
          last_scanned_at: null,
          next_scheduled_at: null,
          raw_ads_collected: 0,
          unique_ads_collected: 0,
          new_listings_collected: 0,
          listings_with_image_count: 0,
          image_coverage: 0,
          pages_scanned: 0,
          attempted_pages: 0,
          valid_pages: 0,
          pages_with_ads: 0,
          zero_ads_pages: 0,
          restricted_pages: 0,
          error_pages: 0,
          skipped_pages: 0,
          observed_shops_count: 0,
          duplicate_rate: 0,
          discovery_rate: 0,
          unique_ads_per_page: 0,
          new_listings_per_page: 0,
          avg_scan_duration_ms: 0,
          error_rate: 0,
          target_health: 'untested',
          target_health_score: 100,
          discovery_score: 50,
          adaptive_score: 50,
          consecutive_low_yield: 0,
          consecutive_failures: 0,
          cooldown_until: null,
          last_outcome: null,
          last_error_reason: null,
        });
      }
      await tx.done;
      steps.push('cleared_collection_stores_preserved_targets_and_settings');

      const resetState: EngineRuntimeState = {
        ...createDefaultRuntimeState(),
        ...preservedSafety,
        status: preservedSafety.safety_lock_active ? 'safety_paused' : 'idle',
        last_reset_at: nowUtcIso(),
      };
      await saveRuntimeState(resetState);

      await appendLog(
        'info',
        'maintenance',
        'CLEAR_COLLECTION_DATA_COMPLETED',
        'Cleared all local collection datasets, sessions, queues, and checkpoints while preserving settings, targets, and backend connection.'
      );

      await adapter.removeLocalStorage(RESET_JOURNAL_STORAGE_KEY);
      writeWindowResetJournal(null);

      options.syncClient.resumeAfterReset();
      options.engine.resumeAfterMaintenance();
      await options.engine.ensureMaintenanceAlarmsOnly();

      return {
        ok: true,
        tier: 'clear_collection_data',
        completed_at: nowUtcIso(),
        new_collector_id: settingsBefore.collector_id,
        blocked_connection_handled: false,
        preserved_safety_lock: preservedSafety.safety_lock_active,
        recovered_from_interrupted_reset: false,
        steps_completed: steps,
      };
    }

    // =======================================================================
    // Tier C: Factory Reset (full application-owned wipe + fresh installation identity!)
    // =======================================================================
    journal.step = 'deleting_database_and_storage';
    writeWindowResetJournal(journal);

    // Step 10 & 11: Release IndexedDB connections, delete database, clear extension-owned storage
    const delRes = await deleteDatabaseSafely();
    blockedConnectionHandled = delRes.blockedEncountered;
    steps.push('released_db_connections_and_deleted_indexeddb');

    await adapter.clearExtensionLocalStorage();
    clearAppOwnedWindowStorage();
    // Keep journal transiently in localStorage/adapter until step 12 completes
    await adapter.setLocalStorage(RESET_JOURNAL_STORAGE_KEY, {
      ...journal,
      step: 'reinitializing_defaults',
    });
    writeWindowResetJournal({ ...journal, step: 'reinitializing_defaults' });
    steps.push('cleared_extension_local_and_session_storage');

    // Step 12: Reinitialize latest DB schema, seed default POD targets, generate fresh collector_id,
    // set Idle, Local Only, Auto Collection OFF, Auto Sync OFF, First-Run pending, AND preserve any active safety lock!
    const freshCollectorId = await finalizeCleanFactoryReinit(preservedSafety);
    steps.push('reinitialized_schema_default_targets_fresh_identity');

    await adapter.removeLocalStorage(RESET_JOURNAL_STORAGE_KEY);
    writeWindowResetJournal(null);
    steps.push('cleared_reset_journal_and_verified_idle');

    options.syncClient.resumeAfterReset();
    options.engine.resumeAfterMaintenance();
    // Notice: NO scheduled scan alarms recreated because `schedule_mode = 'manual'` and never auto-starts!

    return {
      ok: true,
      tier: 'factory_reset',
      completed_at: nowUtcIso(),
      new_collector_id: freshCollectorId,
      blocked_connection_handled: blockedConnectionHandled,
      preserved_safety_lock: preservedSafety.safety_lock_active,
      recovered_from_interrupted_reset: false,
      steps_completed: steps,
    };
  } finally {
    options.syncClient.resumeAfterReset();
    options.engine.resumeAfterMaintenance();
  }
}

async function finalizeCleanFactoryReinit(
  preservedSafety: PreservedSafetyRestriction
): Promise<string> {
  await getDb();
  await ensureSeedScanTargets();

  const freshCollectorId = generateId('col');
  const freshSettings = createDefaultSettings();
  await saveSettings({
    ...freshSettings,
    collector_id: freshCollectorId,
    collection_strategy: 'deep_scan',
    default_max_pages_per_target: 250,
    schedule_mode: 'manual', // Automatic Collection OFF by default
    backend_enabled: false, // Local Only by default
    auto_sync_enabled: false, // Automatic Sync OFF by default
    backend_api_token: '',
    first_run_pending: true,
  });

  await saveRuntimeState({
    ...createDefaultRuntimeState(),
    ...preservedSafety,
    status: preservedSafety.safety_lock_active ? 'safety_paused' : 'idle',
    last_reset_at: nowUtcIso(),
  });

  await appendLog(
    preservedSafety.safety_lock_active ? 'safety' : 'info',
    'maintenance',
    'FACTORY_RESET_COMPLETED',
    preservedSafety.safety_lock_active
      ? `Factory Reset completed (new collector_id=${freshCollectorId}). Active safety restriction (${preservedSafety.safety_lock_code}) was preserved per compliance policy.`
      : `Factory Reset completed cleanly (new collector_id=${freshCollectorId}). Reinitialized the database and default POD targets in Idle / Local Only mode.`
  );

  return freshCollectorId;
}

/**
 * Section 18 & 20: Crash Recovery if Browser Closed Mid-Reset.
 * Invoked automatically at the very start of `ScanEngine.initializeAndRecover()`.
 */
export async function recoverInterruptedResetIfNeeded(
  adapter: BrowserAdapter = getBrowserAdapter()
): Promise<boolean> {
  const storedJournal =
    (await adapter.getLocalStorage<ResetJournalRecord>(RESET_JOURNAL_STORAGE_KEY)) ??
    readWindowResetJournal();

  if (!storedJournal) {
    return false;
  }

  await adapter.clearAllAlarms();

  if (storedJournal.tier === 'factory_reset') {
    await deleteDatabaseSafely();
    await adapter.clearExtensionLocalStorage();
    clearAppOwnedWindowStorage();
    await finalizeCleanFactoryReinit(storedJournal.preserved_safety);
  } else if (storedJournal.tier === 'clear_collection_data') {
    const db = await getDb();
    const tx = db.transaction(
      [
        'master_listings',
        'ad_observations',
        'page_scans',
        'daily_unique_listings',
        'daily_rollups',
        'run_unique_index',
        'scan_runs',
        'scan_jobs',
        'scan_tasks',
        'sync_queue',
        'sync_sessions',
        'kv_state',
        'error_logs',
      ],
      'readwrite'
    );
    await Promise.all([
      tx.objectStore('master_listings').clear(),
      tx.objectStore('ad_observations').clear(),
      tx.objectStore('page_scans').clear(),
      tx.objectStore('daily_unique_listings').clear(),
      tx.objectStore('daily_rollups').clear(),
      tx.objectStore('run_unique_index').clear(),
      tx.objectStore('scan_runs').clear(),
      tx.objectStore('scan_jobs').clear(),
      tx.objectStore('scan_tasks').clear(),
      tx.objectStore('sync_queue').clear(),
      tx.objectStore('sync_sessions').clear(),
      tx.objectStore('kv_state').delete('sync_job'),
      tx.objectStore('error_logs').clear(),
    ]);
    await tx.done;

    await saveRuntimeState({
      ...createDefaultRuntimeState(),
      ...storedJournal.preserved_safety,
      status: storedJournal.preserved_safety.safety_lock_active ? 'safety_paused' : 'idle',
      last_reset_at: nowUtcIso(),
    });
  }

  await adapter.removeLocalStorage(RESET_JOURNAL_STORAGE_KEY);
  writeWindowResetJournal(null);
  return true;
}
