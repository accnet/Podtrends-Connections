"""
Unit tests of the 1.1.0 pure modules (presets, request pacing, sync contract, batch planner) and of the
IndexedDB v2 -> v3 migration, run as real ES modules in headless Chromium. No network beyond 127.0.0.1.
"""

from __future__ import annotations

import hashlib
import json

import pytest
from playwright.sync_api import Page, sync_playwright

from tests.conftest import NO_REAL_AMAZON


@pytest.fixture(scope="module")
def page(esm_static_server_url: str):
    pw = sync_playwright().start()
    browser = pw.chromium.launch(headless=True, args=[NO_REAL_AMAZON])
    p = browser.new_page()
    p.goto(f"{esm_static_server_url}/extension/src/offscreen/offscreen.html")
    yield p, esm_static_server_url
    browser.close()
    pw.stop()


def test_real_host_worker_cap_and_pause(page: tuple[Page, str]) -> None:
    p, base = page
    r = p.evaluate(
        """async (base) => {
          const m = await import(`${base}/extension/src/shared/presets.js`);
          const amazon = 'https://www.amazon.com/s?i=fashion-novelty&page=2';
          return {
            amazon: m.requestLimitsForUrl(amazon),
            bare: m.requestLimitsForUrl('https://amazon.com/dp/B0POD00001'),
            mock: m.requestLimitsForUrl('http://127.0.0.1:8787/s?k=x'),
            localhost: m.requestLimitsForUrl('http://localhost:9000/s'),
            other: m.requestLimitsForUrl('https://example.org/'),
            capAmazon10: m.capWorkers(10, amazon),
            capAmazon12: m.capWorkers(12, amazon),
            blocked10: m.capWorkers(10, amazon, { blocked: true }),
            blocked3: m.capWorkers(3, amazon, { blocked: true }),
            blockedDefault: m.capWorkers(undefined, amazon, { blocked: true }),
            blockedMock40: m.capWorkers(40, 'http://127.0.0.1:8787/s', { blocked: true }),
            capFor: [m.workerCapFor(amazon), m.workerCapFor(amazon, { blocked: true }), m.workerCapFor('http://127.0.0.1:8787/s')],
            capAmazonDefault: m.capWorkers(undefined, amazon),
            capMock10: m.capWorkers(10, 'http://127.0.0.1:8787/s'),
            capMock60: m.capWorkers(60, 'http://127.0.0.1:8787/s'),
            capZero: m.capWorkers(0, amazon),
            pauseLow: m.pauseBeforeRequestMs(amazon, () => 0),
            pauseHigh: m.pauseBeforeRequestMs(amazon, () => 0.999999),
            pauseMock: m.pauseBeforeRequestMs('http://127.0.0.1:8787/s', () => 0.5),
          };
        }""",
        base,
    )
    assert r["amazon"]["maxWorkers"] == 10 and r["amazon"]["defaultWorkers"] == 2 and r["amazon"]["real"] is True
    assert r["amazon"]["workersAfterBlock"] == 4 and r["mock"]["workersAfterBlock"] == 4
    assert (r["amazon"]["pauseMinMs"], r["amazon"]["pauseMaxMs"]) == (800, 1600)
    assert r["bare"]["maxWorkers"] == 10
    assert r["mock"]["maxWorkers"] == 50 and r["mock"]["pauseMaxMs"] == 0
    assert r["localhost"]["local"] is True
    assert r["other"]["maxWorkers"] == 10  # unknown hosts are treated like amazon.com
    assert (r["capAmazon10"], r["capAmazonDefault"], r["capMock10"], r["capMock60"], r["capZero"]) == (10, 2, 10, 50, 1)
    assert r["capAmazon12"] == 10
    # After an access block a run keeps at most 4 workers, and never gets more than it asked for.
    assert (r["blocked10"], r["blocked3"], r["blockedDefault"], r["blockedMock40"]) == (4, 3, 2, 4)
    assert r["capFor"] == [10, 4, 50]
    assert r["pauseLow"] == 800 and r["pauseHigh"] == 1600 and r["pauseMock"] == 0


def test_worker_pool_pauses_before_every_request_after_the_first(page: tuple[Page, str]) -> None:
    p, base = page
    r = p.evaluate(
        """async (base) => {
          const { AsyncWorkerPool } = await import(`${base}/extension/src/background/worker-pool.js`);
          let pauses = 0;
          const pool = new AsyncWorkerPool({
            concurrency: 2,
            maxRetries: 0,
            pauseBeforeRequestMsFn: () => { pauses += 1; return 5; },
            executeTaskFn: async () => ({ ok: true, httpStatus: 200 }),
          });
          pool.enqueueMany(Array.from({ length: 6 }, (_, i) => ({ taskId: `t${i}`, asin: `B0POD0000${i}` })));
          pool.start();
          await pool.waitForIdle();
          return { pauses, completed: pool.completedCount, peak: pool.peakActiveWorkers };
        }""",
        base,
    )
    assert r["completed"] == 6
    # Two workers: each one's first request goes out at once, the other four wait first.
    assert r["pauses"] == 6 - r["peak"]


