# Amazon Collector V1 (`amazon/`)

Chrome Manifest V3 Extension (`v1.0.0`) built under a strict **Data Contract First** architecture for the **Amazon Best Sale** pipeline of [`accnet/merch-research`](https://github.com/accnet/merch-research) (PodTrends).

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

- `extension/` — Chrome Manifest V3 unpacked extension (Native ES Modules, Service Worker, Offscreen `DOMParser`, IndexedDB `DB_VERSION = 2`, Contract-Locked FlyUI Side Panel).
- `docs/amazon-collector/` — Complete V1 specification, contract mapping, schema, samples, integration guide, and benchmark reports:
  - [`DATA-CONTRACT.md`](docs/amazon-collector/DATA-CONTRACT.md) — V1 Data Contract specification (`SessionManifest`, `SnapshotCompleteness`, `PageMessage`, `ProductPayload`, `ProductDetailRecord`).
  - [`DATA-MAPPING.md`](docs/amazon-collector/DATA-MAPPING.md) — Field-by-field mapping to `merch-research` PostgreSQL, ClickHouse, Redis Stream, and `BestSellerService`.
  - [`FIELD-RETENTION-REPORT.md`](docs/amazon-collector/FIELD-RETENTION-REPORT.md) — Retained, removed, and backend-computed fields audit.
  - [`INTEGRATION-GUIDE.md`](docs/amazon-collector/INTEGRATION-GUIDE.md) — Step-by-step `merch-research` integration guide.
  - [`schemas/amazon-best-sale-export.v1.schema.json`](docs/amazon-collector/schemas/amazon-best-sale-export.v1.schema.json) — Draft 2020-12 JSON Schema (`additionalProperties: false`).
  - [`samples/`](docs/amazon-collector/samples/) — Valid & partial/blocked sample export packages and Snapshot CSV.
  - [`benchmark-report.md`](docs/amazon-collector/benchmark-report.md) — Concurrency (`1–50` workers), mode (`Sequential` vs `Pipeline`), and strategy benchmark report.
  - [`PLAN.md`](docs/amazon-collector/PLAN.md) & [`TASKS.md`](docs/amazon-collector/TASKS.md) — V1 architecture plan and task checklist.
- `mock_server/` — FastAPI/Uvicorn Mock Amazon US server for deterministic testing & concurrency benchmarking.
- `tests/` — Data Contract validation tests, ES Module unit/integration tests, and real Chromium MV3 E2E tests.
- `scripts/` — Icon generator and automated multi-suite benchmark harness.

---

## Running Tests & Benchmarks

From the `amazon/` directory:

```powershell
# Generate static HTML fixtures & run full automated test suite (15 tests)
python tests/generate_static_fixtures.py
python -m pytest -v

# Run full MV3 concurrency, mode & strategy benchmarks
python scripts/run_benchmarks.py
```
