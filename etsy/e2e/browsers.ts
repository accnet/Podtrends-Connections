/** Chrome through Playwright and Firefox through WebDriver, with the same few actions. Elements are found by XPath. */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { Builder, By, Key, until, type WebDriver } from 'selenium-webdriver';
import * as firefox from 'selenium-webdriver/firefox';

export interface Tab {
  open(url: string): Promise<void>;
  /** Waits until the element is visible and returns its text. */
  see(xpath: string, timeoutMs?: number): Promise<string>;
  click(xpath: string): Promise<void>;
  fill(xpath: string, text: string): Promise<void>;
  paste(xpath: string): Promise<void>;
  upload(xpath: string, file: string): Promise<void>;
  /** Runs the body of an async function in the page; `arg` is its only variable. */
  run<T>(body: string, arg?: unknown): Promise<T>;
  picture(file: string): Promise<void>;
}

export interface TestBrowser {
  name: 'chrome' | 'firefox';
  version: string;
  extensionUrl: string;
  downloads: string;
  newTab(): Promise<Tab>;
  /** Ends the browser at once, the way a crash does, and starts it again with the same profile. */
  crashAndRestart(): Promise<void>;
  close(): Promise<void>;
}

interface Options {
  dist: string;
  profile: string;
  proxyPort: number;
  cookie: { name: string; value: string; url: string };
}

const VISIBLE_MS = 15_000;

export async function startChrome({ dist, profile, proxyPort, cookie }: Options): Promise<TestBrowser> {
  const downloads = path.join(profile, 'downloads');
  mkdirSync(downloads, { recursive: true });
  let context: BrowserContext;
  const launch = async () => {
    context = await chromium.launchPersistentContext(path.join(profile, 'data'), {
      // The new headless mode: the old one cannot load extensions.
      channel: 'chromium',
      headless: true,
      downloadsPath: downloads,
      acceptDownloads: true,
      viewport: { width: 1440, height: 950 },
      permissions: ['clipboard-read', 'clipboard-write'],
      args: [
        `--disable-extensions-except=${dist}`, `--load-extension=${dist}`,
        `--proxy-server=http://127.0.0.1:${proxyPort}`, '--ignore-certificate-errors',
      ],
    });
    await context.addCookies([cookie]);
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 30_000 }));
    return `chrome-extension://${new URL(worker.url()).host}`;
  };
  /** The main process of this profile; its helpers carry a --type. */
  const mainProcess = () => readdirSync('/proc').filter((name) => /^\d+$/.test(name)).find((name) => {
    try {
      const command = readFileSync(`/proc/${name}/cmdline`, 'utf8');
      return command.includes(`--user-data-dir=${path.join(profile, 'data')}`) && !command.includes(' --type=');
    } catch {
      return false;
    }
  });
  const wrap = (page: Page): Tab => ({
    open: async (url) => void (await page.goto(url, { waitUntil: 'load' })),
    see: async (xpath, timeout = VISIBLE_MS) => {
      const found = page.locator(`xpath=${xpath}`).locator('visible=true').first();
      await found.waitFor({ timeout });
      return found.innerText();
    },
    click: async (xpath) => page.locator(`xpath=${xpath}`).locator('visible=true').first().click({ timeout: VISIBLE_MS }),
    fill: async (xpath, text) => page.locator(`xpath=${xpath}`).locator('visible=true').first().fill(text),
    paste: async (xpath) => {
      await page.locator(`xpath=${xpath}`).locator('visible=true').first().focus();
      await page.keyboard.press('Control+V');
    },
    upload: async (xpath, file) => page.locator(`xpath=${xpath}`).first().setInputFiles(file),
    run: async <T>(body: string, arg?: unknown) =>
      page.evaluate(`(async (arg) => { ${body} })(${JSON.stringify(arg ?? null)})`) as Promise<T>,
    picture: async (file) => void (await page.screenshot({ path: file, animations: 'disabled', timeout: 10_000 })),
  });
  const extensionUrl = await launch();
  const version = await context!.pages()[0]!.evaluate(() => /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? 'unknown');
  return {
    name: 'chrome', version, extensionUrl, downloads,
    newTab: async () => wrap(await context.newPage()),
    crashAndRestart: async () => {
      const closed = new Promise((resolve) => context.once('close', resolve));
      process.kill(Number(mainProcess()), 'SIGKILL');
      await closed;
      await launch();
    },
    close: () => context.close(),
  };
}

const ADD_ON = 'etsy-ads-collector@merch-research.internal';
const ADD_ON_UUID = '5b0e4d1c-0a53-4d5e-9c56-2f1b7a4c9e10';

async function packAddOn(dist: string, file: string): Promise<void> {
  const zip = new JSZip();
  const add = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) add(full);
      else zip.file(path.relative(dist, full), import('node:fs/promises').then((fs) => fs.readFile(full)));
    }
  };
  add(dist);
  writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
}

