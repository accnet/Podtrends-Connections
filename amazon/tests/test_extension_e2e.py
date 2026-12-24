"""
Real Chrome Manifest V3 Extension V1 End-to-End Browser Tests.
Loads the unpacked `extension/` (V1.0.0) into Chromium 156 and exercises:
  - Service Worker + Offscreen DOMParser + Content Script + Contract-Locked FlyUI Side Panel
  - Auto Pagination (Sequential Mode & Pipeline Mode with Backpressure)
  - Category / Best Sellers Collection & `#glow-ingress-line2` Delivery Zipcode Detection
  - Abnormal Duplicate Page Detection
  - Live Runtime Concurrency Change + Pause / Resume / Stop via Side Panel UI
  - Timeout Handling & Zero-Image-Download Verification
  - CAPTCHA / HTTP 429 Auto-Pause Compliance
  - Service Worker Crash / Orphaned Task Queue Recovery from IndexedDB
  - Normalized Best Sale Package JSON & `BestSellerService` Snapshot CSV Exports
"""

from __future__ import annotations
import json
import time
import httpx
import pytest
from playwright.sync_api import BrowserContext, Page


@pytest.fixture(autouse=True)
def clean_extra_browser_tabs(mv3_extension_context: tuple[BrowserContext, str]):
    """Ensures no leftover SERP or Side Panel tabs survive between E2E tests."""
    context, _ = mv3_extension_context
    for p in list(context.pages)[1:]:
        try:
            p.close()
        except Exception:
            pass
    yield
    for p in list(context.pages)[1:]:
        try:
            p.close()
        except Exception:
            pass


def _open_sidepanel(context: BrowserContext, extension_id: str) -> Page:
    panel = context.new_page()
    panel.goto(f"chrome-extension://{extension_id}/src/sidepanel/sidepanel.html")
    panel.wait_for_selector('body[data-ready="true"]', timeout=10000)
    return panel


def _wait_for_text(panel: Page, selector: str, expected: str, timeout: float = 10.0) -> None:
    """Polls from Python: the extension page CSP (`script-src 'self'`) forbids the eval behind string predicates."""
    deadline = time.time() + timeout
    seen = None
    while time.time() < deadline:
        seen = (panel.text_content(selector) or "").strip()
        if seen == expected:
            return
        time.sleep(0.1)
    raise AssertionError(f"{selector} shows {seen!r}, expected {expected!r}")


def _sw_rpc(panel: Page, payload: dict):
    return panel.evaluate(
        """async (msg) => {
          return await chrome.runtime.sendMessage(msg);
        }""",
        payload,
    )


