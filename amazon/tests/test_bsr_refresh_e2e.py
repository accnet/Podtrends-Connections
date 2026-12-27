"""
BSR update (1.2.0): the run reads only the products Merch Research names, opens no list page, and is synced as kind
`bsr_refresh`. Mock Amazon server and fake Collector Sync API only.
"""

from __future__ import annotations

import time

import httpx
import pytest
from playwright.sync_api import BrowserContext, Page

from mock_server.fixtures_gen import index_to_asin
from test_sync_e2e import _configure, _connect, _fake, _fresh, _open_panel, _outbox, _rpc, _wait

#: Not in ASIN order, so a run that sorts them is noticed.
TARGETS = [index_to_asin(n) for n in (31, 7, 22, 3, 15, 40, 11, 28, 5, 19, 36, 2)]
START = {"type": "SW_START_BSR_REFRESH", "settings": {"concurrentWorkers": 1}}


@pytest.fixture(autouse=True)
def close_tabs(mv3_extension_context: tuple[BrowserContext, str]):
    context, _ = mv3_extension_context
    yield
    for p in list(context.pages)[1:]:
        p.close()


@pytest.fixture
def ready(mv3_extension_context, reset_mock_server: str, reset_fake_collector: str):
    context, ext_id = mv3_extension_context
    _configure(reset_mock_server, reset_fake_collector, bsr_targets=TARGETS)
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, reset_fake_collector)
    _rpc(panel, {"type": "SYNC_SET_AUTOMATIC", "automatic": False})
    return context, panel, reset_mock_server, reset_fake_collector


def _mock(mock_url: str, **config) -> dict:
    return httpx.post(f"{mock_url}/api/mock/config", json=config).json()["stats"]


def _state(panel: Page) -> dict:
    return _rpc(panel, {"type": "SW_GET_STATE", "logLimit": 0})


def _read_order(panel: Page) -> list[str]:
    """ASINs in the order their final reading was stored."""
    return panel.evaluate(
        """async () => {
          const db = await import('/src/shared/db.js');
          const job = await db.getLatestJob();
          return (await db.getRequestLogsByJob(job.jobId, 0)).filter((l) => l.taskType === 'DETAIL_FETCH').map((l) => l.asin);
        }"""
    )


def _done(panel: Page) -> dict:
    return _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]


def _sync(panel: Page) -> dict:
    _rpc(panel, {"type": "SYNC_NOW"})
    return _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]["sessions"][0]


def _sent(session: dict) -> list[dict]:
    return [d for b in session["batches"].values() for d in b["doc"]["details"]]


