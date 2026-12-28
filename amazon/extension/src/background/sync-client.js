/**
 * Sends preset runs to Merch Research (Amazon Collector Sync API, protocol 1).
 *
 * - hello -> PUT session -> PUT batches/{seq} -> POST finalize; every call can be repeated.
 * - The exact bytes of a batch are stored before they are sent and the same bytes go out on every retry, so a lost
 *   answer is harmless: the server recognises the batch and answers `duplicate`.
 * - "Sync now" sends what was collected so far; finalize is sent only once the run ended (completed, stopped, failed).
 * - One sync runs at a time. Its state is stored, so an alarm or a new service worker continues where it stopped.
 * - A token or permission problem stops everything; a problem with one session only stops that one.
 */

import {
  API_PREFIX,
  COLLECTOR_PROTOCOL,
  SyncError,
  TOKEN_PATTERN,
  adviceFor,
  buildFinalizeBody,
  buildRegistration,
  buildSessionBody,
  confirmsBatch,
  decideError,
  hostPermissionPattern,
  normalizeBaseUrl,
  planBatches,
  readBsrTargets,
  readHello,
  readSessionAnswer,
  readSnapshot,
  sha256Hex,
  toDetailPayload,
  toPagePayload,
} from '../shared/sync-contract.js';
import { BSR_REFRESH_KIND } from '../shared/presets.js';
import {
  BATCH_STATUS,
  DONE_STATUSES,
  OUTBOX_STATUS,
  addPlannedBatches,
  getOutboxBatches,
  getOutboxSession,
  listOutboxSessions,
  refreshOutboxCounts,
  saveOutboxBatch,
  updateOutboxSession,
} from '../shared/outbox.js';
import {
  getSyncConnection,
  getSyncJob,
  getSyncSettings,
  saveSyncConnection,
  saveSyncJob,
  saveSyncSettings,
} from '../shared/sync-store.js';

export const ALARM_SYNC_CONTINUE = 'amz_sync_continue';

/** Chrome ends a service worker when one fetch takes 30 seconds. */
const REQUEST_TIMEOUT_MS = 25000;
const FIRST_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 15 * 60000;
/** Failures in a row before the sync gives up and says so. */
const MAX_FAILURES = 5;
/** Shorter waits happen in place; longer ones are left to the alarm, because the worker may not live that long. */
const MAX_INLINE_WAIT_MS = 10000;

const nowIso = () => new Date().toISOString();
const pathOf = (sessionId) => `/sessions/${encodeURIComponent(sessionId)}`;
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The job continues later; nothing is lost and nothing is wrong. */
class WaitLater extends Error {
  constructor(delayMs, reason) {
    super('wait');
    this.delayMs = delayMs;
    this.reason = reason;
  }
}

function problemOf(error) {
  const out = { code: error.code, message: adviceFor(error.code, error.message) };
  if (error.status) out.http_status = error.status;
  if (error.details && Object.keys(error.details).length > 0) out.details = error.details;
  return out;
}

export function browserPlatform() {
  return {
    fetch: (input, init) => globalThis.fetch(input, init),
    hasHostPermission: (pattern) => chrome.permissions.contains({ origins: [pattern] }),
    setAlarm: async (name, info) => {
      await chrome.alarms.create(name, info);
    },
    clearAlarm: async (name) => {
      await chrome.alarms.clear(name);
    },
    extensionVersion: chrome.runtime.getManifest().version,
    browser: 'chrome',
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random: Math.random,
  };
}

export class CollectorSyncClient {
  /**
   * @param platform  what the client needs from the browser (see browserPlatform)
   * @param data      `{ getJob(jobId), getPages(jobId), getDetails(jobId) }` read from the collector's own stores
   * @param onChange  called after every visible change, to refresh the side panel
   */
  constructor(platform, data, onChange = () => {}) {
    this.platform = platform;
    this.data = data;
    this.onChange = onChange;
    this.running = null;
  }

  // ---------------------------------------------------------------- what a person, a finished run or the alarm starts

  /** Checks address, token and permission and stores the answer. Sends no collected data. */
  async testConnection() {
    try {
      await this.hello(await this.target());
    } catch (error) {
      if (!(error instanceof SyncError)) throw error;
      await this.saveProblem(error);
    }
    this.notify();
    return getSyncConnection();
  }

