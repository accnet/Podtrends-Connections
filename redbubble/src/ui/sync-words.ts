import type { SyncView } from '../sync/commands';

/** One line on the connection, for places outside the Sync section. */
export function describeSync(sync: SyncView | null): string {
  if (!sync?.base_url || !sync.token_hint) return 'Local only: nothing is sent.';
  if (sync.connection && !sync.connection.ok) return 'Merch Research cannot be reached.';
  if (sync.job?.active) return 'Sending to Merch Research…';
  if (sync.blocked) return `${sync.blocked} snapshot(s) could not be sent.`;
  return sync.waiting ? `${sync.waiting} snapshot(s) not sent yet.` : 'Everything is sent.';
}
