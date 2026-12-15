import { getBrowserAdapter } from '../adapters/browser-adapter';
import {
  ALARM_SCHEDULER_TICK,
  ALARM_SYNC_AND_MAINTENANCE,
  ScanEngine,
} from '../engine/scan-engine';
import { createCommandDispatcher } from '../messaging/dispatcher';
import { triggerExportDownload } from '../pipeline/exporter';
import { getSettings, pruneRetentionData } from '../storage/repositories';
import { ALARM_SYNC_CONTINUE, CollectorSyncClient } from '../sync/sync-client';

export default defineBackground(() => {
  const adapter = getBrowserAdapter();
  const engine = new ScanEngine(adapter);
  const syncClient = new CollectorSyncClient({
    adapter,
    isSessionBusy: (sessionId) => engine.isWorkingOn(sessionId),
  });

  engine.setOnSessionEndHook(async (_runId, how) => {
    // Does nothing unless the connection and automatic sync are both switched on; the server has to allow it too.
    await syncClient.start('automatic');

    const settings = await getSettings();
    if (how === 'completed' && settings.auto_export_enabled) {
      await triggerExportDownload({ format: settings.auto_export_format }, adapter);
    }
  });

  adapter.onRuntimeMessage(createCommandDispatcher(engine, syncClient));

  adapter.onAlarm(async (alarm) => {
    if (alarm.name === ALARM_SCHEDULER_TICK) {
      await engine.handleSchedulerTick();
    } else if (alarm.name === ALARM_SYNC_CONTINUE) {
      await syncClient.resumeIfNeeded();
    } else if (alarm.name === ALARM_SYNC_AND_MAINTENANCE) {
      const settings = await getSettings();
      await syncClient.start('automatic');
      await syncClient.idle();
      await pruneRetentionData(
        settings.retention_days,
        settings.max_log_entries,
        settings.protect_unsynced_data
      );
    }
  });

  const wakeUp = async () => {
    // First the engine: it finishes a reset that was interrupted, before anything reads the database.
    await engine.initializeAndRecover();
    await syncClient.resumeIfNeeded();
  };
  adapter.onStartup(wakeUp);
  adapter.onInstalled(wakeUp);
  void wakeUp();
});
