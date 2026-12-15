/**
 * The whole way from a scan to the Etsy Ads Library, with the built extension in a real browser and a real Merch
 * Research. Etsy is invented (see servers.ts) and every listing id is synthetic.
 *
 *   MERCH_URL     dashboard of a TEST Merch Research, e.g. http://127.0.0.1:13195
 *   MERCH_COOKIE  session cookie of an admin of that test server, e.g. merch_session=…
 *   MERCH_PSQL    command that runs SQL on its Etsy database, e.g. "psql -At postgresql://…" (compares row by row)
 *   E2E_OUT       folder for pictures and the report (default: e2e-results)
 *
 *   pnpm build && pnpm e2e chrome      (or firefox)
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { SyncStateSnapshot } from '../src/messaging/protocol';
import type { CollectorSettings, ScanTarget } from '../src/types/schemas';
import { startChrome, startFirefox, type Tab, type TestBrowser } from './browsers';
import { REMOTE_HOST, startDoor, startInventedEtsy } from './servers';

const which = process.argv[2] === 'firefox' ? 'firefox' : 'chrome';
const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const target = need('MERCH_URL');
if (!['127.0.0.1', 'localhost'].includes(new URL(target).hostname)) throw new Error('MERCH_URL must be a test server on this computer');
const [cookieName = '', cookieValue = ''] = need('MERCH_COOKIE').split('=');
const psql = need('MERCH_PSQL').split(' ');
const out = path.resolve(process.env.E2E_OUT ?? 'e2e-results', which);
mkdirSync(out, { recursive: true });

function sql(query: string): string[][] {
  const text = execFileSync(psql[0]!, [...psql.slice(1), '-At', '-F', '\t', '-c', query], { encoding: 'utf8' }).trim();
  return text ? text.split('\n').map((line) => line.split('\t')) : [];
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const same = (left: unknown, right: unknown, what: string) =>
  check(JSON.stringify(left) === JSON.stringify(right), `${what}: ${JSON.stringify(left).slice(0, 300)} ≠ ${JSON.stringify(right).slice(0, 300)}`);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const button = (label: string) => `//button[contains(normalize-space(.), "${label}")]`;
const testId = (id: string) => `//*[@data-testid="${id}"]`;
const row = (sessionId: string) => `//tr[@data-session="${sessionId}"]`;

const door = await startDoor(target);
const etsy = await startInventedEtsy(door.url);
// The packaged Firefox of Ubuntu can only read and write in its own folders.
const workspace = which === 'firefox' && process.env.E2E_PROFILE_ROOT === undefined
  ? path.join(homedir(), 'snap/firefox/common') : (process.env.E2E_PROFILE_ROOT ?? tmpdir());
mkdirSync(workspace, { recursive: true });
const profile = mkdtempSync(path.join(workspace, 'etsy-e2e-'));
let browser: TestBrowser | undefined;

// ------------------------------------------------------------------ the extension, seen from one of its own pages

const send = <T>(tab: Tab, command: Record<string, unknown>) =>
  tab.run<T>(
    `const answer = await (globalThis.browser ?? chrome).runtime.sendMessage(arg);
     if (!answer || !answer.ok) throw new Error(answer ? answer.error : 'no answer');
     return answer.data;`,
    command
  );
const syncState = (tab: Tab) => send<SyncStateSnapshot>(tab, { type: 'GET_SYNC_STATE' });

async function until<T>(what: string, read: () => Promise<T | null | undefined | false>, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Waited too long for ${what}`);
    await pause(300);
  }
}
const sessionOf = async (tab: Tab, id: string) => (await syncState(tab)).sessions.find(({ run }) => run.run_id === id)?.sync;
const waitForSync = (tab: Tab, id: string, status: string, timeoutMs?: number) =>
  until(`session ${id} to be ${status}`, async () => (await sessionOf(tab, id))?.status === status, timeoutMs);

/** Scans the invented Etsy with the real engine, tab and content script. */
async function scan(tab: Tab, shape: { ads?: number; pages?: number; wave?: number } = {}): Promise<string> {
  Object.assign(etsy.shape, { ads: 16, pages: 3 }, shape, { wave: (shape.wave ?? 0) + (which === 'firefox' ? 20 : 0) });
  const before = new Set((await syncState(tab)).sessions.map(({ run }) => run.run_id));
  await send(tab, { type: 'BULK_UPDATE_TARGETS', ids: targets, patch: { configured_max_pages: etsy.shape.pages } });
  await send(tab, { type: 'START_SCAN' });
  return until('the scan to end', async () => {
    const run = (await syncState(tab)).sessions.find((item) => !before.has(item.run.run_id))?.run;
    return run?.ended_at ? run.run_id : null;
  }, 180_000);
}
let targets: string[] = [];

