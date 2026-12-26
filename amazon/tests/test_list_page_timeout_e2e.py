"""
A list page that does not load (1.1.5): opened again, then the run pauses; it is never ended.

Why it exists: on 2026-12-26 a live Best Sellers MAIN run of 1.1.4 ended with status `error` at page 115 of 200 because
one page took more than 25 seconds. Automatic sync sent it as ended, so nothing could continue it.
"""

from __future__ import annotations

import pytest

from test_captcha_e2e import _mock, _pages, _setup
from test_sync_e2e import _rpc

RUN = """async ({ hang, act }) => {
  const db = await import('/src/shared/db.js');
  const { JobController } = await import('/src/background/job-controller.js');
  const c = new JobController();
  c.listPageTimeoutMs = 1500;
  c.listPageRetryDelaysMs = [100, 100];
  let ended = 0;
  c.onPresetRunEnded = () => { ended += 1; };
  await c.init();
  const { view } = await chrome.runtime.sendMessage({ type: 'SYNC_GET_STATE' });
  const started = await c.startPreset({ preset: view.presets.best_sellers_main, settingsOverride: { concurrentWorkers: 2 } });
  if (!started.ok) return { started };
  const out = {};
  if (act) {
    const t0 = Date.now();
    while (c.job.status !== 'paused' && !c.job.isFinished && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
    out.paused = { status: c.job.status, isFinished: c.job.isFinished, alert: c.job.lastAlert, pages: c.job.pagesCollected,
      ended, badge: await chrome.action.getBadgeText({}) };
    if (act === 'close_tab') await chrome.tabs.remove(c.job.tabId);
    out.act = act === 'stop' ? await c.stopCollection() : await c.resumeCollection();
  }
  await c.waitForCurrentJobCompletion(30000);
  const logs = await db.getRequestLogsByJob(c.job.jobId, 0);
  return { ...out, started, ended, job: c.job, badge: await chrome.action.getBadgeText({}),
    retries: logs.filter((l) => l.taskType === 'LISTING_RETRY').length };
}"""


@pytest.fixture(autouse=True)
def close_tabs(mv3_extension_context):
    context, _ = mv3_extension_context
    yield
    for p in list(context.pages)[1:]:
        p.close()


def _run(ctx, mock_url: str, fake_url: str, hang: int, act: str | None) -> tuple[dict, list[dict]]:
    _, panel = _setup(ctx, mock_url, fake_url, pages=5)
    _mock(mock_url, serp_hang_on_page=3, serp_hang_times=hang)
    result = panel.evaluate(RUN, {"hang": hang, "act": act})
    assert result["started"]["ok"] is True, result
    return result, _pages(panel)


def test_a_slow_page_is_opened_again_and_the_run_goes_on(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    result, pages = _run(mv3_extension_context, reset_mock_server, reset_fake_collector, 2, None)
    assert result["job"]["status"] == "completed" and result["job"]["stopReason"] == "MAX_PAGES_REACHED"
    assert result["retries"] == 2 and result["ended"] == 1
    assert [(p["n"], p["status"], p["items"]) for p in pages] == [(n, "success", 8) for n in range(1, 6)]


@pytest.mark.parametrize("act", ["resume", "close_tab"])
def test_a_page_that_never_loads_pauses_the_run_and_resume_opens_it(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str, act: str
) -> None:
    result, pages = _run(mv3_extension_context, reset_mock_server, reset_fake_collector, 3, act)
    paused = result["paused"]
    assert (paused["status"], paused["isFinished"], paused["pages"], paused["ended"]) == ("paused", False, 2, 0)
    assert "list page 3 did not load after 3 tries" in paused["alert"] and paused["badge"] == "!"
    assert result["act"]["ok"] is True
    assert result["job"]["status"] == "completed" and result["job"]["pagesCollected"] == 5
    assert result["job"]["lastAlert"] is None and result["badge"] == "" and result["ended"] == 1
    assert [(p["n"], p["status"], p["items"]) for p in pages] == [(n, "success", 8) for n in range(1, 6)]


def test_stop_while_the_run_waits_for_a_page(
    mv3_extension_context, reset_mock_server: str, reset_fake_collector: str
) -> None:
    result, pages = _run(mv3_extension_context, reset_mock_server, reset_fake_collector, 3, "stop")
    assert result["job"]["status"] == "stopped" and result["ended"] == 1
    assert [p["n"] for p in pages] == [1, 2]
