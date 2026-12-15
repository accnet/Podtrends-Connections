import {
  broadcastSessionUpdate,
  requestTabContent,
  type ActionResponse,
  type TabInspectionState,
} from './messaging';
import {
  appendLog,
  assertNotSealed,
  createSession,
  findAnyRunningSession,
  getActiveSession,
  getSession,
  getSettings,
  markPageFailedOrBlocked,
  savePageCheckpoint,
  setActiveSnapshotId,
  updateSessionStatus,
} from '../storage/repositories';
import type {
  CaptureMode,
  CollectionSession,
  PageContext,
  PageExtractionPayload,
  PageValidationResult,
  RawObservation,
} from '../types/models';

const pendingAutoNavTimers = new Map<string, ReturnType<typeof setTimeout>>();
let sessionTerminalHook: ((session: CollectionSession) => Promise<void>) | null =
  null;
let extractionMutexLocked = false;

export function registerSessionCompletionHook(
  hook: (session: CollectionSession) => Promise<void>,
): void {
  sessionTerminalHook = hook;
}

function clearAutoNavTimer(snapshotId: string): void {
  const timer = pendingAutoNavTimers.get(snapshotId);
  if (timer) {
    clearTimeout(timer);
    pendingAutoNavTimers.delete(snapshotId);
  }
}

export async function resolveTargetTab(
  explicitTabId?: number,
): Promise<chrome.tabs.Tab | null> {
  if (typeof explicitTabId === 'number') {
    try {
      return await chrome.tabs.get(explicitTabId);
    } catch {
      // Fall through to query
    }
  }

  const rbTabs = await chrome.tabs.query({
    active: true,
    url: ['*://*.redbubble.com/*'],
  });
  if (rbTabs[0]) return rbTabs[0];

  const currentTabs = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });
  return currentTabs[0] ?? null;
}

