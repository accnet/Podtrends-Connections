/**
 * Sends ended snapshots to Merch Research (Redbubble Collector Sync API, protocol 1).
 *
 * - The exact bytes of a batch are stored before they are sent, and the same bytes are sent on every retry. A lost answer
 *   is therefore harmless: the server recognises the batch and answers `duplicate`.
 * - A snapshot counts as synced only after the server answered `finalized`.
 * - One sync runs at a time. The job is stored, so an alarm or a browser start continues it where it stopped.
 * - A token or permission problem stops everything; a problem with one snapshot only stops that one.
 */
import { broadcastSessionUpdate } from '../core/messaging';
import { appendLog } from '../storage/repositories';
import type { CollectionSession, SyncBatch, SyncConnection, SyncJob, SyncProblem } from '../types/models';
import {
  API_PREFIX, COLLECTOR_PROTOCOL, SyncError, TOKEN_PATTERN, adviceFor, confirmsBatch, decideError, hostPermissionPattern,
  isSyntheticWorkId, normalizeBaseUrl, readFinalized, readHello, readSessionAnswer,
  type DataClass, type HelloAnswer, type SnapshotResult, type SyncTrigger,
} from './contract';
import { toFinalize, toSession } from './mapping';
import { planBatches, sha256Hex } from './planner';
import {
  addBatch, getBatches, getSyncConnection, getSyncJob, getSyncSettings, getSyncState, hasCompletedWaiting, markSynced, renumberBatch, saveBatch,
  saveSyncConnection, saveSyncJob, saveSyncSettings, snapshotsToSync, unblock, unplannedPages, updateSyncState,
} from './store';

export const ALARM_SYNC_CONTINUE = 'mc_sync_continue';

/** Chrome ends a service worker when one fetch takes 30 seconds. */
const REQUEST_TIMEOUT_MS = 25_000;
const FIRST_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 15 * 60_000;
/** Failures in a row before the sync gives up and says so. */
const MAX_FAILURES = 5;
/** Shorter waits happen in place; longer ones are left to the alarm, because the worker may not live that long. */
const MAX_INLINE_WAIT_MS = 10_000;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** What the client needs from the browser. Tests replace it. */
export interface SyncPlatform {
  fetch: FetchLike;
  hasHostPermission(pattern: string): Promise<boolean>;
  setAlarm(name: string, info: chrome.alarms.AlarmCreateInfo): Promise<void>;
  clearAlarm(name: string): Promise<void>;
  extensionVersion: string;
  browser: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  random(): number;
}

export function browserPlatform(): SyncPlatform {
  return {
    fetch: (input, init) => globalThis.fetch(input, init),
    hasHostPermission: (pattern) => chrome.permissions.contains({ origins: [pattern] }),
    setAlarm: async (name, info) => { await chrome.alarms.create(name, info); },
    clearAlarm: async (name) => { await chrome.alarms.clear(name); },
    extensionVersion: chrome.runtime.getManifest().version,
    browser: import.meta.env.BROWSER,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random: Math.random,
  };
}

interface Target {
  baseUrl: string;
  token: string;
}

interface Context extends Target {
  hello: HelloAnswer;
  dataClass: DataClass;
  job: SyncJob;
}

/** The job continues later; nothing is lost and nothing is wrong. */
class WaitLater extends Error {
  constructor(readonly delayMs: number, readonly reason: SyncError) {
    super('wait');
  }
}

const nowIso = (): string => new Date().toISOString();
const classOf = (hello: HelloAnswer): DataClass => (hello.policy.synthetic_only ? 'synthetic' : 'live');
const pathOf = (snapshotId: string): string => `/sessions/${encodeURIComponent(snapshotId)}`;

function problemOf(error: SyncError): SyncProblem {
  const details = Object.keys(error.details).length > 0 ? { details: error.details } : {};
  return { code: error.code, message: adviceFor(error.code, error.message), ...details };
}

export class CollectorSyncClient {
  private running: Promise<void> | null = null;

  constructor(private readonly platform: SyncPlatform) {}

