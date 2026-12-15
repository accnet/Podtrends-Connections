/**
 * Cross-Browser WebExtensions Adapter (V1.1)
 *
 * Fixes V1.0 P0/P1 issues:
 * 1. Navigation Commit Race: `navigateTabAndWait` attaches `onUpdated` BEFORE or alongside
 *    `tabs.update` and verifies URL transition / loading->complete cycle so reused tabs
 *    NEVER return the stale DOM of the previous page.
 * 2. Intentional Tab Close Tracking: distinguishes operator/engine Pause/Stop tab cleanup
 *    (`TabClosedError` with `reason = 'intentional_cleanup' | 'external_close'`) from crashes.
 */

export type BrowserKind = 'chrome' | 'firefox' | 'chromium' | 'mock';

export class TabClosedError extends Error {
  public readonly tabId: number;
  public readonly intentional: boolean;

  constructor(tabId: number, intentional: boolean) {
    super(
      intentional
        ? `Scanner tab ${tabId} closed cleanly during stop/pause cleanup`
        : `Scanner tab ${tabId} was closed externally before completing load`
    );
    this.name = 'TabClosedError';
    this.tabId = tabId;
    this.intentional = intentional;
  }
}

export interface TabInfo {
  id: number;
  url?: string;
  status?: string;
  active?: boolean;
}

export interface AlarmInfo {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

export interface CreateAlarmOptions {
  delayInMinutes?: number;
  periodInMinutes?: number;
  when?: number;
}

export interface DownloadOptions {
  filename: string;
  blob: Blob;
  saveAs?: boolean;
  conflictAction?: 'uniquify' | 'overwrite' | 'prompt';
}

export interface BrowserAdapter {
  readonly kind: BrowserKind;
  readonly isServiceWorker: boolean;

  // Tabs API
  createTab(url: string, active?: boolean): Promise<TabInfo>;
  updateTab(tabId: number, url: string): Promise<TabInfo>;
  navigateTabAndWait(
    tabId: number | null,
    targetUrl: string,
    options: { active: boolean; timeoutMs: number }
  ): Promise<TabInfo>;
  getTab(tabId: number): Promise<TabInfo | null>;
  closeTab(tabId: number, intentional?: boolean): Promise<void>;
  /** Brings a tab to the front. False when it no longer exists. */
  showTab(tabId: number): Promise<boolean>;
  waitForTabComplete(
    tabId: number,
    timeoutMs: number,
    options?: { previousUrl?: string | null; requireNavigationCommit?: boolean }
  ): Promise<TabInfo>;
  openExtensionPage(relativePath: string): Promise<void>;

  // Messaging API
  sendTabMessage<TReq, TRes>(tabId: number, message: TReq, timeoutMs?: number): Promise<TRes>;
  sendRuntimeMessage<TReq, TRes>(message: TReq): Promise<TRes>;
  onRuntimeMessage(
    handler: (
      message: unknown,
      sender: { tabId?: number; url?: string }
    ) => Promise<unknown> | unknown
  ): () => void;

  // Alarms API
  createAlarm(name: string, options: CreateAlarmOptions): Promise<void>;
  clearAlarm(name: string): Promise<boolean>;
  getAllAlarms(): Promise<AlarmInfo[]>;
  clearAllAlarms(): Promise<void>;
  onAlarm(handler: (alarm: AlarmInfo) => void | Promise<void>): () => void;

  // Lightweight Extension-Owned KV Storage
  getLocalStorage<T>(key: string): Promise<T | undefined>;
  setLocalStorage<T>(key: string, value: T): Promise<void>;
  removeLocalStorage(key: string): Promise<void>;
  clearExtensionLocalStorage(): Promise<void>;

  // Downloads API
  downloadFile(options: DownloadOptions): Promise<number>;