def test_presets_hello_config_and_address_rules(page: tuple[Page, str]) -> None:
    p, base = page
    r = p.evaluate(
        """async (base) => {
          const presets = await import(`${base}/extension/src/shared/presets.js`);
          const c = await import(`${base}/extension/src/shared/sync-contract.js`);
          const token = 'ptc_live_' + 'b'.repeat(32);
          const err = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
          const hello = {
            platform: 'amazon', server_time: '2026-12-24T01:00:00Z',
            limits: { max_body_bytes: 1000000, max_pages: 10, max_items_per_page: 100, max_details: 400 },
            sync: { manual: true, automatic: false }, policy: { live_collection: false, synthetic_only: true },
            amazon: { presets: { best_sellers_main: { source_url: 'http://127.0.0.1:1/s?k=a', page_start: 1, page_end: 3, crawl_profile_key: 'best_sellers_main', zipcode: '93210' },
                                 new_arrivals_90d: { source_url: 'nope', page_start: 1, page_end: 40, crawl_profile_key: 'best_sellers', zipcode: '93210' } },
                      primary_enabled: true },
          };
          const read = c.readHello(hello);
          const eff = presets.effectivePresets(read.presets);
          return {
            builtIn: presets.effectivePresets(null),
            eff,
            read,
            redbubbleHello: c.readHello({ ...hello, platform: 'redbubble' }),
            noLimitsHello: c.readHello({ ...hello, limits: { max_body_bytes: 1, max_pages: 1, max_observations: 1 } }),
            config: c.parseConnectionConfig(JSON.stringify({ type: 'merch-research-collector', version: 1, platform: 'amazon', base_url: 'https://example.com/api/', token })),
            configNoToken: c.parseConnectionConfig(JSON.stringify({ type: 'merch-research-collector', version: 1, platform: 'amazon', base_url: 'http://192.168.1.5:8100' })),
            configOther: err(() => c.parseConnectionConfig(JSON.stringify({ type: 'merch-research-collector', version: 1, platform: 'redbubble', base_url: 'https://e.com', token }))),
            configJunk: err(() => c.parseConnectionConfig('hello')),
            httpPublic: err(() => c.normalizeBaseUrl('http://example.com/api')),
            httpLocal: c.normalizeBaseUrl('http://localhost:8100/collectors/v1/'),
            httpCgnat: c.normalizeBaseUrl('http://100.64.1.2:8100'),
            withQuery: err(() => c.normalizeBaseUrl('https://example.com/api?x=1')),
            pattern: c.hostPermissionPattern('https://example.com:8443/api'),
            sessionId: c.newSessionId(new Date('2026-12-24T01:30:00.123Z'), () => 0),
            collectorId: c.newCollectorId(),
            idOk: c.ID_PATTERN.test(c.newSessionId()),
            confirmsNoSha: c.confirmsBatch({ status: 'imported' }, 'abc'),
            confirmsSame: c.confirmsBatch({ status: 'duplicate', payload_sha256: 'abc' }, 'abc'),
            confirmsOther: c.confirmsBatch({ status: 'imported', payload_sha256: 'xyz' }, 'abc'),
            decide: ['network', 'store_unavailable', 'invalid_token', 'extension_outdated', 'batch_conflict', 'count_mismatch']
              .map((code) => c.decideError(new c.SyncError(code, '', code === 'store_unavailable' ? 503 : code === 'network' ? 0 : 409))),
          };
        }""",
        base,
    )
    main, na = r["builtIn"]["best_sellers_main"], r["builtIn"]["new_arrivals_90d"]
    assert main["source_url"] == (
        "https://www.amazon.com/s?i=fashion-novelty&bbn=12035955011&rh=p_6%3AATVPDKIKX0DER"
        "&s=exact-aware-popularity-rank&hidden-keywords=shirt"
    )
    assert (main["page_start"], main["page_end"], main["crawl_profile_key"], main["zipcode"]) == (1, 200, "best_sellers_main", "93210")
    assert "p_n_date_first_available_absolute%3A15196853011" in na["source_url"]
    assert (na["page_end"], na["crawl_profile_key"]) == (40, "best_sellers")
    # A preset from hello wins; a broken one falls back to the built-in copy.
    assert r["eff"]["best_sellers_main"]["origin"] == "server" and r["eff"]["best_sellers_main"]["page_end"] == 3
    assert r["eff"]["new_arrivals_90d"]["origin"] == "built_in"
    assert r["read"]["data_class"] == "synthetic" and r["read"]["primary_enabled"] is True
    assert r["read"]["limits"]["max_details"] == 400
    assert r["redbubbleHello"] is None and r["noLimitsHello"] is None
    assert r["config"] == {"baseUrl": "https://example.com/api", "token": "ptc_live_" + "b" * 32}
    assert r["configNoToken"] == {"baseUrl": "http://192.168.1.5:8100", "token": None}
    assert "another collector" in r["configOther"]
    assert "not a configuration" in r["configJunk"]
    assert "https" in r["httpPublic"]
    assert r["httpLocal"] == "http://localhost:8100" and r["httpCgnat"] == "http://100.64.1.2:8100"
    assert r["withQuery"]
    assert r["pattern"] == "https://example.com/*"
    assert r["sessionId"] == "amz_20261224T013000Z_aaaaaa"
    assert r["collectorId"].startswith("amzc_") and len(r["collectorId"]) == 29
    assert r["idOk"] is True
    assert (r["confirmsNoSha"], r["confirmsSame"], r["confirmsOther"]) == (True, True, False)
    assert r["decide"] == ["retry", "retry", "stop_all", "stop_all", "stop_session", "stop_session"]


