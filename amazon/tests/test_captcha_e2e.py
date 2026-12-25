"""
CAPTCHA handling (1.1.1): the run stops asking Amazon for anything, waits for a person, and continues at the page that
was blocked. The mock server answers like amazon.com did on 2026-12-24: a redirect to `/checkpoint/continue`.
The extension never solves a CAPTCHA; the tests play the person by taking the block away and pressing Resume.
"""

from __future__ import annotations

import time

import httpx
import pytest
from playwright.sync_api import BrowserContext, Page

from test_sync_e2e import _configure, _connect, _fake, _fresh, _open_panel, _rpc, _wait


@pytest.fixture(autouse=True)
def close_tabs(mv3_extension_context: tuple[BrowserContext, str]):
    context, _ = mv3_extension_context
    yield
    for p in list(context.pages)[1:]:
        p.close()


def _mock(mock_url: str, **config) -> dict:
    return httpx.post(f"{mock_url}/api/mock/config", json=config).json()["stats"]


def _state(panel: Page) -> dict:
    return _rpc(panel, {"type": "SW_GET_STATE", "logLimit": 0})


def _start(panel: Page, workers: int = 2) -> None:
    preset = _rpc(panel, {"type": "SYNC_GET_STATE"})["view"]["presets"]["best_sellers_main"]
    assert preset["source_url"].startswith("http://127.0.0.1:")
    resp = _rpc(panel, {"type": "SW_START_PRESET", "kind": "best_sellers_main", "settings": {"concurrentWorkers": workers}})
    assert resp["ok"] is True, resp


def _wait_blocked(panel: Page, count: int = 1) -> dict:
    def blocked():
        job = _state(panel)["job"]
        return job if job["status"] == "paused_rate_limit" and job["accessLimitCount"] == count else None

    return _wait(blocked, what=f"block {count}")


def _pages(panel: Page) -> list[dict]:
    return panel.evaluate(
        """async () => {
          const db = await import('/src/shared/db.js');
          const job = await db.getLatestJob();
          return (await db.getPageMessagesByJob(job.jobId))
            .map((p) => ({ n: p.page_number, status: p.status, items: p.items.length, url: p.source_url }))
            .sort((a, b) => a.n - b.n);
        }"""
    )


def _requests(mock_url: str) -> tuple[int, int]:
    stats = _mock(mock_url)
    return stats["serp_requests"], stats["detail_requests"]


def _setup(context_and_id, mock_url: str, fake_url: str, pages: int = 5) -> tuple[BrowserContext, Page]:
    context, ext_id = context_and_id
    _configure(mock_url, fake_url, pages=pages)
    panel = _open_panel(context, ext_id)
    _fresh(panel)
    _connect(panel, fake_url)
    return context, panel