def test_e2e_v1_sequential_pagination_zero_image_downloads_and_contract_exports(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
) -> None:
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 2,
            "per_page_unique": 6,
            "sponsored_duplicates": 2,
            "detail_delay_min_ms": 15,
            "detail_delay_max_ms": 25,
            "serp_delay_ms": 10,
            "detail_payload_kb": 32,
        },
    )

    serp_tab = context.new_page()
    # Block SERP tab from rendering `<img>` so any `image_requests` on server would come ONLY from detail workers
    serp_tab.route("**/*.jpg", lambda route: route.abort())
    start_url = f"{mock_url}/s?k=retro+cat+shirt&s=exact-aware-popularity-rank&page=1"
    serp_tab.goto(start_url)

    panel = _open_sidepanel(context, ext_id)
    # Verify V1 Contract-Locked Side Panel UI removed obsolete toggles and added Crawl Profile + Zipcode
    assert panel.locator("#toggleCollectBsr").count() == 0
    assert panel.locator("#toggleCollectHiRes").count() == 0
    assert panel.locator("#selectCrawlProfile").count() == 1
    assert panel.locator("#inputZipcode").count() == 1

    _sw_rpc(panel, {"type": "SW_CLEAR_SESSION", "keepBenchmarks": False})

    start_resp = _sw_rpc(
        panel,
        {
            "type": "SW_START_COLLECTION",
            "tabId": None,
            "startUrl": start_url,
            "settings": {
                "concurrentWorkers": 4,
                "autoPagination": True,
                "startPage": 1,
                "maxPages": 2,
                "maxListings": 100,
                "collectionMode": "sequential",
                "detailStrategy": "sw_fetch_offscreen",
                "crawlProfileKey": "auto",
                "zipcode": "10001",
            },
        },
    )
    assert start_resp["ok"] is True

    done = _sw_rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})
    assert done["ok"] is True
    metrics = done["state"]["metrics"]

    # 2 pages * (6 unique + 2 sponsored) = 16 total listings, 12 unique ASINs (sponsored B0POD00001/2 repeat)
    assert metrics["pagesCollected"] == 2
    assert metrics["totalListings"] == 16
    assert metrics["uniqueAsins"] == 12
    assert metrics["completedTasks"] == 12
    assert metrics["failedTasks"] == 0
    assert metrics["duplicateAsinRate"] == 25.0
    assert metrics["stopReason"] == "MAX_PAGES_REACHED"
    # Auto-inferred `best_sellers` from `s=exact-aware-popularity-rank` and detected `93210` from `#glow-ingress-line2`!
    assert metrics["crawlProfileKey"] == "best_sellers"
    assert metrics["zipcode"] == "93210"
    # 9 of 12 ASINs have valid `.png` artwork while 3 mug ASINs (B0POD00002, 06, 10) are `.jpg` mockups -> 75.0%!
    assert metrics["artworkCoverageRate"] == 75.0
    # ASIN B0POD00010 has no BSR by design -> 11/12 = 91.67% BSR coverage!
    assert 90.0 <= metrics["bsrCoverageRate"] <= 93.0
    assert metrics["dfaCoverageRate"] == 100.0

    # Verify ZERO detail image / JS / CSS sub-resources were downloaded by SW Fetch + Offscreen!
    server_stats = httpx.get(f"{mock_url}/api/mock/stats").json()
    assert server_stats["detail_requests"] == 12
    assert server_stats["image_requests"] == 0

    # Verify V1 BestSellerService Snapshot CSV export
    csv_export = _sw_rpc(panel, {"type": "SW_EXPORT_DATA", "format": "csv"})
    assert csv_export["ok"] is True
    assert csv_export["filename"].startswith("amazon_bestsellers_")
    assert csv_export["content"].startswith(
        "\ufeffcrawl_time,page_number,position,asin,title,image_url,product_url,is_sponsored,rating,review_count,bought_past_month,source_url,error"
    )
    assert "B0POD00001" in csv_export["content"]
    assert "B0POD00012" in csv_export["content"]

    # Verify V1 Normalized Best Sale Package JSON export
    json_export = _sw_rpc(panel, {"type": "SW_EXPORT_DATA", "format": "json"})
    pkg = json.loads(json_export["content"])
    assert set(pkg.keys()) == {"manifest", "page_messages", "detail_records"}
    assert pkg["manifest"]["schema_version"] == "1.0.0"
    assert pkg["manifest"]["contract_id"] == "amazon-best-sale-collector-contract"
    assert pkg["manifest"]["collection_status"] == "success"
    assert pkg["manifest"]["zipcode"] == "93210"
    assert pkg["manifest"]["completeness"]["is_complete_snapshot"] is True
    assert pkg["manifest"]["completeness"]["row_count"] == 16
    assert pkg["manifest"]["completeness"]["unique_asins"] == 12
    assert pkg["manifest"]["completeness"]["detail_completed_count"] == 12
    assert len(pkg["page_messages"]) == 2
    assert len(pkg["detail_records"]) == 12

    panel.close()
    serp_tab.close()