def test_batch_planner_respects_limits_and_sha256(page: tuple[Page, str]) -> None:
    p, base = page
    limits = {"max_body_bytes": 6000, "max_pages": 3, "max_items_per_page": 100, "max_details": 7}
    r = p.evaluate(
        """async ([base, limits]) => {
          const c = await import(`${base}/extension/src/shared/sync-contract.js`);
          const pages = Array.from({ length: 8 }, (_, i) => c.toPagePayload({
            page_number: i + 1, crawl_time: '2026-12-24T01:30:05Z', source_url: `https://www.amazon.com/s?page=${i + 1}`,
            status: 'success', error: '', page_message_key: 'internal', crawl_job_id: 'internal',
            items: Array.from({ length: 6 }, (_, j) => ({ position: j + 1, asin: `B0POD${String(i * 10 + j).padStart(5, '0')}`,
              title: `Tee ${i}-${j} \u2013 ünïcode \u0007`, image_url: '', product_url: 'https://www.amazon.com/dp/X',
              is_sponsored: j === 0, rating: null, review_count: null, bought_past_month: null })),
          }));
          const details = Array.from({ length: 30 }, (_, i) => c.toDetailPayload({
            asin: `B0POD${String(i).padStart(5, '0')}`, captured_at: '2026-12-24T01:31:10Z', detail_status: 'ok',
            confirmed_asin: null, date_first_available: '2024-06-12', bsr_rank: 4820 + i, bsr_category: 'Clothing',
            sub_bsrs: [{ category: "Men's Novelty T-Shirts", rank: 19 }], image_url: null, artwork_url: null,
            rating: 4.6, review_count: 12, error_type: 'internal', http_status: 200, session_detail_key: 'internal', title: 'x',
          }));
          const planned = c.planBatches({ pages, details }, limits);
          const out = [];
          for (const b of planned) out.push({ ...b, sha256: await c.sha256Hex(b.body) });
          return out;
        }""",
        [base, limits],
    )
    assert len(r) >= 4
    seen_pages, seen_details = [], []
    for b in r:
        raw = b["body"].encode("utf-8")
        assert len(raw) == b["bytes"] <= limits["max_body_bytes"]
        assert hashlib.sha256(raw).hexdigest() == b["sha256"]
        doc = json.loads(b["body"])
        assert list(doc.keys()) == ["pages", "details"]
        assert 0 < len(doc["pages"]) + len(doc["details"])
        assert len(doc["pages"]) <= limits["max_pages"] and len(doc["details"]) <= limits["max_details"]
        assert (b["pages"], b["details"]) == (len(doc["pages"]), len(doc["details"]))
        assert b["items"] == sum(len(pg["items"]) for pg in doc["pages"])
        for pg in doc["pages"]:
            assert set(pg.keys()) == {"page_number", "crawl_time", "source_url", "status", "error", "items"}
            assert all("\u0007" not in it["title"] for it in pg["items"])
        for d in doc["details"]:
            assert "error_type" not in d and "http_status" not in d and "title" not in d
        seen_pages += [pg["page_number"] for pg in doc["pages"]]
        seen_details += [d["asin"] for d in doc["details"]]
    assert seen_pages == list(range(1, 9))
    assert len(seen_details) == 30


