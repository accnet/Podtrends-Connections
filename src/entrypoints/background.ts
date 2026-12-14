import { getBrowserAdapter } from '../adapters/browser-adapter';
import {
  ALARM_SCHEDULER_TICK,
  ALARM_SYNC_AND_MAINTENANCE,
  ScanEngine,
} from '../engine/scan-engine';
import type {
  OverviewSnapshot,
  RuntimeCommand,
  RuntimeResponse,
  SyncStateSnapshot,
} from '../messaging/protocol';
import { triggerExportDownload } from '../pipeline/exporter';
import { BackendSyncClient } from '../pipeline/sync-client';
import {
  clearLogs,
  deleteScanTarget,
  ensureSeedScanTargets,
  getAllScanTargets,
  getDailyStatsSummary,
  getPendingSyncCount,
  getRecentLogs,
  getRecentScanRuns,
  getRuntimeState,
  getScanTasks,
  getSettings,
  getStorageDiagnostics,
  getSyncBatches,
  getTaskQueueCounts,
  importScanTargets,
  pruneRetentionData,
  queryMasterListings,
  saveSettings,
  upsertScanTarget,
} from '../storage/repositories';
import { getTodayReportDate } from '../utils/time';

export async function buildOverviewSnapshot(): Promise<OverviewSnapshot> {
  await ensureSeedScanTargets();
  const settings = await getSettings();
  const reportDate = getTodayReportDate(settings.reporting_timezone);

  const [
    runtime,
    dailyStats,
    queueCounts,
    pendingSyncCount,
    targets,
    recentRuns,
    storage,
  ] = await Promise.all([
    getRuntimeState(),
    getDailyStatsSummary(reportDate),
    getTaskQueueCounts(),
    getPendingSyncCount(),
    getAllScanTargets(),
    getRecentScanRuns(20),
    getStorageDiagnostics(),
  ]);

  return {
    runtime,
    settings,
    dailyStats,
    queueCounts,
    pendingSyncCount,
    targets,
    recentRuns,
    storage,
  };
}

export function createCommandDispatcher(
  engine: ScanEngine,
  syncClient: BackendSyncClient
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
          });
          if (!res.ok) return { ok: false, error: res.message };
          return { ok: true, data: res };
        }

        case 'PAUSE_SCAN':
          await engine.pauseScan('Paused manually by operator', false);
          return { ok: true, data: { paused: true } };

        case 'RESUME_SCAN': {
          const res = await engine.resumeScan(Boolean(cmd.acknowledgeSafety));
          if (!res.ok) return { ok: false, error: res.message };
          return { ok: true, data: res };
        }

        case 'STOP_SCAN':
          await engine.stopScan('Stopped manually by operator');
          return { ok: true, data: { stopped: true } };

        case 'GET_TARGETS':
          return { ok: true, data: await ensureSeedScanTargets() };

        case 'UPSERT_TARGET':
          return { ok: true, data: await upsertScanTarget(cmd.target) };

        case 'DELETE_TARGET':
          await deleteScanTarget(cmd.id);
          return { ok: true, data: { deleted: cmd.id } };

        case 'IMPORT_TARGETS':
          return {
            ok: true,
            data: await importScanTargets(cmd.targets, cmd.replaceExisting),
          };

        case 'GET_TASKS':
          return {
            ok: true,
            data: await getScanTasks({ status: cmd.status, limit: cmd.limit ?? 300 }),
          };

        case 'QUERY_LISTINGS':
          return {
            ok: true,
            data: await queryMasterListings({
              search: cmd.search,
              categoryId: cmd.categoryId,
              sortMode: cmd.sortMode,
              syncStatus: cmd.syncStatus,
              offset: cmd.offset,
              limit: cmd.limit,
            }),
          };

        case 'GET_RUNS':
          return { ok: true, data: await getRecentScanRuns(cmd.limit ?? 100) };

        case 'GET_SYNC_STATE': {
          const [pendingObservations, batches, runtime, settings] = await Promise.all([
            getPendingSyncCount(),
            getSyncBatches(),
            getRuntimeState(),
            getSettings(),
          ]);
          const snapshot: SyncStateSnapshot = {
            pendingObservations,
            batches: batches.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 100),
            runtime,
            settings,
          };
          return { ok: true, data: snapshot };
        }

        case 'TRIGGER_SYNC_NOW': {
          const res = await syncClient.syncPendingObservations();
          await syncClient.sendHeartbeat();
          return { ok: true, data: res };
        }

        case 'TRIGGER_EXPORT': {
          const res = await triggerExportDownload({
            reportDate: cmd.reportDate,
            format: cmd.format,
            singleFile: cmd.singleFile,
          });
          return { ok: true, data: res };
        }

        case 'GET_LOGS':
          return {
            ok: true,
            data: await getRecentLogs({ level: cmd.level, limit: cmd.limit ?? 300 }),
          };

        case 'CLEAR_LOGS':
          await clearLogs();
          return { ok: true, data: { cleared: true } };

        case 'GET_SETTINGS':
          return { ok: true, data: await getSettings() };

        case 'SAVE_SETTINGS':
          return { ok: true, data: await saveSettings(cmd.settings) };

        case 'RUN_RETENTION_CLEANUP': {
          const settings = await getSettings();
          const pruned = await pruneRetentionData(
            settings.retention_days,
            settings.max_log_entries,
            settings.protect_unsynced_data
          );
          return { ok: true, data: pruned };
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

export default defineBackground(() => {
  const adapter = getBrowserAdapter();
  const engine = new ScanEngine(adapter);
  const syncClient = new BackendSyncClient();

  engine.setOnRunCompletedHook(async (runId) => {
    await syncClient.syncPendingObservations();
    await syncClient.syncCompletedRun(runId);

    const settings = await getSettings();
    if (settings.auto_export_enabled) {
      await triggerExportDownload({ format: settings.auto_export_format }, adapter);
    }
  });

  adapter.onRuntimeMessage(createCommandDispatcher(engine, syncClient));

  adapter.onAlarm(async (alarm) => {
    if (alarm.name === ALARM_SCHEDULER_TICK) {
      await engine.handleSchedulerTick();
    } else if (alarm.name === ALARM_SYNC_AND_MAINTENANCE) {
      await syncClient.syncPendingObservations();
      await syncClient.sendHeartbeat();
      const settings = await getSettings();
      await pruneRetentionData(
        settings.retention_days,
        settings.max_log_entries,
        settings.protect_unsynced_data
      );
    }
  });

  adapter.onStartup(() => {
    void engine.initializeAndRecover();
  });

  adapter.onInstalled(() => {
    void engine.initializeAndRecover();
  });

  void engine.initializeAndRecover();
});
