import { openDB, deleteDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  AdObservation,
  CollectorLogEntry,
  DailyRollupRecord,
  DailyUniqueListing,
  MasterListing,
  PageScanRecord,
  ScanJob,
  ScanRun,
  ScanTarget,
  ScanTask,
  SyncBatch,
  SyncSession,
  SyncStatus,
} from '../types/schemas';

export const DB_NAME = 'EtsyAdsCollectorDB';
export const DB_VERSION = 4;

export interface KvRecord {
  key: string;
  value: unknown;
  updated_at: string;
}

export interface RunUniqueEntry {
  key: string; // `${run_id}:${listing_id}`
  run_id: string;
  listing_id: string;
  first_observed_at: string;
}

export interface EtsyCollectorDBSchema extends DBSchema {
  scan_targets: {
    key: string;
    value: ScanTarget;
    indexes: {
      by_scan_mode: string;
      by_priority: number;
      by_parent_category: string;
    };
  };
  scan_jobs: {
    key: string;
    value: ScanJob;
    indexes: {
      by_run_id: string;
      by_status: string;
    };
  };
  scan_tasks: {
    key: string;
    value: ScanTask;
    indexes: {
      by_status: string;
      by_run_id: string;
      by_job_id: string;
      by_dedupe_signature: string;
    };
  };
  scan_runs: {
    key: string;
    value: ScanRun;
    indexes: {
      by_report_date: string;
      by_status: string;
    };
  };
  page_scans: {
    key: string; // page_scan_id
    value: PageScanRecord;
    indexes: {
      by_session_id: string;
      by_target_id: string;
      by_report_date: string;
    };
  };
  ad_observations: {
    key: string; // idempotency_key (aliased as observation_id)
    value: AdObservation;
    indexes: {
      by_report_date: string;
      by_listing_id: string;
      by_sync_status: string;
      by_category_id: string;
      by_run_id: string;
      by_page_scan_id: string;
    };
  };
  master_listings: {
    key: string;
    value: MasterListing;
    indexes: {
      by_last_seen_at: string;
      by_sync_status: string;
      by_first_report_date: string;
      by_observed_count: number;
      by_category: string;
    };
  };
  daily_unique_listings: {
    key: string;
    value: DailyUniqueListing;
    indexes: {
      by_report_date: string;
      by_listing_id: string;
    };
  };
  daily_rollups: {
    key: string; // report_date (YYYY-MM-DD)
    value: DailyRollupRecord;
  };
  run_unique_index: {
    key: string; // `${run_id}:${listing_id}`
    value: RunUniqueEntry;
    indexes: {
      by_run_id: string;
    };
  };
  sync_queue: {
    key: string; // `${session_id}#${seq}`
    value: SyncBatch;
    indexes: {
      by_session_id: string;
    };
  };
  sync_sessions: {
    key: string; // session_id
    value: SyncSession;
    indexes: {
      by_status: string;
    };
  };
  error_logs: {
    key: number;
    value: CollectorLogEntry;
    indexes: {
      by_level: string;
      by_timestamp: string;
      by_code: string;
    };
  };
  kv_state: {
    key: string;
    value: KvRecord;
  };
}

let dbPromise: Promise<IDBPDatabase<EtsyCollectorDBSchema>> | null = null;
let backfillPromise: Promise<void> | null = null;

export function createEmptyDailyRollup(reportDate: string): DailyRollupRecord {
  return {
    report_date: reportDate,
    raw_observations: 0,
    daily_unique_ads: 0,
    daily_unique_with_image: 0,
    new_master_listings: 0,
    existing_master_listings: 0,
    duplicate_observations: 0,
    attempted_pages: 0,
    valid_pages: 0,
    pages_with_ads: 0,
    zero_ads_pages: 0,
    extraction_errors: 0,
    restricted_pages: 0,
    skipped_tasks: 0,
    hourly_observations: new Array<number>(24).fill(0),
    hourly_unique_ads: new Array<number>(24).fill(0),
    updated_at: new Date().toISOString(),
  };
}

/**
 * Non-destructive IndexedDB schema upgrade (V1..V3 -> V4) + automatic one-time data backfill.
 */
