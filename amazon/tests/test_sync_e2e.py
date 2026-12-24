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
    assert panel.locator("#selectPreset option").all_text_contents()[1:] == ["Best Sellers MAIN", "New Arrivals 90D"]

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
    assert hello["body"]["extension_version"] == "1.1.0"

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