  // Permissions & Native Messaging
  hasPermission(permission: string): Promise<boolean>;
  hasHostPermission(originPattern: string): Promise<boolean>;
  /** Shows the browser's own question. Works only inside a click handler of an extension page. */
  requestHostPermission(originPattern: string): Promise<boolean>;
  sendNativeMessage<TReq extends Record<string, unknown>, TRes>(
    hostName: string,
    payload: TReq
  ): Promise<TRes>;

  // Lifecycle hooks
  onStartup(handler: () => void | Promise<void>): void;
  onInstalled(handler: (reason: string) => void | Promise<void>): void;
}

function getRawApi(): typeof chrome | undefined {
  const g = globalThis as unknown as {
    browser?: typeof chrome;
    chrome?: typeof chrome;
  };
  if (g.browser?.runtime?.id) {
    return g.browser;
  }
  if (g.chrome?.runtime?.id) {
    return g.chrome;
  }
  return undefined;
}

export function detectBrowserKind(): BrowserKind {
  const g = globalThis as unknown as {
    browser?: { runtime?: { getBrowserInfo?: () => Promise<unknown> } };
    chrome?: typeof chrome;
    navigator?: { userAgent?: string };
  };
  if (!getRawApi()) return 'mock';
  const ua = g.navigator?.userAgent ?? '';
  if (typeof g.browser?.runtime?.getBrowserInfo === 'function' || /Firefox\//i.test(ua)) {
    return 'firefox';
  }
  if (/Chromium\//i.test(ua)) {
    return 'chromium';
  }
  return 'chrome';
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to encode blob as Data URL'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

export class WebExtBrowserAdapter implements BrowserAdapter {
  public readonly kind: BrowserKind;
  public readonly isServiceWorker: boolean;
  private readonly intentionallyClosingTabs = new Set<number>();

  constructor() {
    this.kind = detectBrowserKind();
    const g = globalThis as unknown as { ServiceWorkerGlobalScope?: new () => unknown };
    this.isServiceWorker =
      typeof g.ServiceWorkerGlobalScope === 'function' &&
      globalThis instanceof g.ServiceWorkerGlobalScope;
  }

  private get api(): typeof chrome {
    const raw = getRawApi();
    if (!raw) {
      throw new Error('WebExtensions runtime API is not available in this context.');
    }
    return raw;
  }

  async createTab(url: string, active = false): Promise<TabInfo> {
    const tab = await this.api.tabs.create({ url, active });
    if (typeof tab.id !== 'number') {
      throw new Error('Browser did not assign a valid tab ID');
    }
    return { id: tab.id, url: tab.url, status: tab.status, active: tab.active };
  }

  async updateTab(tabId: number, url: string): Promise<TabInfo> {
    const tab = await this.api.tabs.update(tabId, { url });
    return {
      id: tab?.id ?? tabId,
      url: tab?.url ?? url,
      status: tab?.status,
      active: tab?.active,
    };
  }

  async navigateTabAndWait(
    tabId: number | null,
    targetUrl: string,
    options: { active: boolean; timeoutMs: number }
  ): Promise<TabInfo> {
    if (tabId !== null) {
      const existing = await this.getTab(tabId);
      if (existing) {
        const prevUrl = existing.url ?? null;
        // Start listening BEFORE awaiting load so fast transitions aren't missed
        const waitPromise = this.waitForTabComplete(tabId, options.timeoutMs, {
          previousUrl: prevUrl,
          requireNavigationCommit: true,
        });
        await this.updateTab(tabId, targetUrl);
        return waitPromise;
      }
    }

    const created = await this.createTab(targetUrl, options.active);
    return this.waitForTabComplete(created.id, options.timeoutMs, {
      previousUrl: 'about:blank',
      requireNavigationCommit: false,
    });
  }

  async getTab(tabId: number): Promise<TabInfo | null> {
    try {
      const tab = await this.api.tabs.get(tabId);
      if (!tab || typeof tab.id !== 'number') return null;
      return { id: tab.id, url: tab.url, status: tab.status, active: tab.active };
    } catch {
      return null;
    }
  }

  async showTab(tabId: number): Promise<boolean> {
    try {
      const tab = await this.api.tabs.update(tabId, { active: true });
      if (tab?.windowId !== undefined) await this.api.windows.update(tab.windowId, { focused: true });
      return true;
    } catch {
      return false;
    }
  }

  async closeTab(tabId: number, intentional = true): Promise<void> {
    if (intentional) {
      this.intentionallyClosingTabs.add(tabId);
    }
    try {
      await this.api.tabs.remove(tabId);
    } catch {
      // Ignore if tab was already closed
    } finally {
      setTimeout(() => {
        this.intentionallyClosingTabs.delete(tabId);
      }, 2000);
    }
  }

  async waitForTabComplete(
    tabId: number,
    timeoutMs: number,
    options?: { previousUrl?: string | null; requireNavigationCommit?: boolean }
  ): Promise<TabInfo> {
    const requireCommit = options?.requireNavigationCommit ?? false;
    const previousUrl = options?.previousUrl ?? null;

    if (!requireCommit) {
      const existing = await this.getTab(tabId);
      if (
        existing?.status === 'complete' &&
        existing.url &&
        !existing.url.startsWith('about:blank')
      ) {
        return existing;
      }
    }

    return new Promise<TabInfo>((resolve, reject) => {
      let settled = false;
      let sawLoadingOrUrlChange = !requireCommit;

      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.api.tabs.onUpdated.removeListener(onUpdated);
        this.api.tabs.onRemoved.removeListener(onRemoved);
      };

      const onUpdated = (
        updatedTabId: number,
        changeInfo: chrome.tabs.TabChangeInfo,
        tab: chrome.tabs.Tab
      ) => {
        if (updatedTabId !== tabId) return;

        if (changeInfo.status === 'loading' || (changeInfo.url && changeInfo.url !== previousUrl)) {
          sawLoadingOrUrlChange = true;
        }

        const currentUrl = tab.url ?? changeInfo.url ?? '';
        if (currentUrl && previousUrl && currentUrl !== previousUrl) {
          sawLoadingOrUrlChange = true;
        }

        if (
          sawLoadingOrUrlChange &&
          (changeInfo.status === 'complete' || tab.status === 'complete') &&
          currentUrl &&
          !currentUrl.startsWith('about:blank')
        ) {
          cleanup();
          resolve({
            id: tabId,
            url: currentUrl,
            status: 'complete',
            active: tab.active,
          });
        }
      };

      const onRemoved = (removedTabId: number) => {
        if (removedTabId !== tabId) return;
        const wasIntentional = this.intentionallyClosingTabs.has(tabId);
        cleanup();
        reject(new TabClosedError(tabId, wasIntentional));
      };

      const timer = setTimeout(async () => {
        // One final check in case same-URL reload finished without firing url diff
        const latest = await this.getTab(tabId);
        cleanup();
        if (latest?.status === 'complete' && latest.url && !latest.url.startsWith('about:blank') && sawLoadingOrUrlChange) {
          resolve(latest);
          return;
        }
        reject(new Error(`Timed out waiting ${timeoutMs}ms for tab ${tabId} navigation to complete`));
      }, timeoutMs);

      this.api.tabs.onUpdated.addListener(onUpdated);
      this.api.tabs.onRemoved.addListener(onRemoved);
    });
  }

  async openExtensionPage(relativePath: string): Promise<void> {
    const normalized = relativePath.startsWith('/') ? relativePath.slice(1) : relativePath;
    const url = this.api.runtime.getURL(normalized);
    await this.api.tabs.create({ url, active: true });
  }

  async sendTabMessage<TReq, TRes>(
    tabId: number,
    message: TReq,
    timeoutMs = 15000
  ): Promise<TRes> {
    return new Promise<TRes>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for content script in tab ${tabId}`));
      }, timeoutMs);

      this.api.tabs
        .sendMessage(tabId, message)
        .then((res) => {
          clearTimeout(timer);
          resolve(res as TRes);
        })
        .catch((err: unknown) => {
          clearTimeout(timer);
          if (this.intentionallyClosingTabs.has(tabId)) {
            reject(new TabClosedError(tabId, true));
            return;
          }
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  async sendRuntimeMessage<TReq, TRes>(message: TReq): Promise<TRes> {
    const res = await this.api.runtime.sendMessage(message);
    return res as TRes;
  }

  onRuntimeMessage(
    handler: (
      message: unknown,
      sender: { tabId?: number; url?: string }
    ) => Promise<unknown> | unknown
  ): () => void {
    const listener = (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void
    ) => {
      const result = handler(message, {
        tabId: sender.tab?.id,
        url: sender.tab?.url ?? sender.url,
      });

      if (result instanceof Promise) {
        result
          .then((res) => sendResponse(res))
          .catch((err: unknown) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;
      }

      if (result !== undefined) {
        sendResponse(result);
      }
      return false;
    };

    this.api.runtime.onMessage.addListener(listener);
    return () => this.api.runtime.onMessage.removeListener(listener);
  }

  async createAlarm(name: string, options: CreateAlarmOptions): Promise<void> {
    await this.api.alarms.create(name, options);
  }

  async clearAlarm(name: string): Promise<boolean> {
    const cleared = await this.api.alarms.clear(name);
    return Boolean(cleared);
  }

  async getAllAlarms(): Promise<AlarmInfo[]> {
    const list = await this.api.alarms.getAll();
    return list.map((a) => ({
      name: a.name,
      scheduledTime: a.scheduledTime,
      periodInMinutes: a.periodInMinutes,
    }));
  }

  async clearAllAlarms(): Promise<void> {
    await this.api.alarms.clearAll();
  }

  onAlarm(handler: (alarm: AlarmInfo) => void | Promise<void>): () => void {
    const listener = (alarm: chrome.alarms.Alarm) => {
      void handler({
        name: alarm.name,
        scheduledTime: alarm.scheduledTime,
        periodInMinutes: alarm.periodInMinutes,
      });
    };
    this.api.alarms.onAlarm.addListener(listener);
    return () => this.api.alarms.onAlarm.removeListener(listener);
  }

  async getLocalStorage<T>(key: string): Promise<T | undefined> {
    const result = await this.api.storage.local.get(key);
    return result[key] as T | undefined;
  }

  async setLocalStorage<T>(key: string, value: T): Promise<void> {
    await this.api.storage.local.set({ [key]: value });
  }

  async removeLocalStorage(key: string): Promise<void> {
    await this.api.storage.local.remove(key);
  }

  async clearExtensionLocalStorage(): Promise<void> {
    await this.api.storage.local.clear();
    const storageAny = this.api.storage as unknown as {
      session?: { clear: () => Promise<void> };
    };
    if (storageAny.session?.clear) {
      await storageAny.session.clear().catch(() => undefined);
    }
  }

  async downloadFile(options: DownloadOptions): Promise<number> {
    let downloadUrl: string;
    let shouldRevoke = false;

    if (this.isServiceWorker || typeof URL.createObjectURL !== 'function') {
      downloadUrl = await blobToDataUrl(options.blob);
    } else {
      downloadUrl = URL.createObjectURL(options.blob);
      shouldRevoke = true;
    }

    try {
      return await this.api.downloads.download({
        url: downloadUrl,
        filename: options.filename,
        saveAs: options.saveAs ?? false,
        conflictAction: options.conflictAction ?? 'uniquify',
      });
    } finally {
      if (shouldRevoke) {
        setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
      }
    }
  }

  async hasPermission(permission: string): Promise<boolean> {
    try {
      if (!this.api.permissions?.contains) return false;
      return await this.api.permissions.contains({
        permissions: [permission as chrome.runtime.ManifestPermissions],
      });
    } catch {
      return false;
    }
  }

  async hasHostPermission(originPattern: string): Promise<boolean> {
    try {
      return await this.api.permissions.contains({ origins: [originPattern] });
    } catch {
      return false;
    }
  }

  async requestHostPermission(originPattern: string): Promise<boolean> {
    return this.api.permissions.request({ origins: [originPattern] });
  }

  async sendNativeMessage<TReq extends Record<string, unknown>, TRes>(
    hostName: string,
    payload: TReq
  ): Promise<TRes> {
    const res = await this.api.runtime.sendNativeMessage(hostName, payload);
    return res as TRes;
  }

  onStartup(handler: () => void | Promise<void>): void {
    this.api.runtime.onStartup?.addListener(() => {
      void handler();
    });
  }

  onInstalled(handler: (reason: string) => void | Promise<void>): void {
    this.api.runtime.onInstalled?.addListener((details) => {
      void handler(details.reason);
    });
  }
}

/**
 * Deterministic MockBrowserAdapter for unit/integration/chaos testing.
 */
export class MockBrowserAdapter implements BrowserAdapter {
  public readonly kind: BrowserKind = 'mock';
  public readonly isServiceWorker = false;

  private nextTabId = 100;
  private nextDownloadId = 1;
  public tabs = new Map<number, TabInfo>();
  public alarms = new Map<string, AlarmInfo>();
  public kv = new Map<string, unknown>();
  public downloads: Array<{ id: number; filename: string; size: number; mime: string }> = [];

  private tabMessageHandler?: (tabId: number, url: string, message: unknown) => Promise<unknown>;
  private simulateExternalCloseOnNextNav = false;
  private runtimeHandlers = new Set<
    (message: unknown, sender: { tabId?: number; url?: string }) => Promise<unknown> | unknown
  >();
  private alarmHandlers = new Set<(alarm: AlarmInfo) => void | Promise<void>>();

  setTabResponder(
    responder: (tabId: number, url: string, message: unknown) => Promise<unknown>
  ): void {
    this.tabMessageHandler = responder;
  }

  simulateExternalTabCloseOnce(): void {
    this.simulateExternalCloseOnNextNav = true;
  }

  async triggerAlarm(name: string): Promise<void> {
    const alarm = this.alarms.get(name) ?? { name, scheduledTime: Date.now() };
    for (const h of this.alarmHandlers) {
      await h(alarm);
    }
  }

  async createTab(url: string, active = false): Promise<TabInfo> {
    const id = this.nextTabId++;
    const tab: TabInfo = { id, url, status: 'complete', active };
    this.tabs.set(id, tab);
    return tab;
  }

  async updateTab(tabId: number, url: string): Promise<TabInfo> {
    const tab: TabInfo = { id: tabId, url, status: 'complete', active: false };
    this.tabs.set(tabId, tab);
    return tab;
  }

  async navigateTabAndWait(
    tabId: number | null,
    targetUrl: string,
    options: { active: boolean; timeoutMs: number }
  ): Promise<TabInfo> {
    if (this.simulateExternalCloseOnNextNav) {
      this.simulateExternalCloseOnNextNav = false;
      if (tabId !== null) this.tabs.delete(tabId);
      throw new TabClosedError(tabId ?? 999, false);
    }
    if (tabId !== null && this.tabs.has(tabId)) {
      return this.updateTab(tabId, targetUrl);
    }
    return this.createTab(targetUrl, options.active);
  }

  async getTab(tabId: number): Promise<TabInfo | null> {
    return this.tabs.get(tabId) ?? null;
  }

  async showTab(tabId: number): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (tab) this.tabs.set(tabId, { ...tab, active: true });
    return Boolean(tab);
  }

  async closeTab(tabId: number, _intentional = true): Promise<void> {
    this.tabs.delete(tabId);
  }

  async waitForTabComplete(tabId: number, _timeoutMs: number): Promise<TabInfo> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new TabClosedError(tabId, false);
    return { ...tab, status: 'complete' };
  }

  async openExtensionPage(relativePath: string): Promise<void> {
    await this.createTab(`chrome-extension://mock/${relativePath}`, true);
  }

  async sendTabMessage<TReq, TRes>(tabId: number, message: TReq): Promise<TRes> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new TabClosedError(tabId, false);
    if (!this.tabMessageHandler) {
      throw new Error('No mock tab responder configured');
    }
    const res = await this.tabMessageHandler(tabId, tab.url ?? '', message);
    return res as TRes;
  }