  // ---------------------------------------------------------------- what a person, a finished scan or the alarm starts

  /** Checks address, token and permissions and stores the answer. Sends no collected data. */
  async testConnection(): Promise<SyncConnection> {
    try {
      await this.hello(await this.target());
    } catch (error) {
      if (!(error instanceof SyncError)) throw error;
      await this.saveProblem(error);
    }
    return (await getSyncConnection())!;
  }

  /** Starts a sync and returns at once. A second call while one runs changes nothing. */
  async start(trigger: SyncTrigger, snapshotIds: string[] | null = null): Promise<{ started: boolean }> {
    if (this.running) return { started: false };
    const active = (await getSyncJob())?.active ?? false;
    if (trigger === 'automatic' && (active || !(await getSyncSettings()).automatic || !(await hasCompletedWaiting()))) {
      return { started: false };
    }
    // Two callers can wait above at the same time; only the first one starts.
    if (this.running) return { started: false };
    this.run(async () => {
      await saveSyncJob({
        active: true, trigger, snapshot_ids: snapshotIds, started_at: nowIso(), finished_at: null, next_retry_at: null,
        failures: 0, current_snapshot_id: null, snapshots_synced: 0, observations_synced: 0, problem: null,
      });
    });
    return { started: true };
  }

  async retry(snapshotIds: string[] | null = null): Promise<{ started: boolean }> {
    await unblock(snapshotIds);
    return this.start('manual', snapshotIds);
  }

  /** Called by the alarm and at every start of the worker. */
  async resumeIfNeeded(): Promise<void> {
    const job = await getSyncJob();
    if (this.running || !job?.active) return;
    const next = job.next_retry_at ? Date.parse(job.next_retry_at) : 0;
    if (next > this.platform.now()) {
      await this.platform.setAlarm(ALARM_SYNC_CONTINUE, { when: next });
      return;
    }
    this.run(async () => undefined);
  }