export async function getDb(): Promise<IDBPDatabase<EtsyCollectorDBSchema>> {
  if (!dbPromise) {
    let upgradedFromLegacy = false;

    dbPromise = openDB<EtsyCollectorDBSchema>(DB_NAME, DB_VERSION, {
      async upgrade(db, oldVersion, _newVersion, transaction) {
        if (oldVersion < 1) {
          const targets = db.createObjectStore('scan_targets', { keyPath: 'id' });
          targets.createIndex('by_scan_mode', 'scan_mode');
          targets.createIndex('by_priority', 'priority');
          targets.createIndex('by_parent_category', 'parent_category');

          const tasks = db.createObjectStore('scan_tasks', { keyPath: 'task_id' });
          tasks.createIndex('by_status', 'status');
          tasks.createIndex('by_run_id', 'run_id');
          tasks.createIndex('by_job_id', 'job_id');
          tasks.createIndex('by_dedupe_signature', 'dedupe_signature');

          const runs = db.createObjectStore('scan_runs', { keyPath: 'run_id' });
          runs.createIndex('by_report_date', 'report_date');
          runs.createIndex('by_status', 'status');

          const obs = db.createObjectStore('ad_observations', {
            keyPath: 'idempotency_key',
          });
          obs.createIndex('by_report_date', 'report_date');
          obs.createIndex('by_listing_id', 'listing_id');
          obs.createIndex('by_sync_status', 'sync_status');
          obs.createIndex('by_category_id', 'category_id');
          obs.createIndex('by_run_id', 'run_id');
          obs.createIndex('by_page_scan_id', 'page_scan_id');

          const listings = db.createObjectStore('master_listings', {
            keyPath: 'listing_id',
          });
          listings.createIndex('by_last_seen_at', 'last_seen_at');
          listings.createIndex('by_sync_status', 'sync_status');
          listings.createIndex('by_first_report_date', 'first_report_date');
          listings.createIndex('by_observed_count', 'observed_count');
          listings.createIndex('by_category', 'categories', { multiEntry: true });

          const daily = db.createObjectStore('daily_unique_listings', {
            keyPath: 'key',
          });
          daily.createIndex('by_report_date', 'report_date');
          daily.createIndex('by_listing_id', 'listing_id');

          const logs = db.createObjectStore('error_logs', {
            keyPath: 'id',
            autoIncrement: true,
          });
          logs.createIndex('by_level', 'level');
          logs.createIndex('by_timestamp', 'timestamp');
          logs.createIndex('by_code', 'code');

          db.createObjectStore('kv_state', { keyPath: 'key' });
        }

        if (oldVersion < 2) {
          if (oldVersion === 1) {
            upgradedFromLegacy = true;
          }

          if (!db.objectStoreNames.contains('scan_jobs')) {
            const jobs = db.createObjectStore('scan_jobs', { keyPath: 'job_id' });
            jobs.createIndex('by_run_id', 'run_id');
            jobs.createIndex('by_status', 'status');
          }

          if (!db.objectStoreNames.contains('daily_rollups')) {
            db.createObjectStore('daily_rollups', { keyPath: 'report_date' });
          }

          if (!db.objectStoreNames.contains('run_unique_index')) {
            const runUniq = db.createObjectStore('run_unique_index', { keyPath: 'key' });
            runUniq.createIndex('by_run_id', 'run_id');
          }

          const targetsStore = transaction.objectStore('scan_targets');
          if (!targetsStore.indexNames.contains('by_parent_category')) {
            targetsStore.createIndex('by_parent_category', 'parent_category');
          }

          const tasksStore = transaction.objectStore('scan_tasks');
          if (!tasksStore.indexNames.contains('by_job_id')) {
            tasksStore.createIndex('by_job_id', 'job_id');
          }

          const masterStore = transaction.objectStore('master_listings');
          if (!masterStore.indexNames.contains('by_observed_count')) {
            masterStore.createIndex('by_observed_count', 'observed_count');
          }
          if (!masterStore.indexNames.contains('by_category')) {
            masterStore.createIndex('by_category', 'categories', { multiEntry: true });
          }

          const logsStore = transaction.objectStore('error_logs');
          if (!logsStore.indexNames.contains('by_code')) {
            logsStore.createIndex('by_code', 'code');
          }
        }

        if (oldVersion < 3) {
          if (oldVersion >= 1) {
            upgradedFromLegacy = true;
          }

          if (!db.objectStoreNames.contains('page_scans')) {
            const pageScans = db.createObjectStore('page_scans', {
              keyPath: 'page_scan_id',
            });
            pageScans.createIndex('by_session_id', 'session_id');
            pageScans.createIndex('by_target_id', 'target_id');
            pageScans.createIndex('by_report_date', 'report_date');
          }

          const obsStore = transaction.objectStore('ad_observations');
          if (!obsStore.indexNames.contains('by_page_scan_id')) {
            obsStore.createIndex('by_page_scan_id', 'page_scan_id');
          }

          const masterStore = transaction.objectStore('master_listings');
          if (!masterStore.indexNames.contains('by_category')) {
            masterStore.createIndex('by_category', 'categories', { multiEntry: true });
          }
        }

        if (oldVersion < 4) {
          // The old queue spoke a protocol that no server had, so nothing in it, and no `synced` label, was ever true.
          if (db.objectStoreNames.contains('sync_queue')) db.deleteObjectStore('sync_queue');
          const queue = db.createObjectStore('sync_queue', { keyPath: 'batch_id' });
          queue.createIndex('by_session_id', 'session_id');
          const sessions = db.createObjectStore('sync_sessions', { keyPath: 'session_id' });
          sessions.createIndex('by_status', 'status');

          const staleLabels: SyncStatus[] = ['synced', 'queued', 'uploading', 'failed', 'retry_scheduled'];
          for (const label of staleLabels) {
            for (const name of ['ad_observations', 'master_listings'] as const) {
              let cursor = await transaction.objectStore(name).index('by_sync_status').openCursor(label);
              while (cursor) {
                await cursor.update({ ...cursor.value, sync_status: 'ready_to_sync' } as never);
                cursor = await cursor.continue();
              }
            }
          }
        }
      },
      blocked() {
        console.warn('[EtsyCollectorDB] Database upgrade blocked by open tab');
      },
      blocking(_currentVersion, _blockedVersion, event) {
        (event.target as IDBDatabase | null)?.close();
        dbPromise = null;
      },
    });

    const db = await dbPromise;
    if (upgradedFromLegacy && !backfillPromise) {
      backfillPromise = runLegacyDataBackfill(db).finally(() => {
        backfillPromise = null;
      });
    }
    if (backfillPromise) {
      await backfillPromise;
    }
    return db;
  }

  const db = await dbPromise;
  if (backfillPromise) {
    await backfillPromise;
  }
  return db;
}