def test_indexeddb_v2_to_v3_keeps_data_and_adds_outbox(page: tuple[Page, str]) -> None:
    p, base = page
    r = p.evaluate(
        """async (base) => {
          const req = (r) => new Promise((ok, ko) => { r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); });
          // Close any connection of an earlier test, then build a version 2 database as 1.0.0 left it.
          const db1 = await import(`${base}/extension/src/shared/db.js`);
          await new Promise((ok) => { const d = indexedDB.deleteDatabase('AmazonCollectorDB'); d.onsuccess = ok; d.onerror = ok; d.onblocked = ok; });
          const open = indexedDB.open('AmazonCollectorDB', 2);
          open.onupgradeneeded = () => {
            const db = open.result;
            db.createObjectStore('products', { keyPath: 'asin' }).createIndex('last_crawl_job_id', 'last_crawl_job_id');
            const pm = db.createObjectStore('page_messages', { keyPath: 'page_message_key' });
            pm.createIndex('crawl_job_id', 'crawl_job_id');
            db.createObjectStore('collection_jobs', { keyPath: 'jobId' });
            db.createObjectStore('extension_settings', { keyPath: 'key' });
          };
          const v2 = await req(open);
          const tx = v2.transaction(['products', 'page_messages', 'collection_jobs'], 'readwrite');
          tx.objectStore('products').put({ asin: 'B0POD00001', title: 'kept', last_crawl_job_id: 'job-1' });
          tx.objectStore('page_messages').put({ page_message_key: 'job-1:0001', crawl_job_id: 'job-1', page_number: 1, items: [] });
          tx.objectStore('collection_jobs').put({ jobId: 'job-1', startedAtMs: 1 });
          await new Promise((ok) => { tx.oncomplete = ok; });
          v2.close();

          const db = await db1.openDatabase();
          const stores = Array.from(db.objectStoreNames).sort();
          const product = await db1.getProduct('B0POD00001');
          const pages = await db1.getPageMessagesByJob('job-1');
          const job = await db1.getJob('job-1');
          const ob = await import(`${base}/extension/src/shared/outbox.js`);
          await ob.createOutboxSession({ jobId: 'job-1', sessionId: 'amz_20261224T013000Z_abcdef', kind: 'best_sellers_main' });
          const after = await ob.addPlannedBatches('job-1', [{ body: '{"pages":[],"details":[{}]}', sha256: 'x', bytes: 27, pages: 0, items: 0, details: 1,
            page_numbers: [], page_times: [], detail_asins: ['B0POD00001'], detail_times: ['2026-12-24T01:31:10Z'] }]);
          return { version: db.version, stores, product, pages: pages.length, job: Boolean(job), after, batches: await ob.getOutboxBatches('job-1') };
        }""",
        base,
    )
    assert r["version"] == 3
    assert {"sync_sessions", "sync_batches", "products", "page_messages", "session_details", "task_queue"} <= set(r["stores"])
    assert r["product"]["title"] == "kept"
    assert r["pages"] == 1 and r["job"] is True
    assert r["after"]["next_seq"] == 1 and r["after"]["planned_details"] == {"B0POD00001": "2026-12-24T01:31:10Z"}
    assert r["after"]["counts"] == {"batches": 1, "confirmed": 0, "pages": 0, "items": 0, "details": 1, "details_confirmed": 0}
    assert r["batches"][0]["seq"] == 0 and r["batches"][0]["status"] == "stored"


def test_position_counts_every_result_card(page: tuple[Page, str]) -> None:
    p, base = page
    r = p.evaluate(
        """async (base) => {
          const { parseListingDocument } = await import(`${base}/extension/src/shared/parsers/listing-parser.js`);
          const card = (asin, title, sponsored = false) => `
            <div data-asin="${asin}" data-component-type="s-search-result" class="s-result-item">
              ${sponsored ? '<span class="puis-sponsored-label-text">Sponsored</span>' : ''}
              <h2><a href="/dp/${asin}"><span>${title}</span></a></h2>
            </div>`;
          const html = `<html><body><div class="s-main-slot">
            ${card('B0POD00001', 'Sponsored Tee', true)}
            ${card('', 'Card without ASIN')}
            ${card('B0POD00002', 'Organic Tee')}
          </div></body></html>`;
          const doc = new DOMParser().parseFromString(html, 'text/html');
          return parseListingDocument(doc, { pageUrl: 'https://www.amazon.com/s?k=tee&page=1' }).items
            .map((it) => [it.asin, it.position, it.is_sponsored]);
        }""",
        base,
    )
    # Like `enumerate(cards, start=1)` in merch-research: the card without ASIN still takes position 2.
    assert r == [["B0POD00001", 1, True], ["B0POD00002", 3, False]]
