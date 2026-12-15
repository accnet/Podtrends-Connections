/**
 * Sends ended scan sessions to Merch Research (Collector Sync API, protocol 1).
 *
 * - The exact bytes of a batch are stored before they are sent, and the same bytes are sent on every retry. A lost answer
 *   is therefore harmless: the server recognises the batch and answers `duplicate`.
 * - A session counts as synced only after the server answered `finalized`.
 * - One sync runs at a time. The job is stored, so an alarm or a browser start continues it where it stopped.
 * - A token or permission problem stops everything; a problem with one session only stops that session.
 */
import { foreignPrice } from '../extractor/currency';
import { getBrowserAdapter, type BrowserAdapter } from '../adapters/browser-adapter';
import { appendLog, getSettings, saveRuntimeState, saveSettings } from '../storage/repositories';
import {
  EXTENSION_VERSION,
  type ScanRun,
  type SyncBatch,
  type SyncConnection,
  type SyncJob,
  type SyncProblem,
  type SyncSession,
} from '../types/schemas';
import { nowUtcIso } from '../utils/time';
import {
  API_PREFIX,
  BatchAnswerSchema,
  COLLECTOR_PROTOCOL,
  HelloAnswerSchema,
  SessionAnswerSchema,
  SyncError,
  TOKEN_PATTERN,
  adviceFor,
  decideError,
  hostPermissionPattern,
  isSyntheticListingId,
  normalizeBaseUrl,
  type HelloAnswer,
  type SyncTrigger,
} from './contract';
import { toFinalize, toSession } from './mapping';
import { emptyOutcomes, planBatches, sha256Hex, type BatchLimits } from './planner';
import {
  addBatch,
  finishLabels,
  getSessionBatches,
  getSyncConnection,
  getSyncJob,
  getSyncSession,
  markSessionSynced,
  renumberBatch,
  saveBatch,
  saveSyncConnection,
  saveSyncJob,
  sessionsToSync,
  unblockSessions,
  unplannedPages,
  updateSyncSession,
} from './sync-store';

export const ALARM_SYNC_CONTINUE = 'etsy_ads_sync_continue';

/** Chrome ends a service worker when one fetch takes 30 seconds. */
const REQUEST_TIMEOUT_MS = 25_000;
const FIRST_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 15 * 60_000;
/** Shorter waits happen in place; longer ones are left to the alarm, because the worker may not live that long. */
const MAX_INLINE_WAIT_MS = 10_000;
const LOCK_NAME = 'etsy_ads_sync';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface SyncClientOptions {
  fetch?: FetchLike;
  adapter?: BrowserAdapter;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** True while the scan engine still writes a page of this session. */
  isSessionBusy?: (sessionId: string) => boolean;
}

interface Target {
  baseUrl: string;
  token: string;
}

interface Context extends Target {
  hello: HelloAnswer;
  job: SyncJob;
  settings: { market: string; timezone: string; maxBytes: number; maxFailures: number };
}

/** The job continues later; nothing is lost and nothing is wrong. */
class WaitLater extends Error {
  constructor(readonly delayMs: number, readonly reason: SyncError) {
    super('wait');
  }
}
class Cancelled extends Error {}

function problemOf(error: SyncError): SyncProblem {
  const details = Object.keys(error.details).length > 0 ? { details: error.details } : {};
  return { code: error.code, message: adviceFor(error.code, error.message), ...details };
}

export class CollectorSyncClient {
  private running: Promise<void> | null = null;
  private cancelled = false;
  private controller: AbortController | null = null;
  private readonly fetchFn: FetchLike;
  private readonly adapter: BrowserAdapter;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly isSessionBusy: (sessionId: string) => boolean;

