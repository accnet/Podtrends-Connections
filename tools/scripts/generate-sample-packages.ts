/**
 * Generates synthetic Etsy Ads Collector export packages for the Merch Research importer.
 *
 *   pnpm exec tsx tools/scripts/generate-sample-packages.ts [outputDir]
 *
 * Nothing here talks to Etsy. Fabricated result pages are fed to the real ScanEngine, which runs
 * the real extractor, deduplicator and exporter. A virtual clock and a seeded RNG make the output
 * byte-for-byte reproducible. Legacy packages run the code of the matching git commit.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import 'fake-indexeddb/auto';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import {
  buildCaptchaBlockFixtureHtml,
  buildMockEtsyPageHtml,
  type MockCardSpec,
} from '../../tests/fixtures/etsy-fixtures';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.resolve(
  process.argv[2] ?? path.join(ROOT, 'docs/integrations/etsy-collector/samples')
);

// ---------------------------------------------------------------- determinism

const RealDate = Date;
let clockMs = 0;
const setClock = (iso: string) => void (clockMs = RealDate.parse(iso));
const advance = (ms: number) => void (clockMs += ms);

class VirtualDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(clockMs);
    else super(...(args as [number]));
  }
  static override now(): number {
    return clockMs;
  }
}

let rngState = 1;
function rng(): number {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function installDeterminism(): void {
  globalThis.Date = VirtualDate as unknown as DateConstructor;
  Math.random = rng;
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join('');
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`,
  });
  Object.defineProperty(globalThis.performance, 'now', { configurable: true, value: () => clockMs });
  globalThis.DOMParser = new JSDOM('').window.DOMParser;
}

// ---------------------------------------------------------------- synthetic catalogue

/** 13 digits: far above real Etsy listing IDs, and beyond int32 so 32-bit columns fail loudly. */
const LISTING_ID_BASE = 9_900_000_000_000;

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const TRICKY_TITLES: Record<number, string> = {
  1: 'Synthetic Tee, "Retro" Mountain, Unisex',
  2: 'Áo thun mẫu tổng hợp – mèo phi hành gia 🐱',
  3: '=SUM(1,2) Synthetic Formula Shirt',
  4: "Synthetic Dad's Mug & Coaster <Set>",
};

function ad(n: number, variant: MockCardSpec['variant'] = 'ad_search_aria_hidden_with_sr'): MockCardSpec {
  const id = LISTING_ID_BASE + n;
  return {
    listingId: String(id),
    title: escapeHtml(TRICKY_TITLES[n] ?? `Synthetic POD Listing ${String(n).padStart(4, '0')}`),
    shopName: `SyntheticShop${(n % 7) + 1}`,
    shopId: String(990_000_000 + (n % 7) + 1),
    price: (14.5 + (n % 20)).toFixed(2),
    imageUrl: `https://i.etsystatic.com/synthetic/il_794xN.${id}.jpg`,
    variant,
  };
}

const organic = (n: number): MockCardSpec => ({
  ...ad(500_000 + n),
  title: `Synthetic Organic ${n}`,
  variant: 'organic',
});

/** Variants that carry no image, and for some no shop name: exercises nullable columns. */
const SPARSE: MockCardSpec['variant'][] = ['ad_split_spans', 'ad_aria_only', 'ad_data_attr'];

type PageSpec =
  | { kind: 'ads'; ads: number[]; organic?: number; last?: boolean }
  | { kind: 'captcha' }
  | { kind: 'network_error' };

type Plan = Record<string, PageSpec[]>;

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

function renderPage(
  spec: PageSpec,
  url: string,
  page: number,
  pageCount: number,
  adVariant?: MockCardSpec['variant']
): string {
  if (spec.kind === 'network_error') throw new Error('Synthetic network failure');
  if (spec.kind === 'captcha') return buildCaptchaBlockFixtureHtml();
  const cards: MockCardSpec[] = spec.ads.map((n) =>
    ad(n, n % 9 === 0 ? SPARSE[(n / 9) % SPARSE.length] : adVariant)
  );
  for (const i of range(0, spec.organic ?? 12)) {
    cards.splice(Math.min(cards.length, i * 2 + 4), 0, organic(page * 100 + i));
  }
  return buildMockEtsyPageHtml({
    cards,
    currentPage: page,
    hasNextPage: page < pageCount,
    layoutVariant: 'search',
    baseUrl: escapeHtml(url.replace(/[?&]page=\d+/, '')),
  });
}

