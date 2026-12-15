import { computeEffectiveMaxPages } from '../engine/adaptive-discovery';
import { evaluateCollectionFeasibility } from '../engine/feasibility';
import type { ScanEngine } from '../engine/scan-engine';
import { triggerExportDownload } from '../pipeline/exporter';
import {
  executeSafeReset,
  getResetPreviewSummary,
} from '../storage/reset-manager';
import {
  applyCorePodPreset,
  bulkUpdateScanTargets,
  clearLogs,
  deleteScanTarget,
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getJobsForRun,
  getPageScans,
  getPendingSyncCount,
  getRecentLogs,
  getRecentScanRuns,
  getRuntimeState,
  getScanRun,
  getScanTasks,
  getSettings,
  getStorageDiagnostics,
  getSyncBacklogBreakdown,
  getTaskQueueCounts,
  importScanTargets,
  pruneRetentionData,
  queryMasterListings,
  reorderScanTarget,
  restoreDefaultScanTargets,
  saveSettings,
  upsertScanTarget,
} from '../storage/repositories';
import type { CollectorSyncClient } from '../sync/sync-client';
import { getSyncConnection, getSyncJob, listSyncSessions } from '../sync/sync-store';
import { getTodayReportDate } from '../utils/time';
import type {
  OverviewSnapshot,
  RunDetailsSnapshot,
  RuntimeCommand,
  RuntimeResponse,
  SyncStateSnapshot,
  TargetDiagnosticsSnapshot,
} from './protocol';

export async function buildOverviewSnapshot(): Promise<OverviewSnapshot> {
  await ensureSeedScanTargets();
  const settings = await getSettings();
  const reportDate = getTodayReportDate(settings.reporting_timezone);

  const [
    runtime,
    dailyStats,
    queueCounts,
    pendingSyncCount,
    syncBacklog,
    targets,
    recentRuns,
    recentLogs,
    storage,
  ] = await Promise.all([
    getRuntimeState(),
    getDailyStatsSummary(reportDate),
    getTaskQueueCounts(),
    getPendingSyncCount(),
    getSyncBacklogBreakdown(),
    getAllScanTargets(),
    getRecentScanRuns(20),
    getRecentLogs({ limit: 40 }),
    getStorageDiagnostics(),
  ]);

  const activeRunId = runtime.active_run_id ?? recentRuns[0]?.run_id ?? null;
  const activeJobs = activeRunId ? await getJobsForRun(activeRunId) : [];

  const feasibility = evaluateCollectionFeasibility(settings, dailyStats, targets);
  const recentIssues = recentLogs
    .filter((l) => l.level === 'safety' || l.level === 'error' || l.level === 'warn')
    .slice(0, 8);

  return {
    runtime,
    settings,
    dailyStats,
    feasibility,
    queueCounts,
    pendingSyncCount,
    syncBacklog,
    targets,
    recentRuns,
    activeJobs,
    recentIssues,
    storage,
  };
}