  /**
   * The products whose BSR Merch Research wants read again, best sellers first. Refused before anything is read when
   * the server does not offer it or would not take the readings now.
   */
  async bsrTargets() {
    try {
      const target = await this.target();
      const hello = await this.hello(target);
      this.notify();
      if (!hello.bsr_refresh) throw new SyncError('bsr_refresh_unsupported', 'This Merch Research does not offer the BSR update');
      this.checkAllowed(hello, 'manual');
      const answer = readBsrTargets(await this.request(target, 'GET', '/bsr-targets'));
      if (!answer) throw new SyncError('bad_answer', 'Unexpected answer to the BSR list');
      return answer;
    } catch (error) {
      if (!(error instanceof SyncError)) throw error;
      throw new Error(problemOf(error).message);
    }
  }

  /** Starts a sync and returns at once. A second call while one runs changes nothing. */
  async start(trigger, jobIds = null, { duringRun = false } = {}) {
    if (this.running) return { started: false, reason: 'running' };
    if (trigger === 'automatic') {
      const [settings, connection, active] = await Promise.all([
        getSyncSettings(),
        getSyncConnection(),
        getSyncJob().then((j) => Boolean(j?.active)),
      ]);
      // Only while the person turned it on here and the server allows it.
      if (active || !settings.automatic) return { started: false, reason: 'automatic_off' };
      if (!connection?.ok || !connection.automatic_allowed) {
        // The stored answer may be older than a change in Merch Research: ask once more before giving up.
        const fresh = await this.testConnection();
        if (!fresh?.ok || !fresh.automatic_allowed) return { started: false, reason: 'automatic_off' };
      }
    }
    if (this.running) return { started: false, reason: 'running' };
    this.run(async () => {
      await saveSyncJob({
        active: true,
        trigger,
        job_ids: jobIds,
        // Set for a BSR update that goes on: what was read so far is sent, the session stays open.
        during_run: duringRun,
        started_at: nowIso(),
        finished_at: null,
        next_retry_at: null,
        failures: 0,
        current_job_id: null,
        sessions_finalized: 0,
        batches_sent: 0,
        problem: null,
      });
    });
    return { started: true };
  }

  /** Clears the problem of blocked sessions and starts a manual sync for them. */
  async retry(jobIds = null) {
    for (const record of await listOutboxSessions()) {
      if (record.status !== OUTBOX_STATUS.BLOCKED) continue;
      if (jobIds && !jobIds.includes(record.job_id)) continue;
      await updateOutboxSession(record.job_id, { status: OUTBOX_STATUS.PENDING, problem: null });
    }
    return this.start('manual', jobIds);
  }

