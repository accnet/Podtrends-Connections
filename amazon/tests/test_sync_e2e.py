"""
Extension 1.1.0 sync E2E tests: presets from hello, outbox, batches, finalize and the snapshot verdict.

Runs the unpacked extension in Chromium against the local mock Amazon server and the fake Merch Research
Collector Sync API (`mock_server/fake_collector.py`). No request leaves 127.0.0.1.
"""

from __future__ import annotations

import hashlib
import json
import time
from typing import Any

import httpx
import pytest
from playwright.sync_api import BrowserContext, Page

from mock_server.fake_collector import TOKEN

ITEM_KEYS = {"position", "asin", "title", "image_url", "product_url", "is_sponsored", "rating", "review_count", "bought_past_month"}
DETAIL_KEYS = {
    "asin", "captured_at", "detail_status", "confirmed_asin", "date_first_available", "bsr_rank", "bsr_category",
    "sub_bsrs", "image_url", "artwork_url", "rating", "review_count",
}


@pytest.fixture(autouse=True)
def close_extra_tabs(mv3_extension_context: tuple[BrowserContext, str]):
    context, _ = mv3_extension_context
    yield
    for p in list(context.pages)[1:]:
        try:
            p.close()
        except Exception:
            pass


def _open_panel(context: BrowserContext, extension_id: str) -> Page:
    panel = context.new_page()
    panel.goto(f"chrome-extension://{extension_id}/src/sidepanel/sidepanel.html")
    panel.wait_for_selector('body[data-ready="true"]', timeout=10000)
    panel.wait_for_selector('body[data-sync-ready="true"]', timeout=10000)
    return panel


def _rpc(panel: Page, payload: dict) -> Any:
    return panel.evaluate("async (msg) => await chrome.runtime.sendMessage(msg)", payload)


def _wait(predicate, timeout: float = 15.0, what: str = "condition") -> Any:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = predicate()
        if last:
            return last
        time.sleep(0.1)
    raise AssertionError(f"Timed out waiting for {what}; last value {last!r}")


def _fake(fake_url: str) -> dict[str, Any]:
    return httpx.get(f"{fake_url}/api/fake/state", timeout=5).json()


def _configure(mock_url: str, fake_url: str, *, pages: int = 3, presets: dict | None = None, **fake: Any) -> dict:
    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": pages,
            "per_page_unique": 6,
            "sponsored_duplicates": 2,
            "detail_delay_min_ms": 5,
            "detail_delay_max_ms": 10,
            "serp_delay_ms": 5,
            "detail_payload_kb": 16,
        },
    )
    presets = presets or {
        "best_sellers_main": {
            "source_url": f"{mock_url}/s?k=preset+main&s=exact-aware-popularity-rank",
            "page_start": 1,
            "page_end": pages,
            "crawl_profile_key": "best_sellers_main",
            "zipcode": "93210",
        },
        "new_arrivals_90d": {
            "source_url": f"{mock_url}/s?k=preset+new+arrivals&s=exact-aware-popularity-rank",
            "page_start": 1,
            "page_end": 2,
            "crawl_profile_key": "best_sellers",
            "zipcode": "93210",
        },
    }
    body = {
        "presets": presets,
        "limits": {"max_body_bytes": 20000, "max_pages": 2, "max_items_per_page": 100, "max_details": 5},
        **fake,
    }
    httpx.post(f"{fake_url}/api/fake/config", json=body)
    return presets


def _connect(panel: Page, fake_url: str) -> None:
    """Fills address and token and presses Test connection, like a person would."""
    if not panel.is_visible("#inputBaseUrl"):
        panel.locator("#connectionDetails summary").click()
    panel.fill("#inputBaseUrl", fake_url)
    panel.fill("#inputToken", TOKEN)
    panel.click("#btnTestConnection")
    _wait(lambda: panel.get_attribute("#connectionResult", "data-state") == "ok", what="connection ok")


def _fresh(panel: Page) -> None:
    resp = _rpc(panel, {"type": "SW_CLEAR_SESSION", "force": True, "keepBenchmarks": False})
    assert resp["ok"] is True


def _run_preset(panel: Page, kind: str) -> dict:
    preset = _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["presets"][kind]
    assert preset["source_url"].startswith("http://127.0.0.1:"), "tests must never run a preset against amazon.com"
    resp = _rpc(panel, {"type": "SW_START_PRESET", "kind": kind, "settings": {"concurrentWorkers": 4}})
    assert resp["ok"] is True, resp
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})
    assert done["ok"] is True
    return done["state"]