type Sighting = [page: string, position: number, listing: number];
const ordered = (rows: Sighting[]) => rows.sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);

const localSightings = async (tab: Tab, sessionId: string): Promise<Sighting[]> =>
  ordered(await tab.run<Sighting[]>(
    `const db = await new Promise((resolve, reject) => {
       const request = indexedDB.open('EtsyAdsCollectorDB');
       request.onsuccess = () => resolve(request.result);
       request.onerror = () => reject(request.error);
     });
     const rows = await new Promise((resolve, reject) => {
       const request = db.transaction('ad_observations').objectStore('ad_observations').index('by_run_id').getAll(arg);
       request.onsuccess = () => resolve(request.result);
       request.onerror = () => reject(request.error);
     });
     db.close();
     return rows.map((row) => [row.page_scan_id, row.position, Number(row.listing_id)]);`,
    sessionId
  ));
const serverSightings = (sessionId: string): Sighting[] =>
  ordered(sql(
    `SELECT p.client_page_scan_id, o.position, o.listing_id FROM etsy_ad_observations o JOIN etsy_ad_page_scans p USING (page_scan_id)
     JOIN etsy_ad_sessions s USING (session_id) WHERE s.client_session_id = '${sessionId}'`
  ).map(([page, position, listing]) => [page!, Number(position), Number(listing)]));
const totals = () => sql(
  `SELECT (SELECT count(*) FROM etsy_ad_sessions), (SELECT count(*) FROM etsy_ad_page_scans), (SELECT count(*) FROM etsy_ad_observations),
          (SELECT count(*) FROM etsy_ad_listings), (SELECT COALESCE(sum(observations_total), 0) FROM etsy_ad_listings)`)[0]!.map(Number);

async function sameOnBothSides(tab: Tab, sessionId: string): Promise<number> {
  const local = await localSightings(tab, sessionId);
  check(local.length > 0, 'the session holds no sightings');
  same(serverSightings(sessionId), local, 'sightings of the server and of the extension');
  same(sql(`SELECT status FROM etsy_ad_sessions WHERE client_session_id = '${sessionId}'`), [['finalized']], 'session on the server');
  return local.length;
}

// ------------------------------------------------------------------ Merch Research as an administrator