  constructor(options: SyncClientOptions = {}) {
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.adapter = options.adapter ?? getBrowserAdapter();
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.isSessionBusy = options.isSessionBusy ?? (() => false);
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  // ---------------------------------------------------------------- what a person or the scan engine starts

  /** Checks address, token and permissions and stores the answer. Sends no collected data. */
  async testConnection(target?: { baseUrl: string; token: string }): Promise<SyncConnection> {
    try {
      const resolved = await this.target(target);
      return await this.hello(resolved).then(({ connection }) => connection);
    } catch (error) {
      if (!(error instanceof SyncError)) throw error;
      return this.saveProblem(target?.baseUrl ?? (await getSettings()).backend_base_url, error);
    }
  }

  /**
   * Starts a sync and returns at once. A second call while one runs changes nothing. `sessionIds` limits it to some
   * sessions and also retries them when they are blocked.
   */
  async start(trigger: SyncTrigger, sessionIds: string[] | null = null): Promise<{ started: boolean }> {
    if (this.running || this.cancelled) return { started: false };
    const settings = await getSettings();
    if (!settings.backend_enabled || (trigger === 'automatic' && !settings.auto_sync_enabled)) return { started: false };
    if (this.running) return { started: false };
    this.run(async () => {
      if (sessionIds) await unblockSessions(sessionIds);
      await saveSyncJob({
        active: true, trigger, session_ids: sessionIds, started_at: nowUtcIso(), finished_at: null, next_retry_at: null,
        failures: 0, current_session_id: null, sessions_synced: 0, observations_synced: 0, problem: null,
      });
    });
    return { started: true };
  }

  async retryFailed(sessionIds: string[] | null = null): Promise<{ retried: number; started: boolean }> {
    const retried = await unblockSessions(sessionIds);
    return { retried, ...(await this.start('manual', sessionIds)) };
  }

  /** Called by the alarm and at every start of the worker. */
  async resumeIfNeeded(): Promise<void> {
    if (this.running || this.cancelled) return;
    const job = await getSyncJob();
    if (this.running) return;
    if (!job?.active) {
      await finishLabels();
      return;
    }
    if (job.next_retry_at && Date.parse(job.next_retry_at) > this.now()) {
      await this.adapter.createAlarm(ALARM_SYNC_CONTINUE, { when: Date.parse(job.next_retry_at) });
      return;
    }
    this.run(async () => undefined);
  }

  /** Resolves when the current sync has stopped, finished or gone to wait. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  async quiesceForReset(): Promise<void> {
    this.cancelled = true;
    this.controller?.abort();
    await this.idle();
    await this.adapter.clearAlarm(ALARM_SYNC_CONTINUE);
  }

  resumeAfterReset(): void {
    this.cancelled = false;
  }

  // ---------------------------------------------------------------- job

  private run(prepare: () => Promise<void>): void {
    const work = async () => {
      await prepare();
      await this.runJob();
    };
    // The lock covers the case that a page runs its own client because the worker did not answer.
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const locked = async (): Promise<void> => {
      if (!locks?.request) return work();
      await locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
        if (lock) await work();
      });
    };
    this.running = locked()
      .catch(async (error: unknown) => {
        if (error instanceof Cancelled || this.cancelled) return;
        await appendLog('error', 'sync', 'SYNC_INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
        await this.finishJob({ code: 'internal_error', message: 'The sync stopped unexpectedly. The data stays here; try again.' });
      })
      .finally(() => {
        this.running = null;
      });
  }

  private async runJob(): Promise<void> {
    const job = await getSyncJob();
    if (!job?.active) return;
    // If the browser stops the worker, this alarm starts it again.
    await this.adapter.createAlarm(ALARM_SYNC_CONTINUE, { delayInMinutes: 1, periodInMinutes: 1 });
    await finishLabels();
    const stored = await getSettings();
    if (!stored.backend_enabled) return this.finishJob(null);
    try {
      const target = await this.target();
      const { answer: hello } = await this.retrying(job, stored.sync_max_retries, () => this.hello(target));
      await this.checkAllowed(hello, job.trigger);
      const context: Context = {
        ...target, hello, job,
        settings: {
          market: stored.market, timezone: stored.reporting_timezone,
          maxBytes: Math.min(hello.limits.max_body_bytes, stored.sync_max_payload_kb * 1024),
          maxFailures: stored.sync_max_retries,
        },
      };
      // Asked again after every session, so a scan that ends meanwhile is sent too.
      const tried = new Set<string>();
      for (;;) {
        const run = (await sessionsToSync(job.session_ids)).find((item) => !tried.has(item.run_id));
        if (!run) break;
        tried.add(run.run_id);
        if (!(await this.settled(run.run_id))) continue;
        await this.patchJob(job, { current_session_id: run.run_id });
        await this.syncSession(context, run);
      }
      await this.finishJob(null);
    } catch (error) {
      if (error instanceof WaitLater) {
        const next = new Date(this.now() + error.delayMs).toISOString();
        await this.patchJob(job, { next_retry_at: next, problem: problemOf(error.reason) });
        if (job.current_session_id) {
          await updateSyncSession(job.current_session_id, { status: 'waiting', problem: problemOf(error.reason) });
        }
        await this.adapter.createAlarm(ALARM_SYNC_CONTINUE, { when: Date.parse(next) });
        return;
      }
      if (!(error instanceof SyncError)) throw error;
      const problem = problemOf(error);
      if (error.code === 'automatic_sync_disabled') await saveSettings({ auto_sync_enabled: false });
      if (job.current_session_id) await updateSyncSession(job.current_session_id, { status: 'pending', problem });
      await this.saveProblem(stored.backend_base_url, error);
      await this.finishJob(problem);
    }
  }

  /** A scan that was just stopped may still write its last page. */
  private async settled(sessionId: string): Promise<boolean> {
    for (let waited = 0; waited < 20 && this.isSessionBusy(sessionId); waited += 1) {
      this.checkCancelled();
      await this.sleep(500);
    }
    return !this.isSessionBusy(sessionId);
  }

  private async patchJob(job: SyncJob, patch: Partial<SyncJob>): Promise<void> {
    Object.assign(job, patch);
    await saveSyncJob(job);
  }

  private async finishJob(problem: SyncProblem | null): Promise<void> {
    const job = await getSyncJob();
    if (job) {
      await saveSyncJob({ ...job, active: false, finished_at: nowUtcIso(), next_retry_at: null, current_session_id: null, problem });
      if (problem) await appendLog('warn', 'sync', 'SYNC_STOPPED', problem.message, { code: problem.code });
      else if (job.sessions_synced > 0) {
        await appendLog('info', 'sync', 'SYNC_COMPLETED',
          `Synced ${job.sessions_synced} session(s) with ${job.observations_synced} ad sightings`);
      }
    }
    await this.adapter.clearAlarm(ALARM_SYNC_CONTINUE);
  }

  private async checkAllowed(hello: HelloAnswer, trigger: SyncTrigger): Promise<void> {
    if (!hello.sync.manual) {
      throw hello.policy.synthetic_only || hello.policy.live_collection
        ? new SyncError('sync_paused', 'Sync is paused', 403)
        : new SyncError('policy_not_approved', 'Collecting live data is not approved', 403);
    }
    if (trigger === 'automatic' && !hello.sync.automatic) {
      throw new SyncError('automatic_sync_disabled', 'Automatic sync is off', 403);
    }
  }

  // ---------------------------------------------------------------- one session

  private async syncSession(context: Context, run: ScanRun): Promise<void> {
    const id = run.run_id;
    try {
      await updateSyncSession(id, { status: 'sending', trigger: context.job.trigger, problem: null, connection_id: context.hello.connection_id });
      // The server refuses a session by its start, so no page of a younger session can be too old.
      if (Date.parse(run.started_at) < Date.parse(context.hello.accept_observations_after)) {
        throw new SyncError('observation_too_old', 'The session is too old', 422);
      }
      if (!(await this.plan(context, run))) {
        await updateSyncSession(id, { status: 'closed', problem: { code: 'empty_session', message: 'This session read no page, so there is nothing to send.' } });
        return;
      }
      const state = await this.register(context, run);
      if (state === 'open' && (await this.sendBatches(context, run)) === 'open') await this.finalize(context, run);
    } catch (error) {
      if (!(error instanceof SyncError) || decideError(error) === 'stop_all') throw error;
      await updateSyncSession(id, { status: 'blocked', problem: problemOf(error) });
      await appendLog('error', 'sync', 'SESSION_SYNC_STOPPED', adviceFor(error.code, error.message),
        { run_id: id, code: error.code, http_status: error.status });
    }
  }

  /** Puts every page that is in no batch yet into a stored batch. False when the session has no page at all. */
  private async plan(context: Context, run: ScanRun, limits: Partial<BatchLimits> = {}): Promise<boolean> {
    const id = run.run_id;
    const batches = await getSessionBatches(id);
    const planned = new Set(batches.filter((b) => b.status !== 'abandoned').flatMap((b) => b.page_scan_ids));
    const session = await getSyncSession(id);
    let seq = Math.max(-1, ...batches.map((b) => b.seq), ...session.foreign_seqs) + 1;
    const synthetic = context.hello.policy.synthetic_only;
    const pages = unplannedPages(id, planned);
    const checked = (async function* () {
      for await (const page of pages) {
        // Checked here so that real data never leaves this computer for a connection that must not have it.
        if (page.ads.some((ad) => isSyntheticListingId(ad.listing_id) !== synthetic)) {
          throw synthetic
            ? new SyncError('wrong_data_class', 'The connection accepts synthetic data only')
            : new SyncError('invalid_payload', 'Synthetic listings cannot be sent to a connection for live data');
        }
        if (foreignPrice(page.market, page.ads.map((ad) => ad.captured?.price_text))) {
          throw new SyncError('wrong_region', 'The pages were made for another region than the market of the session');
        }
        yield page;
      }
    })();
    for await (const batch of planBatches(checked, {
      maxBytes: context.settings.maxBytes,
      maxPages: context.hello.limits.max_pages,
      maxObservations: context.hello.limits.max_observations,
      ...limits,
    })) {
      this.checkCancelled();
      await addBatch(id, seq, batch, await sha256Hex(batch.body));
      seq += 1;
    }
    return (await this.recount(id)).batches > 0;
  }

  private async recount(sessionId: string): Promise<SyncSession> {
    const live = (await getSessionBatches(sessionId)).filter((batch) => batch.status !== 'abandoned');
    return updateSyncSession(sessionId, {
      pages: live.reduce((sum, batch) => sum + batch.page_scan_ids.length, 0),
      observations: live.reduce((sum, batch) => sum + batch.observations, 0),
      batches: live.length,
      batches_confirmed: live.filter((batch) => batch.status === 'confirmed').length,
    });
  }

  /** `open` when batches may be sent, `closed` when the server already has, or no longer wants, the session. */
  private async register(context: Context, run: ScanRun): Promise<'open' | 'closed'> {
    const body = toSession(run, {
      market: await this.marketOf(run, context), timezone: context.settings.timezone, trigger: context.job.trigger,
      dataClass: context.hello.policy.synthetic_only ? 'synthetic' : 'live',
    });
    const answer = await this.call(context, 'PUT', `/sessions/${encodeURIComponent(run.run_id)}`, JSON.stringify(body));
    return this.applyServerStatus(context, run.run_id, answer);
  }

  /** The market of the pages, not today's setting: the setting may have changed since the scan. */
  private async marketOf(run: ScanRun, context: Context): Promise<string> {
    const first = (await getSessionBatches(run.run_id)).find((batch) => batch.body);
    const pages = first ? (JSON.parse(first.body!) as { pages: Array<{ market: string }> }).pages : [];
    return pages[0]?.market ?? context.settings.market;
  }

  private async applyServerStatus(context: Context, sessionId: string, answer: unknown): Promise<'open' | 'closed'> {
    const parsed = SessionAnswerSchema.safeParse(answer);
    if (!parsed.success) throw new SyncError('bad_answer', 'Unexpected answer to the session');
    if (parsed.data.status === 'finalized') {
      await this.confirmSession(context, sessionId);
      return 'closed';
    }
    if (parsed.data.status === 'voided') {
      await updateSyncSession(sessionId, {
        status: 'closed', problem: { code: 'voided', message: 'An administrator removed this session in Merch Research.' },
      });
      return 'closed';
    }
    return 'open';
  }

  private async confirmSession(context: Context, sessionId: string): Promise<void> {
    await markSessionSynced(sessionId, context.hello.connection_id);
    const session = await getSyncSession(sessionId);
    await this.patchJob(context.job, {
      sessions_synced: context.job.sessions_synced + 1,
      observations_synced: context.job.observations_synced + session.observations,
      problem: null,
    });
    await saveRuntimeState({ last_sync_at: nowUtcIso() });
  }

  private async sendBatches(context: Context, run: ScanRun): Promise<'open' | 'closed'> {
    let registeredAgain = false;
    let damaged = 0;
    for (;;) {
      const batch = (await getSessionBatches(run.run_id)).find((item) => item.status === 'stored');
      if (!batch) return 'open';
      try {
        const answer = BatchAnswerSchema.safeParse(await this.call(
          context, 'PUT', `/sessions/${encodeURIComponent(run.run_id)}/batches/${batch.seq}`, batch.body!, { 'X-Content-SHA256': batch.sha256 }, batch));
        if (!answer.success || answer.data.payload_sha256 !== batch.sha256) {
          throw new SyncError('bad_answer', 'The server confirmed other content');
        }
        await saveBatch({ ...batch, status: 'confirmed', confirmed_at: nowUtcIso() });
        await this.recount(run.run_id);
        damaged = 0;
      } catch (error) {
        if (!(error instanceof SyncError)) throw error;
        if ((error.code === 'session_not_found' || error.code === 'session_expired') && !registeredAgain) {
          registeredAgain = true;
          if ((await this.register(context, run)) === 'closed') return 'closed';
        } else if ((error.code === 'checksum_mismatch' || error.code === 'client_disconnected') && damaged === 0) {
          damaged += 1;
        } else if (error.code === 'session_finalized') {
          return this.readSession(context, run.run_id, error);
        } else if (error.code === 'batch_conflict') {
          await this.resolveConflict(context, batch, error);
        } else if (error.code === 'payload_too_large' && batch.page_scan_ids.length > 1) {
          await this.abandon(batch, 'payload_too_large');
          await this.plan(context, run, { maxBytes: Math.floor(batch.bytes / 2) });
        } else {
          throw error;
        }
      }
    }
  }

  private async abandon(batch: SyncBatch, reason: string): Promise<void> {
    await saveBatch({ ...batch, status: 'abandoned', abandoned_reason: reason, body: null });
  }

  /** The server holds other bytes under this number. Keep the server's batch and give ours a new number. */
  private async resolveConflict(context: Context, batch: SyncBatch, error: SyncError): Promise<void> {
    const stored = SessionAnswerSchema.safeParse(await this.call(context, 'GET', `/sessions/${encodeURIComponent(batch.session_id)}`));
    const theirs = stored.success ? stored.data.batches?.find((item) => item.seq === batch.seq) : undefined;
    if (!stored.success || !theirs) throw error;
    if (theirs.payload_sha256 === batch.sha256) {
      await saveBatch({ ...batch, status: 'confirmed', confirmed_at: nowUtcIso() });
      return;
    }
    const session = await getSyncSession(batch.session_id);
    const mine = await getSessionBatches(batch.session_id);
    const taken = [...(stored.data.batches ?? []).map((item) => item.seq), ...mine.map((item) => item.seq)];
    await updateSyncSession(batch.session_id, { foreign_seqs: [...new Set([...session.foreign_seqs, batch.seq])] });
    await renumberBatch(batch, Math.max(...taken) + 1, 'batch_conflict');
  }

  private async readSession(context: Context, sessionId: string, error: SyncError): Promise<'closed'> {
    const state = await this.applyServerStatus(
      context, sessionId, await this.call(context, 'GET', `/sessions/${encodeURIComponent(sessionId)}`));
    if (state === 'open') throw error;
    return state;
  }

  private async finalize(context: Context, run: ScanRun): Promise<void> {
    const id = run.run_id;
    let resent = false;
    for (;;) {
      const all = await getSessionBatches(id);
      const { foreign_seqs: foreign } = await getSyncSession(id);
      const sent = all.filter((batch) => batch.status === 'confirmed');
      const outcomes = emptyOutcomes();
      for (const batch of sent) {
        for (const name of Object.keys(outcomes) as Array<keyof typeof outcomes>) outcomes[name] += batch.outcomes[name] ?? 0;
      }
      const body = toFinalize(run, {
        batches: [...new Set([...sent.map((batch) => batch.seq), ...foreign])].sort((a, b) => a - b),
        page_scans: sent.reduce((sum, batch) => sum + batch.page_scan_ids.length, 0),
        observations: sent.reduce((sum, batch) => sum + batch.observations, 0),
        outcomes,
      }, all.filter((batch) => batch.status === 'abandoned' && !foreign.includes(batch.seq))
        .map((batch) => ({ seq: batch.seq, reason: batch.abandoned_reason ?? 'replaced' })));
      try {
        const answer = await this.call(context, 'POST', `/sessions/${encodeURIComponent(id)}/finalize`, JSON.stringify(body));
        if ((answer as { status?: unknown } | null)?.status !== 'finalized') {
          throw new SyncError('bad_answer', 'Unexpected answer to finalize');
        }
        await this.confirmSession(context, id);
        return;
      } catch (error) {
        if (!(error instanceof SyncError)) throw error;
        if (error.code === 'session_finalized') {
          await this.readSession(context, id, error);
          return;
        }
        if (resent) throw error;
        resent = true;
        if (error.code === 'session_not_found' || error.code === 'session_expired') {
          if ((await this.register(context, run)) === 'closed') return;
        } else if (error.code === 'incomplete' && Array.isArray(error.details.missing_batches)) {
          const missing = new Set(error.details.missing_batches as number[]);
          for (const batch of sent.filter((item) => missing.has(item.seq))) {
            await saveBatch({ ...batch, status: 'stored', confirmed_at: null });
          }
        } else {
          throw error;
        }
        if ((await this.sendBatches(context, run)) === 'closed') return;
      }
    }
  }

  // ---------------------------------------------------------------- requests

  private async target(given?: { baseUrl: string; token: string }): Promise<Target> {
    const settings = await getSettings();
    const token = (given?.token ?? settings.backend_api_token).trim();
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(given?.baseUrl ?? settings.backend_base_url);
    } catch (error) {
      throw new SyncError('bad_address', (error as Error).message);
    }
    if (!token) throw new SyncError('not_configured', 'No token');
    if (!TOKEN_PATTERN.test(token)) throw new SyncError('invalid_token', 'The token is not valid');
    if (!(await this.adapter.hasHostPermission(hostPermissionPattern(baseUrl)))) {
      throw new SyncError('host_permission_missing', 'No permission for this address');
    }
    return { baseUrl, token };
  }