export function createCommandDispatcher(
  engine: ScanEngine,
  syncClient: CollectorSyncClient
) {
  return async (rawMessage: unknown): Promise<RuntimeResponse | undefined> => {
    const cmd = rawMessage as RuntimeCommand | null;
    if (!cmd || typeof cmd !== 'object' || !('type' in cmd)) {
      return undefined;
    }

    try {
      switch (cmd.type) {
        case 'GET_OVERVIEW_SNAPSHOT':
          return { ok: true, data: await buildOverviewSnapshot() };

        case 'START_SCAN': {
          const res = await engine.startScan({
            trigger: 'manual',
            modeFilter: cmd.modeFilter ?? 'all',
            targetIds: cmd.targetIds,
          });
          if (!res.ok) return { ok: false, error: res.message };
          return { ok: true, data: res };
        }

        case 'PAUSE_SCAN':
          await engine.pauseScan('Paused manually by operator');
          return { ok: true, data: { paused: true } };

        case 'RESUME_SCAN': {
          const res = await engine.resumeScan(Boolean(cmd.acknowledgeSafety));
          if (!res.ok) return { ok: false, error: res.message };
          return { ok: true, data: res };
        }

        case 'ACKNOWLEDGE_SAFETY_LOCK': {
          const res = await engine.acknowledgeSafetyLock(Boolean(cmd.resumeNow));
          if (!res.ok) return { ok: false, error: res.message };
          return { ok: true, data: res };
        }

        case 'SHOW_BLOCKED_PAGE':
          await engine.showBlockedPage();
          return { ok: true, data: { shown: true } };

        case 'STOP_SCAN':
          await engine.stopScan('Stopped manually by operator');
          return { ok: true, data: { stopped: true } };

        case 'GET_TARGETS':
          return { ok: true, data: await ensureSeedScanTargets() };

        case 'UPSERT_TARGET':
          return { ok: true, data: await upsertScanTarget(cmd.target) };

        case 'BULK_UPDATE_TARGETS': {
          const count = await bulkUpdateScanTargets(cmd.ids, cmd.patch);
          return { ok: true, data: { updated: count } };
        }

        case 'RESTORE_DEFAULT_TARGETS':
          return { ok: true, data: await restoreDefaultScanTargets() };

        case 'APPLY_CORE_POD_PRESET':
          return { ok: true, data: await applyCorePodPreset() };

        case 'REORDER_TARGET':
          return {
            ok: true,
            data: await reorderScanTarget(cmd.id, cmd.direction),
          };

        case 'DELETE_TARGET':
          await deleteScanTarget(cmd.id);
          return { ok: true, data: { deleted: cmd.id } };

        case 'IMPORT_TARGETS':
          return {
            ok: true,
            data: await importScanTargets(cmd.targets, cmd.replaceExisting),
          };

        case 'GET_TARGET_DIAGNOSTICS': {
          const [targets, settings, allTasks, pageScans, logs] = await Promise.all([
            getAllScanTargets(),
            getSettings(),
            getScanTasks({ limit: 400 }),
            getPageScans({ targetId: cmd.targetId, limit: 30 }),
            getRecentLogs({ targetId: cmd.targetId, limit: 30 }),
          ]);
          const target = targets.find((t) => t.id === cmd.targetId) ?? null;
          const recentTasks = allTasks
            .filter((t) => t.category_id === cmd.targetId)
            .slice(0, 25);
          const snap: TargetDiagnosticsSnapshot = {
            target,
            effectiveMaxPages: target
              ? computeEffectiveMaxPages(target, settings)
              : 0,
            recentTasks,
            recentPageScans: pageScans,
            recentLogs: logs,
          };
          return { ok: true, data: snap };
        }

        case 'GET_TASKS':
          return {
            ok: true,
            data: await getScanTasks({
              status: cmd.status,
              runId: cmd.runId,
              activeFocusOnly: cmd.activeFocusOnly,
              offset: cmd.offset,
              limit: cmd.limit ?? 200,
            }),
          };

        case 'QUERY_LISTINGS': {
          const settings = await getSettings();
          const today = getTodayReportDate(settings.reporting_timezone);
          return {
            ok: true,
            data: await queryMasterListings({
              search: cmd.search,
              categoryId: cmd.categoryId,
              sessionId: cmd.sessionId,
              reportDate: cmd.reportDate,
              missingImagesOnly: cmd.missingImagesOnly,
              sortMode: cmd.sortMode,
              syncStatus: cmd.syncStatus,
              listingState: cmd.listingState,
              todayReportDate: today,
              offset: cmd.offset,
              limit: cmd.limit,
            }),
          };
        }

        case 'GET_RUNS':
          return { ok: true, data: await getRecentScanRuns(cmd.limit ?? 100) };

        case 'GET_RUN_DETAILS': {
          const [run, jobs, tasks, pageScans, logs] = await Promise.all([
            getScanRun(cmd.runId),
            getJobsForRun(cmd.runId),
            getScanTasks({ runId: cmd.runId, limit: 500 }),
            getPageScans({ sessionId: cmd.runId, limit: 500 }),
            getRecentLogs({ limit: 200 }),
          ]);
          const runLogs = logs.filter((l) => l.run_id === cmd.runId);
          const detail: RunDetailsSnapshot = {
            run: run ?? null,
            jobs,
            tasks,
            pageScans,
            logs: runLogs,
          };
          return { ok: true, data: detail };
        }

        case 'GET_SYNC_STATE': {
          const [backlog, sessions, job, connection] = await Promise.all([
            getSyncBacklogBreakdown(),
            listSyncSessions(),
            getSyncJob(),
            getSyncConnection(),
          ]);
          const waiting = sessions.filter(
            ({ run, sync }) => run.ended_at && sync.status !== 'synced' && sync.status !== 'closed'
          );
          const snapshot: SyncStateSnapshot = {
            unsyncedObservations: Object.values(backlog).reduce((sum, n) => sum + n, 0) - backlog.synced,
            syncedObservations: backlog.synced,
            unsyncedSessions: waiting.length,
            blockedSessions: waiting.filter(({ sync }) => sync.status === 'blocked').length,
            sessions: sessions.slice(0, 100),
            job,
            connection,
          };
          return { ok: true, data: snapshot };
        }

        case 'TEST_CONNECTION': {
          const target = { baseUrl: cmd.baseUrl, token: cmd.token };
          return { ok: true, data: await syncClient.testConnection(target) };
        }

        case 'TRIGGER_SYNC_NOW':
          return { ok: true, data: await syncClient.start('manual', cmd.sessionIds ?? null) };

        case 'RETRY_FAILED_SYNC':
          return { ok: true, data: await syncClient.retryFailed(cmd.sessionIds ?? null) };

        case 'TRIGGER_EXPORT': {
          const res = await triggerExportDownload({
            reportDate: cmd.reportDate,
            startDate: cmd.startDate,
            endDate: cmd.endDate,
            sessionId: cmd.sessionId,
            format: cmd.format,
            singleFile: cmd.singleFile,
          });
          return { ok: true, data: res };
        }

        case 'GET_LOGS':
          return {
            ok: true,
            data: await getRecentLogs({
              level: cmd.level,
              search: cmd.search,
              roundNumber: cmd.roundNumber,
              targetId: cmd.targetId,
              code: cmd.code,
              limit: cmd.limit ?? 300,
            }),
          };

        case 'CLEAR_LOGS':
          await clearLogs();
          return { ok: true, data: { cleared: true } };

        case 'GET_SETTINGS':
          return { ok: true, data: await getSettings() };

        case 'SAVE_SETTINGS': {
          const saved = await saveSettings(cmd.settings);
          await engine.ensureMaintenanceAlarmsOnly();
          return { ok: true, data: saved };
        }

        case 'RUN_RETENTION_CLEANUP': {
          const settings = await getSettings();
          const pruned = await pruneRetentionData(
            settings.retention_days,
            settings.max_log_entries,
            settings.protect_unsynced_data
          );
          return { ok: true, data: pruned };
        }

        case 'GET_RESET_PREVIEW':
          return {
            ok: true,
            data: await getResetPreviewSummary(cmd.tier),
          };

        case 'EXECUTE_RESET': {
          const result = await executeSafeReset({
            tier: cmd.tier,
            confirmed: cmd.confirmed,
            engine,
            syncClient,
          });
          return { ok: true, data: result };
        }
      }
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };
}