export async function startFirefox({ dist, profile, proxyPort, cookie }: Options): Promise<TestBrowser> {
  const downloads = path.join(profile, 'downloads');
  const data = path.join(profile, 'data');
  for (const folder of [downloads, data]) mkdirSync(folder, { recursive: true });
  const xpi = path.join(profile, 'add-on.xpi');
  await packAddOn(dist, xpi);
  let driver: WebDriver & firefox.Driver;
  let version = '';

  const launch = async () => {
    const options = new firefox.Options().addArguments('-headless', '-profile', data, '--width=1440', '--height=950');
    const preferences: Record<string, unknown> = {
      'extensions.webextensions.uuids': JSON.stringify({ [ADD_ON]: ADD_ON_UUID }),
      // An unsigned add-on is only loaded for one run. These two keep its data, as an installed add-on would.
      'extensions.webextensions.keepStorageOnUninstall': true,
      'extensions.webextensions.keepUuidOnUninstall': true,
      // A permission question cannot be answered by a test. Firefox grants what the manifest lists as optional.
      'extensions.webextOptionalPermissionPrompts': false,
      'browser.download.folderList': 2,
      'browser.download.dir': downloads,
      'network.proxy.type': 1,
      'network.proxy.http': '127.0.0.1',
      'network.proxy.http_port': proxyPort,
      'network.proxy.ssl': '127.0.0.1',
      'network.proxy.ssl_port': proxyPort,
      'dom.events.testing.asyncClipboard': true,
      'network.dns.disableIPv6': true,
    };
    for (const [name, value] of Object.entries(preferences)) options.setPreference(name, value as string | number | boolean);
    options.setAcceptInsecureCerts(true);
    if (process.env.E2E_FIREFOX) options.setBinary(process.env.E2E_FIREFOX);
    // Needed to open pages of the add-on, see open().
    const service = new firefox.ServiceBuilder(process.env.E2E_GECKODRIVER ?? 'geckodriver').addArguments('--allow-system-access');
    driver = (await new Builder().forBrowser('firefox').setFirefoxOptions(options).setFirefoxService(service).build()) as WebDriver & firefox.Driver;
    const capabilities = await driver.getCapabilities();
    version = String(capabilities.get('browserVersion'));
    await driver.installAddon(xpi, true);
    await driver.manage().setTimeouts({ script: 120_000, pageLoad: 60_000 });
    await driver.get(cookie.url);
    await driver.manage().addCookie({ name: cookie.name, value: cookie.value, path: '/' });
    return Number(capabilities.get('moz:processID'));
  };

  const wrap = (handle: string): Tab => {
    const here = () => driver.switchTo().window(handle);
    const visible = async (xpath: string, timeout = VISIBLE_MS) => {
      const end = Date.now() + timeout;
      for (;;) {
        for (const element of await driver.findElements(By.xpath(xpath))) {
          if (await element.isDisplayed().catch(() => false)) return element;
        }
        if (Date.now() > end) throw new Error(`Not visible: ${xpath}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    };
    return {
      open: async (url) => {
        await here();
        if (!url.startsWith('moz-extension:')) return driver.get(url);
        // WebDriver may not open a page of an add-on, so the browser itself is told to.
        await driver.setContext(firefox.Context.CHROME);
        try {
          await driver.executeScript(
            `gBrowser.selectedBrowser.fixupAndLoadURIString(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });`,
            url
          );
        } finally {
          await driver.setContext(firefox.Context.CONTENT);
        }
        await driver.wait(async () => {
          try {
            return await driver.executeScript(`return location.href.startsWith(arguments[0]) && document.readyState === 'complete' && Boolean(document.querySelector('nav button'))`, url);
          } catch {
            return false;
          }
        }, VISIBLE_MS);
      },
      see: async (xpath, timeout) => {
        await here();
        return (await visible(xpath, timeout)).getText();
      },
      click: async (xpath) => {
        await here();
        const element = await visible(xpath);
        await driver.executeScript('arguments[0].scrollIntoView({block: "center"})', element);
        await driver.wait(until.elementIsEnabled(element), VISIBLE_MS);
        await element.click();
      },
      fill: async (xpath, text) => {
        await here();
        const element = await visible(xpath);
        await element.clear();
        await element.sendKeys(text);
      },
      paste: async (xpath) => {
        await here();
        await (await visible(xpath)).sendKeys(Key.chord(Key.CONTROL, 'v'));
      },
      upload: async (xpath, file) => {
        await here();
        await driver.findElement(By.xpath(xpath)).sendKeys(file);
      },
      run: async <T>(body: string, arg?: unknown) => {
        await here();
        const result = (await driver.executeAsyncScript(
          `const done = arguments[1];
           (async (arg) => { ${body} })(arguments[0]).then((value) => done({ value }), (error) => done({ error: String(error) }));`,
          arg ?? null
        )) as { value?: T; error?: string };
        if (result.error) throw new Error(result.error);
        return result.value as T;
      },
      picture: async (file) => {
        await here();
        writeFileSync(file, await driver.takeScreenshot(), 'base64');
      },
    };
  };
  let pid = await launch();
  return {
    name: 'firefox',
    get version() {
      return version;
    },
    extensionUrl: `moz-extension://${ADD_ON_UUID}`, downloads,
    newTab: async () => {
      await driver.switchTo().newWindow('tab');
      return wrap(await driver.getWindowHandle());
    },
    crashAndRestart: async () => {
      process.kill(pid, 'SIGKILL');
      await driver.quit().catch(() => undefined);
      for (const lock of ['lock', '.parentlock']) {
        if (existsSync(path.join(data, lock))) rmSync(path.join(data, lock), { force: true });
      }
      pid = await launch();
    },
    close: () => driver.quit(),
  };
}