// ---------------------------------------------------------------- collector driver

type Modules = Awaited<ReturnType<typeof loadCollector>>;

async function loadCollector(srcRoot: string) {
  const load = <T>(p: string) => import(pathToFileURL(path.join(srcRoot, p)).href) as Promise<T>;
  const [db, repo, engine, adapter, exporter] = await Promise.all([
    load<typeof import('../../src/storage/db')>('storage/db.ts'),
    load<typeof import('../../src/storage/repositories')>('storage/repositories.ts'),
    load<typeof import('../../src/engine/scan-engine')>('engine/scan-engine.ts'),
    load<typeof import('../../src/adapters/browser-adapter')>('adapters/browser-adapter.ts'),
    load<typeof import('../../src/pipeline/exporter')>('pipeline/exporter.ts'),
  ]);
  return { db, repo, engine, adapter, exporter };
}

function legacySource(commit: string): string {
  // Inside the repo (git-ignored) so that bare imports still resolve to node_modules.
  const dir = path.join(ROOT, '.output/legacy-src', commit);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', commit, 'src'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  for (const file of files.split('\n').filter((f) => f.endsWith('.ts'))) {
    const dest = path.join(dir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, execFileSync('git', ['show', `${commit}:${file}`], { cwd: ROOT }));
  }
  return path.join(dir, 'src');
}

interface ScanOptions {
  betweenPagesMs?: number;
  adVariant?: MockCardSpec['variant'];
}

class Collector {
  private constructor(
    private readonly m: Modules,
    private readonly engine: InstanceType<Modules['engine']['ScanEngine']>
  ) {}

  static async start(m: Modules, seed: number, startIso: string): Promise<Collector> {
    rngState = seed;
    setClock(startIso);
    await m.db.resetDatabaseForTesting();
    await m.repo.ensureSeedScanTargets();
    await m.repo.saveSettings({
      collector_id: 'col_synthetic_sample_01',
      collector_name: 'Synthetic Sample Collector',
    });
    return new Collector(m, new m.engine.ScanEngine(new m.adapter.MockBrowserAdapter()));
  }

  async scan(
    startIso: string,
    plan: Plan,
    { betweenPagesMs = 5_000, adVariant }: ScanOptions = {}
  ): Promise<string> {
    const { repo } = this.m;
    setClock(startIso);
    for (const t of await repo.getAllScanTargets()) {
      const pages = plan[t.id];
      await repo.upsertScanTarget({
        ...t,
        enabled: Boolean(pages),
        max_pages: pages?.length ?? t.max_pages,
        configured_max_pages: pages?.length ?? t.configured_max_pages,
      });
    }
    this.engine.setSimulationPageProvider((url, task) => {
      advance(betweenPagesMs + Math.floor(rng() * 1500));
      const pages = plan[task.category_id]!;
      return renderPage(pages[task.page_number - 1]!, url, task.page_number, pages.length, adVariant);
    });
    const started = await this.engine.startScan({ trigger: 'manual' });
    if (!started.ok || !started.runId) throw new Error(`Scan did not start: ${started.message}`);
    await this.engine.processQueueLoop();
    return started.runId;
  }

  acknowledgeSafetyLock(atIso: string) {
    setClock(atIso);
    return this.engine.acknowledgeSafetyLock(false);
  }

  async export(atIso: string, startDate: string, endDate = startDate): Promise<Package> {
    setClock(atIso);
    const build = this.m.exporter.buildExportArtifacts;
    const artifacts =
      startDate === endDate ? await build(startDate) : await build({ startDate, endDate });
    return {
      files: artifacts.files,
      zip: await this.m.exporter.buildZipExportBytes(artifacts),
    };
  }
}

interface Package {
  files: Record<string, string>;
  zip: Uint8Array;
}

