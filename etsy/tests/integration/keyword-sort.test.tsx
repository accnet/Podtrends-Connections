import React, { act } from 'react';
import ReactDOM from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCorePodTargets, CORE_POD_TARGETS } from '../../src/categories/core-pod-preset';
import { buildDefaultScanTargets, createDefaultSortStrategies } from '../../src/categories/default-targets';
import { sortModeInUrl } from '../../src/categories/url-builder';
import { buildRoundRunAndTasks, sortPoolForTarget } from '../../src/engine/scheduler';
import { TargetsPanel } from '../../src/entrypoints/dashboard/TargetsPanel';
import { getDb, resetDatabaseForTesting } from '../../src/storage/db';
import {
  createDefaultSettings, ensureSeedScanTargets, getAllScanTargets, restoreDefaultScanTargets, saveRuntimeState, upsertScanTarget,
} from '../../src/storage/repositories';
import type { ScanTarget } from '../../src/types/schemas';

const settings = createDefaultSettings();
const CLOTHING = 'https://www.etsy.com/c/clothing?explicit=1&order=date_desc&ref=pagination&page=250';

const sorts = (t: ScanTarget) => sortPoolForTarget(t, settings).map((s) => s.mode);
const stored = async (id: string) => (await getAllScanTargets()).find((t) => t.id === id)!;
const firstUrl = (t: ScanTarget) =>
  buildRoundRunAndTasks({
    targets: [t], settings, roundNumber: 1, reportDate: '2026-12-16', trigger: 'manual', targetIds: [t.id], remainingPageBudget: 650,
  }).tasks[0]!.target_url;

/** The target list as 1.5.0 left it: every target on relevancy, no note that keyword targets were switched. */
async function storeAs150(patch: (t: ScanTarget) => Partial<ScanTarget> = () => ({})): Promise<void> {
  const db = await getDb();
  await db.clear('scan_targets');
  await db.delete('kv_state', 'keyword_targets_newest_first');
  for (const t of buildDefaultScanTargets()) {
    await db.put('scan_targets', { ...t, sort_strategies: createDefaultSortStrategies(100, 0), ...patch(t) });
  }
}

beforeEach(() => resetDatabaseForTesting());

describe('default sort', () => {
  it('is newest first for every keyword target and relevancy for every category', async () => {
    for (const targets of [buildDefaultScanTargets(), await ensureSeedScanTargets(), await restoreDefaultScanTargets()]) {
      expect(new Set(targets.map((t) => t.source_type))).toContain('search');
      for (const t of targets) expect(sorts(t), t.id).toEqual([t.source_type === 'search' ? 'most_recent' : 'relevancy']);
    }
  });

  it('is newest first for all Core POD groups, and the scan opens that address', () => {
    const core = buildCorePodTargets(buildDefaultScanTargets()).filter((t) => t.enabled);
    expect(core).toHaveLength(CORE_POD_TARGETS.length);
    for (const t of core) expect(new URL(firstUrl(t)).searchParams.get('order'), t.id).toBe('date_desc');
  });
});

describe('targets stored by an older version', () => {
  it('change from relevancy to newest first and start at page 1; categories and own choices stay', async () => {
    await storeAs150((t) =>
      t.id === 'clothing-tshirts' ? { next_page: 17, last_status: 'safety_paused', unique_ads_collected: 240, enabled: true }
      : t.id === 'home-mugs' ? { sort_strategies: createDefaultSortStrategies(70, 30), source_type: 'search', next_page: 5 }
      : t.id === 'clothing' ? { next_page: 9 }
      : {});
    await ensureSeedScanTargets();

    const tshirts = await stored('clothing-tshirts');
    expect(sorts(tshirts)).toEqual(['most_recent']);
    expect(tshirts).toMatchObject({ next_page: 1, unique_ads_collected: 240, enabled: true });
    expect(firstUrl(tshirts)).not.toContain('page=');
    expect(sorts(await stored('home-mugs'))).toEqual(['relevancy', 'most_recent']);
    expect((await stored('home-mugs')).next_page).toBe(5);
    expect(sorts(await stored('clothing'))).toEqual(['relevancy']);
    expect((await stored('clothing')).next_page).toBe(9);
  });

  it('change once: relevancy chosen later stays', async () => {
    await storeAs150();
    await ensureSeedScanTargets();
    await upsertScanTarget({ ...(await stored('clothing-tshirts')), sort_strategies: createDefaultSortStrategies(100, 0) });
    await ensureSeedScanTargets();
    expect(sorts(await stored('clothing-tshirts'))).toEqual(['relevancy']);
  });

  it('relevancy chosen on a new installation stays too', async () => {
    const seeds = await ensureSeedScanTargets();
    await upsertScanTarget({ ...seeds.find((t) => t.id === 'clothing-tshirts')!, sort_strategies: createDefaultSortStrategies(100, 0) });
    await ensureSeedScanTargets();
    expect(sorts(await stored('clothing-tshirts'))).toEqual(['relevancy']);
  });

  it('wait while a scan is running or paused', async () => {
    await storeAs150();
    await saveRuntimeState({ active_run_id: 'ses_r1', status: 'safety_paused' });
    await ensureSeedScanTargets();
    expect(sorts(await stored('clothing-tshirts'))).toEqual(['relevancy']);
    await saveRuntimeState({ active_run_id: null, status: 'idle' });
    await ensureSeedScanTargets();
    expect(sorts(await stored('clothing-tshirts'))).toEqual(['most_recent']);
  });
});