async function admin<T>(method: string, url: string, body?: unknown): Promise<T> {
  const answer = await fetch(`${target}/api/admin/collectors${url}`, {
    method, headers: { cookie: `${cookieName}=${cookieValue}`, origin: target, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  check(answer.ok, `${method} ${url}: ${answer.status} ${await answer.clone().text()}`);
  return (await answer.json()) as T;
}

const newestDownload = (folder: string, since: number) => {
  const files = readdirSync(folder, { recursive: true }).map(String).map((name) => path.join(folder, name))
    .filter((file) => statSync(file).isFile() && statSync(file).mtimeMs >= since && !file.endsWith('.part') && statSync(file).size > 0);
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
};

// ------------------------------------------------------------------ the scenarios

const results: Array<{ scenario: string; ok: boolean; seconds: number; note: string }> = [];
let picture = 0;

async function main(): Promise<void> {
  const start = which === 'firefox' ? startFirefox : startChrome;
  browser = await start({
    dist: path.resolve('dist', which), profile, proxyPort: etsy.port, cookie: { name: cookieName, value: cookieValue, url: door.url },
  });
  const web = browser;
  let merch = await web.newTab();
  let panel = await web.newTab();
  const openPanel = async (section = '') => {
    await panel.open(`${web.extensionUrl}/dashboard.html`);
    if (section) await panel.click(`//nav${button(section)}`);
  };
  const scenario = async (name: string, work: () => Promise<string>) => {
    const began = Date.now();
    let ok = true;
    let note: string;
    try {
      note = await work();
    } catch (error) {
      ok = false;
      note = error instanceof Error ? error.message : String(error);
      await panel.picture(path.join(out, `failed-${results.length + 1}-extension.png`)).catch(() => undefined);
      await merch.picture(path.join(out, `failed-${results.length + 1}-merch.png`)).catch(() => undefined);
    }
    door.state.rule = () => 'open';
    results.push({ scenario: name, ok, seconds: Math.round((Date.now() - began) / 100) / 10, note });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (${results.at(-1)!.seconds} s)  ${note}`);
    if (!ok && process.env.E2E_STOP) throw new Error('stopped at the first failure');
  };
  // Pictures are for people. A browser that is slow to draw one must not fail a scenario.
  const show = async (tab: Tab, name: string) =>
    tab.picture(path.join(out, `${String((picture += 1)).padStart(2, '0')}-${name}.png`)).catch(() => console.log(`      no picture: ${name}`));

  await openPanel();
  // Two targets, the shortest waits the settings allow, and small batches so that a session needs several.
  const all = await send<ScanTarget[]>(panel, { type: 'GET_TARGETS' });
  targets = [all.find((item) => item.source_type === 'search')!.id, all.find((item) => item.source_type !== 'search')!.id];
  const prepare = async () => {
    await send(panel, { type: 'BULK_UPDATE_TARGETS', ids: all.map((item) => item.id), patch: { enabled: false } });
    await send(panel, { type: 'BULK_UPDATE_TARGETS', ids: targets, patch: { enabled: true } });
    return send<CollectorSettings>(panel, {
      type: 'SAVE_SETTINGS',
      settings: { min_delay_between_pages_ms: 1000, max_delay_between_pages_ms: 1500, render_settle_delay_ms: 200, sync_max_payload_kb: 64 },
    });
  };
  const fresh = await prepare();

  let connectionId = '';
  let token = '';
  let first = '';

  await scenario('1. Connect: create a connection, copy its configuration, test it', async () => {
    check(!fresh.backend_enabled && !fresh.auto_sync_enabled, 'a new installation must not sync');
    await merch.open(`${door.url}/settings/connections/etsy-ads`);
    await merch.see(testId('collector-add'));
    // A new account is shown around first.
    if (await merch.see(testId('tour-skip'), 5000).then(() => true, () => false)) await merch.click(testId('tour-skip'));
    await merch.click(testId('collector-add'));
    await merch.fill('//*[@id="collector-name"]', `E2E ${which}`);
    await merch.click(testId('collector-dialog-submit'));
    token = (await merch.see(testId('collector-token'))).trim();
    check(/^ptc_live_[0-9A-Za-z]{32}$/.test(token), 'no token shown');
    await merch.click(testId('collector-copy-config'));
    await show(merch, 'copy-configuration');
    await openPanel('Settings');
    await panel.click(button('7. Merch Research'));
    await panel.click(button('Paste configuration'));
    await panel.paste('//textarea[@aria-label="Configuration from Merch Research"]');
    const address = '//label[contains(., "Address")]//input';
    const pasted = await panel.run<string[]>(
      `const inputs = [...document.querySelectorAll('label')].filter((item) => /^(Address|Token)/.test(item.textContent)).map((item) => item.querySelector('input').value); return inputs;`);
    same(pasted[1], token, 'pasted token');
    // The dashboard offers the published API port of this computer, which can be the live server. The test uses its own door.
    await panel.fill(address, `${door.url}/api`);
    await panel.click(button('Test connection'));
    const text = await panel.see('//*[@role="status"]');
    check(text.includes(`Connected to ${door.url}/api`), text);
    check(text.includes('Synthetic data only'), text);
    await show(panel, 'connected');
    const saved = await send<CollectorSettings>(panel, { type: 'GET_SETTINGS' });
    check(saved.backend_enabled && !saved.auto_sync_enabled && saved.backend_api_token === token, 'settings were not saved');
    const { items } = await admin<{ items: Array<{ connection_id: string; tokens: Array<{ prefix: string }>; extension_version: string }> }>('GET', '');
    const mine = items.find((item) => item.tokens.some((held) => token.slice('ptc_live_'.length).startsWith(held.prefix)))!;
    connectionId = mine.connection_id;
    return `extension ${mine.extension_version}, contract ${(await syncState(panel)).connection?.contract_version}`;
  });

  if (which === 'firefox') {
    // Only here: Chrome asks with a window that no test can answer.
    await scenario('1b. Connect to another host over HTTPS, with the permission for that one host', async () => {
      const connect = async (base: string) => {
        await panel.fill('//label[contains(., "Address")]//input', base);
        await panel.click(button('Test connection'));
        return panel.see(`//*[@role="status" and contains(., "Connected to ${base}")]`);
      };
      const held = () => panel.run<string[]>(`return (await browser.permissions.getAll()).origins;`);
      const before = await held();
      await connect(`https://${REMOTE_HOST}/api`);
      const added = (await held()).filter((origin) => !before.includes(origin));
      same(added, [`https://${REMOTE_HOST}/*`], 'new permissions');
      await connect(`${door.url}/api`);
      return `granted: ${added.join(', ')}`;
    });
  }

  await scenario('2. Collect a session of invented pages', async () => {
    first = await scan(panel);
    const { run, sync } = (await syncState(panel)).sessions.find((item) => item.run.run_id === first)!;
    const count = (await localSightings(panel, first)).length;
    same([run.status, run.valid_pages, count, sync.status], ['completed', 6, 96, 'pending'], 'session');
    same(door.passed.filter((item) => item.path !== '/hello').length, 0, 'data sent before Sync Now');
    return `${run.valid_pages} pages, ${count} sightings, nothing sent`;
  });

  let packageFile = '';
  await scenario('3. Export the session as a ZIP package', async () => {
    const since = Date.now() - 1000;
    await openPanel('Sync & Export');
    await panel.click(`${row(first)}${button('ZIP')}`);
    const file = await until('the download', async () => newestDownload(web.downloads, since));
    await pause(500);
    packageFile = path.join(web.downloads, `package-${which}.zip`);
    writeFileSync(packageFile, readFileSync(file));
    same(readFileSync(packageFile).subarray(0, 2).toString(), 'PK', 'file type');
    await show(panel, 'sync-panel-before');
    return `${path.basename(file).slice(0, 60)}, ${statSync(packageFile).size} bytes`;
  });

  const importFile = async (): Promise<string> => {
    await merch.open(`${door.url}/settings/connections/etsy-ads/import`);
    await merch.see('//*[@id="collector-import-connection"]');
    await merch.run(
      `for (const box of document.querySelectorAll('#collector-import-connection')) {
         Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(box, arg);
         box.dispatchEvent(new Event('change', { bubbles: true }));
       }`,
      connectionId);
    await merch.upload(testId('collector-import-input'), packageFile);
    const preview = await merch.see(testId('collector-import-preview'), 30_000);
    if (!preview) throw new Error('empty preview');
    const nothingNew = await merch.run<boolean>(`return Boolean(document.querySelector('[data-testid="collector-import-nothing-new"]'));`);
    await show(merch, nothingNew ? 'import-nothing-new' : 'import-preview');
    await merch.click(testId('collector-import-submit'));
    await merch.see(testId('collector-import-done'), 30_000);
    return nothingNew ? 'nothing new' : 'new data';
  };

  await scenario('4. Import the file by hand in Merch Research', async () => {
    const before = totals();
    const answer = await importFile();
    same(serverSightings(first), await localSightings(panel, first), 'sightings after the file import');
    const after = totals();
    same(after[2]! - before[2]!, 96, 'new sightings');
    return `${answer}: ${after[2]! - before[2]!} sightings, ${after[3]! - before[3]!} listings`;
  });

  await scenario('5. Sync the same session with Sync Now: confirmed, nothing stored twice', async () => {
    const before = totals();
    await openPanel('Sync & Export');
    await panel.click(button('Sync Now'));
    await waitForSync(panel, first, 'synced');
    await sameOnBothSides(panel, first);
    same(totals(), before, 'totals');
    return 'acknowledged, totals unchanged';
  });

  let second = '';
  await scenario('6. A new session only through the API, checked sighting by sighting', async () => {
    second = await scan(panel, { wave: 1 });
    await openPanel('Sync & Export');
    await panel.click(button('Sync Now'));
    await waitForSync(panel, second, 'synced');
    const count = await sameOnBothSides(panel, second);
    const batches = door.passed.filter((item) => item.path.includes('/batches/') && item.path.includes(second));
    check(batches.every((item) => item.sha256), 'a batch had no checksum');
    await panel.see(`${row(second)}//span[normalize-space(translate(., "SYNCED", "synced")) = "synced"]`);
    await show(panel, 'synced');
    const sent = door.passed.length;
    await send(panel, { type: 'TRIGGER_SYNC_NOW' });
    await until('the empty sync', async () => !(await syncState(panel)).job?.active);
    check(door.passed.slice(sent).every((item) => item.path === '/hello'), 'confirmed data was sent again');
    return `${count} sightings in ${batches.length} batch(es); a second Sync Now sent nothing`;
  });

  await scenario('7. The listings appear in the Etsy Ads Library at once, without Etsy numbers', async () => {
    const mine = new Set((await localSightings(panel, second)).map(([, , listing]) => listing));
    await merch.open(`${door.url}/etsy/ads-library`);
    await merch.see(`//*[starts-with(@data-testid, "etsy-ad-card")]`, 30_000);
    const answer = await merch.run<{ items: Array<{ listing_id: number }>; total?: number }>(
      `const reply = await fetch('/api/etsy/ads?limit=50'); if (!reply.ok) throw new Error(String(reply.status)); return reply.json();`);
    const listing = answer.items.map((item) => Number(item.listing_id)).find((id) => mine.has(id));
    check(listing, 'no listing of the new session is on the first page of the library');
    await merch.see(`//*[starts-with(@data-testid, "etsy-ad-card") and contains(@data-testid, "${listing}")]`);
    await show(merch, 'ads-library');
    same(sql(`SELECT DISTINCT enrich_status FROM etsy_ad_listings WHERE listing_id = ${listing}`), [['pending']], 'enrichment status');
    await merch.open(`${door.url}/settings/connections/etsy-ads/sessions`);
    await merch.see(testId('collector-sessions-table'));
    await show(merch, 'sessions');
    return `listing ${listing} shown, enrichment pending`;
  });

  await scenario('8. Import the same file again: nothing new', async () => {
    const before = totals();
    same(await importFile(), 'nothing new', 'import');
    same(totals(), before, 'totals');
    return 'totals unchanged';
  });

  await scenario('9. The answer is lost after the server stored a batch, then a finalize', async () => {
    const id = await scan(panel, { wave: 2 });
    const lost = { batch: 0, finalize: 0 };
    door.state.rule = (_method, url) => {
      if (url.includes('/batches/') && lost.batch === 0) return (lost.batch += 1), 'lose-answer';
      if (url.endsWith('/finalize') && lost.finalize === 0) return (lost.finalize += 1), 'lose-answer';
      return 'open';
    };
    const from = door.passed.length;
    await send(panel, { type: 'TRIGGER_SYNC_NOW' });
    await waitForSync(panel, id, 'synced', 90_000);
    const count = await sameOnBothSides(panel, id);
    const sent = door.passed.slice(from).filter((item) => item.path.includes('/batches/0'));
    same(sent.length, 2, 'times the first batch was sent');
    same(sent[0]!.sha256, sent[1]!.sha256, 'checksum of the repeated batch');
    same(lost, { batch: 1, finalize: 1 }, 'lost answers');
    return `${count} sightings once; the same bytes were sent twice`;
  });

  await scenario('9b. The server stores a batch but never answers (timeout after 25 s)', async () => {
    const id = await scan(panel, { wave: 3 });
    let silent = 0;
    door.state.rule = (_method, url) => (url.includes('/batches/') && silent === 0 ? ((silent += 1), 'no-answer') : 'open');
    await send(panel, { type: 'TRIGGER_SYNC_NOW' });
    await until('the batch to be stored', async () => serverSightings(id).length > 0, 20_000);
    check((await sessionOf(panel, id))?.status !== 'synced', 'synced without an answer');
    await waitForSync(panel, id, 'synced', 120_000);
    return `${await sameOnBothSides(panel, id)} sightings once`;
  });

  await scenario('10. Merch Research is offline: the data waits and goes out by itself later', async () => {
    const id = await scan(panel, { wave: 4 });
    door.state.rule = () => 'offline';
    await openPanel('Sync & Export');
    await panel.click(button('Sync Now'));
    const waiting = await until('the retry to be planned', async () => {
      const { job } = await syncState(panel);
      return job?.active && job.next_retry_at ? job : null;
    }, 60_000);
    same(serverSightings(id).length, 0, 'sightings on the server');
    same((await localSightings(panel, id)).length, 96, 'sightings kept');
    await panel.see('//*[contains(text(), "Next try")]');
    await panel.see(button('Try now'));
    await show(panel, 'offline');
    door.state.rule = () => 'open';
    await waitForSync(panel, id, 'synced', 180_000);
    await sameOnBothSides(panel, id);
    return `stopped with "${waiting.problem?.code}", then synced without a click`;
  });

  await scenario('11. The browser dies during a sync and continues after the restart', async () => {
    const id = await scan(panel, { wave: 5, ads: 60, pages: 5 });
    let stored = 0;
    door.state.rule = (_method, url) => {
      if (url.includes('/batches/')) return (stored += 1) <= 1 ? 'open' : 'hold';
      return 'open';
    };
    await send(panel, { type: 'TRIGGER_SYNC_NOW' });
    await until('the second batch to hang', async () => stored > 1);
    const half = serverSightings(id).length;
    check(half > 0 && half < 600, `half sent: ${half}`);
    await web.crashAndRestart();
    door.state.rule = () => 'open';
    const from = door.passed.length;
    merch = await web.newTab();
    panel = await web.newTab();
    await openPanel('Sync & Export');
    await waitForSync(panel, id, 'synced', 120_000);
    const count = await sameOnBothSides(panel, id);
    const again = door.passed.slice(from).filter((item) => /\/batches\/0$/.test(item.path));
    same(again.length, 0, 'confirmed batches sent again');
    return `${half} of ${count} before the crash, the rest after it; no confirmed batch was sent again`;
  });

  await scenario('12. Wrong, then revoked token: clear message, data kept; a new token continues', async () => {
    const tryToken = async (value: string) => {
      await openPanel('Settings');
      await panel.click(button('7. Merch Research'));
      await panel.fill('//input[@type="password"]', value);
      await panel.click(button('Test connection'));
      return panel.see('//*[@role="status" and not(contains(., "Connected to"))] | //*[@role="alert"]');
    };
    const wrong = await tryToken(`ptc_live_${'A'.repeat(32)}`);
    same((await send<CollectorSettings>(panel, { type: 'GET_SETTINGS' })).backend_api_token, token, 'saved token');
    const id = await scan(panel, { wave: 6 });
    await merch.open(`${door.url}/settings/connections/etsy-ads`);
    const rotated = await admin<{ token: string }>('POST', `/${connectionId}/rotate`, { immediate: true });
    await openPanel('Sync & Export');
    await panel.click(button('Sync Now'));
    const stopped = await until('the sync to stop', async () => {
      const { job } = await syncState(panel);
      return job && !job.active && job.problem ? job.problem : null;
    });
    same(serverSightings(id).length, 0, 'sightings sent with a dead token');
    same((await localSightings(panel, id)).length, 96, 'sightings kept');
    await panel.see('//p[contains(., "Last sync") and contains(., "token")]');
    await show(panel, 'token-refused');
    token = rotated.token;
    await openPanel('Settings');
    await panel.click(button('7. Merch Research'));
    await panel.fill('//input[@type="password"]', token);
    await panel.click(button('Test connection'));
    await panel.see('//*[@role="status" and contains(., "Connected to")]');
    await openPanel('Sync & Export');
    await panel.click(button('Sync Now'));
    await waitForSync(panel, id, 'synced');
    await sameOnBothSides(panel, id);
    return `wrong: "${wrong.split('\n')[0]}"; replaced: "${stopped.code}"; then synced`;
  });

  await scenario('13. Automatic sync: off until both sides allow it, then a session goes out by itself', async () => {
    await send(panel, { type: 'SAVE_SETTINGS', settings: { auto_sync_enabled: true } });
    const refused = await scan(panel, { wave: 7 });
    await until('the server to refuse', async () => (await syncState(panel)).job?.problem?.code === 'automatic_sync_disabled');
    same(serverSightings(refused).length, 0, 'sightings sent without permission');
    const off = await send<CollectorSettings>(panel, { type: 'GET_SETTINGS' });
    same(off.auto_sync_enabled, false, 'local switch after the refusal');
    const { policy } = await admin<{ policy: Record<string, unknown> }>('GET', '');
    const allow = (automatic: boolean) => admin('PUT', '/policy/etsy', {
      sync_paused: false, automatic_sync: automatic, live_collection: policy.live_collection, live_display: policy.live_display,
      api_enrichment: policy.api_enrichment, ai_labeling: policy.ai_labeling,
    });
    await allow(true);
    await admin('PATCH', `/${connectionId}`, { automatic_sync: true });
    try {
      await send(panel, { type: 'SAVE_SETTINGS', settings: { auto_sync_enabled: true } });
      const id = await scan(panel, { wave: 8 });
      await waitForSync(panel, id, 'synced');
      await waitForSync(panel, refused, 'synced');
      await sameOnBothSides(panel, id);
      await sameOnBothSides(panel, refused);
      same(sql(`SELECT trigger FROM etsy_ad_sessions WHERE client_session_id = '${id}'`), [['automatic']], 'trigger');
    } finally {
      await allow(false);
      await admin('PATCH', `/${connectionId}`, { automatic_sync: false });
    }
    return 'refused first, sent by itself after the server allowed it';
  });

  await scenario('14. Factory Reset empties the extension and leaves Merch Research alone', async () => {
    const before = totals();
    await openPanel('Settings');
    await panel.click(button('10. Advanced'));
    await panel.click(button('Factory Reset...'));
    await panel.see(button('Confirm & Execute Reset'));
    const enabled = await panel.run<boolean>(
      `return ![...document.querySelectorAll('button')].find((item) => item.textContent.includes('Confirm & Execute Reset')).disabled;`);
    check(!enabled, 'the reset could be started without the confirmation');
    await panel.click('//label[contains(., "cannot be undone")]//input');
    await show(panel, 'factory-reset');
    await panel.click(button('Confirm & Execute Reset'));
    const left = await until('the reset', async () => {
      const state = await syncState(panel).catch(() => null);
      return state && state.sessions.length === 0 ? state : null;
    }, 30_000);
    const settings = await send<CollectorSettings>(panel, { type: 'GET_SETTINGS' });
    same([settings.backend_enabled, settings.auto_sync_enabled, settings.backend_api_token, left.syncedObservations], [false, false, '', 0], 'extension');
    same(totals(), before, 'totals of Merch Research');
    const { items } = await admin<{ items: Array<{ connection_id: string; status: string }> }>('GET', '');
    same(items.find((item) => item.connection_id === connectionId)?.status, 'active', 'connection');
    return `server still holds ${before[2]} sightings of ${before[3]} listings`;
  });
}

let failure: unknown;
try {
  await main();
} catch (error) {
  failure = error;
  console.error(error);
}
const outside = [...etsy.refused].filter((host) => /etsy/.test(host));
const report = {
  browser: which, browser_version: browser?.version ?? null, passed: results.filter((item) => item.ok).length, scenarios: results.length,
  etsy_pages_served_by_the_invented_site: etsy.served.length,
  sync_requests: door.passed.length,
  build: createHash('sha256').update(readFileSync(path.resolve('dist', which, 'manifest.json'))).digest('hex').slice(0, 12),
  results,
};
writeFileSync(path.join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(`${report.passed} of ${report.scenarios} passed in ${which} ${report.browser_version}; blocked hosts: ${etsy.refused.size}, of Etsy: ${outside.length}`);
await browser?.close().catch(() => undefined);
door.close();
etsy.close();
rmSync(profile, { recursive: true, force: true });
process.exit(failure || report.passed !== report.scenarios || results.length === 0 ? 1 : 0);