// ---------------------------------------------------------------- output and expectations

/** RFC 4180 reader, deliberately independent of the exporter's own CSV writer. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (c !== '\r') cell += c;
  }
  const [header = [], ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

function fileNamed(files: Record<string, string>, suffix: string): string | undefined {
  return Object.keys(files).find((f) => f.endsWith(suffix));
}

const observationKeys = (pkg: Package) =>
  parseCsv(pkg.files[fileNamed(pkg.files, '_observations.csv')!]!).map((o) => o.idempotency_key!);

function describe(pkg: Package) {
  const csv = (suffix: string) => {
    const name = fileNamed(pkg.files, suffix);
    return name ? parseCsv(pkg.files[name]!) : null;
  };
  const uniq = (xs: Array<string | undefined>) => [...new Set(xs)].sort() as string[];
  const tally = (xs: string[]) =>
    Object.fromEntries(uniq(xs).map((k) => [k, xs.filter((x) => x === k).length]));

  const listings = csv('_listings.csv')!;
  const observations = csv('_observations.csv')!;
  const runs = csv('_runs.csv')!;
  const pages = csv('_page_scans.csv');
  const sessionIds = new Set(runs.map((r) => r.run_id));
  const manifest = JSON.parse(pkg.files[fileNamed(pkg.files, '_manifest.json')!]!);

  return {
    schema_version: manifest.schema_version,
    extension_version: manifest.extension_version ?? null,
    listing_rows: listings.length,
    distinct_listings: uniq(listings.map((l) => l.listing_id)).length,
    observations: observations.length,
    distinct_observation_keys: uniq(observations.map((o) => o.idempotency_key)).length,
    sessions: runs.length,
    session_statuses: tally(runs.map((r) => r.status!)),
    session_ids_referenced_but_missing: uniq(observations.map((o) => o.run_id)).filter(
      (id) => !sessionIds.has(id)
    ),
    page_scans: pages?.length ?? null,
    page_scan_results: pages ? tally(pages.map((p) => p.result!)) : null,
    report_dates: uniq(observations.map((o) => o.report_date)),
    observed_utc_dates: uniq(observations.map((o) => o.observed_at!.slice(0, 10))),
    listings_without_image:
      listings[0] && 'primary_image_url' in listings[0]
        ? listings.filter((l) => !l.primary_image_url).length
        : null,
    listings_without_shop_name: listings.filter((l) => !l.shop_name).length,
  };
}

const expected: Record<string, unknown> = {};
const checksums: string[] = [];

function write(relPath: string, bytes: Uint8Array | string): void {
  const dest = path.join(OUT, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bytes);
  checksums.push(`${createHash('sha256').update(bytes).digest('hex')}  ${relPath}`);
}

function emit(relPath: string, pkg: Package, extra: Record<string, unknown> = {}): void {
  write(relPath, pkg.zip);
  expected[relPath] = { ...describe(pkg), ...extra };
}

// ---------------------------------------------------------------- valid packages

async function generateValid(m: Modules): Promise<Package> {
  const T = 'clothing-tshirts';
  const MUGS = 'home-mugs';
  const STICKERS = 'paper-stickers';

  // 01: one clean session. Listings repeat across pages and targets; one valid page has zero ads.
  let c = await Collector.start(m, 101, '2026-12-01T01:00:00.000Z');
  await c.scan('2026-12-01T02:00:00.000Z', {
    [T]: [
      { kind: 'ads', ads: range(1, 16) },
      { kind: 'ads', ads: range(13, 16) },
      { kind: 'ads', ads: [] },
    ],
    [MUGS]: [{ kind: 'ads', ads: [1, 2, ...range(40, 10)] }],
  });
  const basic = await c.export('2026-12-01T03:00:00.000Z', '2026-12-01');
  emit('valid/01-single-session.zip', basic);
  for (const [name, content] of Object.entries(basic.files)) {
    write(`valid/01-single-session/${name}`, content);
  }

  // 02: the same day exported twice. The second file is a superset with changed cumulative columns.
  c = await Collector.start(m, 202, '2026-12-02T01:00:00.000Z');
  await c.scan('2026-12-02T02:00:00.000Z', { [T]: [{ kind: 'ads', ads: range(100, 16) }] });
  const morning = await c.export('2026-12-02T03:00:00.000Z', '2026-12-02');
  await c.scan('2026-12-02T08:00:00.000Z', { [T]: [{ kind: 'ads', ads: range(108, 16) }] });
  const evening = await c.export('2026-12-02T09:00:00.000Z', '2026-12-02');
  emit('valid/02a-same-day-first-export.zip', morning);
  const morningKeys = new Set(observationKeys(morning));
  const eveningKeys = observationKeys(evening);
  emit('valid/02b-same-day-second-export.zip', evening, {
    after_importing_02a: {
      new_observations: eveningKeys.filter((k) => !morningKeys.has(k)).length,
      duplicate_observations: eveningKeys.filter((k) => morningKeys.has(k)).length,
    },
  });

  // 03: a failed page, then a CAPTCHA stop, then a fresh session after the operator confirms access.
  c = await Collector.start(m, 303, '2026-12-03T01:00:00.000Z');
  await c.scan('2026-12-03T02:00:00.000Z', {
    [T]: [{ kind: 'ads', ads: range(200, 8) }, { kind: 'network_error' }],
    [MUGS]: [{ kind: 'ads', ads: range(220, 8) }, { kind: 'captcha' }],
    [STICKERS]: [{ kind: 'ads', ads: range(240, 8) }],
  });
  await c.acknowledgeSafetyLock('2026-12-03T04:00:00.000Z');
  await c.scan('2026-12-03T04:05:00.000Z', { [STICKERS]: [{ kind: 'ads', ads: range(240, 8) }] });
  emit(
    'valid/03-errors-and-captcha.zip',
    await c.export('2026-12-03T05:00:00.000Z', '2026-12-03')
  );

  // 04: one session crosses midnight in the reporting timezone (UTC+7, i.e. 17:00Z).
  c = await Collector.start(m, 404, '2026-12-04T16:00:00.000Z');
  await c.scan(
    '2026-12-04T16:58:00.000Z',
    { [T]: range(0, 4).map((p) => ({ kind: 'ads', ads: range(300 + p * 8, 10) }) as const) },
    { betweenPagesMs: 45_000 }
  );
  emit(
    'valid/04a-cross-midnight-day1.zip',
    await c.export('2026-12-05T02:00:00.000Z', '2026-12-04')
  );
  emit(
    'valid/04b-cross-midnight-day2.zip',
    await c.export('2026-12-05T02:01:00.000Z', '2026-12-05')
  );

  // 05: three-day range. listings.csv has one row per listing per day.
  c = await Collector.start(m, 505, '2026-12-06T01:00:00.000Z');
  for (const [i, day] of ['2026-12-06', '2026-12-07', '2026-12-08'].entries()) {
    await c.scan(`${day}T02:00:00.000Z`, { [T]: [{ kind: 'ads', ads: range(400 + i * 4, 12) }] });
  }
  emit(
    'valid/05-multi-day-range.zip',
    await c.export('2026-12-08T03:00:00.000Z', '2026-12-06', '2026-12-08')
  );

  // 06: a day on which nothing was collected: headers only.
  c = await Collector.start(m, 606, '2026-12-09T01:00:00.000Z');
  emit('valid/06-empty-day.zip', await c.export('2026-12-09T03:00:00.000Z', '2026-12-09'));

  return basic;
}

async function generateLegacy(version: string, commit: string, seed: number): Promise<void> {
  const m = await loadCollector(legacySource(commit));
  const c = await Collector.start(m, seed, '2026-11-20T01:00:00.000Z');
  // v1.0.0 cannot detect the aria-hidden badge of the default variant (fixed in v1.1.0).
  await c.scan(
    '2026-11-20T02:00:00.000Z',
    {
      'clothing-tshirts': [
        { kind: 'ads', ads: range(700, 12) },
        { kind: 'ads', ads: range(708, 12) },
      ],
    },
    { adVariant: 'ad_visible_seller' }
  );
  emit(`legacy/${version}.zip`, await c.export('2026-11-20T03:00:00.000Z', '2026-11-20'), {
    source_commit: commit,
  });
}

// ---------------------------------------------------------------- invalid packages

/** Each package is 01-single-session with exactly one defect introduced after export. */
async function generateInvalid(base: Package): Promise<void> {
  const observations = fileNamed(base.files, '_observations.csv')!;
  const manifest = fileNamed(base.files, '_manifest.json')!;

  const tamper = async (
    name: string,
    defect: string,
    mutate: (files: Record<string, string>) => void
  ) => {
    const files = { ...base.files };
    mutate(files);
    const zip = new JSZip();
    for (const [f, content] of Object.entries(files)) {
      zip.file(f, content, { createFolders: false });
    }
    write(
      `invalid/${name}.zip`,
      await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
    );
    expected[`invalid/${name}.zip`] = { based_on: 'valid/01-single-session.zip', defect };
  };

  const editLines = (f: Record<string, string>, edit: (lines: string[]) => string[]) => {
    f[observations] = edit(f[observations]!.trimEnd().split('\n')).join('\n') + '\n';
  };
  const header = base.files[observations]!.split('\n')[0]!.split(',');
  const setCell = (line: string, column: string, value: string) => {
    const cells = line.split(','); // Safe: no observation column in these samples contains a comma.
    cells[header.indexOf(column)] = value;
    return cells.join(',');
  };
  if (base.files[observations]!.includes('"')) throw new Error('Quoted cell: setCell is unsafe');

  await tamper('missing-manifest', 'manifest.json is absent', (f) => void delete f[manifest]);
  await tamper('unsupported-schema-version', 'manifest schema_version is 99', (f) => {
    f[manifest] = JSON.stringify({ ...JSON.parse(f[manifest]!), schema_version: 99 }, null, 2);
  });
  await tamper('missing-required-column', 'observations.csv has no listing_id column', (f) => {
    const drop = header.indexOf('listing_id');
    editLines(f, (ls) => ls.map((l) => l.split(',').filter((_, i) => i !== drop).join(',')));
  });
  await tamper(
    'bad-rows',
    'observations.csv data rows 1-3: non-numeric listing_id, invalid observed_at, is_ad=false; the rest are valid',
    (f) =>
      editLines(f, (ls) =>
        ls.map((l, i) =>
          i === 1
            ? setCell(l, 'listing_id', 'not-a-number')
            : i === 2
              ? setCell(l, 'observed_at', '2026-13-45T99:00:00Z')
              : i === 3
                ? setCell(l, 'is_ad', 'false')
                : l
        )
      )
  );
  await tamper(
    'count-mismatch',
    'the last 5 observation rows are missing, manifest counts unchanged',
    (f) => editLines(f, (ls) => ls.slice(0, -5))
  );
  await tamper(
    'conflicting-observation',
    'observations.csv data row 1 keeps its observation_id but points to another listing_id; import 01-single-session first',
    (f) =>
      editLines(f, (ls) =>
        ls.map((l, i) => (i === 1 ? setCell(l, 'listing_id', String(LISTING_ID_BASE + 999)) : l))
      )
  );
  await tamper('path-traversal-entry', 'contains a harmless entry named ../../outside.csv', (f) => {
    f['../../outside.csv'] = 'synthetic\n1\n';
  });
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  installDeterminism();
  for (const dir of ['valid', 'legacy', 'invalid']) {
    fs.rmSync(path.join(OUT, dir), { recursive: true, force: true });
  }
  const basic = await generateValid(await loadCollector(path.join(ROOT, 'src')));
  await generateLegacy('v1.0.0-schema1', '71f20ec', 707);
  await generateLegacy('v1.1.0-schema1', '631f9e7', 808);
  setClock('2026-12-01T03:00:00.000Z');
  await generateInvalid(basic);

  fs.rmSync(path.join(ROOT, '.output/legacy-src'), { recursive: true, force: true });
  write('expected.json', JSON.stringify(expected, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT, 'SHA256SUMS'), checksums.join('\n') + '\n');
  console.log(`Wrote ${checksums.length} files to ${OUT}`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
