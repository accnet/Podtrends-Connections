# Amazon Collector V1 (`amazon/`)

Chrome Manifest V3 Extension (`v1.3.3`) built under a strict **Data Contract First** architecture for the **Amazon Best Sale** pipeline of [`accnet/merch-research`](https://github.com/accnet/merch-research) (PodTrends).

---

## Quick Start — Load Unpacked in Chrome / Chromium

1. Open `chrome://extensions/` and enable **Developer mode**.
2. Click **Load unpacked** and select:
   ```text
   amazon/extension/
   ```
3. Pin **Amazon Collector** and click its toolbar icon to open the **Side Panel**.

---

## Directory Layout

- `extension/` — Chrome Manifest V3 unpacked extension (Native ES Modules, Service Worker, Offscreen `DOMParser`, IndexedDB `DB_VERSION = 3` with the sync outbox, Contract-Locked FlyUI Side Panel).
- `docs/amazon-collector/` — Complete V1 specification, contract mapping, schema, samples, integration guide, and benchmark reports:
  - [`DATA-CONTRACT.md`](docs/amazon-collector/DATA-CONTRACT.md) — V1 Data Contract specification (`SessionManifest`, `SnapshotCompleteness`, `PageMessage`, `ProductPayload`, `ProductDetailRecord`).
  - [`DATA-MAPPING.md`](docs/amazon-collector/DATA-MAPPING.md) — Field-by-field mapping to `merch-research` PostgreSQL, ClickHouse, Redis Stream, and `BestSellerService`.
  - [`FIELD-RETENTION-REPORT.md`](docs/amazon-collector/FIELD-RETENTION-REPORT.md) — Retained, removed, and backend-computed fields audit.
  - [`INTEGRATION-GUIDE.md`](docs/amazon-collector/INTEGRATION-GUIDE.md) — Step-by-step `merch-research` integration guide.
  - [`schemas/amazon-best-sale-export.v1.schema.json`](docs/amazon-collector/schemas/amazon-best-sale-export.v1.schema.json) — Draft 2020-12 JSON Schema (`additionalProperties: false`).
  - [`samples/`](docs/amazon-collector/samples/) — Valid & partial/blocked sample export packages and Snapshot CSV.
  - [`benchmark-report.md`](docs/amazon-collector/benchmark-report.md) — Concurrency (`1–50` workers), mode (`Sequential` vs `Pipeline`), and strategy benchmark report.
  - [`PLAN.md`](docs/amazon-collector/PLAN.md) & [`TASKS.md`](docs/amazon-collector/TASKS.md) — V1 architecture plan and task checklist.
- `mock_server/` — FastAPI/Uvicorn Mock Amazon US server (`server.py`) and a fake Merch Research Collector Sync API (`fake_collector.py`) for tests.
- `tests/` — Data Contract validation tests, ES Module unit/integration tests, and real Chromium MV3 E2E tests.
- `scripts/` — Icon generator and automated multi-suite benchmark harness.

---

## Presets, sync and rate limits (1.1.0)

- **Presets.** The side panel offers *Best Sellers MAIN* (pages 1–200), *New Arrivals 90D* (pages 1–40) and *Manual*. Values come from `hello.amazon.presets` of Merch Research; built-in copies (equal to the integration guide) are used while the server cannot be reached. A preset run opens the preset URL in a background tab of its own, paginates `page_start..page_end`, raises its caps to ≥ 10,000 requests and ≥ 12,000 listings and fetches the detail of every unique ASIN once. Before Start it compares the delivery ZIP of the open Amazon page with the preset ZIP and asks for a second click when they differ (the server would not accept the run as the day's snapshot).
- **Connection.** *Merch Research connection* in the side panel: *Paste configuration* (`{"type":"merch-research-collector","version":1,"platform":"amazon",...}`), or address + token, then *Test connection* (= `hello`; asks the browser for permission to that one host). The token stays in `chrome.storage.local`; a random `collector_id` is made once per installation.
- **Sync.** Only preset runs are synced (`best_sellers_main` / `new_arrivals_90d`). *Sync now* sends what was collected so far; finalize follows once the run ended (completed, stopped, failed). Batches (`pages` + `details`, cut within `hello.limits`) are stored in the IndexedDB outbox with their exact bytes and SHA-256 and re-sent unchanged until confirmed; a restarted service worker continues from the outbox (`chrome.alarms` while work remains). 429/503/network: back-off with jitter, `Retry-After` honoured; 410: register again; 409 `incomplete`: the missing batches are sent again; `batch_conflict`, `count_mismatch`, `session_conflict`: the run is marked *Needs attention*; 401/403/426: sync stops and says why. After finalize the panel shows the server's verdict (`eligible`, `reasons`, `business_day`, `primary`, `detail_coverage`); *Refresh* reads it again. Automatic sync after a run is off by default and works only while the local switch is on and the last `hello` said `sync.automatic: true`.
- **Rate limits.** amazon.com: at most 10 workers (default 2; at most 4 for the rest of a run after its first block) and a random 0.8–1.6 s pause per worker before each request after its first (the page reader pauses the same way between pages); auto-pause on CAPTCHA/429/403/503. 127.0.0.1/localhost (mock server): 1–50 workers, no pause. The worker slider shows the cap of the host.
- **CAPTCHA (1.1.1).** A CAPTCHA form, a redirect to `/checkpoint/...`, or a page without products at another address pauses the list reader and every detail worker at once. The icon shows `!`, and *Open the CAPTCHA page* brings the blocked page to the front. A person solves it and presses *Resume*; the run continues at the blocked page, also after the tab was closed or Chrome restarted the service worker. The extension never solves a CAPTCHA and never resumes by itself. *Stop* ends the run as `stopped`, so the server does not take it as a snapshot.
- **Repeated pages and automatic sync (1.1.2).** Amazon repeats a whole list page now and then and the list goes on: such a page is kept and the run continues. Only 3 repeated pages in a row end the run as a pagination loop (`ABNORMAL_DUPLICATE_PAGE`); 1.1.1 ended at the first one. Automatic sync no longer depends on the answer stored at the last *Test connection*: turning the switch on asks the server at once, and a run that ends while the stored answer says "off" asks once more before it stays local.
- **Up to 10 workers and Continue (1.1.3).** The worker slider on amazon.com goes to 10. A live 136-page run at 4 workers met no block; nothing above 4 was measured, so the first block of a run (CAPTCHA, 429, 403, 503) brings it down to 4 workers until it ends, and the side panel warns above 4. *Continue at page N* appears for a preset run that ended at a repeated page before its last page and was not sent as ended: the run is opened again and reads on in the same session, without fetching anything it already has.
- **A list page without products is a block (1.1.4).** In a preset run, and after the first page of any run, a list page that shows no product pauses the run like a CAPTCHA (and brings it down to 4 workers) instead of ending it: on 2026-12-25 amazon.com answered page 168 with a page of its own at the list address, without the known CAPTCHA form, and 1.1.3 ended the run as completed and sent it. A person gets past the page and presses *Resume*; the run reads that page again.
- **A list page that does not load (1.1.5).** It is opened again up to twice (after 3 s and 10 s). If it still does not load, the run pauses with `!` on the icon and *Resume* opens the same page; the run is not ended. On 2026-12-26 one page over 25 s (115 of 200) ended a run of 1.1.4, which was then sent and could not go on.
- **Update BSR (1.2.0).** For days when Merch Research crawled the lists itself. *Start* asks `GET /collectors/v1/bsr-targets` for the listed products whose BSR was not read for 20 hours (the server decides the age) and reads only their product pages, best sellers first, with the workers, pauses, CAPTCHA pause, *Resume* and *Stop* of a preset run. No list page is opened. The readings are synced as kind `bsr_refresh`, also when the run was stopped; such a run is never a day's snapshot. Needs Merch Research with contract 1.1.0; an older server or an empty list is said in the panel and nothing is read.
- **Count and progress of Update BSR (1.3.0).** Choosing it shows how many products are due (MAIN / New Arrivals), an estimated duration and the time of the list, with a warning when the list is not of today; this asks Merch Research only. During the run two bars show what was read from Amazon (pace, time left) and what Merch Research confirmed. With automatic sync on, readings are sent every 100 products and when the run has to wait; the session is finalized once, at the end.
- **Pages without a BSR (1.3.1).** After a CAPTCHA Amazon may keep answering with product pages that leave the Best Sellers Rank out. When 25 products in a row come without one, the BSR update pauses, says so, and puts these products at the end of the queue; *Resume* reads them again. Readings without a BSR are not sent before a later product had one or the run ended.
- **Slower BSR update (1.3.2).** On 2026-12-28 Amazon left the rank out after 3 to 5 minutes at 74 products a minute, first on some pages only. A BSR update now starts with 1 worker and pauses 1.5–3 s between products (its worker count is not saved for other runs). Products of Best Sellers MAIN nearly always have a BSR: one without it is read again at the end, and 5 among the last 20 pause the run.
- **A deleted product is no CAPTCHA (1.3.3).** Amazon's "Page Not Found" page (HTTP 404) carries the same hidden notice to robots as its block pages, so 1.3.2 paused at a deleted product, and *Resume* met it again. It is now stored as `not_found` and the run goes on; a CAPTCHA, 403, 429 or 503 pauses as before.
- **Clear Session** refuses while a preset run is not synced; a second click discards it.

---

## Running Tests & Benchmarks

From the `amazon/` directory:

```powershell
# Generate static HTML fixtures & run full automated test suite (35 tests, mock servers only)
python tests/generate_static_fixtures.py
python -m pytest -p no:cacheprovider -q

# Run full MV3 concurrency, mode & strategy benchmarks
python scripts/run_benchmarks.py
```

The test browsers resolve `amazon.com` to nothing (`--host-resolver-rules`), so no test can reach the real site.