def _outbox(panel: Page) -> list[dict]:
    return panel.evaluate(
        """async () => {
          const ob = await import('/src/shared/outbox.js');
          const out = [];
          for (const s of await ob.listOutboxSessions()) {
            out.push({ session: s, batches: await ob.getOutboxBatches(s.job_id) });
          }
          return out;
        }"""
    )


def test_presets_from_hello_batches_within_limits_and_manual_sync(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    presets = _configure(mock_url, fake_url)

    panel = _open_panel(context, ext_id)
    _fresh(panel)
    assert panel.locator("#selectPreset option").all_text_contents()[1:] == [
        "Best Sellers MAIN", "New Arrivals 90D", "Update BSR (products with an old BSR)"]

    # Before any hello the built-in presets of the integration guide are used.
    view = _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]
    assert view["presets"]["best_sellers_main"]["origin"] == "built_in"
    assert view["presets"]["best_sellers_main"]["page_end"] == 200
    assert view["presets"]["new_arrivals_90d"]["page_end"] == 40
    assert view["automatic"] is False
    assert view["collector_id"].startswith("amzc_")

    _connect(panel, fake_url)
    result = panel.text_content("#connectionResult") or ""
    assert "platform amazon" in result
    assert "manual on, automatic off" in result
    assert "primary_enabled" in result
    state = _fake(fake_url)
    assert state["collector_id"] == view["collector_id"]
    hello = [r for r in state["requests"] if r["kind"] == "hello"][-1]
    assert hello["body"]["extension_version"] == "1.2.0"

    view = _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]
    assert view["presets"]["best_sellers_main"]["origin"] == "server"
    assert view["presets"]["best_sellers_main"]["source_url"] == presets["best_sellers_main"]["source_url"]
    # The token never comes back out of the background.
    assert TOKEN not in json.dumps(view)
    assert view["token_hint"] == TOKEN[-4:]

    # The side panel shows the preset from hello; the slider cap follows the host (mock server: 50).
    panel.select_option("#selectPreset", "best_sellers_main")
    _wait(lambda: "pages 1–3" in (panel.text_content("#presetSummary") or ""), what="preset summary")
    assert panel.get_attribute("#inputWorkersRange", "max") == "50"
    assert panel.is_disabled("#inputMaxPages")

    panel.click("#btnStart")
    _wait(lambda: (_rpc(panel, {"type": "SW_GET_STATE", "logLimit": 0}).get("job") or {}).get("kind")
          or panel.text_content("#alertBanner"), what="preset run started")
    assert not (panel.text_content("#alertBanner") or "").strip()
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})
    m = done["state"]["metrics"]
    job = done["state"]["job"]
    assert job["kind"] == "best_sellers_main"
    assert job["initialUrl"] == presets["best_sellers_main"]["source_url"]
    assert job["settings"]["maxRequestsPerCollection"] >= 10000
    assert job["settings"]["maxListings"] >= 12000
    assert m["pagesCollected"] == 3
    assert m["totalListings"] == 24
    assert m["uniqueAsins"] == 18
    assert m["completedTasks"] == 18

    # Automatic sync is off by default: nothing was sent.
    time.sleep(1.0)
    assert not [r for r in _fake(fake_url)["requests"] if r["kind"] != "hello"]

    panel.click("#btnSyncNow")
    view = _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]
    row = view["sessions"][0]
    assert row["status"] == "finalized", row
    assert row["snapshot"]["eligible"] is True
    assert row["snapshot"]["primary"] == "pending"
    assert row["snapshot"]["detail_coverage"] > 0.9

    state = _fake(fake_url)
    (session,) = state["sessions"].values()
    body = session["body"]
    assert body["kind"] == "best_sellers_main"
    assert body["market"] == "US"
    assert body["data_class"] == "live"
    assert body["trigger"] == "manual"
    assert body["source_url"] == presets["best_sellers_main"]["source_url"]
    assert body["zipcode"] == "93210"
    assert (body["page_start"], body["page_end"]) == (1, 3)
    assert body["crawl_profile_key"] == "best_sellers_main"
    assert body["collection_status"] == "completed"
    assert body["crawl_job_id"] == job["jobId"]

    batches = session["batches"]
    assert len(batches) >= 5  # 3 pages at most 2 per batch, 18 details at most 5 per batch
    pages, details = [], []
    for seq, b in sorted(batches.items(), key=lambda kv: int(kv[0])):
        doc = b["doc"]
        assert len(doc["pages"]) <= 2 and len(doc["details"]) <= 5
        pages += doc["pages"]
        details += doc["details"]
    for req in state["requests"]:
        if req["kind"] == "batch":
            assert req["bytes"] <= 20000
    assert sorted(p["page_number"] for p in pages) == [1, 2, 3]
    assert sum(len(p["items"]) for p in pages) == 24
    assert len({d["asin"] for d in details}) == len(details) == 18
    for page in pages:
        assert page["status"] == "success" and page["crawl_time"] and page["error"] == ""
        assert page["source_url"].startswith(mock_url)
        positions = [it["position"] for it in page["items"]]
        assert positions == sorted(positions) and positions[0] == 1
        assert any(it["is_sponsored"] for it in page["items"])
        for it in page["items"]:
            assert set(it.keys()) == ITEM_KEYS
    for d in details:
        assert set(d.keys()) == DETAIL_KEYS
        assert d["captured_at"] and d["detail_status"] in ("ok", "empty_detail")

    fin = [r for r in state["requests"] if r["kind"] == "finalize"][-1]["body"]
    assert fin["collection_status"] == "completed"
    assert fin["expected"] == {"batches": sorted(int(s) for s in batches), "pages": 3, "items": 24, "details": 18}

    # The outbox keeps the exact bytes; their SHA-256 is what the server received.
    (entry,) = _outbox(panel)
    assert entry["session"]["status"] == "finalized"
    for b in entry["batches"]:
        assert hashlib.sha256(b["body"].encode("utf-8")).hexdigest() == b["sha256"]
        assert batches[str(b["seq"])]["sha256"] == b["sha256"]

    # The side panel shows the verdict of the server.
    _wait(lambda: panel.locator('#syncSessions li[data-status="finalized"] [data-role="snapshot"]').count() == 1, what="verdict row")
    assert "eligible" in (panel.text_content('#syncSessions [data-role="snapshot"]') or "")

    # A second Sync now sends nothing more; Refresh reads the session again (GET).
    _rpc(panel, {"type": "SYNC_NOW"})
    _rpc(panel, {"type": "SYNC_WAIT_IDLE"})
    assert len([r for r in _fake(fake_url)["requests"] if r["kind"] == "batch"]) == len(batches)
    refreshed = _rpc(panel, {"type": "SYNC_REFRESH_SESSION", "jobId": job["jobId"]})
    assert refreshed["session"]["snapshot"]["eligible"] is True
    assert [r for r in _fake(fake_url)["requests"] if r["kind"] == "get"]
    panel.close()


