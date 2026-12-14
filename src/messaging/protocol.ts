import type {
  CollectorLogEntry,
  CollectorSettings,
  DailyStatsSummary,
  EngineRuntimeState,
  LogLevel,
  MasterListing,
  ScanRun,
  ScanTarget,
  ScanTask,
  SyncBatch,
  TaskStatus,
} from '../types/schemas';
import type { StorageDiagnostics } from '../storage/repositories';

export type RuntimeCommand =
  | { type: 'GET_OVERVIEW_SNAPSHOT' }
  | {
      type: 'START_SCAN';
      modeFilter?: 'all' | 'discovery' | 'tracking';
    }
  | { type: 'PAUSE_SCAN' }
  | { type: 'RESUME_SCAN'; acknowledgeSafety?: boolean }
  | { type: 'STOP_SCAN' }
  | { type: 'GET_TARGETS' }
  | { type: 'UPSERT_TARGET'; target: ScanTarget }
  | { type: 'DELETE_TARGET'; id: string }
  | { type: 'IMPORT_TARGETS'; targets: unknown[]; replaceExisting?: boolean }
  | { type: 'GET_TASKS'; status?: TaskStatus; limit?: number }
  | {
      type: 'QUERY_LISTINGS';
      search?: string;
      categoryId?: string;
      sortMode?: string;
      syncStatus?: string;
      offset?: number;
      limit?: number;
    }
  | { type: 'GET_RUNS'; limit?: number }
  | { type: 'GET_SYNC_STATE' }
  | { type: 'TRIGGER_SYNC_NOW' }
  | {
      type: 'TRIGGER_EXPORT';
      reportDate?: string;
      format?: 'zip' | 'csv' | 'json';
      singleFile?: 'listings' | 'observations' | 'runs' | 'categories' | 'errors';
    }
  | { type: 'GET_LOGS'; level?: LogLevel; limit?: number }
  | { type: 'CLEAR_LOGS' }
  | { type: 'GET_SETTINGS' }
  | { type: 'SAVE_SETTINGS'; settings: Partial<CollectorSettings> }
  | { type: 'RUN_RETENTION_CLEANUP' };

export interface OverviewSnapshot {
  runtime: EngineRuntimeState;
  settings: CollectorSettings;
  dailyStats: DailyStatsSummary;
  queueCounts: Record<TaskStatus, number>;
  pendingSyncCount: number;
  targets: ScanTarget[];
  recentRuns: ScanRun[];
  storage: StorageDiagnostics;
}

export interface SyncStateSnapshot {
  pendingObservations: number;
  batches: SyncBatch[];
  runtime: EngineRuntimeState;
  settings: CollectorSettings;
}

export interface ListingsQueryResult {
  items: MasterListing[];
  total: number;
}

export type RuntimeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export type LogsListResult = CollectorLogEntry[];
export type TasksListResult = ScanTask[];
