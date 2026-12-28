"""
High-performance async FastAPI Mock Amazon US Server for Testing & Concurrency Benchmarking.

Supports:
  - `/s` Search Results pagination (`page=1..N`)
  - `/gp/bestsellers/fashion/9056921011` Category / Best Sellers pagination (`pg=1..N`)
  - `/dp/{asin}` Multi-layout POD Product Detail pages with configurable latency & payload KB
  - `/images/...` and `/assets/...` subresource tracking (verifies 0 image downloads in SW Fetch!)
  - `/api/mock/config` & `/api/mock/stats` for fault injection (429, 503, CAPTCHA, timeout, transient 500, duplicate page)
"""

from __future__ import annotations
import asyncio
import random
from typing import Any
from fastapi import FastAPI, Query, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

from mock_server.fixtures_gen import (
    build_bestsellers_category_html,
    build_captcha_html,
    build_dog_503_html,
    build_product_detail_html,
    build_search_page_html,
)

app = FastAPI(title="Mock Amazon US POD Server")


class MockState:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.max_pages: int = 5
        self.per_page_unique: int = 20
        self.sponsored_duplicates: int = 4
        self.detail_delay_min_ms: float = 45.0
        self.detail_delay_max_ms: float = 75.0
        self.serp_delay_ms: float = 20.0
        self.detail_payload_kb: int = 180
        self.repeat_page_abnormally: bool = False
        self.repeat_pages: list[int] = []

        # Fault-injection controls
        self.rate_limit_after_n: int | None = None
        self.rate_limit_mode: str = "429"  # "429" | "503" | "captcha_200" | "403" | "checkpoint"
        self.serp_captcha_on_page: int | None = None
        self.serp_checkpoint_on_page: int | None = None  # redirect to /checkpoint/continue, as amazon.com does
        # HTTP 200 at the list address without products or CAPTCHA form (amazon.com, 2026-12-25, page 168)
        self.serp_soft_block_on_page: int | None = None
        # The next N requests of this page hang (amazon.com, 2026-12-26, page 115)
        self.serp_hang_on_page: int | None = None
        self.serp_hang_times: int = 0
        self.withhold_bsr: int = 0  # every n-th product page comes without the rank (amazon.com, 2026-12-28)
        self.slow_asins: dict[str, float] = {}  # asin -> delay_ms
        self.transient_fail_remaining: dict[str, int] = {}  # asin -> remaining 502 count
        self.not_found_asins: set[str] = set()
        self.detail_origins: list[str] = []

        # Pre-rendered HTML cache keyed by (asin, payload_kb, base_url) for zero server CPU distortion during 50-worker benchmarks
        self.html_cache: dict[tuple[str, int, str], str] = {}

        # Telemetry counters
        self.reset_counters()

    def reset_counters(self) -> None:
        self.serp_requests: int = 0
        self.detail_requests: int = 0
        self.image_requests: int = 0
        self.asset_requests: int = 0
        self.current_inflight_details: int = 0
        self.peak_inflight_details: int = 0
        self.status_counts: dict[str, int] = {}

    def record_status(self, code: int) -> None:
        k = str(code)
        self.status_counts[k] = self.status_counts.get(k, 0) + 1


STATE = MockState()


def _base_url(request: Request) -> str:
    return f"{request.url.scheme}://{request.headers.get('host', '127.0.0.1:8787')}"


@app.post("/api/mock/reset")
async def api_reset() -> JSONResponse:
    STATE.reset()
    return JSONResponse({"ok": True})


