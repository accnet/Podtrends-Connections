import type {
  StorageDiagnostics,
  SyncBacklogBreakdown,
} from '../storage/repositories';
import type {
  ResetExecutionResult,
  ResetPreviewSummary,
  ResetTier,
} from '../storage/reset-manager';
import type {
  CollectorLogEntry,
  CollectorSettings,
  DailyStatsSummary,
  EngineRuntimeState,
  FeasibilityAssessment,
  LogLevel,
  MasterListing,
  PageScanRecord,
  ScanJob,
  ScanMode,
  ScanRun,
  ScanTarget,
  ScanTargetInput,
  ScanTask,
  SyncBatch,
  TaskStatus,
} from '../types/schemas';

export type RuntimeCommand =
  | { type: 'GET_OVERVIEW_SNAPSHOT' }
  | {
      type: 'START_SCAN';
      modeFilter?: 'all' | ScanMode;
      targetIds?: string[];
    }
  | { type: 'PAUSE_SCAN' }
  | { type: 'RESUME_SCAN'; acknowledgeSafety?: boolean }
  | { type: 'ACKNOWLEDGE_SAFETY_LOCK'; resumeNow?: boolean }
  | { type: 'STOP_SCAN' }
  | { type: 'GET_TARGETS' }
  | { type: 'UPSERT_TARGET'; target: ScanTargetInput }
  | {
      type: 'BULK_UPDATE_TARGETS';
      ids: string[];
      patch: {
        enabled?: boolean;
        configured_max_pages?: number;
        priority?: number;
        scan_mode?: ScanMode;
      };
    }
  | { type: 'RESTORE_DEFAULT_TARGETS' }
  | { type: 'REORDER_TARGET'; id: string; direction: 'up' | 'down' }
  | { type: 'DELETE_TARGET'; id: string }
  | { type: 'IMPORT_TARGETS'; targets: unknown[]; replaceExisting?: boolean }
  | { type: 'GET_TARGET_DIAGNOSTICS'; targetId: string }
  | {
      type: 'GET_TASKS';
      status?: TaskStatus;
      runId?: string;
      activeFocusOnly?: boolean;
      offset?: number;
      limit?: number;
    }
  | {
      type: 'QUERY_LISTINGS';
      search?: string;
      categoryId?: string;
      sessionId?: string;
      reportDate?: string;
      missingImagesOnly?: boolean;
      sortMode?: string;
      syncStatus?: string;
      listingState?: 'all' | 'new_today' | 'multi_day' | 'newly_discovered';
      offset?: number;
      limit?: number;
    }
  | { type: 'GET_RUNS'; limit?: number }
  | { type: 'GET_RUN_DETAILS'; runId: string }
  | { type: 'GET_SYNC_STATE' }
  | { type: 'TRIGGER_SYNC_NOW' }
  | {
      type: 'TRIGGER_EXPORT';
      reportDate?: string;
      startDate?: string;
      endDate?: string;
      format?: 'zip' | 'csv' | 'json';
      singleFile?:
        | 'listings'
        | 'observations'
        | 'page_scans'
        | 'sessions'
        | 'runs'
        | 'categories'
        | 'errors'
        | 'diagnostics';
    }
  | {
      type: 'GET_LOGS';
      level?: LogLevel;
      search?: string;
      roundNumber?: number;
      targetId?: string;
      code?: string;
      limit?: number;
    }
  | { type: 'CLEAR_LOGS' }
  | { type: 'GET_SETTINGS' }
  | { type: 'SAVE_SETTINGS'; settings: Partial<CollectorSettings> }
  | { type: 'RUN_RETENTION_CLEANUP' }
  | { type: 'GET_RESET_PREVIEW'; tier: ResetTier }
  | { type: 'EXECUTE_RESET'; tier: ResetTier; confirmed: boolean };

export interface OverviewSnapshot {
  runtime: EngineRuntimeState;
  settings: CollectorSettings;
  dailyStats: DailyStatsSummary;
  feasibility: FeasibilityAssessment;
  queueCounts: Record<TaskStatus, number>;
  pendingSyncCount: number;
  syncBacklog: SyncBacklogBreakdown;
  targets: ScanTarget[];
  recentRuns: ScanRun[];
  activeJobs: ScanJob[];
  recentIssues: CollectorLogEntry[];
  storage: StorageDiagnostics;
}

export interface SyncStateSnapshot {
  pendingObservations: number;
  backlog: SyncBacklogBreakdown;
  batches: SyncBatch[];
  runtime: EngineRuntimeState;
  settings: CollectorSettings;
}

export interface RunDetailsSnapshot {
  run: ScanRun | null;
  jobs: ScanJob[];
  tasks: ScanTask[];
  pageScans: PageScanRecord[];
  logs: CollectorLogEntry[];
}

export interface TargetDiagnosticsSnapshot {
  target: ScanTarget | null;
  effectiveMaxPages: number;
  recentTasks: ScanTask[];
  recentPageScans: PageScanRecord[];
  recentLogs: CollectorLogEntry[];
}

export interface ListingsQueryResult {
  items: MasterListing[];
  total: number;
}

export type { ResetExecutionResult, ResetPreviewSummary, ResetTier };

export type RuntimeResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export type LogsListResult = CollectorLogEntry[];
export type TasksListResult = ScanTask[];
