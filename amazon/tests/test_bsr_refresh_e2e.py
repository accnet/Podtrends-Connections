"""
BSR update (1.2.0, card with count and progress 1.3.0): the run reads only the products Merch Research names, opens no list page, and is synced as kind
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


@pytest.fixture(autouse=True)
def ranks_shown(reset_mock_server: str):
    yield
    _mock(reset_mock_server, withhold_bsr=0)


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
    _wait(lambda: panel.text_content("#bsrDueCount") == "12", what="count before Start")
    assert "20 hours" in panel.text_content("#bsrDueText") and "List of today" in panel.text_content("#bsrListAge")
    assert _state(panel)["job"] is None and _mock(mock_url)["detail_requests"] == 0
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


def test_a_deleted_product_is_no_captcha(ready) -> None:
    _, panel, mock_url, fake_url = ready
    gone = TARGETS[3]
    _mock(mock_url, not_found_asins=[gone])
    try:
        assert _rpc(panel, START)["ok"] is True
        job = _done(panel)["job"]
    finally:
        _mock(mock_url, not_found_asins=[])
    assert (job["status"], job["stopReason"], job["accessLimitCount"]) == ("completed", "ALL_TARGETS_READ", 0)
    # Asked for once, and the products after it are read.
    assert _mock(mock_url)["detail_requests"] == 12
    assert _sync(panel)["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    status = {d["asin"]: d["detail_status"] for d in _sent(session)}
    assert set(status) == set(TARGETS) and [a for a, s in status.items() if s == "not_found"] == [gone]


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
        _wait(lambda: said in (panel.text_content("#bsrDueText") or ""), what=said)
        assert not panel.is_disabled("#btnStart")
    assert _state(panel)["job"] is None and _outbox(panel) == []
    assert _mock(mock_url)["detail_requests"] == 0


def _text(panel: Page, name: str) -> str:
    return panel.text_content(f"#{name}") or ""


def test_the_card_counts_before_start_and_warns_about_an_old_list(ready) -> None:
    _, panel, mock_url, fake_url = ready
    old = {"total": 12, "main": 9, "new_arrivals": 3, "snapshot_captured_at": "2026-01-02T00:30:00Z"}
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_about": old})
    panel.select_option("#selectPreset", "manual")
    assert not panel.is_visible("#bsrCard")
    panel.select_option("#selectPreset", "bsr_refresh")
    _wait(lambda: _text(panel, "bsrDueCount") == "12", what="count")
    assert "MAIN 9 · New Arrivals 3" in _text(panel, "bsrDueText") and "About 1 min" in _text(panel, "bsrDueText")
    assert "not ready yet" in _text(panel, "bsrListAge")
    assert not panel.is_visible("#bsrProgress") and not panel.is_visible("#btnExportCsv")

    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_targets": TARGETS[:5], "bsr_about": {}})
    panel.click("#btnBsrCheck")
    _wait(lambda: _text(panel, "bsrDueCount") == "5" and "List of today" in _text(panel, "bsrListAge"), what="new count")
    assert _state(panel)["job"] is None and _mock(mock_url)["detail_requests"] == 0
    panel.select_option("#selectPreset", "manual")
    assert not panel.is_visible("#bsrCard") and panel.is_visible("#btnExportCsv")


def test_the_card_follows_reading_and_updating(ready) -> None:
    _, panel, mock_url, fake_url = ready
    panel.select_option("#selectPreset", "bsr_refresh")
    _mock(mock_url, rate_limit_after_n=4, rate_limit_mode="checkpoint")
    httpx.post(f"{fake_url}/api/fake/config", json={"sync": {"manual": True, "automatic": True}})
    _rpc(panel, {"type": "SYNC_SET_AUTOMATIC", "automatic": True})
    assert _rpc(panel, START)["ok"] is True
    _wait(lambda: "solve the CAPTCHA" in _text(panel, "bsrReadText"), what="waiting for the person")
    read = _state(panel)["bsr"]["read"]
    assert 0 < read < 12 and not panel.is_visible("#bsrDue")
    assert _text(panel, "bsrReadCount").startswith(f"{read} / 12")
    # What was read is sent while the run waits; the session stays open.
    _wait(lambda: _text(panel, "bsrSentCount").startswith(f"{read} / 12"), what="sent while waiting")
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["status"] == "open" and len(_sent(session)) == read

    _mock(mock_url, rate_limit_after_n=None)
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_targets": []})
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    _done(panel)
    _wait(lambda: "All readings are in Merch Research" in _text(panel, "bsrSentText"), what="all sent")
    assert _text(panel, "bsrReadCount") == "12 / 12 · 100%" and _text(panel, "bsrSentCount") == "12 / 12 · 100%"
    assert "Finished after" in _text(panel, "bsrReadText")
    assert [_text(panel, i) for i in ("bsrWithBsr", "bsrWithout", "bsrNotFound", "bsrFailed")] == ["11", "1", "0", "0"]
    _wait(lambda: "Nothing to update" in _text(panel, "bsrDueText"), what="counted again after the sync")
    (session,) = _fake(fake_url)["sessions"].values()
    asins = [d["asin"] for d in _sent(session)]
    assert session["status"] == "finalized" and sorted(asins) == sorted(TARGETS), "each reading is sent once"


def test_a_long_run_is_sent_in_parts_and_finalized_once(ready) -> None:
    _, panel, mock_url, fake_url = ready
    many = [index_to_asin(n) for n in range(1, 251)]
    _mock(mock_url, detail_delay_min_ms=60, detail_delay_max_ms=60)
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_targets": many, "sync": {"manual": True, "automatic": True}})
    _rpc(panel, {"type": "SYNC_SET_AUTOMATIC", "automatic": True})
    assert _rpc(panel, {**START, "settings": {"concurrentWorkers": 8}})["total"] == 250
    part = _wait(lambda: [s for s in _fake(fake_url)["sessions"].values() if _sent(s)], what="first part")[0]
    assert part["status"] == "open" and len(_sent(part)) < 250 and not _state(panel)["job"]["isFinished"]
    _done(panel)
    _wait(lambda: [s for s in _fake(fake_url)["sessions"].values() if s["status"] == "finalized"], what="end")
    (session,) = _fake(fake_url)["sessions"].values()
    asins = [d["asin"] for d in _sent(session)]
    assert len(asins) == 250 and set(asins) == set(many) and session["finalize"]["expected"]["details"] == 250
    assert len([r for r in _fake(fake_url)["requests"] if "finalize" in str(r.get("kind") or r.get("route") or r)[:200]]) == 1


def test_progress_numbers_and_pace(ready) -> None:
    _, panel, _, _ = ready
    out = panel.evaluate(
        """async () => {
          const { computeBsrProgress } = await import('/src/shared/metrics.js');
          const now = Date.parse('2026-12-28T03:00:00Z');
          const at = (sec) => new Date(now - sec * 1000).toISOString();
          const d = (detail_status, bsr_rank, sec) => ({ detail_status, bsr_rank, captured_at: at(sec) });
          const sessionDetails = [d('ok', 5, 3000), d('ok', 9, 100), d('ok', null, 90), d('not_found', null, 60), d('detail_fetch_failed', null, 30)];
          const job = { uniqueAsins: 13, status: 'running', isFinished: false, startedAtMs: now - 3600000, resumedAtMs: now - 120000 };
          return [computeBsrProgress({ job, sessionDetails, nowMs: now }),
                  computeBsrProgress({ job: { ...job, status: 'paused' }, sessionDetails, nowMs: now })];
        }"""
    )
    # Four readings in the two minutes since Resume: 2 a minute, 8 products left.
    assert out[0] == {"total": 13, "read": 5, "withBsr": 2, "withoutBsr": 1, "notFound": 1, "failed": 1, "perMin": 2, "remainingMs": 240000}
    assert out[1]["perMin"] is None and out[1]["remainingMs"] is None


#: 60 products the mock server gives a BSR, so that only `withhold_bsr` takes it away.
RANKED = [index_to_asin(n) for n in range(1, 80) if n % 10][:60]


def _withheld(panel: Page) -> dict:
    job = _wait(lambda: (lambda j: j if j["status"] == "paused_rate_limit" else None)(_state(panel)["job"]), what="pause")
    assert job["blocked"]["signal"] == "BSR_WITHHELD"
    time.sleep(1)
    return _state(panel)


def test_pages_without_a_bsr_pause_the_run_and_are_read_again(ready) -> None:
    _, panel, mock_url, fake_url = ready
    panel.select_option("#selectPreset", "bsr_refresh")
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_targets": RANKED, "sync": {"manual": True, "automatic": True}})
    _rpc(panel, {"type": "SYNC_SET_AUTOMATIC", "automatic": True})
    _mock(mock_url, detail_delay_min_ms=80, detail_delay_max_ms=80)
    assert _rpc(panel, {**START, "settings": {"concurrentWorkers": 6}})["ok"] is True
    _wait(lambda: _state(panel)["bsr"]["read"] >= 8, what="first products")
    _mock(mock_url, withhold_bsr=1)
    state = _withheld(panel)
    good = state["bsr"]["read"]
    assert 8 <= good < 30 and state["bsr"]["withBsr"] == good and state["bsr"]["withoutBsr"] == 0
    assert state["metrics"]["pendingTasks"] == 60 - good and state["job"]["settings"]["concurrentWorkers"] == 4
    held = _mock(mock_url)["detail_requests"]
    assert good + 25 <= held <= good + 31
    assert "without a BSR" in _text(panel, "bsrReadText") and "without a Best Sellers Rank" in panel.text_content("body")
    assert panel.text_content("#btnShowBlocked") == "Open a product page" and panel.is_visible("#btnShowBlocked")
    # Only the readings with a BSR were sent.
    _wait(lambda: _text(panel, "bsrSentCount").startswith(f"{good} / 60"), what="sent")
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["status"] == "open" and all(d["bsr_rank"] for d in _sent(session))

    # Still withheld after Resume: it pauses again and loses nothing.
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    _wait(lambda: _mock(mock_url)["detail_requests"] > held, what="reading again")
    assert _withheld(panel)["bsr"]["read"] == good

    _mock(mock_url, withhold_bsr=0)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _done(panel)
    assert done["job"]["stopReason"] == "ALL_TARGETS_READ" and done["bsr"]["withBsr"] == 60
    _wait(lambda: [s for s in _fake(fake_url)["sessions"].values() if s["status"] == "finalized"], what="end")
    (session,) = _fake(fake_url)["sessions"].values()
    sent = _sent(session)
    assert len(sent) == 60 and {d["asin"] for d in sent} == set(RANKED) and all(d["bsr_rank"] for d in sent)


def test_products_that_really_have_no_bsr_do_not_hold_the_run_for_ever(ready) -> None:
    _, panel, _, fake_url = ready
    none = [index_to_asin(n) for n in range(10, 310, 10)]  # 30 in a row without a BSR
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_targets": none + RANKED[:10]})
    assert _rpc(panel, START)["total"] == 40
    _withheld(panel)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _done(panel)
    assert done["job"]["status"] == "completed"
    assert (done["bsr"]["withBsr"], done["bsr"]["withoutBsr"]) == (10, 30)
    assert _sync(panel)["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    assert len(_sent(session)) == 40


def test_the_count_of_missing_ranks_survives_a_worker_restart(ready) -> None:
    _, panel, mock_url, fake_url = ready
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_targets": RANKED})
    _mock(mock_url, withhold_bsr=1, detail_delay_min_ms=60, detail_delay_max_ms=60)
    assert _rpc(panel, START)["ok"] is True
    _wait(lambda: _state(panel)["bsr"]["read"] >= 10, what="ten products")
    assert _rpc(panel, {"type": "SW_PAUSE_COLLECTION"})["ok"] is True
    time.sleep(0.6)
    before = _mock(mock_url)["detail_requests"]
    signal = panel.evaluate(
        """async () => {
          const { JobController } = await import('/src/background/job-controller.js');
          const restarted = new JobController();
          await restarted.init();
          await restarted.resumeCollection();
          for (let i = 0; i < 100 && restarted.job.status === 'running'; i += 1) await new Promise((r) => setTimeout(r, 100));
          await new Promise((r) => setTimeout(r, 500));
          return [restarted.job.blocked?.signal, (await restarted.getFullDashboardState()).bsr.read];
        }"""
    )
    assert signal == ["BSR_WITHHELD", 0]
    assert before < 25 and _mock(mock_url)["detail_requests"] == 25


def test_a_bsr_missing_now_and_then_on_main_pauses_and_nothing_is_lost(ready) -> None:
    _, panel, mock_url, fake_url = ready
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_targets": RANKED, "bsr_about": {"main": 60, "new_arrivals": 0},
                                                    "sync": {"manual": True, "automatic": True}})
    _rpc(panel, {"type": "SYNC_SET_AUTOMATIC", "automatic": True})
    _mock(mock_url, withhold_bsr=3)
    assert _rpc(panel, START)["ok"] is True
    state = _withheld(panel)
    assert _mock(mock_url)["detail_requests"] == 15, "the fifth missing rank among the last 20 pauses the run"
    assert (state["bsr"]["read"], state["bsr"]["withoutBsr"], state["metrics"]["pendingTasks"]) == (10, 0, 50)
    _mock(mock_url, withhold_bsr=0)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    assert _done(panel)["bsr"]["withBsr"] == 60
    _wait(lambda: [s for s in _fake(fake_url)["sessions"].values() if s["status"] == "finalized"], what="end")
    (session,) = _fake(fake_url)["sessions"].values()
    sent = _sent(session)
    assert len(sent) == 60 and {d["asin"] for d in sent} == set(RANKED) and all(d["bsr_rank"] for d in sent)


def test_a_main_product_without_a_bsr_is_read_twice_and_then_believed(ready) -> None:
    _, panel, mock_url, fake_url = ready
    httpx.post(f"{fake_url}/api/fake/config", json={"bsr_about": {"main": 12, "new_arrivals": 0}})
    assert _rpc(panel, START)["ok"] is True
    done = _done(panel)
    assert (done["job"]["status"], done["bsr"]["withBsr"], done["bsr"]["withoutBsr"]) == ("completed", 11, 1)
    assert _mock(mock_url)["detail_requests"] == 13 and done["metrics"]["completedTasks"] == 12
    assert _read_order(panel)[-1] == index_to_asin(40)


def test_the_bsr_update_has_a_slow_worker_count_of_its_own(ready) -> None:
    _, panel, mock_url, _ = ready
    shown = lambda: panel.input_value("#inputWorkersNum")  # noqa: E731
    panel.select_option("#selectPreset", "manual")
    panel.fill("#inputWorkersNum", "3")
    panel.dispatch_event("#inputWorkersNum", "change")
    _wait(lambda: _state(panel)["settings"]["concurrentWorkers"] == 3, what="saved")
    panel.select_option("#selectPreset", "bsr_refresh")
    _wait(lambda: shown() == "1", what="slow default")
    panel.fill("#inputWorkersNum", "4")
    panel.dispatch_event("#inputWorkersNum", "change")
    assert _state(panel)["settings"]["concurrentWorkers"] == 3, "chosen for this run only"
    panel.fill("#inputWorkersNum", "1")
    panel.dispatch_event("#inputWorkersNum", "change")
    _mock(mock_url, detail_delay_min_ms=300, detail_delay_max_ms=300)
    panel.click("#btnStart")
    _wait(lambda: (_state(panel).get("job") or {}).get("kind") == "bsr_refresh", what="run started")
    assert _state(panel)["job"]["settings"]["concurrentWorkers"] == 1
    panel.fill("#inputWorkersNum", "2")
    panel.dispatch_event("#inputWorkersNum", "change")
    _wait(lambda: _state(panel)["job"]["settings"]["concurrentWorkers"] == 2, what="live change")
    assert _state(panel)["settings"]["concurrentWorkers"] == 3
    _rpc(panel, {"type": "SW_STOP_COLLECTION"})
    _wait(lambda: _state(panel)["job"]["isFinished"], what="stopped")
    time.sleep(0.5)
    panel.select_option("#selectPreset", "manual")
    _wait(lambda: shown() == "3", what="saved count again")


def test_the_bsr_update_pauses_longer_on_amazon(ready) -> None:
    _, panel, _, _ = ready
    assert panel.evaluate(
        """async () => {
          const m = await import('/src/shared/presets.js');
          const url = 'https://www.amazon.com/';
          return [m.pauseBeforeRequestMs(url, () => 0, 'bsr_refresh'), m.pauseBeforeRequestMs(url, () => 1, 'bsr_refresh'),
                  m.pauseBeforeRequestMs(url, () => 0), m.pauseBeforeRequestMs(url, () => 1), Math.round(m.estimateReadMs(840, 1) / 60000)];
        }"""
    ) == [1500, 3000, 800, 1600, 60]