@app.post("/api/mock/config")
async def api_config(payload: dict[str, Any]) -> JSONResponse:
    if payload.get("reset"):
        STATE.reset()
    if payload.get("reset_counters"):
        STATE.reset_counters()

    for key in (
        "max_pages",
        "per_page_unique",
        "sponsored_duplicates",
        "detail_delay_min_ms",
        "detail_delay_max_ms",
        "serp_delay_ms",
        "detail_payload_kb",
        "repeat_page_abnormally",
        "repeat_pages",
        "rate_limit_after_n",
        "rate_limit_mode",
        "serp_captcha_on_page",
        "serp_checkpoint_on_page",
        "serp_soft_block_on_page",
        "serp_hang_on_page",
        "serp_hang_times",
        "withhold_bsr",
    ):
        if key in payload:
            setattr(STATE, key, payload[key])

    if "slow_asins" in payload:
        STATE.slow_asins = {str(k): float(v) for k, v in payload["slow_asins"].items()}
    if "transient_fail_remaining" in payload:
        STATE.transient_fail_remaining = {
            str(k): int(v) for k, v in payload["transient_fail_remaining"].items()
        }
    if "not_found_asins" in payload:
        STATE.not_found_asins = set(payload["not_found_asins"])
    if "detail_origins" in payload:
        STATE.detail_origins = list(payload["detail_origins"])

    return JSONResponse({"ok": True, "stats": await _build_stats()})


@app.get("/api/mock/stats")
async def api_stats() -> JSONResponse:
    return JSONResponse(await _build_stats())


async def _build_stats() -> dict[str, Any]:
    return {
        "serp_requests": STATE.serp_requests,
        "detail_requests": STATE.detail_requests,
        "image_requests": STATE.image_requests,
        "asset_requests": STATE.asset_requests,
        "subresource_requests": STATE.image_requests + STATE.asset_requests,
        "peak_inflight_details": STATE.peak_inflight_details,
        "status_counts": STATE.status_counts,
    }


@app.get("/s", response_class=HTMLResponse)
async def search_results(
    request: Request,
    k: str = Query(default="retro cat shirt"),
    page: int = Query(default=1, ge=1),
) -> HTMLResponse:
    STATE.serp_requests += 1
    if STATE.serp_delay_ms > 0:
        await asyncio.sleep(STATE.serp_delay_ms / 1000.0)

    if page == STATE.serp_hang_on_page and STATE.serp_hang_times > 0:
        STATE.serp_hang_times -= 1
        await asyncio.sleep(6)

    if STATE.serp_captcha_on_page is not None and page >= STATE.serp_captcha_on_page:
        STATE.record_status(200)
        return HTMLResponse(build_captcha_html(), status_code=200)

    if STATE.serp_soft_block_on_page is not None and page >= STATE.serp_soft_block_on_page:
        STATE.record_status(200)
        return HTMLResponse(
            "<!doctype html><html><head><title>Amazon.com</title></head><body>"
            "<div class='a-box'><h4>Click the button below to continue shopping</h4>"
            "<form method='get' action=''><button type='submit' class='a-button-text'>Continue shopping</button></form>"
            "</div></body></html>",
            status_code=200,
        )

    if STATE.serp_checkpoint_on_page is not None and page >= STATE.serp_checkpoint_on_page:
        STATE.record_status(302)
        return RedirectResponse("/checkpoint/continue?token=v1.secret", status_code=302)

    html_doc = build_search_page_html(
        base_url=_base_url(request),
        keyword=k,
        page=page,
        max_pages=STATE.max_pages,
        per_page_unique=STATE.per_page_unique,
        sponsored_duplicates=STATE.sponsored_duplicates,
        repeat_page_1_abnormally=STATE.repeat_page_abnormally,
        repeated_pages=tuple(int(p) for p in STATE.repeat_pages or ()),
        detail_origins=STATE.detail_origins or None,
    )
    STATE.record_status(200)
    return HTMLResponse(html_doc, status_code=200)


@app.get("/checkpoint/continue", response_class=HTMLResponse)
async def checkpoint() -> HTMLResponse:
    """A CAPTCHA page with none of the texts or forms of the older one: only the address tells what it is."""
    return HTMLResponse("<html><head><title>Amazon.com</title></head><body><button>Continue</button></body></html>")


@app.get("/gp/bestsellers/fashion/{node_id}", response_class=HTMLResponse)
async def bestsellers_category(
    request: Request,
    node_id: str,
    pg: int = Query(default=1, ge=1),
) -> HTMLResponse:
    STATE.serp_requests += 1
    if STATE.serp_delay_ms > 0:
        await asyncio.sleep(STATE.serp_delay_ms / 1000.0)

    html_doc = build_bestsellers_category_html(
        base_url=_base_url(request),
        category_name=f"Men's Novelty T-Shirts ({node_id})",
        page=pg,
        max_pages=STATE.max_pages,
        per_page=STATE.per_page_unique,
    )
    STATE.record_status(200)
    return HTMLResponse(html_doc, status_code=200)