def test_e2e_pipeline_backpressure_and_bestsellers_category(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
) -> None:
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 3,
            "per_page_unique": 8,
            "detail_delay_min_ms": 25,
            "detail_delay_max_ms": 35,
            "detail_payload_kb": 24,
        },
    )

    tab = context.new_page()
    tab.goto(f"{mock_url}/gp/bestsellers/fashion/9056921011?pg=1")
    panel = _open_sidepanel(context, ext_id)
    _sw_rpc(panel, {"type": "SW_CLEAR_SESSION"})

    start_resp = _sw_rpc(
        panel,
        {
            "type": "SW_START_COLLECTION",
            "startUrl": f"{mock_url}/gp/bestsellers/fashion/9056921011?pg=1",
            "settings": {
                "concurrentWorkers": 6,
                "queueCapacity": 10,
                "autoPagination": True,
                "maxPages": 5,
                "maxListings": 200,
                "collectionMode": "pipeline",
                "detailStrategy": "sw_fetch_offscreen",
            },
        },
    )
    assert start_resp["ok"] is True

    done = _sw_rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})
    m = done["state"]["metrics"]
    assert m["pagesCollected"] == 3
    assert m["uniqueAsins"] == 24
    assert m["completedTasks"] == 24
    assert m["stopReason"] == "NO_NEXT_PAGE"
    assert m["peakQueueSize"] <= 10

    # Natural end of pagination (`NO_NEXT_PAGE` at page 3) updates planned pages to 3 so snapshot is complete
    json_export = _sw_rpc(panel, {"type": "SW_EXPORT_DATA", "format": "json"})
    pkg = json.loads(json_export["content"])
    assert pkg["manifest"]["pages_planned"] == 3
    assert pkg["manifest"]["completeness"]["missing_page_numbers"] == []
    assert pkg["manifest"]["completeness"]["is_complete_snapshot"] is True

    panel.close()
    tab.close()


def test_e2e_abnormal_duplicate_page_detection(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
) -> None:
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 5,
            "per_page_unique": 5,
            "sponsored_duplicates": 0,
            "repeat_page_abnormally": True,
            "detail_delay_min_ms": 5,
            "detail_delay_max_ms": 10,
            "detail_payload_kb": 16,
        },
    )

    tab = context.new_page()
    tab.goto(f"{mock_url}/s?k=duplicate+loop+test&page=1")
    panel = _open_sidepanel(context, ext_id)
    _sw_rpc(panel, {"type": "SW_CLEAR_SESSION"})

    _sw_rpc(
        panel,
        {
            "type": "SW_START_COLLECTION",
            "startUrl": f"{mock_url}/s?k=duplicate+loop+test&page=1",
            "settings": {
                "concurrentWorkers": 4,
                "autoPagination": True,
                "maxPages": 5,
                "collectionMode": "pipeline",
            },
        },
    )

    done = _sw_rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 20000})
    m = done["state"]["metrics"]
    # Page 1, then pages 2 and 3 repeat it and are kept; the third repeat in a row (page 4) ends the run as a loop.
    assert m["pagesCollected"] == 3
    assert m["uniqueAsins"] == 5
    assert m["stopReason"] == "ABNORMAL_DUPLICATE_PAGE"

    panel.close()
    tab.close()


@pytest.mark.parametrize(
    ("repeat_pages", "max_pages"),
    [([3], 5), ([3, 4], 6), ([2, 5, 6], 7)],
    ids=["one-repeated-page", "two-in-a-row", "apart-and-two-in-a-row"],
)
def test_e2e_repeated_page_inside_the_list_does_not_end_the_run(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
    repeat_pages: list[int],
    max_pages: int,
) -> None:
    """Amazon repeats a whole page now and then and the list goes on (2026-12-25: a 200-page run ended at page 137)."""
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": max_pages,
            "per_page_unique": 5,
            "sponsored_duplicates": 0,
            "repeat_pages": repeat_pages,
            "detail_delay_min_ms": 5,
            "detail_delay_max_ms": 10,
            "detail_payload_kb": 16,
        },
    )

    tab = context.new_page()
    tab.goto(f"{mock_url}/s?k=repeated+page+test&page=1")
    panel = _open_sidepanel(context, ext_id)
    _sw_rpc(panel, {"type": "SW_CLEAR_SESSION"})

    _sw_rpc(
        panel,
        {
            "type": "SW_START_COLLECTION",
            "startUrl": f"{mock_url}/s?k=repeated+page+test&page=1",
            "settings": {
                "concurrentWorkers": 4,
                "autoPagination": True,
                "maxPages": max_pages,
                "collectionMode": "pipeline",
            },
        },
    )

    done = _sw_rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})
    m = done["state"]["metrics"]
    assert m["pagesCollected"] == max_pages
    assert m["uniqueAsins"] == 5 * (max_pages - len(repeat_pages))
    assert m["completedTasks"] == m["uniqueAsins"] and m["failedTasks"] == 0
    assert m["stopReason"] == "MAX_PAGES_REACHED"

    panel.close()
    tab.close()