export async function inspectTabState(
  explicitTabId?: number,
): Promise<TabInspectionState> {
  const activeSession = await getActiveSession();
  const tab = await resolveTargetTab(explicitTabId);

  if (!tab || typeof tab.id !== 'number' || !tab.url) {
    return {
      tabId: null,
      url: '',
      validation: null,
      activeSession,
      error: 'No active browser tab detected.',
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(tab.url);
  } catch {
    return {
      tabId: tab.id,
      url: tab.url,
      validation: null,
      activeSession,
      error: 'Unsupported tab URL.',
    };
  }

  if (!parsedUrl.hostname.endsWith('redbubble.com')) {
    return {
      tabId: tab.id,
      url: tab.url,
      validation: {
        valid: false,
        isSupportedMarketplace: false,
        isCollectibleListing: false,
        isTrending: false,
        blocked: false,
        blockReason: 'invalid_page',
        message: 'Open a Redbubble Trending / Shop listing tab to start collecting.',
        context: null,
      },
      activeSession,
    };
  }

  const res = await requestTabContent<PageValidationResult>(tab.id, {
    type: 'CS_INSPECT_PAGE',
  });

  if (!res.ok || !res.data) {
    return {
      tabId: tab.id,
      url: tab.url,
      validation: null,
      activeSession,
      error: res.error,
    };
  }

  return {
    tabId: tab.id,
    url: tab.url,
    validation: res.data,
    activeSession,
  };
}

/**
 * Verifies page context & observation list integrity BEFORE writing to IndexedDB.
 */
export function verifyPagePayloadBeforeWrite(
  session: CollectionSession,
  context: PageContext,
  observations: RawObservation[],
): { ok: boolean; reason?: string; warning?: string } {
  if (!Number.isInteger(context.page) || context.page < 1) {
    return { ok: false, reason: `Invalid page number (${context.page}).` };
  }

  if (
    context.domActivePage !== null &&
    context.domActivePage !== context.page
  ) {
    return {
      ok: false,
      reason: `URL page (${context.page}) mismatches DOM pagination indicator (${context.domActivePage}).`,
    };
  }

  if (
    session.category &&
    context.category &&
    context.category !== session.category
  ) {
    return {
      ok: false,
      reason: `Category mismatch: expected "${session.category}", got "${context.category}".`,
    };
  }

  if (
    session.sort_type &&
    session.sort_type !== 'unknown' &&
    context.sort_type &&
    context.sort_type !== 'unknown' &&
    context.sort_type !== session.sort_type
  ) {
    return {
      ok: false,
      reason: `Sort type mismatch: expected "${session.sort_type}", got "${context.sort_type}".`,
    };
  }

  if (
    session.country &&
    session.country !== 'unknown' &&
    context.country &&
    context.country !== 'unknown' &&
    context.country !== session.country
  ) {
    return {
      ok: false,
      reason: `Market/country changed mid-session: expected "${session.country}", got "${context.country}".`,
    };
  }

  let warning: string | undefined;
  if (
    typeof session.include_mature_content === 'boolean' &&
    typeof context.include_mature_content === 'boolean' &&
    session.include_mature_content !== context.include_mature_content
  ) {
    warning = `Mature content URL parameter changed on page ${context.page} (expected includeMatureContent=${session.include_mature_content}, got ${context.include_mature_content}). Continuing snapshot.`;
  }

  if (!Array.isArray(observations) || observations.length === 0) {
    return { ok: false, reason: 'Observation list is empty.' };
  }

  const invalidWorkCount = observations.filter(
    (o) => !o.work_id || !/^\d{4,}$/.test(o.work_id) || !o.product_url,
  ).length;
  if (invalidWorkCount > 0) {
    return {
      ok: false,
      reason: `${invalidWorkCount} product card(s) failed Work ID / URL integrity verification.`,
    };
  }

  return { ok: true, warning };
}

export async function startNewCollection(params: {
  tabId: number;
  captureMode: CaptureMode;
  targetPages: number;
  scheduleId?: string | null;
  bypassManualAutoFlagForVerifiedSchedule?: boolean;
}): Promise<ActionResponse<CollectionSession>> {
  if (extractionMutexLocked) {
    return {
      ok: false,
      error: 'Another page extraction is currently in progress. Please wait.',
    };
  }

  const settings = await getSettings();
  const isAutoMode =
    params.captureMode === 'multi_auto' ||
    params.captureMode === 'scheduled_auto';

  if (
    isAutoMode &&
    !settings.allow_auto_navigation &&
    !params.bypassManualAutoFlagForVerifiedSchedule
  ) {
    return {
      ok: false,
      error:
        'Auto-navigation is disabled by default for source compliance. Use Assisted Multi-page mode or enable Auto-navigation in Settings only if permitted.',
    };
  }

  // Prevent overlapping running sessions: if scheduled_auto triggers while a session is already running, abort schedule run
  const runningSession = await findAnyRunningSession();
  if (runningSession) {
    if (params.captureMode === 'scheduled_auto') {
      return {
        ok: false,
        error: `Skipped scheduled run because session ${runningSession.snapshot_id} is already running.`,
      };
    }
    clearAutoNavTimer(runningSession.snapshot_id);
    await updateSessionStatus({
      snapshotId: runningSession.snapshot_id,
      status: 'paused',
      logMessage: 'Paused previous running session before starting a new session.',
    });
  }

  extractionMutexLocked = true;
  try {
    let extractRes = await requestTabContent<PageExtractionPayload>(
      params.tabId,
      { type: 'CS_EXTRACT_PAGE' },
    );

    // Retry up to 2 times if tab just navigated and content script / React grid is still hydrating
    for (
      let attempt = 1;
      attempt <= 2 &&
      (!extractRes.ok ||
        !extractRes.data ||
        (!extractRes.data.validation.blocked &&
          !extractRes.data.validation.valid));
      attempt += 1
    ) {
      await sleepMs(isVitestRuntime() ? 25 : 1400);
      extractRes = await requestTabContent<PageExtractionPayload>(
        params.tabId,
        { type: 'CS_EXTRACT_PAGE' },
      );
    }

    if (!extractRes.ok || !extractRes.data) {
      return {
        ok: false,
        error: extractRes.error ?? 'Failed to read Redbubble tab DOM.',
      };
    }

    const payload = extractRes.data;
    if (payload.validation.blocked || !payload.validation.valid) {
      return {
        ok: false,
        error:
          payload.validation.message ||
          'Current page is not valid for collection.',
      };
    }

    const session = await createSession({
      context: payload.context,
      captureMode: params.captureMode,
      targetPages: params.targetPages,
      tabId: params.tabId,
      scheduleId: params.scheduleId ?? null,
    });

    const updated = await processExtractedPayloadForSession(
      session,
      params.tabId,
      payload,
    );

    broadcastSessionUpdate(updated.snapshot_id);
    return { ok: true, data: updated };
  } finally {
    extractionMutexLocked = false;
  }
}

export async function captureCurrentTabIntoSession(params: {
  tabId: number;
  snapshotId?: string;
}): Promise<ActionResponse<CollectionSession>> {
  if (extractionMutexLocked) {
    return { ok: false, error: 'Extraction currently in progress.' };
  }

  const targetId = params.snapshotId ?? (await getActiveSession())?.snapshot_id;
  if (!targetId) {
    return startNewCollection({
      tabId: params.tabId,
      captureMode: 'current_page',
      targetPages: 1,
    });
  }

  const session = await getSession(targetId);
  if (!session) {
    return { ok: false, error: `Session ${targetId} not found.` };
  }

  extractionMutexLocked = true;
  try {
    let extractRes = await requestTabContent<PageExtractionPayload>(
      params.tabId,
      { type: 'CS_EXTRACT_PAGE' },
    );

    // Retry up to 2 times if tab just navigated and content script / React grid is still hydrating
    for (
      let attempt = 1;
      attempt <= 2 &&
      (!extractRes.ok ||
        !extractRes.data ||
        (!extractRes.data.validation.blocked &&
          !extractRes.data.validation.valid));
      attempt += 1
    ) {
      await sleepMs(isVitestRuntime() ? 25 : 1400);
      extractRes = await requestTabContent<PageExtractionPayload>(
        params.tabId,
        { type: 'CS_EXTRACT_PAGE' },
      );
    }

    if (!extractRes.ok || !extractRes.data) {
      return {
        ok: false,
        error: extractRes.error ?? 'Failed to extract page DOM.',
      };
    }

    const updated = await processExtractedPayloadForSession(
      session,
      params.tabId,
      extractRes.data,
    );
    broadcastSessionUpdate(updated.snapshot_id);
    return { ok: true, data: updated };
  } finally {
    extractionMutexLocked = false;
  }
}

async function processExtractedPayloadForSession(
  session: CollectionSession,
  tabId: number,
  payload: PageExtractionPayload,
): Promise<CollectionSession> {
  const latestStored = await getSession(session.snapshot_id);
  const currentSession = latestStored ?? session;
  const pageNum = payload.context.page || currentSession.current_page || 1;

  if (
    currentSession.pages[pageNum]?.status === 'completed' &&
    currentSession.capture_mode !== 'current_page'
  ) {
    return currentSession;
  }

  if (payload.validation.blocked) {
    clearAutoNavTimer(session.snapshot_id);
    const blockedSession = await markPageFailedOrBlocked({
      snapshotId: session.snapshot_id,
      page: pageNum,
      status: 'blocked',
      blockReason: payload.validation.blockReason,
      errorMessage: payload.validation.message,
      url: payload.context.url,
    });
    if (blockedSession && sessionTerminalHook) {
      void sessionTerminalHook(blockedSession);
    }
    return blockedSession ?? session;
  }

  if (!payload.validation.valid || payload.observations.length === 0) {
    clearAutoNavTimer(session.snapshot_id);
    const failedSession = await markPageFailedOrBlocked({
      snapshotId: session.snapshot_id,
      page: pageNum,
      status: 'failed',
      blockReason: payload.validation.blockReason,
      errorMessage:
        payload.validation.message || 'No product observations found on page.',
      url: payload.context.url,
    });
    return failedSession ?? session;
  }

  // Strict pre-write context & list verification
  const preWriteCheck = verifyPagePayloadBeforeWrite(
    currentSession,
    payload.context,
    payload.observations,
  );
  if (!preWriteCheck.ok) {
    clearAutoNavTimer(session.snapshot_id);
    const failedSession = await markPageFailedOrBlocked({
      snapshotId: session.snapshot_id,
      page: pageNum,
      status: 'failed',
      blockReason: 'context_mismatch',
      errorMessage:
        preWriteCheck.reason || 'Context verification failed before write.',
      url: payload.context.url,
    });
    if (failedSession && failedSession.status === 'running') {
      return (
        (await updateSessionStatus({
          snapshotId: session.snapshot_id,
          status: 'paused',
          blockReason: 'context_mismatch',
          logCategory: 'validation',
          logMessage: `Paused session due to pre-write validation failure on page ${pageNum}: ${preWriteCheck.reason}`,
        })) ?? failedSession
      );
    }
    return failedSession ?? session;
  }

  if (preWriteCheck.warning) {
    await appendLog(
      session.snapshot_id,
      'warn',
      preWriteCheck.warning,
      undefined,
      'validation',
      pageNum,
    );
  }

  if (payload.domDiagnostics && payload.domDiagnostics.excludedOutsideGridCards > 0) {
    await appendLog(
      session.snapshot_id,
      'info',
      `Page ${pageNum}: isolated ${payload.domDiagnostics.isolatedGridCards} primary grid cards (excluded ${payload.domDiagnostics.excludedOutsideGridCards} secondary rail card(s) outside ${payload.domDiagnostics.gridContainerDescriptor}).`,
      JSON.stringify(payload.domDiagnostics),
      'extraction',
      pageNum,
    );
  }

  const savedSession = await savePageCheckpoint({
    snapshotId: session.snapshot_id,
    page: pageNum,
    url: payload.context.url,
    country: payload.context.country,
    category: payload.context.category,
    sortType: payload.context.sort_type,
    hasNextPage: payload.nextPageUrl !== null,
    domDeclaredPageSize: payload.context.domDeclaredPageSize,
    rawObservations: payload.observations,
    capturedAt: payload.capturedAt,
  });

  if (savedSession.status === 'completed' && sessionTerminalHook) {
    void sessionTerminalHook(savedSession);
  }

  const isAutoMode =
    savedSession.capture_mode === 'multi_auto' ||
    savedSession.capture_mode === 'scheduled_auto';

  if (savedSession.status === 'running' && isAutoMode) {
    await maybeScheduleAutoNextPage(savedSession, tabId, payload.nextPageUrl);
  }

  return savedSession;
}

function isVitestRuntime(): boolean {
  return typeof process !== 'undefined' && Boolean(process.env?.VITEST);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function urlsShareTargetPage(
  actualUrlRaw: string | undefined,
  expectedUrlRaw: string,
): boolean {
  if (!actualUrlRaw) return false;
  try {
    const actual = new URL(actualUrlRaw);
    const expected = new URL(expectedUrlRaw);
    const actualPage = actual.searchParams.get('page') || '1';
    const expectedPage = expected.searchParams.get('page') || '1';
    return actual.origin === expected.origin && actualPage === expectedPage;
  } catch {
    return false;
  }
}

async function waitForNavigatedTabComplete(
  tabId: number,
  expectedUrl: string,
  timeoutMs = 30000,
): Promise<boolean> {
  const isTest = isVitestRuntime();
  const pollIntervalMs = isTest ? 20 : 500;
  const settleMs = isTest ? 20 : 700;
  const expectedPage = (() => {
    try {
      return Number(new URL(expectedUrl).searchParams.get('page') || '1') || 1;
    } catch {
      return 1;
    }
  })();

  await sleepMs(isTest ? 15 : 350);

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let current: chrome.tabs.Tab;
    try {
      current = await chrome.tabs.get(tabId);
    } catch {
      return false;
    }

    const urlMatches = urlsShareTargetPage(current.url, expectedUrl);
    if (current.status === 'complete' && urlMatches) {
      await sleepMs(settleMs);
      return true;
    }

    // Proceed early if DOM & content script are ready even while 3rd-party tracking pixels keep status === 'loading'
    if (urlMatches && (isTest || Date.now() - start >= 1500)) {
      const inspect = await requestTabContent<PageValidationResult>(tabId, {
        type: 'CS_INSPECT_PAGE',
      });
      if (
        inspect.ok &&
        inspect.data &&
        (inspect.data.blocked ||
          (inspect.data.valid &&
            inspect.data.context?.page === expectedPage))
      ) {
        return true;
      }
    }

    await sleepMs(pollIntervalMs);
  }

  try {
    const alive = await chrome.tabs.get(tabId);
    return Boolean(alive && alive.id !== undefined);
  } catch {
    return false;
  }
}

async function driveProactiveAutoExtraction(params: {
  snapshotId: string;
  tabId: number;
  nextPending: number;
  targetUrl: string;
}): Promise<void> {
  const { snapshotId, tabId, nextPending, targetUrl } = params;

  await waitForNavigatedTabComplete(tabId, targetUrl);

  // If handleContentPageReady is currently extracting this page, wait for it to finish
  const mutexWaitStart = Date.now();
  while (extractionMutexLocked && Date.now() - mutexWaitStart < 8000) {
    await sleepMs(isVitestRuntime() ? 15 : 150);
  }

  const afterNav = await getSession(snapshotId);
  if (!afterNav || afterNav.status !== 'running') return;
  if (afterNav.pages[nextPending]?.status === 'completed') {
    // Passive BG_CONTENT_PAGE_READY already captured and advanced this page
    return;
  }

  const prevFp = afterNav.pages[afterNav.current_page]?.page_fingerprint;
  extractionMutexLocked = true;
  try {
    const latestInLock = await getSession(snapshotId);
    if (
      !latestInLock ||
      latestInLock.status !== 'running' ||
      latestInLock.pages[nextPending]?.status === 'completed'
    ) {
      return;
    }

    let extractRes = await requestTabContent<PageExtractionPayload>(tabId, {
      type: 'CS_EXTRACT_PAGE',
      expectedPage: nextPending,
      disallowFingerprint: prevFp,
    });

    if (
      !extractRes.ok ||
      !extractRes.data ||
      (!extractRes.data.validation.blocked && !extractRes.data.validation.valid)
    ) {
      await sleepMs(isVitestRuntime() ? 30 : 1600);
      extractRes = await requestTabContent<PageExtractionPayload>(tabId, {
        type: 'CS_EXTRACT_PAGE',
        expectedPage: nextPending,
        disallowFingerprint: prevFp,
      });
    }

    const beforeWrite = await getSession(snapshotId);
    if (
      !beforeWrite ||
      beforeWrite.status !== 'running' ||
      beforeWrite.pages[nextPending]?.status === 'completed'
    ) {
      return;
    }

    if (!extractRes.ok || !extractRes.data) {
      await markPageFailedOrBlocked({
        snapshotId,
        page: nextPending,
        status: 'failed',
        blockReason: 'invalid_page',
        errorMessage:
          extractRes.error ||
          `Failed to read page ${nextPending} DOM after navigating to ${targetUrl}.`,
        url: targetUrl,
      });
      await updateSessionStatus({
        snapshotId,
        status: 'paused',
        logCategory: 'session',
        logMessage: `Auto-navigation paused on page ${nextPending}: ${extractRes.error || 'content script unreachable'}.`,
      });
      broadcastSessionUpdate(snapshotId);
      return;
    }

    await processExtractedPayloadForSession(
      beforeWrite,
      tabId,
      extractRes.data,
    );
    broadcastSessionUpdate(snapshotId);
  } finally {
    extractionMutexLocked = false;
  }
}

async function maybeScheduleAutoNextPage(
  session: CollectionSession,
  tabId: number,
  nextPageUrlFromDom: string | null,
): Promise<void> {
  clearAutoNavTimer(session.snapshot_id);
  const settings = await getSettings();
  const isScheduled = session.capture_mode === 'scheduled_auto';

  if (!settings.allow_auto_navigation && !isScheduled) {
    await updateSessionStatus({
      snapshotId: session.snapshot_id,
      status: 'paused',
      logMessage:
        'Auto-navigation disabled in Settings; session paused at checkpoint.',
    });
    return;
  }

  const nextPending = findNextPendingPage(session);
  if (nextPending === null) {
    const completed = await updateSessionStatus({
      snapshotId: session.snapshot_id,
      status: 'completed',
      logMessage: 'All target pages completed.',
    });
    if (completed && sessionTerminalHook) {
      void sessionTerminalHook(completed);
    }
    return;
  }

  let targetUrl = nextPageUrlFromDom;
  if (!targetUrl && session.last_url) {
    if (nextPending !== session.current_page + 1) {
      try {
        const u = new URL(session.last_url);
        u.searchParams.set('page', String(nextPending));
        targetUrl = u.href;
      } catch {
        targetUrl = null;
      }
    }
  }

  if (!targetUrl) {
    const completed = await updateSessionStatus({
      snapshotId: session.snapshot_id,
      status: 'completed',
      logMessage: `Reached final available listing page (page ${session.current_page}). Finishing session.`,
    });
    if (completed && sessionTerminalHook) {
      void sessionTerminalHook(completed);
    }
    broadcastSessionUpdate(session.snapshot_id);
    return;
  }

  const delay = Math.max(50, settings.auto_nav_delay_ms);
  await appendLog(
    session.snapshot_id,
    'info',
    `Auto-navigating to page ${nextPending} in ${(delay / 1000).toFixed(1)}s...`,
    undefined,
    'session',
    nextPending,
  );
  broadcastSessionUpdate(session.snapshot_id);

  const timer = setTimeout(async () => {
    pendingAutoNavTimers.delete(session.snapshot_id);
    const latest = await getSession(session.snapshot_id);
    if (!latest || latest.status !== 'running') return;
    if (latest.pages[nextPending]?.status === 'completed') return;
    try {
      await chrome.tabs.update(tabId, { url: targetUrl! });
      await driveProactiveAutoExtraction({
        snapshotId: session.snapshot_id,
        tabId,
        nextPending,
        targetUrl: targetUrl!,
      });
    } catch (err) {
      await updateSessionStatus({
        snapshotId: session.snapshot_id,
        status: 'paused',
        logMessage: `Tab navigation interrupted (${err instanceof Error ? err.message : 'tab closed'}). Session safely paused.`,
      });
      broadcastSessionUpdate(session.snapshot_id);
    }
  }, delay);

  pendingAutoNavTimers.set(session.snapshot_id, timer);
}

function findNextPendingPage(session: CollectionSession): number | null {
  const pageNums = Object.keys(session.pages)
    .map(Number)
    .sort((a, b) => a - b);
  for (const p of pageNums) {
    const st = session.pages[p]?.status;
    if (st === 'pending' || st === 'failed') {
      return p;
    }
  }
  return null;
}

export async function pauseCollectionSession(
  snapshotId: string,
): Promise<ActionResponse<CollectionSession>> {
  clearAutoNavTimer(snapshotId);
  const updated = await updateSessionStatus({
    snapshotId,
    status: 'paused',
    logMessage: 'Session paused by user.',
  });
  if (!updated) return { ok: false, error: 'Session not found.' };
  broadcastSessionUpdate(snapshotId);
  return { ok: true, data: updated };
}

export async function finishCollectionSession(
  snapshotId: string,
): Promise<ActionResponse<CollectionSession>> {
  clearAutoNavTimer(snapshotId);
  const updated = await updateSessionStatus({
    snapshotId,
    status: 'completed',
    logMessage: 'Session marked finished by user.',
  });
  if (!updated) return { ok: false, error: 'Session not found.' };
  if (sessionTerminalHook) {
    void sessionTerminalHook(updated);
  }
  broadcastSessionUpdate(snapshotId);
  return { ok: true, data: updated };
}

export async function resumeCollectionSession(
  snapshotId: string,
  explicitTabId?: number,
): Promise<ActionResponse<CollectionSession>> {
  const session = await getSession(snapshotId);
  if (!session) return { ok: false, error: 'Session not found.' };
  await assertNotSealed(snapshotId);

  // Pause any other running session before resuming this one
  const otherRunning = await findAnyRunningSession();
  if (otherRunning && otherRunning.snapshot_id !== snapshotId) {
    clearAutoNavTimer(otherRunning.snapshot_id);
    await updateSessionStatus({
      snapshotId: otherRunning.snapshot_id,
      status: 'paused',
      logMessage: `Paused session to resume ${snapshotId}.`,
    });
  }

  const tab = await resolveTargetTab(
    explicitTabId ?? session.tab_id ?? undefined,
  );
  const tabId = tab?.id ?? session.tab_id;

  await setActiveSnapshotId(snapshotId);
  let updated = await updateSessionStatus({
    snapshotId,
    status: 'running',
    blockReason: null,
    tabId: tabId ?? null,
    logMessage: 'Session resumed.',
  });
  if (!updated) return { ok: false, error: 'Failed to update session.' };

  if (typeof tabId === 'number') {
    const extractRes = await requestTabContent<PageExtractionPayload>(tabId, {
      type: 'CS_EXTRACT_PAGE',
    });

    if (extractRes.ok && extractRes.data) {
      const payload = extractRes.data;
      if (payload.validation.blocked) {
        updated = await processExtractedPayloadForSession(
          updated,
          tabId,
          payload,
        );
        broadcastSessionUpdate(snapshotId);
        return {
          ok: false,
          data: updated,
          error: payload.validation.message,
        };
      }

      const currentPage = payload.context.page;
      const pageEntry = updated.pages[currentPage];
      if (
        payload.validation.valid &&
        pageEntry &&
        pageEntry.status !== 'completed' &&
        payload.context.category === updated.category
      ) {
        updated = await processExtractedPayloadForSession(
          updated,
          tabId,
          payload,
        );
        broadcastSessionUpdate(snapshotId);
        return { ok: true, data: updated };
      }

      const isAutoMode =
        updated.capture_mode === 'multi_auto' ||
        updated.capture_mode === 'scheduled_auto';
      if (updated.status === 'running' && isAutoMode) {
        const nextPending = findNextPendingPage(updated);
        if (nextPending !== null && updated.last_url) {
          const nextUrl = new URL(updated.last_url);
          nextUrl.searchParams.set('page', String(nextPending));
          await maybeScheduleAutoNextPage(updated, tabId, nextUrl.href);
        }
      }
    }
  }

  broadcastSessionUpdate(snapshotId);
  return { ok: true, data: updated };
}

export async function handleContentPageReady(params: {
  tabId: number;
  url: string;
  validation: PageValidationResult;
}): Promise<void> {
  if (extractionMutexLocked) return;

  const active = await getActiveSession();
  if (!active || active.status !== 'running') {
    broadcastSessionUpdate(active?.snapshot_id ?? null);
    return;
  }

  if (active.tab_id !== null && active.tab_id !== params.tabId) {
    return;
  }

  if (params.validation.blocked) {
    clearAutoNavTimer(active.snapshot_id);
    const blocked = await markPageFailedOrBlocked({
      snapshotId: active.snapshot_id,
      page: params.validation.context?.page ?? active.current_page + 1,
      status: 'blocked',
      blockReason: params.validation.blockReason,
      errorMessage: params.validation.message,
      url: params.url,
    });
    if (blocked && sessionTerminalHook) {
      void sessionTerminalHook(blocked);
    }
    broadcastSessionUpdate(active.snapshot_id);
    return;
  }

  if (!params.validation.valid || !params.validation.context) {
    return;
  }

  if (active.capture_mode === 'current_page') {
    return;
  }

  const ctx = params.validation.context;
  if (ctx.category !== active.category) {
    return;
  }

  const maxAllowedPage = active.start_page + active.target_pages - 1;
  if (ctx.page < active.start_page || ctx.page > maxAllowedPage) {
    return;
  }

  if (active.pages[ctx.page]?.status === 'completed') {
    return;
  }

  // Pass previous completed page's fingerprint to content script so it never captures stale SPA DOM!
  const prevFp = active.pages[active.current_page]?.page_fingerprint;

  extractionMutexLocked = true;
  try {
    const extractRes = await requestTabContent<PageExtractionPayload>(
      params.tabId,
      {
        type: 'CS_EXTRACT_PAGE',
        expectedPage: ctx.page,
        disallowFingerprint: prevFp,
      },
    );
    if (!extractRes.ok || !extractRes.data) {
      return;
    }

    await processExtractedPayloadForSession(
      active,
      params.tabId,
      extractRes.data,
    );
    broadcastSessionUpdate(active.snapshot_id);
  } finally {
    extractionMutexLocked = false;
  }
}