  /** Resolves when the current sync has stopped, finished or gone to wait. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  // ---------------------------------------------------------------- job

  private run(prepare: () => Promise<void>): void {
    this.running = prepare()
      .then(() => this.runJob())
      .catch(async (error: unknown) => {
        await appendLog(null, 'error', `Sync stopped unexpectedly: ${error instanceof Error ? error.message : String(error)}`, undefined, 'sync');
        const id = (await getSyncJob())?.current_snapshot_id;
        if (id) await updateSyncState(id, { status: 'pending' });
        await this.finishJob({ code: 'internal_error', message: 'The sync stopped unexpectedly. The data stays here; try again.' });
      })
      .finally(() => {
        this.running = null;
        broadcastSessionUpdate(null);
      });
  }

  private async runJob(): Promise<void> {
    const job = await getSyncJob();
    if (!job?.active) return;
    // If the browser stops the worker, this alarm starts it again.
    await this.platform.setAlarm(ALARM_SYNC_CONTINUE, { delayInMinutes: 1, periodInMinutes: 1 });
    try {
      const target = await this.target();
      const hello = await this.retrying(job, () => this.hello(target));
      this.checkAllowed(hello, job.trigger);
      const context: Context = { ...target, hello, job, dataClass: classOf(hello) };
      // Asked again after every snapshot, so a scan that ends meanwhile is sent too.
      const tried = new Set<string>();
      for (;;) {
        const next = (await snapshotsToSync({
          ids: job.snapshot_ids, dataClass: context.dataClass, completedOnly: job.trigger === 'automatic',
        })).find((session) => !tried.has(session.snapshot_id));
        if (!next) break;
        tried.add(next.snapshot_id);
        await this.patchJob(job, { current_snapshot_id: next.snapshot_id });
        await this.syncSnapshot(context, next);
        broadcastSessionUpdate(null);
      }
      await this.finishJob(null);
    } catch (error) {
      if (error instanceof WaitLater) {
        const next = this.platform.now() + error.delayMs;
        await this.patchJob(job, { next_retry_at: new Date(next).toISOString(), problem: problemOf(error.reason) });
        if (job.current_snapshot_id) await updateSyncState(job.current_snapshot_id, { status: 'waiting', problem: problemOf(error.reason) });
        await this.platform.setAlarm(ALARM_SYNC_CONTINUE, { when: next });
        return;
      }
      if (!(error instanceof SyncError)) throw error;
      if (error.code === 'automatic_sync_disabled') await saveSyncSettings({ automatic: false });
      if (job.current_snapshot_id) await updateSyncState(job.current_snapshot_id, { status: 'pending', problem: problemOf(error) });
      await this.saveProblem(error);
      await this.finishJob(problemOf(error));
    }
  }

  private async patchJob(job: SyncJob, patch: Partial<SyncJob>): Promise<void> {
    Object.assign(job, patch);
    await saveSyncJob(job);
  }

  private async finishJob(problem: SyncProblem | null): Promise<void> {
    const job = await getSyncJob();
    if (job) {
      await saveSyncJob({ ...job, active: false, finished_at: nowIso(), next_retry_at: null, current_snapshot_id: null, problem });
      if (problem) await appendLog(null, 'warn', `Sync stopped: ${problem.message}`, JSON.stringify({ code: problem.code }), 'sync');
      else if (job.snapshots_synced > 0) {
        await appendLog(null, 'success',
          `Synced ${job.snapshots_synced} snapshot(s) with ${job.observations_synced} products to Merch Research.`, undefined, 'sync');
      }
    }
    await this.platform.clearAlarm(ALARM_SYNC_CONTINUE);
  }

  private checkAllowed(hello: HelloAnswer, trigger: SyncTrigger): void {
    if (!hello.sync.manual) {
      throw hello.policy.synthetic_only || hello.policy.live_collection
        ? new SyncError('sync_paused', 'Sync is paused', 403)
        : new SyncError('policy_not_approved', 'Collecting live data is not approved', 403);
    }
    if (trigger === 'automatic' && !hello.sync.automatic) {
      throw new SyncError('automatic_sync_disabled', 'Automatic sync is off', 403);
    }
  }

  // ---------------------------------------------------------------- one snapshot

  private async syncSnapshot(context: Context, session: CollectionSession): Promise<void> {
    const id = session.snapshot_id;
    try {
      // From here on no page of the snapshot can change (repositories.isSealedBySync).
      await updateSyncState(id, { status: 'sending', problem: null });
      // The server refuses a snapshot by its start, so no page of a younger one can be too old.
      if (Date.parse(session.started_at) < Date.parse(context.hello.accept_observations_after)) {
        // Normal for an older history, so it is neither an error in the log nor something "Retry failed" repeats.
        const tooOld = new SyncError('observation_too_old', 'The snapshot is too old', 422);
        await updateSyncState(id, { status: 'closed', problem: problemOf(tooOld) });
        return;
      }
      if (!(await this.plan(context, id))) {
        await updateSyncState(id, { status: 'closed', problem: { code: 'empty_snapshot', message: 'No usable product in this snapshot, so there is nothing to send.' } });
        return;
      }
      const state = await this.register(context, session);
      if (state === 'open' && (await this.sendBatches(context, session)) === 'open') await this.finalize(context, session);
    } catch (error) {
      if (!(error instanceof SyncError) || decideError(error) === 'stop_all') throw error;
      await updateSyncState(id, { status: 'blocked', problem: problemOf(error) });
      await appendLog(id, 'error', `Not synced: ${adviceFor(error.code, error.message)}`,
        JSON.stringify({ code: error.code, http_status: error.status, ...error.details }), 'sync');
    }
  }

  /** Puts every page that is in no batch yet into a stored batch. False when the snapshot has no usable page. */
  private async plan(context: Context, id: string, maxBytes = context.hello.limits.max_body_bytes): Promise<boolean> {
    const batches = await getBatches(id);
    const planned = new Set(batches.filter((b) => b.status !== 'abandoned').flatMap((b) => b.page_nos));
    const { foreign_seqs: foreign } = await getSyncState(id);
    const pages = await unplannedPages(id, planned);
    // Checked here so that real data never leaves this computer for a connection that must not have it.
    if (pages.some((page) => page.items.some((item) => isSyntheticWorkId(item.work_id) !== (context.dataClass === 'synthetic')))) {
      throw new SyncError('wrong_data_class', 'The snapshot holds another kind of data');
    }
    let seq = Math.max(-1, ...batches.map((b) => b.seq), ...foreign) + 1;
    const { max_pages: maxPages, max_observations: maxObservations } = context.hello.limits;
    for (const batch of planBatches(pages, { maxBytes, maxPages, maxObservations })) {
      await addBatch(id, seq, batch, await sha256Hex(batch.body));
      seq += 1;
    }
    return (await this.recount(id)) > 0;
  }

