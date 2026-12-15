import React, { useEffect, useState } from 'react';
import { ClipboardPaste, PlugZap } from 'lucide-react';
import { getBrowserAdapter } from '../../adapters/browser-adapter';
import type { SyncStateSnapshot } from '../../messaging/protocol';
import { hostPermissionPattern, normalizeBaseUrl, parseConnectionConfig } from '../../sync/contract';
import type { CollectorSettings, SyncConnection } from '../../types/schemas';
import { formatShortTime } from '../../ui/components';
import { sendCollectorCommand } from '../../ui/rpc-client';

const FIELD = 'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-transparent font-mono';
const BUTTON = 'inline-flex items-center gap-1.5 px-3 py-1.5 font-medium rounded disabled:opacity-50';

/** Settings › Backend: address, token, test and the two switches. A successful test saves the address and the token. */
export function ConnectionPanel({
  draft,
  update,
  onConnected,
}: {
  draft: CollectorSettings;
  update: (patch: Partial<CollectorSettings>) => void;
  onConnected: (saved: CollectorSettings) => Promise<void>;
}) {
  const [connection, setConnection] = useState<SyncConnection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);

  useEffect(() => {
    let active = true;
    void sendCollectorCommand<SyncStateSnapshot>({ type: 'GET_SYNC_STATE' })
      .then((state) => active && setConnection(state.connection))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const applyConfig = (text: string) => {
    try {
      const config = parseConnectionConfig(text);
      update({ backend_base_url: config.baseUrl, ...(config.token ? { backend_api_token: config.token } : {}) });
      setPasteOpen(false);
      setError(config.token ? null : 'The address was filled in. The configuration holds no token: enter it below.');
    } catch (err: unknown) {
      setError((err as Error).message);
    }
  };

  const test = async () => {
    setError(null);
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(draft.backend_base_url);
    } catch (err: unknown) {
      setError((err as Error).message);
      return;
    }
    setBusy(true);
    try {
      // The browser shows its question only as a direct result of this click, so nothing may be awaited before it.
      const allowed = await getBrowserAdapter().requestHostPermission(hostPermissionPattern(baseUrl));
      if (!allowed) {
        setError('The browser needs your permission to reach this address.');
        return;
      }
      const token = draft.backend_api_token.trim();
      const result = await sendCollectorCommand<SyncConnection>({ type: 'TEST_CONNECTION', baseUrl, token });
      setConnection(result);
      if (result.ok) {
        await onConnected(
          await sendCollectorCommand<CollectorSettings>({
            type: 'SAVE_SETTINGS',
            settings: { backend_enabled: true, backend_base_url: baseUrl, backend_api_token: token },
          })
        );
      }
    } catch (err: unknown) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h3 className="text-sm font-semibold">Merch Research connection</h3>
      <p className="text-slate-500">
        Create a connection in Merch Research under Settings › Connections › Etsy Ads, then press Copy configuration there
        and Paste configuration here. Collecting works without a connection.
      </p>

      <div>
        <button
          type="button"
          onClick={() => setPasteOpen((open) => !open)}
          className={`${BUTTON} border border-slate-300 dark:border-slate-700`}
        >
          <ClipboardPaste size={12} /> Paste configuration
        </button>
        {pasteOpen && (
          <textarea
            autoFocus
            aria-label="Configuration from Merch Research"
            placeholder="Paste here"
            rows={3}
            onChange={(event) => event.target.value.trim() && applyConfig(event.target.value)}
            className={`${FIELD} mt-2`}
          />
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 pt-1">
        <label className="block">
          <span className="block font-medium mb-1">Address</span>
          <input
            value={draft.backend_base_url}
            onChange={(event) => update({ backend_base_url: event.target.value })}
            placeholder="https://example.com/api"
            className={FIELD}
          />
        </label>
        <label className="block">
          <span className="block font-medium mb-1">Token</span>
          <input
            type="password"
            autoComplete="off"
            value={draft.backend_api_token}
            onChange={(event) => update({ backend_api_token: event.target.value })}
            placeholder="ptc_live_…"
            className={FIELD}
          />
        </label>
      </div>

      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={busy || !draft.backend_api_token.trim()}
          onClick={() => void test()}
          className={`${BUTTON} bg-slate-900 text-white dark:bg-emerald-600`}
        >
          <PlugZap size={12} /> {busy ? 'Testing…' : 'Test connection'}
        </button>
        <span className="text-slate-500">Saves the address and token when the test succeeds.</span>
      </div>

      {error && (
        <p role="alert" className="text-rose-700 dark:text-rose-400">
          {error}
        </p>
      )}
      {connection && <ConnectionResult connection={connection} />}

      <div className="space-y-1.5 pt-1">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={draft.backend_enabled}
            onChange={(event) => update({ backend_enabled: event.target.checked })}
          />
          <span>Use this connection</span>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            disabled={!draft.backend_enabled}
            checked={draft.auto_sync_enabled}
            onChange={(event) => update({ auto_sync_enabled: event.target.checked })}
          />
          <span>
            Sync automatically when a session ends
            {connection?.ok && !connection.automatic_allowed && ' (off in Merch Research at the moment)'}
          </span>
        </label>
      </div>
    </>
  );
}

function ConnectionResult({ connection }: { connection: SyncConnection }) {
  const offset = connection.clock_offset_ms ?? 0;
  return (
    <div
      role="status"
      className={`p-2.5 rounded border ${
        connection.ok
          ? 'border-emerald-200 bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/40'
          : 'border-rose-200 bg-rose-50 dark:border-rose-800 dark:bg-rose-950/40'
      }`}
    >
      <div className="font-medium">
        {connection.ok ? `Connected to ${connection.base_url}` : (connection.problem?.message ?? 'Not connected')}
      </div>
      <div className="text-slate-500 mt-0.5">
        Checked {formatShortTime(connection.checked_at)}
        {connection.ok && (
          <>
            {' · '}
            {connection.data_class === 'synthetic' ? 'Synthetic data only' : 'Real data'}
            {' · Sync '}
            {connection.manual_allowed ? 'allowed' : 'not allowed now'}
            {' · Contract '}
            {connection.contract_version}
          </>
        )}
      </div>
      {Math.abs(offset) > 120_000 && (
        <div className="mt-1 text-amber-700 dark:text-amber-400">
          The clock of this computer differs from the server by {Math.round(Math.abs(offset) / 60_000)} minutes.
        </div>
      )}
    </div>
  );
}
