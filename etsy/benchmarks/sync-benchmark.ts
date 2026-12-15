/**
 * Sync of 1,000, 10,000 and 40,000 distinct synthetic listings, each seen about 1.6 times, in sessions of 250 pages.
 *
 *   pnpm benchmark:sync                                   against the in-memory server
 *   MERCH_BASE_URL=http://127.0.0.1:18170 MERCH_TOKENS=ptc_live_…,ptc_live_…,ptc_live_… pnpm benchmark:sync
 *                                                         against a test Merch Research, one connection per size
 *
 * Each size is sent once and then once more; the second run must send nothing. EXPORT_DIR also writes the same data as
 * ZIP, for the file import.
 */
import fs from 'node:fs';
import path from 'node:path';
import 'fake-indexeddb/auto';
import { MockBrowserAdapter } from '../src/adapters/browser-adapter';
import { buildExportArtifacts, buildZipExportBytes } from '../src/pipeline/exporter';
import { getDb, resetDatabaseForTesting } from '../src/storage/db';
import { saveSettings } from '../src/storage/repositories';
import { CollectorSyncClient, type FetchLike } from '../src/sync/sync-client';
import { getSyncJob } from '../src/sync/sync-store';
import { BASE_URL, FakeMerchResearch, TOKEN } from '../tests/support/fake-merch-research';
import { seedSession } from '../tests/support/seed';

const ADS_PER_PAGE = 16;
const PAGES_PER_SESSION = 250;
const baseUrl = process.env.MERCH_BASE_URL;
const tokens = (process.env.MERCH_TOKENS ?? '').split(',').filter(Boolean);
const sizes = [1_000, 10_000, 40_000];

async function measure(listings: number, index: number) {
  await resetDatabaseForTesting();
  await saveSettings({
    backend_enabled: true,
    backend_base_url: baseUrl ?? BASE_URL,
    backend_api_token: baseUrl ? tokens[index]! : TOKEN,
  });
  // Every listing once, then 60 % of them again on later pages.
  const pages = Math.ceil((listings * 1.6) / ADS_PER_PAGE);
  const newPages = Math.ceil(listings / ADS_PER_PAGE);
  const offset = 100_000 * (index + 1);
  const started = Date.now() - 3 * 86_400_000;
  for (let first = 0, n = 0; first < pages; n += 1) {
    const count = Math.min(PAGES_PER_SESSION, pages - first, first < newPages ? newPages - first : Infinity);
    await seedSession(`ses_bench_${listings}_${n}`, {
      pages: count,
      adsPerPage: ADS_PER_PAGE,
      startedAt: new Date(started + n * 900_000).toISOString(),
      firstListing: offset + (first < newPages ? first : first - newPages) * ADS_PER_PAGE,
    });
    first += count;
  }
  const db = await getDb();
  const counts = {
    sessions: await db.count('scan_runs'),
    pages: await db.count('page_scans'),
    sightings: await db.count('ad_observations'),
    listings: await db.count('master_listings'),
  };

  const server = new FakeMerchResearch();
  const times: number[] = [];
  let bytes = 0;
  const send: FetchLike = async (input, init) => {
    const from = performance.now();
    const answer = await (baseUrl ? fetch(input, init) : server.fetch(input, init));
    times.push(performance.now() - from);
    bytes += Buffer.byteLength(String(init.body ?? ''));
    return answer;
  };
  const client = new CollectorSyncClient({ fetch: send, adapter: new MockBrowserAdapter() });
  const run = async () => {
    times.length = 0;
    const from = performance.now();
    await client.start('manual');
    await client.idle();
    return { ms: Math.round(performance.now() - from), requests: times.length, job: (await getSyncJob())! };
  };

  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const first = await run();
  const sorted = [...times].sort((a, b) => a - b);
  const heapAfter = process.memoryUsage().heapUsed;
  if (first.job.active || first.job.problem || first.job.observations_synced !== counts.sightings) {
    throw new Error(`sync failed: ${JSON.stringify(first.job)}`);
  }
  const again = await run();

  if (process.env.EXPORT_DIR) {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const artifacts = await buildExportArtifacts({ startDate: day(started), endDate: day(Date.now()) });
    fs.writeFileSync(path.join(process.env.EXPORT_DIR, `bench-${listings}.zip`), await buildZipExportBytes(artifacts));
  }
  return {
    ...counts,
    sync_ms: first.ms,
    sightings_per_second: Math.round((counts.sightings / first.ms) * 1000),
    requests: first.requests,
    sent_mb: Number((bytes / 1e6).toFixed(1)),
    request_p50_ms: Math.round(sorted[Math.floor(sorted.length / 2)]!),
    request_max_ms: Math.round(sorted[sorted.length - 1]!),
    heap_growth_mb: Number(((heapAfter - heapBefore) / 1e6).toFixed(1)),
    second_run_requests: again.requests,
    second_run_sightings: again.job.observations_synced,
  };
}

async function main() {
  const results = [];
  for (const [index, size] of sizes.entries()) {
    const result = await measure(size, index);
    console.log(JSON.stringify(result));
    results.push(result);
  }
  const target = baseUrl ? 'test Merch Research' : 'in-memory server';
  fs.writeFileSync(path.join(process.cwd(), 'benchmarks', `sync-results-${baseUrl ? 'api' : 'memory'}.json`),
    `${JSON.stringify({ target, node: process.version, results }, null, 2)}\n`);
}

void main();