  private async recount(id: string): Promise<number> {
    const live = (await getBatches(id)).filter((batch) => batch.status !== 'abandoned');
    await updateSyncState(id, {
      pages: live.reduce((sum, batch) => sum + batch.page_nos.length, 0),
      observations: live.reduce((sum, batch) => sum + batch.observations, 0),
      batches: live.length,
      batches_confirmed: live.filter((batch) => batch.status === 'confirmed').length,
    });
    return live.length;
  }

  /** `open` when batches may be sent, `closed` when the server already has, or no longer wants, the snapshot. */
  private async register(context: Context, session: CollectionSession): Promise<'open' | 'closed'> {
    const body = toSession(session, {
      trigger: context.job.trigger, dataClass: context.dataClass, extensionVersion: this.platform.extensionVersion,
    });
    return this.applyServerStatus(context, session.snapshot_id, await this.call(context, 'PUT', pathOf(session.snapshot_id), JSON.stringify(body)));
  }

  private async applyServerStatus(context: Context, id: string, raw: unknown): Promise<'open' | 'closed'> {
    const answer = readSessionAnswer(raw);
    if (!answer) throw new SyncError('bad_answer', 'Unexpected answer to the session');
    if (answer.status === 'finalized') {
      await this.confirm(context, id, null);
      return 'closed';
    }
    if (answer.status === 'voided') {
      await updateSyncState(id, { status: 'closed', problem: { code: 'voided', message: 'An administrator removed this snapshot in Merch Research.' } });
      return 'closed';
    }
    return 'open';
  }

  private async confirm(context: Context, id: string, result: SnapshotResult | null): Promise<void> {
    await markSynced(id, result);
    await this.patchJob(context.job, {
      snapshots_synced: context.job.snapshots_synced + 1,
      observations_synced: context.job.observations_synced + (await getSyncState(id)).observations,
      problem: null,
    });
  }

  private async sendBatches(context: Context, session: CollectionSession): Promise<'open' | 'closed'> {
    const id = session.snapshot_id;
    let registeredAgain = false;
    let damaged = false;
    for (;;) {
      const batch = (await getBatches(id)).find((item) => item.status === 'stored');
      if (!batch) return 'open';
      try {
        const answer = await this.call(context, 'PUT', `${pathOf(id)}/batches/${batch.seq}`, batch.body!, { 'X-Content-SHA256': batch.sha256 });
        if (!confirmsBatch(answer, batch.sha256)) throw new SyncError('bad_answer', 'The server confirmed other content');
        await saveBatch({ ...batch, status: 'confirmed' });
        await this.recount(id);
        damaged = false;
      } catch (error) {
        if (!(error instanceof SyncError)) throw error;
        if ((error.code === 'session_not_found' || error.code === 'session_expired') && !registeredAgain) {
          registeredAgain = true;
          if ((await this.register(context, session)) === 'closed') return 'closed';
        } else if ((error.code === 'checksum_mismatch' || error.code === 'client_disconnected') && !damaged) {
          damaged = true;
        } else if (error.code === 'session_finalized') {
          return this.readClosed(context, id, error);
        } else if (error.code === 'batch_conflict') {
          await this.resolveConflict(context, batch, error);
        } else if (error.code === 'payload_too_large' && batch.page_nos.length > 1) {
          await saveBatch({ ...batch, status: 'abandoned', abandoned_reason: 'payload_too_large', body: null });
          await this.plan(context, id, Math.floor(batch.bytes / 2));
        } else {
          throw error;
        }
      }
    }
  }