def test_checkpoint_on_a_list_page_stops_every_request_and_resume_continues_there(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url)
    # Slow details: some are still waiting when page 3 is blocked.
    _mock(mock_url, serp_checkpoint_on_page=3, detail_delay_min_ms=300, detail_delay_max_ms=300)
    _start(panel)
    job = _wait_blocked(panel)
    assert job["isFinished"] is False
    assert job["blocked"]["page"] == 3 and "page=3" in job["blocked"]["url"]
    assert _state(panel)["metrics"]["pendingTasks"] >= 1

    # The pages read before stay as they were; the block is noted under its own number and without the token.
    pages = _pages(panel)
    assert [(p["n"], p["status"]) for p in pages] == [(1, "success"), (2, "success"), (3, "blocked")]
    assert "checkpoint" not in pages[2]["url"] and "token" not in pages[2]["url"]

    time.sleep(0.6)  # requests that were under way may end
    before = _requests(mock_url)
    time.sleep(1.5)
    assert _requests(mock_url) == before, "nothing may be requested while the CAPTCHA waits"

    panel.wait_for_selector("#btnShowBlocked", state="visible", timeout=3000)
    assert "Solve the CAPTCHA" in (panel.text_content("#alertBanner") or "")
    assert panel.evaluate("() => chrome.action.getBadgeText({})") == "!"

    # The button shows the tab that is blocked and asks Amazon for nothing.
    panel.click("#btnShowBlocked")
    _wait(
        lambda: panel.evaluate("async () => (await chrome.tabs.query({ active: true })).some((t) => t.url.includes('/checkpoint/'))"),
        what="blocked tab in front",
    )
    assert _requests(mock_url) == before

    # Resume before the CAPTCHA is solved: one request, and the run waits again.
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    _wait_blocked(panel, 2)
    assert _requests(mock_url)[0] == before[0] + 1

    _mock(mock_url, serp_checkpoint_on_page=None, detail_delay_min_ms=5, detail_delay_max_ms=10)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    assert done["job"]["status"] == "completed" and done["job"]["pagesCollected"] == 5
    assert [(p["n"], p["status"], p["items"]) for p in _pages(panel)] == [(n, "success", 8) for n in range(1, 6)]
    assert done["metrics"]["completedTasks"] == 30 and done["metrics"]["pendingTasks"] == 0
    assert panel.evaluate("() => chrome.action.getBadgeText({})") == ""
    assert not panel.is_visible("#btnShowBlocked")

    _rpc(panel, {"type": "SYNC_NOW"})
    assert _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]["sessions"][0]["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["body"]["collection_status"] == "completed"


@pytest.mark.parametrize("left_on", ["wanted_page", "other_page", "closed"])
def test_resume_works_wherever_the_person_left_the_tab(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str, left_on: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url, pages=4)
    _mock(mock_url, serp_checkpoint_on_page=3)
    _start(panel)
    job = _wait_blocked(panel)
    _mock(mock_url, serp_checkpoint_on_page=None)
    tab = next(p for p in context.pages if "/checkpoint/" in p.url)
    if left_on == "closed":
        tab.close()
    else:
        tab.goto(job["blocked"]["url"] if left_on == "wanted_page" else f"{mock_url}/s?k=preset+main&page=1")
    before = _requests(mock_url)[0]
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    assert done["job"]["status"] == "completed" and done["job"]["pagesCollected"] == 4
    assert [(p["n"], p["status"]) for p in _pages(panel)] == [(n, "success") for n in range(1, 5)]
    # A tab already on page 3 is read as it is; otherwise page 3 is opened once.
    assert _requests(mock_url)[0] - before == (1 if left_on == "wanted_page" else 2)


def test_checkpoint_on_a_product_stops_the_list_too(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url)
    _mock(mock_url, rate_limit_after_n=3, rate_limit_mode="checkpoint", serp_delay_ms=150)
    _start(panel, workers=1)
    job = _wait_blocked(panel)
    assert job["blocked"]["where"] == "detail" and "/dp/" in job["blocked"]["url"]
    time.sleep(0.6)
    before = _requests(mock_url)
    time.sleep(1.2)
    assert _requests(mock_url) == before
    _mock(mock_url, rate_limit_after_n=None)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    assert done["job"]["status"] == "completed" and done["metrics"]["completedTasks"] == 30
    assert [(p["n"], p["status"]) for p in _pages(panel)] == [(n, "success") for n in range(1, 6)]


def test_stop_at_a_captcha_is_never_reported_as_completed(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    _, panel = _setup(mv3_extension_context, mock_url, fake_url)
    _mock(mock_url, serp_checkpoint_on_page=3)
    _start(panel)
    _wait_blocked(panel)
    _rpc(panel, {"type": "SW_STOP_COLLECTION"})
    _rpc(panel, {"type": "SYNC_NOW"})
    _rpc(panel, {"type": "SYNC_WAIT_IDLE"})
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["body"]["collection_status"] == "stopped"


def test_resume_after_chrome_restarted_the_service_worker(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    """Solving a CAPTCHA can take longer than Chrome keeps an idle service worker."""
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    _, panel = _setup(mv3_extension_context, mock_url, fake_url, pages=4)
    _mock(mock_url, serp_checkpoint_on_page=3)
    _start(panel)
    _wait_blocked(panel)
    _mock(mock_url, serp_checkpoint_on_page=None)
    result = panel.evaluate(
        """async () => {
          const { JobController } = await import('/src/background/job-controller.js');
          const restarted = new JobController();
          await restarted.init();
          const waiting = restarted.job.status;
          const resumed = await restarted.resumeCollection();
          const job = await restarted.waitForCurrentJobCompletion(30000);
          return { waiting, resumed: resumed.ok, status: job.status, pages: job.pagesCollected };
        }"""
    )
    assert result == {"waiting": "paused_rate_limit", "resumed": True, "status": "completed", "pages": 4}
    assert [(p["n"], p["status"]) for p in _pages(panel)] == [(n, "success") for n in range(1, 5)]


def _scale_logs(panel: Page) -> list[str]:
    return panel.evaluate(
        """async () => {
          const db = await import('/src/shared/db.js');
          const job = await db.getLatestJob();
          return (await db.getRequestLogsByJob(job.jobId, 0))
            .filter((l) => l.taskType === 'RUNTIME_SCALE')
            .map((l) => l.result);
        }"""
    )


@pytest.mark.parametrize("where", ["list", "detail"])
def test_first_block_brings_a_run_down_to_four_workers_until_it_ends(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str, where: str
) -> None:
    """1.1.3: amazon.com allows up to 10 workers; nothing above 4 was measured, so a block ends the faster pace."""
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url)
    if where == "list":
        _mock(mock_url, serp_checkpoint_on_page=3, detail_delay_min_ms=300, detail_delay_max_ms=300)
    else:
        _mock(mock_url, rate_limit_after_n=3, rate_limit_mode="checkpoint", serp_delay_ms=150)
    _start(panel, workers=8)
    assert _state(panel)["job"]["settings"]["concurrentWorkers"] == 8

    # Several workers can meet the block at the same moment: each is counted, the pace falls once.
    def blocked():
        job = _state(panel)["job"]
        return job if job["status"] == "paused_rate_limit" and job["accessLimitCount"] >= 1 else None

    job = _wait(blocked, what="first block")
    assert job["settings"]["concurrentWorkers"] == 4
    assert _state(panel)["metrics"]["concurrentWorkers"] == 4
    assert _scale_logs(panel) == ["Scaled workers: 8 -> 4 after an access block (kept until the run ends)"]

    # The side panel follows: the slider ends at 4 and shows 4.
    _wait(lambda: panel.get_attribute("#inputWorkersRange", "max") == "4", what="slider capped")
    assert panel.input_value("#inputWorkersNum") == "4"

    # A person cannot raise it again in this run, and may still lower it.
    _rpc(panel, {"type": "SW_UPDATE_SETTINGS", "settings": {"concurrentWorkers": 9}})
    assert _state(panel)["job"]["settings"]["concurrentWorkers"] == 4
    _rpc(panel, {"type": "SW_UPDATE_SETTINGS", "settings": {"concurrentWorkers": 3}})
    assert _state(panel)["job"]["settings"]["concurrentWorkers"] == 3
    _rpc(panel, {"type": "SW_UPDATE_SETTINGS", "settings": {"concurrentWorkers": 10}})
    assert _state(panel)["job"]["settings"]["concurrentWorkers"] == 4

    _mock(mock_url, serp_checkpoint_on_page=None, rate_limit_after_n=None, detail_delay_min_ms=5, detail_delay_max_ms=10)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    assert done["job"]["status"] == "completed" and done["job"]["pagesCollected"] == 5
    assert done["metrics"]["completedTasks"] == 30 and done["metrics"]["failedTasks"] == 0
    assert done["job"]["settings"]["concurrentWorkers"] == 4
    # The run ended: the slider shows the cap of the host again (10 for amazon.com, 50 for the local test server).
    _wait(lambda: int(panel.get_attribute("#inputWorkersRange", "max")) >= 10, what="slider cap of the host again")

    # The next run starts with what it asks for again.
    _fresh(panel)
    _start(panel, workers=8)
    assert _state(panel)["job"]["settings"]["concurrentWorkers"] == 8
    _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})