def test_e2e_sidepanel_runtime_concurrency_pause_resume_and_timeout(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
) -> None:
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 2,
            "per_page_unique": 10,
            "sponsored_duplicates": 0,
            "detail_delay_min_ms": 70,
            "detail_delay_max_ms": 90,
            "detail_payload_kb": 16,
            "slow_asins": {"B0POD00004": 2200},
            "transient_fail_remaining": {"B0POD00005": 1},
        },
    )

    tab = context.new_page()
    tab.goto(f"{mock_url}/s?k=runtime+ui+test&page=1")
    panel = _open_sidepanel(context, ext_id)
    _sw_rpc(panel, {"type": "SW_CLEAR_SESSION"})

    panel.fill("#inputWorkersNum", "2")
    panel.dispatch_event("#inputWorkersNum", "change")
    panel.fill("#inputMaxPages", "2")
    panel.dispatch_event("#inputMaxPages", "change")
    if not panel.is_checked("#toggleAutoPagination"):
        panel.click("#toggleAutoPagination")
    panel.locator("#advancedDetails summary").click()
    panel.fill("#inputTimeoutMs", "1000")
    panel.dispatch_event("#inputTimeoutMs", "change")

    panel.click("#btnStart")

    time.sleep(0.25)
    panel.wait_for_selector("#btnPause:not([disabled])", timeout=5000)
    panel.click("#btnPause")
    _wait_for_text(panel, "#jobStatusBadge", "PAUSED", timeout=5)

    panel.fill("#inputWorkersNum", "10")
    panel.dispatch_event("#inputWorkersNum", "change")

    panel.click("#btnResume")

    done = _sw_rpc(panel, {"type": "SW_WAIT_FOR_COMPLETION", "timeoutMs": 30000})
    m = done["state"]["metrics"]
    assert m["uniqueAsins"] == 20
    assert m["completedTasks"] == 19
    assert m["failedTasks"] == 1

    panel.close()
    tab.close()


def test_e2e_captcha_auto_pause_and_service_worker_queue_recovery(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
) -> None:
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 1,
            "per_page_unique": 10,
            "sponsored_duplicates": 0,
            "detail_delay_min_ms": 25,
            "detail_delay_max_ms": 35,
            "detail_payload_kb": 16,
            "rate_limit_after_n": 4,
            "rate_limit_mode": "captcha_200",
        },
    )

    tab = context.new_page()
    tab.goto(f"{mock_url}/s?k=captcha+safety+test&page=1")
    panel = _open_sidepanel(context, ext_id)
    _sw_rpc(panel, {"type": "SW_CLEAR_SESSION"})

    _sw_rpc(
        panel,
        {
            "type": "SW_START_COLLECTION",
            "startUrl": f"{mock_url}/s?k=captcha+safety+test&page=1",
            "settings": {
                "concurrentWorkers": 2,
                "autoPagination": False,
                "collectionMode": "pipeline",
            },
        },
    )

    _wait_for_text(panel, "#jobStatusBadge", "RATE LIMITED", timeout=10)
    alert_text = panel.text_content("#alertBanner") or ""
    assert "Auto-paused" in alert_text

    paused_state = _sw_rpc(panel, {"type": "SW_GET_STATE"})
    assert paused_state["metrics"]["accessLimitCount"] >= 1
    assert paused_state["metrics"]["completedTasks"] >= 3
    assert paused_state["metrics"]["pendingTasks"] >= 1

    # Verify partial/blocked export marks `collection_status == 'blocked'` and `is_complete_snapshot == False`
    blocked_pkg = json.loads(_sw_rpc(panel, {"type": "SW_EXPORT_DATA", "format": "json"})["content"])
    assert blocked_pkg["manifest"]["collection_status"] == "blocked"
    assert blocked_pkg["manifest"]["completeness"]["is_complete_snapshot"] is False
    assert blocked_pkg["manifest"]["completeness"]["detail_pending_count"] >= 1

    # Clear server rate limit, then test Service Worker crash/restart queue recovery!
    httpx.post(
        f"{mock_url}/api/mock/config",
        json={"rate_limit_after_n": None},
    )

    recovery_result = panel.evaluate(
        """async () => {
          const db = await import('/src/shared/db.js');
          const { JOB_STATUS, TASK_STATUS } = await import('/src/shared/constants.js');
          const { JobController } = await import('/src/background/job-controller.js');

          const latest = await db.getLatestJob();
          const pending = await db.getTasksByJob(latest.jobId, TASK_STATUS.PENDING);
          if (pending.length > 0) {
            await db.updateTaskStatus(pending[0].taskId, { status: TASK_STATUS.IN_PROGRESS });
          }
          latest.status = JOB_STATUS.RUNNING;
          latest.isFinished = false;
          await db.saveJob(latest);

          const recoveredController = new JobController();
          await recoveredController.init();
          await recoveredController.waitForCurrentJobCompletion(20000);
          return await recoveredController.getFullDashboardState({ logLimit: 30 });
        }"""
    )

    assert recovery_result["job"]["status"] == "completed"
    assert recovery_result["metrics"]["completedTasks"] == 10
    assert recovery_result["metrics"]["pendingTasks"] == 0
    assert any(l["taskType"] == "SW_RECOVERY" for l in recovery_result["logs"])

    panel.close()
    tab.close()