  async sendRuntimeMessage<TReq, TRes>(message: TReq): Promise<TRes> {
    for (const handler of this.runtimeHandlers) {
      const res = await handler(message, {});
      if (res !== undefined) return res as TRes;
    }
    throw new Error('No runtime message handler registered');
  }

  onRuntimeMessage(
    handler: (
      message: unknown,
      sender: { tabId?: number; url?: string }
    ) => Promise<unknown> | unknown
  ): () => void {
    this.runtimeHandlers.add(handler);
    return () => this.runtimeHandlers.delete(handler);
  }

  async createAlarm(name: string, options: CreateAlarmOptions): Promise<void> {
    const scheduledTime =
      options.when ??
      Date.now() + (options.delayInMinutes ?? options.periodInMinutes ?? 1) * 60_000;
    this.alarms.set(name, {
      name,
      scheduledTime,
      periodInMinutes: options.periodInMinutes,
    });
  }

  async clearAlarm(name: string): Promise<boolean> {
    return this.alarms.delete(name);
  }

  async getAllAlarms(): Promise<AlarmInfo[]> {
    return Array.from(this.alarms.values());
  }

  async clearAllAlarms(): Promise<void> {
    this.alarms.clear();
  }

  onAlarm(handler: (alarm: AlarmInfo) => void | Promise<void>): () => void {
    this.alarmHandlers.add(handler);
    return () => this.alarmHandlers.delete(handler);
  }