/**
 * Backfills V2 & V3 fields (`daily_rollups`, `run_unique_index`, `primary_image_url`, `image_urls`,
 * `daily_unique_with_image`, `configured_max_pages`, and `local_only` sync state) from V1 / V2 data.
 */
async function runLegacyDataBackfill(
  db: IDBPDatabase<EtsyCollectorDBSchema>
): Promise<void> {
  const markerV3 = await db.get('kv_state', 'v3_migration_completed');
  if (markerV3) return;

  const markerV2 = await db.get('kv_state', 'v2_migration_completed');
  const settingsRec = await db.get('kv_state', 'collector_settings');
  const backendEnabled = Boolean(
    (settingsRec?.value as { backend_enabled?: boolean } | undefined)?.backend_enabled
  );

  const [obsCount, masterCount, runsCount, targetsList] = await Promise.all([
    db.count('ad_observations'),
    db.count('master_listings'),
    db.count('scan_runs'),
    db.getAll('scan_targets'),
  ]);

  const existingBackup = await db.get('kv_state', 'v1_migration_backup_meta');
  if (!existingBackup) {
    await db.put('kv_state', {
      key: 'v1_migration_backup_meta',
      value: {
        migrated_at: new Date().toISOString(),
        v1_counts: {
          ad_observations: obsCount,
          master_listings: masterCount,
          scan_runs: runsCount,
          scan_targets: targetsList.length,
        },
        targets_snapshot: targetsList,
      },
      updated_at: new Date().toISOString(),
    });
  }

  // 1. Backfill targets `configured_max_pages` & V3 checkpoint defaults
  if (targetsList.length > 0) {
    const tTx = db.transaction('scan_targets', 'readwrite');
    let idx = 1;
    for (const t of targetsList) {
      await tTx.store.put({
        ...t,
        sort_order: t.sort_order ?? idx++,
        start_page: t.start_page ?? 1,
        current_page: t.current_page ?? 0,
        last_successful_page: t.last_successful_page ?? 0,
        next_page: t.next_page ?? 1,
        last_status: t.last_status ?? 'idle',
        last_stop_reason: t.last_stop_reason ?? null,
        listings_with_image_count: t.listings_with_image_count ?? 0,
        image_coverage: t.image_coverage ?? 0,
        configured_max_pages: t.configured_max_pages ?? t.max_pages ?? 250,
        valid_pages: t.valid_pages ?? t.pages_scanned ?? 0,
        attempted_pages: t.attempted_pages ?? t.pages_scanned ?? 0,
        discovery_score: t.discovery_score ?? t.adaptive_score ?? 50,
      });
    }
    await tTx.done;
  }

  // 2. Normalize master_listings image fields (`primary_image_url`, `image_urls`) & track which IDs have valid images
  const targetSyncStatus = backendEnabled ? 'ready_to_sync' : 'local_only';
  const listingIdsWithImage = new Set<string>();

  const mTx = db.transaction('master_listings', 'readwrite');
  let mCursor = await mTx.store.openCursor();
  while (mCursor) {
    const m = mCursor.value;
    const primary = m.primary_image_url ?? m.image_url ?? m.image_urls?.[0] ?? null;
    if (primary) {
      listingIdsWithImage.add(m.listing_id);
    }
    const imageUrls =
      Array.isArray(m.image_urls) && m.image_urls.length > 0
        ? m.image_urls
        : primary
          ? [primary]
          : [];
    await mCursor.update({
      ...m,
      primary_image_url: primary,
      image_url: primary,
      image_urls: imageUrls,
      metadata_source: m.metadata_source ?? 'captured_card',
      observed_days_count:
        m.observed_days_count ??
        (m.last_report_date !== m.first_report_date ? 2 : 1),
      sync_status: m.sync_status === 'pending' ? targetSyncStatus : m.sync_status,
    });
    mCursor = await mCursor.continue();
  }
  await mTx.done;

  // 3. If upgrading directly from V1 (`!markerV2`), perform full `daily_rollups` & `run_unique_index` backfill
  if (!markerV2) {
    const rollupsByDate = new Map<string, DailyRollupRecord>();
    const hourlySeenByDate = new Map<string, Array<Set<string>>>();
    const runUniqueCounts = new Map<string, number>();

    const obsTx = db.transaction(['ad_observations', 'run_unique_index'], 'readwrite');
    let cursor = await obsTx.objectStore('ad_observations').openCursor();
    const runUniqueStore = obsTx.objectStore('run_unique_index');

    while (cursor) {
      const obs = cursor.value;
      const date = obs.report_date;
      let rollup = rollupsByDate.get(date);
      if (!rollup) {
        rollup = createEmptyDailyRollup(date);
        rollupsByDate.set(date, rollup);
        hourlySeenByDate.set(
          date,
          Array.from({ length: 24 }, () => new Set<string>())
        );
      }

      rollup.raw_observations += 1;
      const h = obs.report_hour >= 0 && obs.report_hour < 24 ? obs.report_hour : 0;
      rollup.hourly_observations[h] = (rollup.hourly_observations[h] ?? 0) + 1;
      hourlySeenByDate.get(date)?.[h]?.add(obs.listing_id);

      const ruKey = `${obs.run_id}:${obs.listing_id}`;
      const existingRu = await runUniqueStore.get(ruKey);
      if (!existingRu) {
        await runUniqueStore.put({
          key: ruKey,
          run_id: obs.run_id,
          listing_id: obs.listing_id,
          first_observed_at: obs.observed_at,
        });
        runUniqueCounts.set(obs.run_id, (runUniqueCounts.get(obs.run_id) ?? 0) + 1);
      }

      const nextSync = obs.sync_status === 'pending' ? targetSyncStatus : obs.sync_status;
      await cursor.update({
        ...obs,
        observation_id: obs.observation_id ?? obs.idempotency_key,
        session_id: obs.session_id ?? obs.run_id,
        page_scan_id: obs.page_scan_id ?? `${obs.run_id}:${obs.task_id}`,
        evidence: obs.evidence ?? obs.ad_detection_evidence,
        sync_status: nextSync,
      });
      cursor = await cursor.continue();
    }
    await obsTx.done;

    const dailyTx = db.transaction('daily_unique_listings', 'readwrite');
    let dCursor = await dailyTx.store.openCursor();
    while (dCursor) {
      const u = dCursor.value;
      let rollup = rollupsByDate.get(u.report_date);
      if (!rollup) {
        rollup = createEmptyDailyRollup(u.report_date);
        rollupsByDate.set(u.report_date, rollup);
      }
      const hasImg = u.has_image || listingIdsWithImage.has(u.listing_id);
      rollup.daily_unique_ads += 1;
      if (hasImg) rollup.daily_unique_with_image += 1;
      if (u.is_new_to_system) {
        rollup.new_master_listings += 1;
      } else {
        rollup.existing_master_listings += 1;
      }
      if (hasImg !== u.has_image) {
        await dCursor.update({ ...u, has_image: hasImg });
      }
      dCursor = await dCursor.continue();
    }
    await dailyTx.done;

    const runTx = db.transaction('scan_runs', 'readwrite');
    let rCursor = await runTx.store.openCursor();
    while (rCursor) {
      const r = rCursor.value;
      const trueRoundUnique = runUniqueCounts.get(r.run_id) ?? r.unique_ads_found;
      const dailyAdditions = r.daily_new_additions || r.unique_ads_found;

      const rollup = rollupsByDate.get(r.report_date);
      if (rollup) {
        rollup.valid_pages += r.pages_scanned;
        rollup.attempted_pages += r.pages_scanned + (r.tasks_failed ?? 0);
      }

      await rCursor.update({
        ...r,
        round_unique_ads: trueRoundUnique,
        daily_new_additions: dailyAdditions,
        unique_ads_found: trueRoundUnique,
        valid_pages: r.valid_pages || r.pages_scanned,
        attempted_pages: r.attempted_pages || r.pages_scanned + (r.tasks_failed ?? 0),
        sync_status: r.sync_status === 'pending' ? targetSyncStatus : r.sync_status,
      });
      rCursor = await rCursor.continue();
    }
    await runTx.done;

    if (rollupsByDate.size > 0) {
      const rollTx = db.transaction('daily_rollups', 'readwrite');
      for (const [date, rollup] of rollupsByDate.entries()) {
        rollup.duplicate_observations = Math.max(
          0,
          rollup.raw_observations - rollup.daily_unique_ads
        );
        const seenArr = hourlySeenByDate.get(date);
        if (seenArr) {
          rollup.hourly_unique_ads = seenArr.map((s) => s.size);
        }
        await rollTx.store.put(rollup);
      }
      await rollTx.done;
    }

    await db.put('kv_state', {
      key: 'v2_migration_completed',
      value: { completed_at: new Date().toISOString() },
      updated_at: new Date().toISOString(),
    });
  } else {
    // Upgrading from V2 -> V3: ensure `daily_unique_with_image` is populated on existing rollups
    const rollups = await db.getAll('daily_rollups');
    if (rollups.length > 0) {
      const rollTx = db.transaction('daily_rollups', 'readwrite');
      for (const r of rollups) {
        if (typeof r.daily_unique_with_image !== 'number') {
          await rollTx.store.put({
            ...r,
            daily_unique_with_image: 0,
          });
        }
      }
      await rollTx.done;
    }
  }

  await db.put('kv_state', {
    key: 'v3_migration_completed',
    value: { completed_at: new Date().toISOString() },
    updated_at: new Date().toISOString(),
  });
}

export async function closeDb(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
}

/**
 * Safely deletes the IndexedDB database after releasing open connections,
 * detecting and handling `blocked` callbacks cleanly.
 */
export async function deleteDatabaseSafely(): Promise<{ blockedEncountered: boolean }> {
  await closeDb();
  let blockedEncountered = false;
  await deleteDB(DB_NAME, {
    blocked() {
      blockedEncountered = true;
    },
  });
  return { blockedEncountered };
}

export async function resetDatabaseForTesting(): Promise<void> {
  await deleteDatabaseSafely();
}