  private async hello(target: Target): Promise<{ answer: HelloAnswer; connection: SyncConnection }> {
    const settings = await getSettings();
    const sentAt = this.now();
    const raw = await this.request(target, 'POST', '/hello', JSON.stringify({
      collector_id: settings.collector_id,
      extension_version: EXTENSION_VERSION,
      browser: this.adapter.kind,
      client_time: new Date(sentAt).toISOString(),
    }));
    const parsed = HelloAnswerSchema.safeParse(raw);
    if (!parsed.success) throw new SyncError('bad_answer', 'Unexpected answer to hello');
    const answer = parsed.data;
    const connection: SyncConnection = {
      ok: true,
      checked_at: nowUtcIso(),
      base_url: target.baseUrl,
      connection_id: answer.connection_id,
      contract_version: answer.contract_version,
      data_class: answer.policy.synthetic_only ? 'synthetic' : 'live',
      manual_allowed: answer.sync.manual,
      automatic_allowed: answer.sync.automatic,
      clock_offset_ms: Math.round(Date.parse(answer.server_time) - (sentAt + this.now()) / 2),
      problem: null,
    };
    await saveSyncConnection(connection);
    await saveRuntimeState({ last_heartbeat_at: connection.checked_at });
    return { answer, connection };
  }

  private async saveProblem(baseUrl: string, error: SyncError): Promise<SyncConnection> {
    const known = await getSyncConnection();
    const connection: SyncConnection = {
      ok: false, checked_at: nowUtcIso(), base_url: baseUrl, connection_id: known?.connection_id ?? null,
      contract_version: known?.contract_version ?? null, data_class: known?.data_class ?? null, manual_allowed: false,
      automatic_allowed: false, clock_offset_ms: null, problem: problemOf(error),
    };
    await saveSyncConnection(connection);
    return connection;
  }

