/** What the Sync screen can ask of the background. The token goes in, but never comes back out. */
import type { SyncCommand } from '../core/messaging';
import type { CollectionSession, SyncConnection, SyncJob, SyncState } from '../types/models';
import type { CollectorSyncClient } from './client';
import { TOKEN_PATTERN, normalizeBaseUrl } from './contract';
import {
  getSyncConnection, getSyncJob, getSyncSettings, listSyncStates, saveSyncConnection, saveSyncSettings,
} from './store';
import { createTestSnapshot } from './synthetic';

const SHOWN = 30;

export interface SyncView {
  base_url: string;
  /** The last four characters, so a person can tell which token is saved. */
  token_hint: string | null;
  automatic: boolean;
  connection: SyncConnection | null;
  job: SyncJob | null;
  waiting: number;
  blocked: number;
  snapshots: Array<{ session: CollectionSession; state: SyncState }>;
}

export async function readSyncView(): Promise<SyncView> {
  const [settings, connection, job, all] = await Promise.all([
    getSyncSettings(), getSyncConnection(), getSyncJob(), listSyncStates(),
  ]);
  const wanted = connection?.data_class ?? null;
  // Only what this connection accepts counts as waiting.
  const fits = ({ session }: { session: CollectionSession }) =>
    wanted === null || Boolean(session.synthetic) === (wanted === 'synthetic');
  return {
    base_url: settings.base_url,
    token_hint: settings.token ? settings.token.slice(-4) : null,
    automatic: settings.automatic,
    connection,
    job,
    waiting: all.filter((row) => fits(row) && ['pending', 'sending', 'waiting'].includes(row.state.status)).length,
    blocked: all.filter((row) => row.state.status === 'blocked').length,
    snapshots: all.slice(0, SHOWN),
  };
}

/** Saves the address and, when one was entered, the token. A saved token is never sent to another server. */
async function saveConnection(address: string, token: string): Promise<void> {
  const baseUrl = normalizeBaseUrl(address);
  if (token && !TOKEN_PATTERN.test(token)) throw new Error('This is not a token of Merch Research. Copy it again.');
  const known = await getSyncSettings();
  const sameServer = known.base_url !== '' && new URL(known.base_url).origin === new URL(baseUrl).origin;
  if (!token && !(sameServer && known.token)) throw new Error('Enter the token of the connection.');
  if (known.base_url === baseUrl && (!token || token === known.token)) return;
  await saveSyncSettings({ base_url: baseUrl, token: token || known.token });
  // What the old connection said does not hold for the new one.
  await saveSyncConnection(null);
}

export async function handleSyncCommand(client: CollectorSyncClient, command: SyncCommand): Promise<unknown> {
  switch (command.type) {
    case 'MR_GET_STATE':
      return readSyncView();
    case 'MR_SAVE':
      await saveConnection(command.baseUrl, command.token);
      return readSyncView();
    case 'MR_SET_AUTOMATIC':
      await saveSyncSettings({ automatic: command.automatic });
      if (command.automatic) await client.start('automatic');
      return readSyncView();
    case 'MR_TEST_CONNECTION':
      return client.testConnection();
    case 'MR_SYNC_NOW':
      return client.start('manual', command.snapshotIds);
    case 'MR_RETRY':
      return client.retry(command.snapshotIds);
    case 'MR_SEND_TEST_SNAPSHOT': {
      const connection = await getSyncConnection();
      if (connection?.data_class !== 'synthetic') {
        throw new Error('Test data is only for a connection that Merch Research marks as synthetic. Press Test connection first.');
      }
      return client.start('manual', [await createTestSnapshot()]);
    }
  }
}
