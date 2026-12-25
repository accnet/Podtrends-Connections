"""
Continue (1.1.3): a preset run that the repeated-page rule ended before its last page is opened again and reads on at
the next page, in the same run and the same sync session. Nothing read before is fetched again.

Why it exists: on 2026-12-25 a live Best Sellers MAIN run of 1.1.1 ended at page 137 of 200 after 73 minutes.
"""

from __future__ import annotations

import pytest
from playwright.sync_api import Page

from test_captcha_e2e import _mock, _pages, _requests, _setup, _start, _state
from test_sync_e2e import _fake, _rpc, _wait

pytest_plugins: list[str] = []


@pytest.fixture(autouse=True)
def close_tabs(mv3_extension_context):
    context, _ = mv3_extension_context
    yield
    for p in list(context.pages)[1:]:
        p.close()


def _ended_early(panel: Page, mock_url: str) -> dict:
    """An 8-page preset run that ends at page 5: pages 3, 4 and 5 repeat page 1 (three in a row = a loop)."""
    _mock(mock_url, repeat_pages=[3, 4, 5])
    _start(panel, workers=4)
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    job = done["job"]
    assert job["stopReason"] == "ABNORMAL_DUPLICATE_PAGE" and job["status"] == "completed"
    assert (job["pagesCollected"], job["pageEnd"], job["uniqueAsins"]) == (4, 4, 12)
    assert "page=5" in job["nextPageUrl"]
    return done


def test_continue_reads_on_in_the_same_run_and_syncs_one_session(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url, pages=8)
    done = _ended_early(panel, mock_url)
    job_id = done["job"]["jobId"]
    assert done["continueAtPage"] == 5
    panel.wait_for_selector("#btnContinueRun", state="visible", timeout=3000)
    assert (panel.text_content("#btnContinueRun") or "").strip() == "Continue at page 5 of 8"
    before = _requests(mock_url)

    # Amazon's list goes on: the person presses Continue.
    _mock(mock_url, repeat_pages=[])
    panel.click("#btnContinueRun")
    _wait(lambda: _state(panel)["job"]["isFinished"] is False, what="run open again")
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    job = done["job"]
    assert job["jobId"] == job_id, "the same run, not a new one"
    assert job["status"] == "completed" and job["stopReason"] == "MAX_PAGES_REACHED"
    assert (job["pagesCollected"], job["pageEnd"], job["pagesPlanned"]) == (8, 8, 8)
    # Pages 1, 2 and 5-8 hold new products (6 each); pages 3 and 4 repeated page 1 and stay as they were read.
    assert job["uniqueAsins"] == 36
    assert done["metrics"]["completedTasks"] == 36 and done["metrics"]["failedTasks"] == 0
    assert [(p["n"], p["status"], p["items"]) for p in _pages(panel)] == [(n, "success", 8) for n in range(1, 9)]
    assert done["continueAtPage"] is None
    assert not panel.is_visible("#btnContinueRun")

    # Only pages 5-8 and their 24 new products were asked for: nothing read before was fetched again.
    after = _requests(mock_url)
    assert (after[0] - before[0], after[1] - before[1]) == (4, 24)

    # One session with all 8 pages reaches Merch Research.
    _rpc(panel, {"type": "SYNC_NOW"})
    assert _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]["sessions"][0]["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["body"]["crawl_job_id"] == job_id
    assert session["body"]["collection_status"] == "completed"
    assert (session["body"]["page_start"], session["body"]["page_end"]) == (1, 8)


def test_continue_is_refused_once_the_run_was_sent_as_ended(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url, pages=8)
    _ended_early(panel, mock_url)
    _rpc(panel, {"type": "SYNC_NOW"})
    assert _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]["sessions"][0]["status"] == "finalized"

    state = _state(panel)
    assert state["continueAtPage"] is None
    resp = _rpc(panel, {"type": "SW_CONTINUE_RUN"})
    assert resp["ok"] is False and "already sent" in resp["error"]
    assert _state(panel)["job"]["isFinished"] is True
    _wait(lambda: not panel.is_visible("#btnContinueRun"), what="button gone after the run was sent")


def test_continue_is_only_for_a_run_ended_at_a_repeated_page(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url, pages=3)

    # While a run goes on.
    _mock(mock_url, detail_delay_min_ms=300, detail_delay_max_ms=300)
    _start(panel, workers=1)
    resp = _rpc(panel, {"type": "SW_CONTINUE_RUN"})
    assert resp["ok"] is False and resp["error"] == "A run is going on"

    # After a run that read its last page.
    _mock(mock_url, detail_delay_min_ms=5, detail_delay_max_ms=10)
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    assert done["job"]["stopReason"] == "MAX_PAGES_REACHED" and done["continueAtPage"] is None
    resp = _rpc(panel, {"type": "SW_CONTINUE_RUN"})
    assert resp["ok"] is False and resp["error"] == "The run did not end at a repeated page"
    assert not panel.is_visible("#btnContinueRun")


def test_continue_after_the_extension_was_reloaded_with_a_run_stored_by_an_older_version(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    """The real case: the run ended under 1.1.1, the extension was updated and reloaded, then Continue."""
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url, pages=8)
    done = _ended_early(panel, mock_url)
    job_id = done["job"]["jobId"]
    # As on amazon.com: the page the run stopped at (5) still repeats page 1, and the list goes on after it.
    _mock(mock_url, repeat_pages=[5])
    before = _requests(mock_url)

    result = panel.evaluate(
        """async () => {
          const db = await import('/src/shared/db.js');
          const job = await db.getLatestJob();
          // A run stored by 1.1.1 has none of the newer fields.
          delete job.repeatedPagesInRow;
          delete job.idleMs;
          await db.saveJob(job);

          // A new controller is what a reloaded extension starts with: nothing in memory.
          const { JobController } = await import('/src/background/job-controller.js');
          const reloaded = new JobController();
          await reloaded.init();
          const first = await reloaded.getFullDashboardState({ logLimit: 0 });
          const resp = await reloaded.continueEndedRun();
          await reloaded.waitForCurrentJobCompletion(30000);
          const state = await reloaded.getFullDashboardState({ logLimit: 0 });
          const pages = await db.getPageMessagesByJob(job.jobId);
          const logs = (await db.getRequestLogsByJob(job.jobId, 0)).filter((l) => l.taskType === 'RUN_CONTINUED');
          return {
            offered: first.continueAtPage, resp, job: state.job, metrics: state.metrics,
            pages: pages.map((p) => p.page_number).sort((a, b) => a - b), logs: logs.map((l) => l.result),
          };
        }"""
    )
    assert result["offered"] == 5 and result["resp"]["ok"] is True and result["resp"]["fromPage"] == 5
    job = result["job"]
    assert job["jobId"] == job_id and job["status"] == "completed" and job["stopReason"] == "MAX_PAGES_REACHED"
    assert result["pages"] == list(range(1, 9))
    # Page 5 is kept as a repeated page (1 in a row); pages 6-8 bring 18 new products.
    assert (job["pagesCollected"], job["uniqueAsins"]) == (8, 30)
    assert result["metrics"]["completedTasks"] == 30 and result["metrics"]["failedTasks"] == 0
    assert result["logs"] == ["Continued at page 5 of 8 (the run had ended: ABNORMAL_DUPLICATE_PAGE)"]
    after = _requests(mock_url)
    assert (after[0] - before[0], after[1] - before[1]) == (4, 18)
    # The time the run waited between its end and Continue is not counted as working time.
    assert job["idleMs"] >= 0 and result["metrics"]["elapsedMs"] <= job["endedAtMs"] - job["startedAtMs"]