  async getLocalStorage<T>(key: string): Promise<T | undefined> {
    return this.kv.get(key) as T | undefined;
  }

  async setLocalStorage<T>(key: string, value: T): Promise<void> {
    this.kv.set(key, value);
  }

  async removeLocalStorage(key: string): Promise<void> {
    this.kv.delete(key);
  }

  async clearExtensionLocalStorage(): Promise<void> {
    this.kv.clear();
  }

  async downloadFile(options: DownloadOptions): Promise<number> {
    const id = this.nextDownloadId++;
    this.downloads.push({
      id,
      filename: options.filename,
      size: options.blob.size,
      mime: options.blob.type,
    });
    return id;
  }

  async hasPermission(_permission: string): Promise<boolean> {
    return false;
  }

  public hostPermissionGranted = true;

  async hasHostPermission(_originPattern: string): Promise<boolean> {
    return this.hostPermissionGranted;
  }

  async requestHostPermission(_originPattern: string): Promise<boolean> {
    return this.hostPermissionGranted;
  }

  async sendNativeMessage<TReq extends Record<string, unknown>, TRes>(
    _hostName: string,
    _payload: TReq
  ): Promise<TRes> {
    throw new Error('Native messaging not enabled in mock adapter');
  }

  onStartup(_handler: () => void | Promise<void>): void {}
  onInstalled(_handler: (reason: string) => void | Promise<void>): void {}
}

let singletonAdapter: BrowserAdapter | null = null;

export function getBrowserAdapter(): BrowserAdapter {
  if (!singletonAdapter) {
    singletonAdapter = getRawApi() ? new WebExtBrowserAdapter() : new MockBrowserAdapter();
  }
  return singletonAdapter;
}

export function setBrowserAdapterForTesting(adapter: BrowserAdapter | null): void {
  singletonAdapter = adapter;
}
