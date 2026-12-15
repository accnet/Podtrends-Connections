/**
 * A CAPTCHA in the middle of a round, and prices of another region, with the built extension in a real browser and an
 * invented Etsy. Needs no Merch Research:   pnpm build && pnpm e2e:resume chrome      (or firefox)
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { ScanTarget } from '../src/types/schemas';
import { startChrome, startFirefox } from './browsers';
import { startInventedEtsy } from './servers';

const which = process.argv[2] === 'firefox' ? 'firefox' : 'chrome';
const out = path.resolve(process.env.E2E_OUT ?? 'e2e-results', `resume-${which}`);
const workspace = which === 'firefox' ? path.join(homedir(), 'snap/firefox/common') : tmpdir();
for (const folder of [out, workspace]) mkdirSync(folder, { recursive: true });
const profile = mkdtempSync(path.join(workspace, 'etsy-resume-'));
/** The browser helpers open one address to set their cookie; there is no Merch Research here. */
const empty = createServer((_request, response) => void response.end('ok'));
await new Promise<void>((resolve) => void empty.listen(0, '127.0.0.1', resolve));
const nowhere = `http://127.0.0.1:${(empty.address() as AddressInfo).port}`;
const etsy = await startInventedEtsy(nowhere);
const web = await (which === 'firefox' ? startFirefox : startChrome)({
  dist: path.resolve('dist', which), profile, proxyPort: etsy.port, cookie: { name: 'none', value: 'none', url: nowhere },
});

try {
  const tab = await web.newTab();
  await tab.open(`${web.extensionUrl}/dashboard.html`);
  const send = <T>(command: Record<string, unknown>) => tab.run<T>(
    `const answer = await (globalThis.browser ?? chrome).runtime.sendMessage(arg);
     if (!answer?.ok) throw new Error(answer?.error ?? 'no answer');
     return answer.data;`, command);
  const button = (label: string) => `//button[contains(normalize-space(.), "${label}")]`;
  const etsyTabs = () => tab.run<Array<{ active: boolean; url: string }>>(
    `return (await (globalThis.browser ?? chrome).tabs.query({})).filter((t) => t.url?.includes('etsy.com')).map((t) => ({ active: t.active, url: t.url }))`);
  const pages = () => etsy.served.map((url) => `${new URL(url).searchParams.get('q')} ${new URL(url).searchParams.get('page') ?? 1}`);

  const ids = ['clothing-tshirts', 'clothing-sweatshirts'];
  for (const { id } of await send<ScanTarget[]>({ type: 'GET_TARGETS' })) {
    await send({ type: 'BULK_UPDATE_TARGETS', ids: [id], patch: { enabled: ids.includes(id) } });
  }
  await send({
    type: 'SAVE_SETTINGS',
    settings: { min_delay_between_pages_ms: 1000, max_delay_between_pages_ms: 1500, render_settle_delay_ms: 200, daily_unique_ads_target: 50_000 },
  });

  // Prices of another region: paused at once, nothing kept; after Resume the same page again.
  Object.assign(etsy.shape, { pages: 3, symbol: '₫' });
  await send({ type: 'START_SCAN' });
  await tab.see('//*[@role="alert"][contains(., "United States")]', 30_000);
  await tab.picture(path.join(out, 'region.png'));
  assert.equal(etsy.served.length, 1);
  etsy.shape.symbol = '$';
  etsy.shape.captcha = 2;
  await tab.click(button('Resume'));

  // The CAPTCHA: the tab stays, can be shown, and the scan goes on at its page.
  await tab.see(button('Continue at page 2'), 60_000);
  await tab.picture(path.join(out, 'captcha.png'));
  assert.equal((await etsyTabs()).length, 1, 'the tab of the CAPTCHA stays open');
  // Asked afterwards, Firefox would answer wrongly: its driver selects the tab of the extension for every question.
  await tab.run(`const api = globalThis.browser ?? chrome;
    api.tabs.onActivated.addListener(({ tabId }) => 
      void api.tabs.get(tabId).then((t) => sessionStorage.setItem('shown', (sessionStorage.getItem('shown') ?? '') + ' ' + t.url)));`);
  await tab.click(button('Open the page on Etsy'));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const shown = await tab.run<string | null>(`return sessionStorage.getItem('shown');`);
  assert.match(shown ?? '', /etsy\.com\S*page=2/, 'the tab came to the front');
  etsy.shape.captcha = 0;
  await tab.click('//label[contains(., "Etsy works again")]//input');
  await tab.click(button('Continue at page 2'));
  await tab.see(button('Start Deep Scan'), 90_000);

  const all = pages();
  const [first, second] = [all[0]!.slice(0, -2), all.at(-1)!.slice(0, -2)];
  assert.deepEqual(all, [...[1, 1, 2, 2, 3].map((p) => `${first} ${p}`), ...[1, 2, 3].map((p) => `${second} ${p}`)]);
  const { sessions } = await send<{ sessions: Array<{ run: Record<string, unknown> }> }>({ type: 'GET_SYNC_STATE' });
  assert.equal(sessions.length, 1);
  const { status, valid_pages, restricted_pages } = sessions[0]!.run;
  assert.deepEqual({ status, valid_pages, restricted_pages }, { status: 'completed', valid_pages: 6, restricted_pages: 1 });
  assert.equal((await etsyTabs()).length, 0, 'the tab is closed at the end');
  // Keyword targets are read newest first.
  for (const url of etsy.served) assert.equal(new URL(url).searchParams.get('order'), 'date_desc', url);
  console.log(`passed in ${which} ${web.version}; pages read: ${all.join(', ')}`);
} finally {
  await web.close();
  etsy.close();
  empty.closeAllConnections();
  empty.close();
  rmSync(profile, { recursive: true, force: true });
}