  private call(context: Context, method: string, path: string, body?: string, headers?: Record<string, string>,
               batch?: SyncBatch): Promise<unknown> {
    return this.retrying(context.job, context.settings.maxFailures, async () => {
      if (batch) await saveBatch({ ...batch, attempts: (batch.attempts += 1) });
      return this.request(context, method, path, body, headers);
    });
  }

  /** Repeats `work` while the server is away or asks to wait. Gives up after `maxFailures` failures without progress. */
  private async retrying<T>(job: SyncJob, maxFailures: number, work: () => Promise<T>): Promise<T> {
    for (;;) {
      this.checkCancelled();
      try {
        const result = await work();
        if (job.failures > 0 || job.next_retry_at) await this.patchJob(job, { failures: 0, next_retry_at: null, problem: null });
        return result;
      } catch (error) {
        this.checkCancelled();
        if (!(error instanceof SyncError) || decideError(error) !== 'retry') throw error;
        if (error.status !== 429) {
          await this.patchJob(job, { failures: job.failures + 1, problem: problemOf(error) });
          if (job.failures >= maxFailures) {
            await this.patchJob(job, { failures: 0 });
            // One session that always fails must not hold back the others, but without a server nobody can sync.
            throw error.status === 500
              ? new SyncError('server_failed', adviceFor('store_unavailable', error.message), 500)
              : new SyncError('not_reachable', adviceFor(error.code, adviceFor('network', error.message)), error.status);
          }
        }
        const backoff = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** Math.max(0, job.failures - 1));
        const delay = error.retryAfterMs ?? Math.round(backoff * (0.8 + 0.4 * this.random()));
        if (delay > MAX_INLINE_WAIT_MS) throw new WaitLater(delay, error);
        await this.sleep(delay);
      }
    }
  }

  private checkCancelled(): void {
    if (this.cancelled) throw new Cancelled('cancelled');
  }

  /** One request. Every failure becomes a SyncError with the code of the contract. */
  private async request(target: Target, method: string, path: string, body?: string, headers?: Record<string, string>): Promise<unknown> {
    const controller = new AbortController();
    this.controller = controller;
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetchFn(`${target.baseUrl}${API_PREFIX}${path}`, {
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
        details
      );
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError('network', 'The server could not be reached');
    } finally {
      clearTimeout(timer);
      if (this.controller === controller) this.controller = null;
    }
  }
}
