import { getBrowserAdapter } from '../adapters/browser-adapter';
import {
  ALARM_SCHEDULER_TICK,
  ALARM_SYNC_AND_MAINTENANCE,
  ScanEngine,
} from '../engine/scan-engine';
import { createCommandDispatcher } from '../messaging/dispatcher';
import { triggerExportDownload } from '../pipeline/exporter';
import { BackendSyncClient } from '../pipeline/sync-client';
import { getSettings, pruneRetentionData } from '../storage/repositories';

export default defineBackground(() => {
  const adapter = getBrowserAdapter();
  const engine = new ScanEngine(adapter);
  const syncClient = new BackendSyncClient();

  engine.setOnRunCompletedHook(async (runId) => {
    const settings = await getSettings();
    // Section 17C & 19: Manual Sync is default; only auto-sync when explicitly enabled
    if (settings.backend_enabled && settings.auto_sync_enabled) {
      await syncClient.syncPendingObservations();
      await syncClient.syncCompletedRun(runId);
    }

    if (settings.auto_export_enabled) {
      await triggerExportDownload({ format: settings.auto_export_format }, adapter);
    }
  });

  adapter.onRuntimeMessage(createCommandDispatcher(engine, syncClient));

  adapter.onAlarm(async (alarm) => {
    if (alarm.name === ALARM_SCHEDULER_TICK) {
      await engine.handleSchedulerTick();
    } else if (alarm.name === ALARM_SYNC_AND_MAINTENANCE) {
      const settings = await getSettings();
      if (settings.backend_enabled && settings.auto_sync_enabled) {
        await syncClient.syncPendingObservations();
        await syncClient.sendHeartbeat();
      }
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