def test_retry_same_bytes_session_expired_and_incomplete(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    _configure(
        mock_url,
        fake_url,
        fail={"batch:1": [503, 503]},
        expire_session_once=True,
        forget_batches_once=[0],
    )
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, fake_url)
    state = _run_preset(panel, "new_arrivals_90d")
    assert state["job"]["kind"] == "new_arrivals_90d"
    assert state["metrics"]["uniqueAsins"] == 12

    _rpc(panel, {"type": "SYNC_NOW"})
    view = _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]
    assert view["sessions"][0]["status"] == "finalized", view["sessions"][0]

    fake = _fake(fake_url)
    (session,) = fake["sessions"].values()
    assert session["body"]["kind"] == "new_arrivals_90d"
    assert session["body"]["crawl_profile_key"] == "best_sellers"
    # 410 session_expired: registered again, then the same batch was sent again.
    assert session["registrations"] >= 2
    # 503 twice on seq 1, then imported: three attempts with the very same bytes.
    assert len(session["attempts"]["1"]) == 3 and len(set(session["attempts"]["1"])) == 1
    # Seq 0: 410, imported, then asked for again by 409 incomplete. Always the same bytes.
    assert len(session["attempts"]["0"]) == 3 and len(set(session["attempts"]["0"])) == 1
    finals = [r for r in fake["requests"] if r["kind"] == "finalize"]
    assert len(finals) == 2
    assert finals[-1]["body"]["expected"]["details"] == 12
    assert finals[-1]["body"]["expected"]["items"] == 16

    (entry,) = _outbox(panel)
    by_seq = {b["seq"]: b for b in entry["batches"]}
    assert by_seq[0]["sha256"] == session["attempts"]["0"][0]
    assert by_seq[1]["sha256"] == session["attempts"]["1"][0]
    assert by_seq[1]["attempts"] == 3
    assert all(b["status"] == "confirmed" for b in entry["batches"])
    panel.close()