  /** Called by the alarm and at every start of the worker. */
  async resumeIfNeeded() {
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
  async idle() {
    while (this.running) await this.running;
  }

  /** Reads the server's view of one session again (status and the snapshot verdict). */
  async refreshSession(jobId) {
    const record = await getOutboxSession(jobId);
    if (!record?.registered) throw new Error('This run was not sent yet.');
    try {
      const raw = await this.request(await this.target(), 'GET', pathOf(record.session_id));
      await this.applyServerStatus(record, raw);
    } catch (error) {
      if (!(error instanceof SyncError)) throw error;
      await updateOutboxSession(jobId, { problem: problemOf(error) });
    }
    this.notify();
    return getOutboxSession(jobId);
  }

  notify() {
    try {
      this.onChange();
    } catch (_) {
      // The side panel may be closed.
    }
  }

  // ---------------------------------------------------------------- job

  run(prepare) {
    this.running = prepare()
      .then(() => this.runJob())
      .catch(async (error) => {
        const id = (await getSyncJob())?.current_job_id;
        if (id) await updateOutboxSession(id, { status: OUTBOX_STATUS.PENDING });
        await this.finishJob({
          code: 'internal_error',
          message: `The sync stopped unexpectedly (${error?.message || error}). The data stays here; try again.`,
        });
      })
      .finally(() => {
        this.running = null;
        this.notify();
      });
  }

  async runJob() {
    const job = await getSyncJob();
    if (!job?.active) return;
    // If the browser stops the worker, this alarm starts it again.
    await this.platform.setAlarm(ALARM_SYNC_CONTINUE, { delayInMinutes: 1, periodInMinutes: 1 });
    try {
      const target = await this.target();
      const hello = await this.retrying(job, () => this.hello(target));
      this.checkAllowed(hello, job.trigger);
      const context = { ...target, hello, job };
      // Asked again after every session, so a run that ends meanwhile is sent (and finalized) too.
      const tried = new Set();
      for (;;) {
        const next = (await this.candidates(job)).find((c) => !tried.has(c.key));
        if (!next) break;
        tried.add(next.key);
        await this.patchJob(job, { current_job_id: next.record.job_id });
        await this.syncSession(context, next.record);
        this.notify();
      }
      await this.finishJob(null);
    } catch (error) {
      if (error instanceof WaitLater) {
        const next = this.platform.now() + error.delayMs;
        await this.patchJob(job, { next_retry_at: new Date(next).toISOString(), problem: problemOf(error.reason) });
        if (job.current_job_id) {
          await updateOutboxSession(job.current_job_id, { status: OUTBOX_STATUS.WAITING, problem: problemOf(error.reason) });
        }
        await this.platform.setAlarm(ALARM_SYNC_CONTINUE, { when: next });
        return;
      }
      if (!(error instanceof SyncError)) throw error;
      if (error.code === 'automatic_sync_disabled') await saveSyncSettings({ automatic: false });
      if (job.current_job_id) {
        await updateOutboxSession(job.current_job_id, { status: OUTBOX_STATUS.PENDING, problem: problemOf(error) });
      }
      await this.saveProblem(error);
      await this.finishJob(problemOf(error));
    }
  }

  /** Sessions still to send: not finished, not waiting for a person, and for an automatic sync only ended runs. */
  async candidates(job) {
    const out = [];
    for (const record of await listOutboxSessions()) {
      if (DONE_STATUSES.includes(record.status) || record.status === OUTBOX_STATUS.BLOCKED) continue;
      if (job.job_ids && !job.job_ids.includes(record.job_id)) continue;
      const ended = Boolean((await this.data.getJob(record.job_id))?.isFinished);
      if (job.trigger === 'automatic' && !ended && !job.during_run) continue;
      // A session is tried once while its run goes on and once more after the run ended.
      out.push({ record, key: `${record.job_id}:${ended}` });
    }
    // Oldest first.
    return out.reverse();
  }

  async patchJob(job, patch) {
    Object.assign(job, patch);
    await saveSyncJob(job);
  }

  async finishJob(problem) {
    const job = await getSyncJob();
    if (job) {
      await saveSyncJob({ ...job, active: false, finished_at: nowIso(), next_retry_at: null, current_job_id: null, problem });
    }
    await this.platform.clearAlarm(ALARM_SYNC_CONTINUE);
  }

  checkAllowed(hello, trigger) {
    if (!hello.sync.manual) {
      throw hello.policy.synthetic_only || hello.policy.live_collection
        ? new SyncError('sync_paused', 'Sync is paused', 403)
        : new SyncError('policy_not_approved', 'Live collection is not opened', 403);
    }
    if (trigger === 'automatic' && !hello.sync.automatic) {
      throw new SyncError('automatic_sync_disabled', 'Automatic sync is off', 403);
    }
  }

  // ---------------------------------------------------------------- one session

  async syncSession(context, record) {
    const jobId = record.job_id;
    try {
      const local = await this.data.getJob(jobId);
      if (!local) {
        throw new SyncError('local_data_missing', 'The run is no longer stored');
      }
      await updateOutboxSession(jobId, { status: OUTBOX_STATUS.SENDING, problem: null });
      this.notify();

      let current = await getOutboxSession(jobId);
      if (!current.registration) {
        const refresh = local.kind === BSR_REFRESH_KIND;
        const collected = refresh ? await this.data.getDetails(jobId) : await this.data.getPages(jobId);
        if (collected.length === 0) {
          // Nothing to say yet: the ZIP and the first page come with page 1.
          await updateOutboxSession(jobId, {
            status: local.isFinished ? OUTBOX_STATUS.CLOSED : OUTBOX_STATUS.PENDING,
            problem: { code: 'nothing_collected', message: `No ${refresh ? 'product' : 'page'} was collected in this run, so there is nothing to send.` },
          });
          return;
        }
        current = await updateOutboxSession(jobId, {
          registration: buildRegistration({ job: local, dataClass: context.hello.data_class }),
        });
      }
      if (current.registration.data_class !== context.hello.data_class) {
        throw new SyncError('wrong_data_class', 'This run was registered for another kind of connection');
      }

      await this.plan(context, current, local);
      if ((await this.register(context, current, local)) !== 'open') return;
      if ((await this.sendBatches(context, current, local)) !== 'open') return;
      if (local.isFinished) {
        await this.finalize(context, current, local);
      } else {
        await updateOutboxSession(jobId, { status: OUTBOX_STATUS.PARTIAL });
      }
    } catch (error) {
      if (error instanceof WaitLater) throw error;
      if (!(error instanceof SyncError) || decideError(error) === 'stop_all') throw error;
      await updateOutboxSession(jobId, { status: OUTBOX_STATUS.BLOCKED, problem: problemOf(error) });
    }
  }

  /** Puts every page and detail that is in no batch yet (or was collected again) into stored batches. */
  async plan(context, record, local) {
    const jobId = record.job_id;
    const [pages, details] = await Promise.all([this.data.getPages(jobId), this.data.getDetails(jobId)]);
    const newPages = pages
      .filter((pm) => record.planned_pages[pm.page_number] !== pm.crawl_time)
      .map(toPagePayload);
    const newDetails = details
      // Merch Research keeps the first final reading of a product per session, so a doubtful one waits (1.3.1).
      .filter((dr) => local.isFinished || !dr.bsr_doubt)
      .filter((dr) => record.planned_details[dr.asin] !== dr.captured_at)
      .map(toDetailPayload);
    if (newPages.length === 0 && newDetails.length === 0) return;
    const planned = planBatches({ pages: newPages, details: newDetails }, context.hello.limits);
    for (const batch of planned) batch.sha256 = await sha256Hex(batch.body);
    const next = await addPlannedBatches(jobId, planned);
    Object.assign(record, next);
    this.notify();
  }

  /** `open` when batches may be sent, `closed` when the server already has, or no longer wants, the session. */
  async register(context, record, local) {
    const body = buildSessionBody({
      registration: record.registration,
      job: local,
      trigger: context.job.trigger,
      extensionVersion: this.platform.extensionVersion,
    });
    const raw = await this.call(context, 'PUT', pathOf(record.session_id), JSON.stringify(body));
    await updateOutboxSession(record.job_id, { registered: true });
    record.registered = true;
    return this.applyServerStatus(record, raw);
  }

  async applyServerStatus(record, raw) {
    const answer = readSessionAnswer(raw);
    if (!answer) throw new SyncError('bad_answer', 'Unexpected answer to the session');
    const snapshot = answer.snapshot || undefined;
    if (answer.status === 'finalized') {
      await updateOutboxSession(record.job_id, (r) => ({
        status: OUTBOX_STATUS.FINALIZED,
        server_status: 'finalized',
        snapshot: snapshot || r.snapshot,
        finalize: { ...r.finalize, state: 'done' },
        problem: null,
      }));
      return 'closed';
    }
    if (answer.status === 'voided' || answer.status === 'abandoned') {
      await updateOutboxSession(record.job_id, {
        status: OUTBOX_STATUS.CLOSED,
        server_status: answer.status,
        problem: { code: answer.status, message: 'An administrator removed this session in Merch Research. Nothing more is sent.' },
      });
      return 'closed';
    }
    await updateOutboxSession(record.job_id, (r) => ({ server_status: 'open', snapshot: snapshot || r.snapshot }));
    return 'open';
  }

  async sendBatches(context, record, local) {
    const jobId = record.job_id;
    let registeredAgain = false;
    let damaged = false;
    for (;;) {
      const batch = (await getOutboxBatches(jobId)).find((b) => b.status === BATCH_STATUS.STORED);
      if (!batch) return 'open';
      try {
        // Every request counts, retries included; the body is always the stored text.
        const answer = await this.retrying(context.job, async () => {
          batch.attempts = (batch.attempts || 0) + 1;
          await saveOutboxBatch(batch);
          return this.request(context, 'PUT', `${pathOf(record.session_id)}/batches/${batch.seq}`, batch.body, {
            'X-Content-SHA256': batch.sha256,
          });
        });
        if (!confirmsBatch(answer, batch.sha256)) {
          throw new SyncError('batch_not_confirmed', 'The server did not confirm this batch');
        }
        await saveOutboxBatch({ ...batch, status: BATCH_STATUS.CONFIRMED, server_status: answer.status, confirmed_at: nowIso() });
        await refreshOutboxCounts(jobId);
        await updateOutboxSession(jobId, { last_sent_at: nowIso() });
        await this.patchJob(context.job, { batches_sent: (context.job.batches_sent || 0) + 1 });
        damaged = false;
        this.notify();
      } catch (error) {
        if (!(error instanceof SyncError)) throw error;
        if ((error.code === 'session_not_found' || error.code === 'session_expired') && !registeredAgain) {
          registeredAgain = true;
          if ((await this.register(context, record, local)) === 'closed') return 'closed';
        } else if ((error.code === 'checksum_mismatch' || error.code === 'client_disconnected') && !damaged) {
          damaged = true;
        } else if (error.code === 'session_finalized' || error.code === 'session_voided') {
          return this.readClosed(context, record, error);
        } else if (error.code === 'batch_conflict') {
          await this.resolveConflict(context, record, batch, error);
        } else {
          throw error;
        }
      }
    }
  }

  /** The server holds a batch under this number. The same bytes: it is done. Other bytes: stop and say so. */
  async resolveConflict(context, record, batch, error) {
    const answer = readSessionAnswer(await this.call(context, 'GET', pathOf(record.session_id)));
    const theirs = answer?.batches.find((b) => b.seq === batch.seq);
    if (theirs && theirs.payload_sha256 === batch.sha256) {
      await saveOutboxBatch({ ...batch, status: BATCH_STATUS.CONFIRMED, server_status: 'duplicate', confirmed_at: nowIso() });
      await refreshOutboxCounts(record.job_id);
      return;
    }
    error.details = { ...error.details, seq: batch.seq, ours: batch.sha256, theirs: theirs?.payload_sha256 ?? null };
    throw error;
  }

  async readClosed(context, record, error) {
    const state = await this.applyServerStatus(record, await this.call(context, 'GET', pathOf(record.session_id)));
    if (state === 'open') throw error;
    return state;
  }

  async finalize(context, record, local) {
    const jobId = record.job_id;
    let resent = false;
    for (;;) {
      const confirmed = (await getOutboxBatches(jobId)).filter((b) => b.status === BATCH_STATUS.CONFIRMED);
      const body = buildFinalizeBody({ job: local, batches: confirmed });
      try {
        await updateOutboxSession(jobId, (r) => ({ finalize: { ...r.finalize, state: 'sent', collection_status: body.collection_status } }));
        const answer = await this.call(context, 'POST', `${pathOf(record.session_id)}/finalize`, JSON.stringify(body));
        if (!isObject(answer)) throw new SyncError('bad_answer', 'Unexpected answer to finalize');
        await updateOutboxSession(jobId, {
          status: OUTBOX_STATUS.FINALIZED,
          server_status: 'finalized',
          snapshot: readSnapshot(answer.snapshot),
          finalize: { state: 'done', collection_status: body.collection_status, at: nowIso(), expected: body.expected },
          problem: null,
        });
        await this.patchJob(context.job, { sessions_finalized: (context.job.sessions_finalized || 0) + 1 });
        return;
      } catch (error) {
        if (!(error instanceof SyncError)) throw error;
        if (error.code === 'session_finalized' || error.code === 'session_voided') {
          await this.readClosed(context, record, error);
          return;
        }
        if (resent) throw error;
        resent = true;
        if (error.code === 'session_not_found' || error.code === 'session_expired') {
          if ((await this.register(context, record, local)) === 'closed') return;
        } else if (error.code === 'incomplete' && Array.isArray(error.details.missing_batches)) {
          const missing = new Set(error.details.missing_batches);
          for (const batch of confirmed.filter((b) => missing.has(b.seq))) {
            await saveOutboxBatch({ ...batch, status: BATCH_STATUS.STORED });
          }
          await refreshOutboxCounts(jobId);
        } else {
          throw error;
        }
        if ((await this.sendBatches(context, record, local)) === 'closed') return;
      }
    }
  }

  // ---------------------------------------------------------------- requests

  async target() {
    const settings = await getSyncSettings();
    if (!settings.base_url || !settings.token) throw new SyncError('not_configured', 'No connection');
    let baseUrl;
    try {
      baseUrl = normalizeBaseUrl(settings.base_url);
    } catch (error) {
      throw new SyncError('bad_address', error.message);
    }
    if (!TOKEN_PATTERN.test(settings.token)) throw new SyncError('invalid_token', 'The token is not valid');
    if (!(await this.platform.hasHostPermission(hostPermissionPattern(baseUrl)))) {
      throw new SyncError('host_permission_missing', 'No permission for this address');
    }
    return { baseUrl, token: settings.token, collectorId: settings.collector_id };
  }

  async hello(target) {
    const raw = await this.request(
      target,
      'POST',
      '/hello',
      JSON.stringify({
        collector_id: target.collectorId,
        extension_version: this.platform.extensionVersion,
        browser: this.platform.browser,
        client_time: new Date(this.platform.now()).toISOString(),
      })
    );
    const answer = readHello(raw);
    if (!answer) throw new SyncError('bad_answer', 'Unexpected answer to hello');
    await saveSyncConnection({
      ok: true,
      checked_at: nowIso(),
      base_url: target.baseUrl,
      server_time: answer.server_time,
      data_class: answer.data_class,
      manual_allowed: answer.sync.manual,
      automatic_allowed: answer.sync.automatic,
      live_collection: answer.policy.live_collection,
      primary_enabled: answer.primary_enabled,
      bsr_refresh: answer.bsr_refresh,
      presets: answer.presets,
      cutoff: answer.cutoff,
      limits: answer.limits,
      contract_version: answer.contract_version,
      minimum_extension_version: answer.minimum_extension_version,
      problem: null,
    });
    return answer;
  }

  async saveProblem(error) {
    const known = await getSyncConnection();
    await saveSyncConnection({
      ...(known || {}),
      ok: false,
      checked_at: nowIso(),
      base_url: (await getSyncSettings()).base_url,
      manual_allowed: false,
      automatic_allowed: false,
      update_required: ['extension_outdated', 'unsupported_protocol', 'unsupported_encoding'].includes(error.code),
      problem: problemOf(error),
    });
  }

  call(context, method, path, body, headers) {
    return this.retrying(context.job, () => this.request(context, method, path, body, headers));
  }

  /** Repeats `work` while the server is away or asks to wait. Gives up after MAX_FAILURES without progress. */
  async retrying(job, work) {
    for (;;) {
      try {
        const result = await work();
        if (job.failures > 0 || job.next_retry_at) await this.patchJob(job, { failures: 0, next_retry_at: null, problem: null });
        return result;
      } catch (error) {
        if (!(error instanceof SyncError) || decideError(error) !== 'retry') throw error;
        if (error.status !== 429) {
          await this.patchJob(job, { failures: (job.failures || 0) + 1, problem: problemOf(error) });
          if (job.failures >= MAX_FAILURES) {
            await this.patchJob(job, { failures: 0 });
            throw new SyncError('not_reachable', adviceFor(error.code, adviceFor('network', error.message)), error.status);
          }
        }
        const backoff = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** Math.max(0, (job.failures || 1) - 1));
        const delay = error.retryAfterMs ?? Math.round(backoff * (0.8 + 0.4 * this.platform.random()));
        if (delay > MAX_INLINE_WAIT_MS) throw new WaitLater(delay, error);
        this.notify();
        await this.platform.sleep(delay);
      }
    }
  }

  /** One request. Every failure becomes a SyncError with the code of the contract. */
  async request(target, method, path, body, headers = {}) {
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
        // A string is sent as UTF-8: the same bytes the checksum was made of.
        body,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
      });
      const text = await response.text();
      let answer = null;
      try {
        answer = JSON.parse(text);
      } catch (_) {
        if (response.ok) throw new SyncError('bad_answer', 'The answer is not JSON', response.status);
      }
      if (response.ok) return answer;
      const { error_code: code, detail, ...details } = isObject(answer) ? answer : {};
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
    }
  }
}
