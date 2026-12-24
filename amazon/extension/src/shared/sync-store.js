/**
 * Connection settings, the last answer of `hello` and the state of the running sync, in `chrome.storage.local`.
 * The token lives here only: never in `storage.sync`, a log, an export or an error report.
 */

import { newCollectorId } from './sync-contract.js';

const KEY_SETTINGS = 'mr_sync_settings';
const KEY_CONNECTION = 'mr_sync_connection';
const KEY_JOB = 'mr_sync_job';

const DEFAULT_SETTINGS = Object.freeze({ base_url: '', token: '', automatic: false, collector_id: '' });

async function read(key) {
  const got = await chrome.storage.local.get(key);
  return got[key] ?? null;
}

async function write(key, value) {
  if (value === null) await chrome.storage.local.remove(key);
  else await chrome.storage.local.set({ [key]: value });
}

/** Settings, with a `collector_id` that is made once per installation and then kept. */
export async function getSyncSettings() {
  const stored = { ...DEFAULT_SETTINGS, ...((await read(KEY_SETTINGS)) || {}) };
  if (!stored.collector_id) {
    stored.collector_id = newCollectorId();
    await write(KEY_SETTINGS, stored);
  }
  return stored;
}

export async function saveSyncSettings(patch) {
  const next = { ...(await getSyncSettings()), ...patch };
  await write(KEY_SETTINGS, next);
  return next;
}

/** What the last `hello` said (or why it failed). Never holds the token. */
export async function getSyncConnection() {
  return read(KEY_CONNECTION);
}

export async function saveSyncConnection(value) {
  await write(KEY_CONNECTION, value);
}

/** The running (or last) sync: which sessions, retries, problem. */
export async function getSyncJob() {
  return read(KEY_JOB);
}

export async function saveSyncJob(value) {
  await write(KEY_JOB, value);
}