@app.get("/dp/{asin}", response_class=HTMLResponse)
@app.get("/dp/{asin}/{ref_slug:path}", response_class=HTMLResponse)
async def product_detail(request: Request, asin: str, ref_slug: str = "") -> HTMLResponse:
    STATE.detail_requests += 1
    req_num = STATE.detail_requests
    STATE.current_inflight_details += 1
    if STATE.current_inflight_details > STATE.peak_inflight_details:
        STATE.peak_inflight_details = STATE.current_inflight_details

    try:
        # 1. Artificial slow ASIN timeout test
        if asin in STATE.slow_asins:
            await asyncio.sleep(STATE.slow_asins[asin] / 1000.0)
        else:
            lo = STATE.detail_delay_min_ms
            hi = max(lo, STATE.detail_delay_max_ms)
            if hi > 0:
                delay_ms = lo if lo == hi else random.uniform(lo, hi)
                await asyncio.sleep(delay_ms / 1000.0)

        # 2. Rate-limit / CAPTCHA simulation
        if STATE.rate_limit_after_n is not None and req_num > STATE.rate_limit_after_n:
            mode = STATE.rate_limit_mode
            if mode == "429":
                STATE.record_status(429)
                return HTMLResponse("Too Many Requests", status_code=429)
            if mode == "403":
                STATE.record_status(403)
                return HTMLResponse("<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1></body></html>", status_code=403)
            if mode == "503":
                STATE.record_status(503)
                return HTMLResponse(build_dog_503_html(), status_code=503)
            if mode == "checkpoint":
                STATE.record_status(302)
                return RedirectResponse("/checkpoint/continue?token=v1.secret", status_code=302)
            STATE.record_status(200)
            return HTMLResponse(build_captcha_html(), status_code=200)

        # 3. Transient 502 retry simulation
        rem = STATE.transient_fail_remaining.get(asin, 0)
        if rem > 0:
            STATE.transient_fail_remaining[asin] = rem - 1
            STATE.record_status(502)
            return HTMLResponse("Bad Gateway", status_code=502)

        # 4. 404 deleted product simulation
        if asin in STATE.not_found_asins:
            STATE.record_status(404)
            return HTMLResponse("<html><head><title>Page Not Found</title></head><body>404 Not Found</body></html>", status_code=404)

        base = _base_url(request)
        cache_key = (asin, STATE.detail_payload_kb, base)
        cached = STATE.html_cache.get(cache_key)
        if cached is None:
            cached = build_product_detail_html(
                asin=asin,
                base_url=base,
                target_payload_kb=STATE.detail_payload_kb,
            )
            if len(STATE.html_cache) < 500:
                STATE.html_cache[cache_key] = cached

        STATE.record_status(200)
        if STATE.withhold_bsr and STATE.detail_requests % int(STATE.withhold_bsr) == 0:
            return HTMLResponse(cached.replace("Best Sellers Rank", "Rank").replace('id="SalesRank"', ""), status_code=200)
        return HTMLResponse(cached, status_code=200)
    finally:
        STATE.current_inflight_details -= 1


@app.get("/images/{img_path:path}")
async def mock_image(img_path: str) -> Response:
    STATE.image_requests += 1
    # Minimal valid 1x1 GIF bytes
    gif_1x1 = (
        b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00"
        b"\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00"
        b"\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"
    )
    return Response(content=gif_1x1, media_type="image/gif")


@app.get("/assets/{asset_path:path}")
async def mock_asset(asset_path: str) -> Response:
    STATE.asset_requests += 1
    if asset_path.endswith(".css"):
        return Response(content="body { font-family: sans-serif; }", media_type="text/css")
    return Response(content="window.__AMZ_MOCK_ASSET__ = true;", media_type="application/javascript")