def test_the_panel_reads_only_the_named_products_and_syncs_them(ready) -> None:
    context, panel, mock_url, fake_url = ready
    tabs = len(context.pages)
    panel.select_option("#selectPreset", "bsr_refresh")
    _wait(lambda: "20 hours" in (panel.text_content("#presetSummary") or ""), what="summary")
    assert not panel.is_visible("#inputMaxPages") and panel.get_attribute("#inputWorkersRange", "max") == "50"
    panel.evaluate("() => { const w = document.getElementById('inputWorkersNum'); w.value = 1; w.dispatchEvent(new Event('change')); }")
    panel.click("#btnStart")
    _wait(lambda: (_state(panel).get("job") or {}).get("kind") == "bsr_refresh", what="run started")
    done = _done(panel)
    job = done["job"]
    assert (job["status"], job["stopReason"], job["uniqueAsins"], job["pagesCollected"]) == ("completed", "ALL_TARGETS_READ", 12, 0)
    assert done["metrics"]["completedTasks"] == 12 and done["metrics"]["pendingTasks"] == 0
    assert _read_order(panel) == TARGETS
    stats = _mock(mock_url)
    assert (stats["serp_requests"], stats["detail_requests"]) == (0, 12)
    assert len(context.pages) == tabs

    assert _sync(panel)["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    body = session["body"]
    assert (body["kind"], body["page_start"], body["page_end"], body["zipcode"]) == ("bsr_refresh", 1, 1, "93210")
    assert body["source_url"] == f"{mock_url}/"
    assert session["finalize"]["collection_status"] == "completed"
    assert {k: session["finalize"]["expected"][k] for k in ("pages", "items", "details")} == {"pages": 0, "items": 0, "details": 12}
    details = _sent(session)
    assert sorted(d["asin"] for d in details) == sorted(TARGETS)
    # The mock server gives every tenth product no BSR.
    assert [d["asin"] for d in details if not d["bsr_rank"]] == [index_to_asin(40)]
    row = panel.locator("#syncSessions li").first
    _wait(lambda: "Finalized" in (row.text_content() or ""), what="row finalized")
    assert "Update BSR" in row.text_content() and "eligible" not in row.text_content()


def test_a_run_syncs_itself_when_automatic_sync_is_on(ready) -> None:
    _, panel, _, fake_url = ready
    httpx.post(f"{fake_url}/api/fake/config", json={"sync": {"manual": True, "automatic": True}})
    _rpc(panel, {"type": "SYNC_SET_AUTOMATIC", "automatic": True})
    assert _rpc(panel, START)["total"] == 12
    _done(panel)
    _wait(lambda: [s for s in _fake(fake_url)["sessions"].values() if s["status"] == "finalized"], what="automatic sync")
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["body"]["trigger"] == "automatic" and len(_sent(session)) == 12


def test_a_captcha_stops_every_request_and_resume_reads_the_rest(ready) -> None:
    context, panel, mock_url, fake_url = ready
    _mock(mock_url, rate_limit_after_n=4, rate_limit_mode="checkpoint")
    assert _rpc(panel, {**START, "settings": {"concurrentWorkers": 6}})["ok"] is True
    job = _wait(lambda: (lambda j: j if j["status"] == "paused_rate_limit" else None)(_state(panel)["job"]), what="block")
    assert job["blocked"]["where"] == "detail" and job["settings"]["concurrentWorkers"] == 4
    time.sleep(0.6)
    before = _mock(mock_url)["detail_requests"]
    time.sleep(1.2)
    assert _mock(mock_url)["detail_requests"] == before, "nothing may be requested while the CAPTCHA waits"
    panel.wait_for_selector("#btnShowBlocked", state="visible", timeout=3000)
    # A second run cannot replace the one that waits.
    assert "already running" in _rpc(panel, START)["error"]

    _mock(mock_url, rate_limit_after_n=None)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _done(panel)
    assert done["job"]["stopReason"] == "ALL_TARGETS_READ" and done["metrics"]["completedTasks"] == 12
    assert _mock(mock_url)["serp_requests"] == 0
    assert _sync(panel)["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    assert {d["asin"]: d["detail_status"] for d in _sent(session)} == {asin: "ok" for asin in TARGETS}


def test_pause_resume_and_stop_keep_and_sync_what_was_read(ready) -> None:
    _, panel, mock_url, fake_url = ready
    _mock(mock_url, detail_delay_min_ms=200, detail_delay_max_ms=200)
    assert _rpc(panel, START)["ok"] is True
    _wait(lambda: _state(panel)["metrics"]["completedTasks"] >= 2, what="two products")
    assert _rpc(panel, {"type": "SW_PAUSE_COLLECTION"})["ok"] is True
    time.sleep(0.5)
    held = _mock(mock_url)["detail_requests"]
    time.sleep(0.7)
    assert _mock(mock_url)["detail_requests"] == held
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    _wait(lambda: _state(panel)["metrics"]["completedTasks"] >= 4, what="four products")
    _rpc(panel, {"type": "SW_STOP_COLLECTION"})
    job = _state(panel)["job"]
    assert (job["status"], job["stopReason"]) == ("stopped", "USER_STOPPED")
    read = _read_order(panel)
    assert read == TARGETS[: len(read)] and 4 <= len(read) < 12
    assert _sync(panel)["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["finalize"]["collection_status"] == "stopped"
    assert {d["asin"] for d in _sent(session) if d["detail_status"] == "ok"} == set(read)


def test_a_restarted_service_worker_goes_on_in_the_same_order(ready) -> None:
    _, panel, mock_url, _ = ready
    _mock(mock_url, rate_limit_after_n=4, rate_limit_mode="checkpoint")
    assert _rpc(panel, START)["ok"] is True
    _wait(lambda: _state(panel)["job"]["status"] == "paused_rate_limit", what="block")
    _mock(mock_url, rate_limit_after_n=None)
    result = panel.evaluate(
        """async () => {
          const { JobController } = await import('/src/background/job-controller.js');
          const restarted = new JobController();
          await restarted.init();
          const resumed = await restarted.resumeCollection();
          const job = await restarted.waitForCurrentJobCompletion(30000);
          return { resumed: resumed.ok, status: job.status, reason: job.stopReason, done: job.completedTasks };
        }"""
    )
    assert result == {"resumed": True, "status": "completed", "reason": "ALL_TARGETS_READ", "done": 12}
    assert _read_order(panel) == TARGETS


def test_nothing_starts_without_targets_or_server_support(ready) -> None:
    _, panel, mock_url, fake_url = ready
    panel.select_option("#selectPreset", "bsr_refresh")
    for config, said in (
        ({"bsr_targets": []}, "Nothing to update"),
        ({"bsr_targets": None}, "does not offer the BSR update"),
        ({"bsr_targets": TARGETS, "sync": {"manual": False, "automatic": False}}, "paused"),
        ({"sync": {"manual": True, "automatic": False}, "fail": {"bsr_targets": [503]}}, "temporarily unavailable"),
    ):
        httpx.post(f"{fake_url}/api/fake/config", json=config)
        panel.click("#btnStart")
        _wait(lambda: said in (panel.text_content("#presetSummary") or ""), what=said)
        assert not panel.is_disabled("#btnStart")
    assert _state(panel)["job"] is None and _outbox(panel) == []
    assert _mock(mock_url)["detail_requests"] == 0