def test_e2e_user_stop_all_strategies_and_benchmark_report_export(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
) -> None:
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 3,
            "per_page_unique": 10,
            "sponsored_duplicates": 0,
            "detail_delay_min_ms": 120,
            "detail_delay_max_ms": 140,
            "detail_payload_kb": 16,
        },
    )

    tab = context.new_page()
    tab.goto(f"{mock_url}/s?k=user+stop+test&page=1")
    panel = _open_sidepanel(context, ext_id)
    _sw_rpc(panel, {"type": "SW_CLEAR_SESSION", "keepBenchmarks": False})

    _sw_rpc(
        panel,
        {
            "type": "SW_START_COLLECTION",
            "startUrl": f"{mock_url}/s?k=user+stop+test&page=1",
            "settings": {
                "concurrentWorkers": 2,
                "autoPagination": True,
                "maxPages": 3,
                "collectionMode": "pipeline",
            },
        },
    )
    time.sleep(0.3)
    stop_resp = _sw_rpc(panel, {"type": "SW_STOP_COLLECTION"})
    assert stop_resp["ok"] is True
    stopped_state = _sw_rpc(panel, {"type": "SW_GET_STATE"})
    assert stopped_state["job"]["status"] == "stopped"
    assert stopped_state["job"]["stopReason"] == "USER_STOPPED"
    assert stopped_state["metrics"]["totalListings"] >= 10

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 1,
            "per_page_unique": 4,
            "sponsored_duplicates": 0,
            "detail_delay_min_ms": 10,
            "detail_delay_max_ms": 15,
            "detail_payload_kb": 16,
        },
    )

    for strategy in ("offscreen_fetch", "background_tab"):
        bm_res = _sw_rpc(
            panel,
            {
                "type": "SW_RUN_SINGLE_BENCHMARK",
                "label": f"E2E-{strategy}",
                "startUrl": f"{mock_url}/s?k=strategy+check&page=1",
                "settings": {
                    "concurrentWorkers": 2,
                    "autoPagination": False,
                    "detailStrategy": strategy,
                },
            },
        )
        assert bm_res["ok"] is True
        assert bm_res["benchmark"]["metrics"]["completedTasks"] == 4

    md_export = _sw_rpc(panel, {"type": "SW_EXPORT_DATA", "format": "benchmark_md"})
    assert md_export["ok"] is True
    assert "E2E-offscreen_fetch" in md_export["content"]
    assert "E2E-background_tab" in md_export["content"]
    assert "Artwork %" in md_export["content"]

    panel.close()
    tab.close()