  /** The server holds other bytes under this number. Keep the server's batch and give ours a new number. */
  private async resolveConflict(context: Context, batch: SyncBatch, error: SyncError): Promise<void> {
    const id = batch.snapshot_id;
    const stored = readSessionAnswer(await this.call(context, 'GET', pathOf(id)))?.batches ?? [];
    const theirs = stored.find((item) => item.seq === batch.seq);
    if (!theirs) throw error;
    if (theirs.payload_sha256 === batch.sha256) {
      await saveBatch({ ...batch, status: 'confirmed' });
      return;
    }
    const taken = [...stored, ...(await getBatches(id))].map((item) => item.seq);
    const { foreign_seqs: foreign } = await getSyncState(id);
    await updateSyncState(id, { foreign_seqs: [...new Set([...foreign, batch.seq])] });
    await renumberBatch(batch, Math.max(...taken) + 1, 'batch_conflict');
  }

  private async readClosed(context: Context, id: string, error: SyncError): Promise<'closed'> {
    const state = await this.applyServerStatus(context, id, await this.call(context, 'GET', pathOf(id)));
    if (state === 'open') throw error;
    return state;
  }

  private async finalize(context: Context, session: CollectionSession): Promise<void> {
    const id = session.snapshot_id;
    let resent = false;
    for (;;) {
      const all = await getBatches(id);
      const { foreign_seqs: foreign } = await getSyncState(id);
      const sent = all.filter((batch) => batch.status === 'confirmed');
      const body = toFinalize(session, {
        batches: [...new Set([...sent.map((batch) => batch.seq), ...foreign])].sort((a, b) => a - b),
        pages: sent.reduce((sum, batch) => sum + batch.page_nos.length, 0),
        observations: sent.reduce((sum, batch) => sum + batch.observations, 0),
      }, all.filter((batch) => batch.status === 'abandoned' && !foreign.includes(batch.seq))
        .map((batch) => ({ seq: batch.seq, reason: batch.abandoned_reason ?? 'replaced' })));
      try {
        const result = readFinalized(await this.call(context, 'POST', `${pathOf(id)}/finalize`, JSON.stringify(body)));
        if (!result) throw new SyncError('bad_answer', 'Unexpected answer to finalize');
        await this.confirm(context, id, result);
        return;
      } catch (error) {
        if (!(error instanceof SyncError)) throw error;
        if (error.code === 'session_finalized') {
          await this.readClosed(context, id, error);
          return;
        }
        if (resent) throw error;
        resent = true;
        if (error.code === 'session_not_found' || error.code === 'session_expired') {
          if ((await this.register(context, session)) === 'closed') return;
        } else if (error.code === 'incomplete' && Array.isArray(error.details.missing_batches)) {
          const missing = new Set(error.details.missing_batches as number[]);
          for (const batch of sent.filter((item) => missing.has(item.seq))) await saveBatch({ ...batch, status: 'stored' });
        } else {
          throw error;
        }
        if ((await this.sendBatches(context, session)) === 'closed') return;
      }
    }
  }

  // ---------------------------------------------------------------- requests

