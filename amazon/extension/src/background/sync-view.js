/** What the side panel can see of the sync. The token goes in, but never comes back out. */

import { getJob } from '../shared/db.js';
import { DONE_STATUSES, OUTBOX_STATUS, listOutboxSessions } from '../shared/outbox.js';
import { effectivePresets } from '../shared/presets.js';
import { TOKEN_PATTERN, collectionStatusOf, normalizeBaseUrl } from '../shared/sync-contract.js';
import {
  getSyncConnection,
  getSyncJob,
  getSyncSettings,
  saveSyncConnection,
  saveSyncSettings,
} from '../shared/sync-store.js';

const SHOWN = 20;

export async function readSyncView({ running = false } = {}) {
  const [settings, connection, job, sessions] = await Promise.all([
    getSyncSettings(),
    getSyncConnection(),
    getSyncJob(),
    listOutboxSessions(),
  ]);
  const rows = [];
  for (const record of sessions.slice(0, SHOWN)) {
    const local = await getJob(record.job_id);
    rows.push({
      job_id: record.job_id,
      session_id: record.session_id,
      kind: record.kind,
      status: record.status,
      server_status: record.server_status,
      registered: record.registered,
      counts: record.counts,
      finalize: record.finalize,
      snapshot: record.snapshot,
      problem: record.problem,
      last_sent_at: record.last_sent_at,
      created_at: record.created_at,
      run: local
        ? {
            status: local.status,
            ended: Boolean(local.isFinished),
            collection_status: collectionStatusOf(local),
            pages_collected: local.pagesCollected,
            unique_asins: local.uniqueAsins,
            zipcode: local.zipcode,
            started_at: local.startedAt,
          }
        : null,
    });
  }
  return {
    base_url: settings.base_url,
    token_hint: settings.token ? settings.token.slice(-4) : null,
    collector_id: settings.collector_id,
    automatic: Boolean(settings.automatic),
    connection,
    job,
    running,
    presets: effectivePresets(connection?.presets || null),
    waiting: sessions.filter((r) => !DONE_STATUSES.includes(r.status) && r.status !== OUTBOX_STATUS.BLOCKED).length,
    blocked: sessions.filter((r) => r.status === OUTBOX_STATUS.BLOCKED).length,
    sessions: rows,
  };
}

/** Saves the address and, when one was entered, the token. A saved token is never sent to another server. */
export async function saveConnectionSettings(address, token) {
  const baseUrl = normalizeBaseUrl(address);
  const cleanToken = String(token || '').trim();
  if (cleanToken && !TOKEN_PATTERN.test(cleanToken)) {
    throw new Error('This is not a token of Merch Research. Copy it again.');
  }
  const known = await getSyncSettings();
  const sameServer = known.base_url !== '' && new URL(known.base_url).origin === new URL(baseUrl).origin;
  if (!cleanToken && !(sameServer && known.token)) throw new Error('Enter the token of the connection.');
  if (known.base_url === baseUrl && (!cleanToken || cleanToken === known.token)) return;
  await saveSyncSettings({ base_url: baseUrl, token: cleanToken || known.token });
  // What the old connection said does not hold for the new one.
  await saveSyncConnection(null);
}