def test_outbox_survives_service_worker_restart(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    # Four 503s on batch 1: the old worker sees some of them, the new one the rest (fewer than 5 in a row in all).
    _configure(mock_url, fake_url, fail={"batch:1": [503] * 4})
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, fake_url)
    _run_preset(panel, "best_sellers_main")

    _rpc(panel, {"type": "SYNC_NOW"})
    _wait(
        lambda: len(next(iter(_fake(fake_url)["sessions"].values()), {}).get("attempts", {}).get("1", [])) >= 2,
        what="batch 1 being retried",
    )
    before = {b["seq"]: b for b in _outbox(panel)[0]["batches"]}
    assert before[0]["status"] == "confirmed" and before[1]["status"] == "stored"

    # Stop the service worker in the middle of the retries, like the browser does.
    first_start = _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["worker_started_at"]
    time.sleep(0.01)
    cdp = context.new_cdp_session(panel)
    workers = [t for t in cdp.send("Target.getTargets")["targetInfos"] if t["type"] == "service_worker" and ext_id in t["url"]]
    assert workers
    for t in workers:
        cdp.send("Target.closeTarget", {"targetId": t["targetId"]})
    sends_before_restart = len(next(iter(_fake(fake_url)["sessions"].values()))["attempts"]["0"])

    # Any event starts a new worker; at its start it continues the stored sync.
    cdp.detach()
    restarted = _wait(lambda: (_rpc(panel, {"type": "SYNC_GET_STATE"}) or {}).get("view"), what="new service worker")
    assert restarted["worker_started_at"] > first_start
    _wait(lambda: [r for r in _fake(fake_url)["requests"] if r["kind"] == "finalize"], timeout=30, what="finalize after restart")

    (session,) = _fake(fake_url)["sessions"].values()
    assert session["status"] == "finalized"
    # Batch 0 was confirmed before the restart and is not sent again; batch 1 went out with the stored bytes.
    assert len(session["attempts"]["0"]) == sends_before_restart == 1
    assert set(session["attempts"]["1"]) == {before[1]["sha256"]}
    after = _outbox(panel)[0]
    assert after["session"]["status"] == "finalized"
    assert {b["seq"]: b["sha256"] for b in after["batches"]} == {s: b["sha256"] for s, b in before.items()}
    panel.close()


def test_automatic_sync_only_when_allowed_and_switched_on(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    _configure(mock_url, fake_url)
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, fake_url)

    # Switched on here, but the server does not allow it: the run ends and nothing is sent.
    panel.check("#toggleAutoSync")
    _wait(lambda: _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["automatic"] is True, what="switch saved")
    _run_preset(panel, "new_arrivals_90d")
    time.sleep(1.5)
    assert not [r for r in _fake(fake_url)["requests"] if r["kind"] in ("session", "batch")]

    # The server allows it from now on. Nobody presses Test connection: the stored answer still says "off", and the
    # run asks again when it ends (2026-12-25: a live run stayed local because of the answer stored hours before).
    httpx.post(f"{fake_url}/api/fake/config", json={"sync": {"manual": True, "automatic": True}})
    assert _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["connection"]["automatic_allowed"] is False
    state = _run_preset(panel, "new_arrivals_90d")
    job_id = state["job"]["jobId"]
    _wait(lambda: [r for r in _fake(fake_url)["requests"] if r["kind"] == "finalize"], what="automatic finalize")
    sessions = [s for s in _fake(fake_url)["sessions"].values() if s["body"]["crawl_job_id"] == job_id]
    assert len(sessions) == 1
    assert sessions[0]["body"]["trigger"] == "automatic"
    assert sessions[0]["status"] == "finalized"
    # The earlier run that ended while automatic sync was refused stays local until a person sends it.
    view = _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]
    statuses = {row["job_id"]: row["status"] for row in view["sessions"]}
    assert statuses[job_id] == "finalized"
    assert sorted(statuses.values()) == ["finalized", "pending"]
    assert view["connection"]["automatic_allowed"] is True
    panel.close()