  private async target(): Promise<Target> {
    const settings = await getSyncSettings();
    if (!settings.base_url || !settings.token) throw new SyncError('not_configured', 'No connection');
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(settings.base_url);
    } catch (error) {
      throw new SyncError('bad_address', (error as Error).message);
    }
    if (!TOKEN_PATTERN.test(settings.token)) throw new SyncError('invalid_token', 'The token is not valid');
    if (!(await this.platform.hasHostPermission(hostPermissionPattern(baseUrl)))) {
      throw new SyncError('host_permission_missing', 'No permission for this address');
    }
    return { baseUrl, token: settings.token };
  }

  private async hello(target: Target): Promise<HelloAnswer> {
    const { collector_id } = await getSyncSettings();
    const answer = readHello(await this.request(target, 'POST', '/hello', JSON.stringify({
      collector_id, extension_version: this.platform.extensionVersion, browser: this.platform.browser,
      client_time: new Date(this.platform.now()).toISOString(),
    })));
    if (!answer) throw new SyncError('bad_answer', 'Unexpected answer to hello');
    await saveSyncConnection({
      ok: true, checked_at: nowIso(), base_url: target.baseUrl, data_class: classOf(answer), manual_allowed: answer.sync.manual,
      automatic_allowed: answer.sync.automatic, accept_after: answer.accept_observations_after,
      contract_version: answer.contract_version, problem: null,
    });
    return answer;
  }

  private async saveProblem(error: SyncError): Promise<void> {
    const known = await getSyncConnection();
    await saveSyncConnection({
      ok: false, checked_at: nowIso(), base_url: (await getSyncSettings()).base_url, data_class: known?.data_class ?? null,
      manual_allowed: false, automatic_allowed: false, accept_after: known?.accept_after ?? null,
      contract_version: known?.contract_version ?? null, problem: problemOf(error),
    });
  }

  private call(context: Context, method: string, path: string, body?: string, headers?: Record<string, string>): Promise<unknown> {
    return this.retrying(context.job, () => this.request(context, method, path, body, headers));
  }

  /** Repeats `work` while the server is away or asks to wait. Gives up after MAX_FAILURES without progress. */
  private async retrying<T>(job: SyncJob, work: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        const result = await work();
        if (job.failures > 0 || job.next_retry_at) await this.patchJob(job, { failures: 0, next_retry_at: null, problem: null });
        return result;
      } catch (error) {
        if (!(error instanceof SyncError) || decideError(error) !== 'retry') throw error;
        if (error.status !== 429) {
          await this.patchJob(job, { failures: job.failures + 1, problem: problemOf(error) });
          if (job.failures >= MAX_FAILURES) {
            await this.patchJob(job, { failures: 0 });
            // One snapshot that always fails must not hold back the others, but without a server nobody can sync.
            throw error.status === 500
              ? new SyncError('server_failed', adviceFor('store_unavailable', error.message), 500)
              : new SyncError('not_reachable', adviceFor(error.code, adviceFor('network', error.message)), error.status);
          }
        }
        const backoff = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** Math.max(0, job.failures - 1));
        const delay = error.retryAfterMs ?? Math.round(backoff * (0.8 + 0.4 * this.platform.random()));
        if (delay > MAX_INLINE_WAIT_MS) throw new WaitLater(delay, error);
        await this.platform.sleep(delay);
      }
    }
  }

  /** One request. Every failure becomes a SyncError with the code of the contract. */
  private async request(target: Target, method: string, path: string, body?: string, headers?: Record<string, string>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.platform.fetch(`${target.baseUrl}${API_PREFIX}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${target.token}`,
          'X-Collector-Protocol': String(COLLECTOR_PROTOCOL),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...headers,
        },
        // Text is sent as UTF-8, the same bytes the checksum was made of.
        body,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
      });
      const text = await response.text();
      let answer: unknown = null;
      try {
        answer = JSON.parse(text);
      } catch {
        if (response.ok) throw new SyncError('bad_answer', 'The answer is not JSON', response.status);
      }
      if (response.ok) return answer;
      const { error_code: code, detail, ...details } = (answer ?? {}) as Record<string, unknown>;
      const wait = Number(response.headers.get('Retry-After'));
      throw new SyncError(
        typeof code === 'string' ? code : response.status >= 500 || response.status === 429 ? 'store_unavailable' : 'bad_answer',
        typeof detail === 'string' ? detail : `The server answered ${response.status}`,
        response.status,
        wait > 0 ? wait * 1000 : null,
        details,
      );
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError('network', 'The server could not be reached');
    } finally {
      clearTimeout(timer);
    }
  }
}