describe('checkpoint of a changed target', () => {
  it('goes back to the first page for another sort or address, and only then', async () => {
    const base = (await ensureSeedScanTargets()).find((t) => t.id === 'clothing')!;
    const at31 = await upsertScanTarget({ ...base, next_page: 31 });
    expect(at31.next_page).toBe(31);
    expect((await upsertScanTarget({ ...at31, name: 'Clothes', next_page: 32 })).next_page).toBe(32);
    expect((await upsertScanTarget({ ...at31, sort_strategies: createDefaultSortStrategies(0, 100) })).next_page).toBe(1);
    await upsertScanTarget({ ...base, next_page: 1 });
    const again = await upsertScanTarget({ ...base, next_page: 31 });
    expect((await upsertScanTarget({ ...again, category_url: 'https://www.etsy.com/c/jewelry' })).next_page).toBe(1);
  });
});

it('reads the sort of a pasted address', () => {
  expect(sortModeInUrl(CLOTHING)).toBe('most_recent');
  expect(sortModeInUrl('https://www.etsy.com/search?q=mug&order=most_relevant')).toBe('relevancy');
  expect(sortModeInUrl('https://www.etsy.com/search?q=mug')).toBeNull();
  expect(sortModeInUrl('https://www.etsy.com/search?q=mug&order=constructor')).toBeNull();
  expect(sortModeInUrl('https://www.ets')).toBeNull();
  expect(sortModeInUrl('not an address')).toBeNull();
});

describe('Scan Targets screen', () => {
  let container: HTMLDivElement;
  let root: ReactDOM.Root;

  const show = async () => {
    const targets = await getAllScanTargets();
    await act(async () =>
      root.render(<TargetsPanel targets={targets} settings={settings} onChanged={async () => undefined} onSettingsSaved={() => undefined} />));
  };
  const field = (id: string) => container.querySelector<HTMLInputElement>(`#${id}`)!;
  const type = (id: string, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(id), value);
      field(id).dispatchEvent(new Event('input', { bubbles: true }));
    });
  const weights = () => [field('relevancy-weight').value, field('recent-weight').value];
  const row = (name: string) => [...container.querySelectorAll('tr')].find((r) => r.textContent?.includes(name))!;
  const press = (el: Element) => act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));

  beforeEach(async () => {
    await ensureSeedScanTargets();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = ReactDOM.createRoot(container);
    await show();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('shows the sort each target is scanned with', () => {
    expect(row('T-shirts').textContent).toContain('Most Recent');
    expect(row('T-shirts').textContent).not.toContain('Relevancy');
    expect(row('Clothing').textContent).toContain('Relevancy');
  });

  it('a pasted category address with order=date_desc is scanned newest first', async () => {
    await press(row('Clothing').querySelector('[title="Edit Target & Priority"]')!);
    expect(weights()).toEqual(['100', '0']);
    await type('target-url', CLOTHING);
    expect(weights()).toEqual(['0', '100']);
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 100));
    });
    const saved = await stored('clothing');
    expect(sorts(saved)).toEqual(['most_recent']);
    expect(firstUrl(saved)).toBe('https://www.etsy.com/c/clothing?explicit=1&order=date_desc');
  });

  it('a new target follows its address until a person sets the weights', async () => {
    await press([...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Add Custom Target'))!);
    expect(weights()).toEqual(['0', '100']);
    await type('target-url', 'https://www.etsy.com/c/jewelry');
    expect(weights()).toEqual(['100', '0']);
    await type('target-url', 'https://www.etsy.com/search?q=dog+mug');
    expect(weights()).toEqual(['0', '100']);
    await type('relevancy-weight', '60');
    await type('target-url', 'https://www.etsy.com/c/jewelry');
    expect(weights()).toEqual(['60', '100']);
  });
});