def test_a_block_changes_nothing_for_a_run_of_four_workers_or_fewer(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url)
    _mock(mock_url, serp_checkpoint_on_page=3)
    _start(panel, workers=3)
    job = _wait_blocked(panel)
    assert job["settings"]["concurrentWorkers"] == 3
    assert _scale_logs(panel) == []
    _mock(mock_url, serp_checkpoint_on_page=None)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    assert done["job"]["status"] == "completed" and done["job"]["settings"]["concurrentWorkers"] == 3


def test_list_page_without_products_pauses_the_run_instead_of_ending_it(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    """
    1.1.4. amazon.com, 2026-12-25: page 168 came back with HTTP 200 at the list address, without products and without
    the CAPTCHA form. 1.1.3 read it as an empty last page, ended the run as completed and sent it.
    """
    mock_url, fake_url = reset_mock_server, reset_fake_collector
    context, panel = _setup(mv3_extension_context, mock_url, fake_url)
    _mock(mock_url, serp_soft_block_on_page=3, detail_delay_min_ms=300, detail_delay_max_ms=300)
    _start(panel, workers=8)
    job = _wait_blocked(panel)
    assert job["isFinished"] is False and job["status"] == "paused_rate_limit"
    assert job["blocked"]["where"] == "list" and job["blocked"]["page"] == 3
    assert job["blocked"]["signal"] == "UNEXPECTED_PAGE" and "page=3" in job["blocked"]["url"]
    assert "shows no products" in job["lastAlert"]
    assert job["settings"]["concurrentWorkers"] == 4, "an unrecognised block slows the run down like any other"
    assert [(p["n"], p["status"]) for p in _pages(panel)] == [(1, "success"), (2, "success"), (3, "blocked")]

    # Nothing is asked for while it waits, and nothing was sent as an ended run.
    time.sleep(0.6)
    before = _requests(mock_url)
    time.sleep(1.2)
    assert _requests(mock_url) == before
    assert not [r for r in _fake(fake_url)["requests"] if r["kind"] == "finalize"]
    panel.wait_for_selector("#btnShowBlocked", state="visible", timeout=3000)

    # Resume while the page is still there: one more look, and the run waits again.
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    _wait_blocked(panel, 2)

    # The person got past the page: Resume reads page 3 and the run goes to its last page.
    _mock(mock_url, serp_soft_block_on_page=None, detail_delay_min_ms=5, detail_delay_max_ms=10)
    assert _rpc(panel, {"type": "SW_RESUME_COLLECTION"})["ok"] is True
    done = _rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})["state"]
    assert done["job"]["status"] == "completed" and done["job"]["stopReason"] == "MAX_PAGES_REACHED"
    assert [(p["n"], p["status"], p["items"]) for p in _pages(panel)] == [(n, "success", 8) for n in range(1, 6)]
    assert done["metrics"]["completedTasks"] == 30 and done["metrics"]["failedTasks"] == 0

    _rpc(panel, {"type": "SYNC_NOW"})
    assert _rpc(panel, {"type": "SYNC_WAIT_IDLE"})["view"]["sessions"][0]["status"] == "finalized"
    (session,) = _fake(fake_url)["sessions"].values()
    assert session["body"]["collection_status"] == "completed"
