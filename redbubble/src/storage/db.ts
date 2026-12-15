import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  ActivityLogEntry,
  CollectionSession,
  RankingObservation,
  ScheduleJobConfig,
  SyncBatch,
  SyncState,
} from '../types/models';

export const DB_NAME = 'merch-collector-db';
export const DB_VERSION = 3;

export interface MetaRecord {
  key: string;
  value: unknown;
}

export interface MerchCollectorDBSchema extends DBSchema {
  sessions: {
    key: string;
    value: CollectionSession;
    indexes: {
      by_started_at: string;
      by_status: string;
    };
  };
  observations: {
    key: [string, number, number];
    value: RankingObservation;
    indexes: {
      by_snapshot: string;
      by_snapshot_page: [string, number];
      by_snapshot_work: [string, string];
    };
  };
  logs: {
    key: number;
    value: ActivityLogEntry;
    indexes: {
      by_snapshot: string;
      by_timestamp: string;
    };
  };
  meta: {
    key: string;
    value: MetaRecord;
  };
  schedules: {
    key: string;
    value: ScheduleJobConfig;
    indexes: {
      by_updated_at: string;
    };
  };
  /** One row per snapshot that was ever sent or queued (src/sync). */
  sync_sessions: {
    key: string;
    value: SyncState;
  };
  /** The outbox: the exact bytes of every batch until the server confirmed the snapshot. */
  sync_queue: {
    key: [string, number];
    value: SyncBatch;
    indexes: {
      by_snapshot: string;
    };
  };
}

let dbPromise: Promise<IDBPDatabase<MerchCollectorDBSchema>> | null = null;

export function getDB(): Promise<IDBPDatabase<MerchCollectorDBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<MerchCollectorDBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('sessions')) {
          const sessionStore = db.createObjectStore('sessions', {
            keyPath: 'snapshot_id',
          });
          sessionStore.createIndex('by_started_at', 'started_at');
          sessionStore.createIndex('by_status', 'status');
        }

        if (!db.objectStoreNames.contains('observations')) {
          const obsStore = db.createObjectStore('observations', {
            keyPath: ['snapshot_id', 'page', 'position'],
          });
          obsStore.createIndex('by_snapshot', 'snapshot_id');
          obsStore.createIndex('by_snapshot_page', ['snapshot_id', 'page']);
          obsStore.createIndex('by_snapshot_work', ['snapshot_id', 'work_id']);
        }

        if (!db.objectStoreNames.contains('logs')) {
          const logStore = db.createObjectStore('logs', {
            keyPath: 'id',
            autoIncrement: true,
          });
          logStore.createIndex('by_snapshot', 'snapshot_id');
          logStore.createIndex('by_timestamp', 'timestamp');
        }

        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }

        if (!db.objectStoreNames.contains('schedules')) {
          const schedStore = db.createObjectStore('schedules', {
            keyPath: 'id',
          });
          schedStore.createIndex('by_updated_at', 'updated_at');
        }

        // v3: sync with Merch Research.
        if (!db.objectStoreNames.contains('sync_sessions')) {
          db.createObjectStore('sync_sessions', { keyPath: 'snapshot_id' });
        }
        if (!db.objectStoreNames.contains('sync_queue')) {
          const queue = db.createObjectStore('sync_queue', {
            keyPath: ['snapshot_id', 'seq'],
          });
          queue.createIndex('by_snapshot', 'snapshot_id');
        }
      },
    });
  }
  return dbPromise;
}

export async function resetDBForTests(): Promise<void> {
  if (dbPromise) {
    const db = await dbPromise;
    db.close();
    dbPromise = null;
  }
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}