def test_turning_automatic_sync_on_asks_the_server_again(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    _configure(mock_url, fake_url)
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, fake_url)
    # The switch is kept between runs of the same browser profile: start from "off".
    panel.uncheck("#toggleAutoSync")
    _wait(lambda: _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["automatic"] is False, what="switch off")
    assert _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["connection"]["automatic_allowed"] is False

    # Allowed in Merch Research after the last check: the switch shows the server's answer of now.
    httpx.post(f"{fake_url}/api/fake/config", json={"sync": {"manual": True, "automatic": True}})
    hellos = len([r for r in _fake(fake_url)["requests"] if r["kind"] == "hello"])
    panel.check("#toggleAutoSync")
    _wait(
        lambda: _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["connection"]["automatic_allowed"] is True,
        what="permission read again",
    )
    assert len([r for r in _fake(fake_url)["requests"] if r["kind"] == "hello"]) == hellos + 1

    # Turning it off asks nothing, and no collected data was sent by either click.
    panel.uncheck("#toggleAutoSync")
    _wait(lambda: _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["automatic"] is False, what="switch saved")
    assert len([r for r in _fake(fake_url)["requests"] if r["kind"] == "hello"]) == hellos + 1
    assert not [r for r in _fake(fake_url)["requests"] if r["kind"] in ("session", "batch")]
    panel.close()


def test_conflict_update_required_zip_warning_and_clear_guard(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    presets = _configure(mock_url, fake_url, minimum_extension_version="9.0.0")
    panel = _open_panel(context, ext_id)
    _fresh(panel)

    # 426 extension_outdated: shown by its error code, as "update required".
    if not panel.is_visible("#inputBaseUrl"):
        panel.locator("#connectionDetails summary").click()
    panel.fill("#inputBaseUrl", fake_url)
    panel.fill("#inputToken", TOKEN)
    panel.click("#btnTestConnection")
    _wait(lambda: panel.get_attribute("#connectionResult", "data-state") == "error", what="connection error")
    assert panel.get_attribute("#connectionResult", "data-error-code") == "extension_outdated"
    assert "Update required" in (panel.text_content("#connectionResult") or "")

    httpx.post(f"{fake_url}/api/fake/config", json={"minimum_extension_version": "1.1.0", "seed_batches": {"0": "0" * 64}})
    panel.click("#btnTestConnection")
    _wait(lambda: panel.get_attribute("#connectionResult", "data-state") == "ok", what="connection ok")

    _run_preset(panel, "new_arrivals_90d")
    _rpc(panel, {"type": "SYNC_NOW"})
    view = _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]
    row = view["sessions"][0]
    assert row["status"] == "blocked"
    assert row["problem"]["code"] == "batch_conflict"
    assert row["problem"]["details"]["seq"] == 0
    _wait(lambda: panel.locator('#syncSessions [data-role="problem"][data-code="batch_conflict"]').count() == 1, what="conflict shown")
    assert not [r for r in _fake(fake_url)["requests"] if r["kind"] == "finalize"]

    # Clear Session keeps an unsent preset run unless the person insists.
    refused = _rpc(panel, {"type": "SW_CLEAR_SESSION"})
    assert refused["ok"] is False and refused["code"] == "unsent_runs"
    assert _rpc(panel, {"type": "SW_CLEAR_SESSION", "force": True})["ok"] is True

    # ZIP check before Start: the open Amazon page shows 93210, this preset needs 10001.
    httpx.post(f"{fake_url}/api/fake/config", json={"presets": {**presets, "best_sellers_main": {**presets["best_sellers_main"], "zipcode": "10001"}}})
    _connect(panel, fake_url)
    page = context.new_page()
    page.goto(f"{mock_url}/s?k=zip+check&page=1")
    panel.bring_to_front()
    panel.select_option("#selectPreset", "best_sellers_main")
    _wait(lambda: "93210" in (panel.text_content("#zipWarning") or ""), what="zip warning")
    assert "10001" in (panel.text_content("#zipWarning") or "")
    panel.click("#btnStart")
    _wait(lambda: (panel.text_content("#btnStart") or "").strip() == "Start anyway", what="confirmation asked")
    assert _rpc(panel, {"type": "SW_GET_STATE", "logLimit": 0})["job"] is None
    panel.select_option("#selectPreset", "manual")
    page.close()
    panel.close()


