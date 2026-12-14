import { openDB, deleteDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  AdObservation,
  CollectorLogEntry,
  DailyUniqueListing,
  MasterListing,
  ScanRun,
  ScanTarget,
  ScanTask,
  SyncBatch,
} from '../types/schemas';

export const DB_NAME = 'EtsyAdsCollectorDB';
export const DB_VERSION = 1;

export interface KvRecord {
  key: string;
  value: unknown;
  updated_at: string;
}

export interface EtsyCollectorDBSchema extends DBSchema {
  scan_targets: {
    key: string;
    value: ScanTarget;
    indexes: {
      by_scan_mode: string;
      by_priority: number;
    };
  };
  scan_tasks: {
    key: string;
    value: ScanTask;
    indexes: {
      by_status: string;
      by_run_id: string;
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
  ad_observations: {
    key: string;
    value: AdObservation;
    indexes: {
      by_report_date: string;
      by_listing_id: string;
      by_sync_status: string;
      by_category_id: string;
      by_run_id: string;
    };
  };
  master_listings: {
    key: string;
    value: MasterListing;
    indexes: {
      by_last_seen_at: string;
      by_sync_status: string;
      by_first_report_date: string;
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
  sync_queue: {
    key: string;
    value: SyncBatch;
    indexes: {
      by_status: string;
      by_next_retry_at: string;
    };
  };
  error_logs: {
    key: number;
    value: CollectorLogEntry;
    indexes: {
      by_level: string;
      by_timestamp: string;
    };
  };
  kv_state: {
    key: string;
    value: KvRecord;
  };
}

let dbPromise: Promise<IDBPDatabase<EtsyCollectorDBSchema>> | null = null;

export function getDb(): Promise<IDBPDatabase<EtsyCollectorDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<EtsyCollectorDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          const targets = db.createObjectStore('scan_targets', { keyPath: 'id' });
          targets.createIndex('by_scan_mode', 'scan_mode');
          targets.createIndex('by_priority', 'priority');

          const tasks = db.createObjectStore('scan_tasks', { keyPath: 'task_id' });
          tasks.createIndex('by_status', 'status');
          tasks.createIndex('by_run_id', 'run_id');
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

          const listings = db.createObjectStore('master_listings', {
            keyPath: 'listing_id',
          });
          listings.createIndex('by_last_seen_at', 'last_seen_at');
          listings.createIndex('by_sync_status', 'sync_status');
          listings.createIndex('by_first_report_date', 'first_report_date');

          const daily = db.createObjectStore('daily_unique_listings', {
            keyPath: 'key',
          });
          daily.createIndex('by_report_date', 'report_date');
          daily.createIndex('by_listing_id', 'listing_id');

          const sync = db.createObjectStore('sync_queue', { keyPath: 'batch_id' });
          sync.createIndex('by_status', 'status');
          sync.createIndex('by_next_retry_at', 'next_retry_at');

          const logs = db.createObjectStore('error_logs', {
            keyPath: 'id',
            autoIncrement: true,
          });
          logs.createIndex('by_level', 'level');
          logs.createIndex('by_timestamp', 'timestamp');

          db.createObjectStore('kv_state', { keyPath: 'key' });
        }
      },
      blocked() {
        console.warn('[EtsyCollectorDB] Database upgrade blocked by open tab');
      },
      blocking() {
        // Close stale connection if another context initiates a newer schema migration
        void closeDb();
      },
    });
  }
  return dbPromise;
}

export async function closeDb(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
}

export async function resetDatabaseForTesting(): Promise<void> {
  await closeDb();
  await deleteDB(DB_NAME);
}