def test_paginated_preset_run_resumes_after_worker_restart(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    """A worker that stops after page 1 of an auto-paginated run continues with page 2 when it starts again."""
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    presets = _configure(mock_url, fake_url)
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, fake_url)  # the presets of hello point at the mock server
    _run_preset(panel, "best_sellers_main")
    next_url = f"{mock_url}/s?k=preset+main&s=exact-aware-popularity-rank&page=2"

    result = panel.evaluate(
        """async (nextUrl) => {
          const db = await import('/src/shared/db.js');
          const job = await db.getLatestJob();
          const pages = await db.getPageMessagesByJob(job.jobId);
          const idb = await db.openDatabase();
          const tx = idb.transaction(['page_messages'], 'readwrite');
          for (const pm of pages.filter((p) => p.page_number > 1)) tx.objectStore('page_messages').delete(pm.page_message_key);
          await new Promise((ok) => { tx.oncomplete = ok; });
          // As the worker left it right after page 1.
          Object.assign(job, {
            status: 'running', isFinished: false, paginationComplete: false, pagesCollected: 1,
            totalListings: pages[0].items.length, currentPage: 1, nextPageUrl: nextUrl, stopReason: null,
            endedAt: null, endedAtMs: null, pageSignatures: job.pageSignatures.slice(0, 1),
          });
          await db.saveJob(job);

          const { JobController } = await import('/src/background/job-controller.js');
          const restarted = new JobController();
          await restarted.init();
          await restarted.waitForCurrentJobCompletion(30000);
          const after = await db.getPageMessagesByJob(job.jobId);
          const state = await restarted.getFullDashboardState({ logLimit: 50 });
          return { pages: after.map((p) => p.page_number), job: state.job, logs: state.logs.map((l) => l.result) };
        }""",
        next_url,
    )
    assert result["pages"] == [1, 2, 3]
    assert result["job"]["status"] == "completed"
    assert result["job"]["pagesCollected"] == 3
    assert result["job"]["kind"] == "best_sellers_main"
    assert any("Resumed pagination" in (line or "") for line in result["logs"])
    assert presets["best_sellers_main"]["page_end"] == 3
    panel.close()


def test_sync_now_during_a_run_sends_progress_and_finalizes_only_after_the_end(
    mv3_extension_context: tuple[BrowserContext, str], reset_mock_server: str, reset_fake_collector: str
) -> None:
    context, ext_id = mv3_extension_context
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    _configure(mock_url, fake_url)
    # Slow details so the run is still going when Sync now is pressed.
    httpx.post(f"{mock_url}/api/mock/config", json={"detail_delay_min_ms": 250, "detail_delay_max_ms": 300})
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, fake_url)
    assert _rpc(panel, {"type": "SW_START_PRESET", "kind": "best_sellers_main", "settings": {"concurrentWorkers": 1}})["ok"]
    _wait(lambda: (_rpc(panel, {"type": "SW_GET_STATE", "logLimit": 0})["metrics"].get("completedTasks") or 0) >= 3, what="some details")

    _rpc(panel, {"type": "SYNC_NOW"})
    view = _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]
    assert view["sessions"][0]["status"] == "partial"
    fake = _fake(fake_url)
    (session,) = fake["sessions"].values()
    assert session["body"]["collection_status"] == "running" and session["body"]["finished_at"] is None
    assert not [r for r in fake["requests"] if r["kind"] == "finalize"]
    first_batches = {k: v["sha256"] for k, v in session["batches"].items()}
    assert first_batches

    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})
    assert done["state"]["job"]["status"] == "completed"
    _rpc(panel, {"type": "SYNC_NOW"})
    view = _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]
    assert view["sessions"][0]["status"] == "finalized"

    fake = _fake(fake_url)
    (session,) = fake["sessions"].values()
    assert session["body"]["collection_status"] == "completed" and session["body"]["finished_at"]
    # What went out during the run was not sent again; only new pages and details followed.
    for seq, sha in first_batches.items():
        assert session["attempts"][seq] == [sha]
    fin = [r for r in fake["requests"] if r["kind"] == "finalize"]
    assert len(fin) == 1
    assert fin[0]["body"]["expected"]["details"] == 18
    assert fin[0]["body"]["expected"]["pages"] >= 3
    panel.close()
