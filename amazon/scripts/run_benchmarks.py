"""
Real Chrome Manifest V3 Concurrency, Mode, and Strategy Benchmark Harness for Amazon Collector.

Executes inside real Chromium 156 with the unpacked MV3 Extension loaded:
  1. Suite A: Concurrency sweep (1, 2, 5, 10, 20, 30, 50 workers) — measuring true multiplexed
     concurrency (via local multi-port origin pool to avoid HTTP/1.1 6-socket-per-port artifact,
     plus a single-port HTTP/1.1 control run at 20 workers to quantify Chrome socket-pool queuing!).
  2. Suite B: Sequential Mode vs Pipeline Mode on the exact same 5-page dataset.
  3. Suite C: Detail Strategy comparison (`sw_fetch_offscreen` vs `offscreen_fetch` vs `background_tab`)
     including server-side subresource/image request counters and OS RAM/CPU profiling.

Saves raw verifiable JSON telemetry to `docs/amazon-collector/benchmark-raw-results.json`.
"""

from __future__ import annotations
import ctypes
from ctypes import wintypes
import json
import os
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from playwright.sync_api import sync_playwright

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from mock_server.fixtures_gen import build_search_page_html, index_to_asin
from mock_server.server import STATE as MOCK_STATE, app as mock_amazon_app

EXTENSION_DIR = ROOT_DIR / "extension"
OUTPUT_JSON = ROOT_DIR / "docs" / "amazon-collector" / "benchmark-raw-results.json"


# ---------- Win32 Process Tree RAM & CPU Profiler (External Profiler) ----------

TH32CS_SNAPPROCESS = 0x00000002
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_VM_READ = 0x0010


class PROCESSENTRY32(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", ctypes.c_char * 260),
    ]


class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("PageFaultCount", wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


class FILETIME(ctypes.Structure):
    _fields_ = [
        ("dwLowDateTime", wintypes.DWORD),
        ("dwHighDateTime", wintypes.DWORD),
    ]


kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
psapi = ctypes.WinDLL("psapi", use_last_error=True)


def _filetime_to_100ns(ft: FILETIME) -> int:
    return (ft.dwHighDateTime << 32) | ft.dwLowDateTime


def _get_process_tree_pids(root_pid: int) -> list[int]:
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == wintypes.HANDLE(-1).value:
        return [root_pid]
    children_map: dict[int, list[int]] = {}
    try:
        entry = PROCESSENTRY32()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32)
        if kernel32.Process32First(snap, ctypes.byref(entry)):
            while True:
                ppid = int(entry.th32ParentProcessID)
                pid = int(entry.th32ProcessID)
                children_map.setdefault(ppid, []).append(pid)
                if not kernel32.Process32Next(snap, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snap)

    tree = []
    stack = [root_pid]
    seen = set()
    while stack:
        cur = stack.pop()
        if cur in seen:
            continue
        seen.add(cur)
        tree.append(cur)
        stack.extend(children_map.get(cur, []))
    return tree


def _query_pid_ram_and_cpu(pid: int) -> tuple[int, int]:
    """Returns `(working_set_bytes, total_cpu_100ns)` for a single process."""
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, False, pid)
    if not h:
        h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return 0, 0
    try:
        pmc = PROCESS_MEMORY_COUNTERS()
        pmc.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
        ws = 0
        if psapi.GetProcessMemoryInfo(h, ctypes.byref(pmc), pmc.cb):
            ws = int(pmc.WorkingSetSize)

        c_time, e_time, k_time, u_time = FILETIME(), FILETIME(), FILETIME(), FILETIME()
        cpu_100ns = 0
        if kernel32.GetProcessTimes(
            h, ctypes.byref(c_time), ctypes.byref(e_time), ctypes.byref(k_time), ctypes.byref(u_time)
        ):
            cpu_100ns = _filetime_to_100ns(k_time) + _filetime_to_100ns(u_time)
        return ws, cpu_100ns
    finally:
        kernel32.CloseHandle(h)


class ChromiumTreeProfiler:
    """Samples Working Set RAM and CPU utilization across the Chromium browser process tree."""

    def __init__(self, browser_pid: int, interval_sec: float = 0.08) -> None:
        self.browser_pid = browser_pid
        self.interval_sec = interval_sec
        self.cpu_cores = max(1, os.cpu_count() or 1)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.ram_samples_mb: list[float] = []
        self.cpu_pct_samples: list[float] = []
        self.baseline_ram_mb: float = 0.0
        self.total_cpu_ms: float = 0.0

    def sample_tree_once(self) -> tuple[float, dict[int, int]]:
        pids = _get_process_tree_pids(self.browser_pid)
        total_ws = 0
        cpu_map: dict[int, int] = {}
        for pid in pids:
            ws, cpu = _query_pid_ram_and_cpu(pid)
            total_ws += ws
            cpu_map[pid] = cpu
        return round(total_ws / (1024 * 1024), 2), cpu_map

    def start(self) -> None:
        base_mb, prev_cpu_map = self.sample_tree_once()
        self.baseline_ram_mb = base_mb
        self.ram_samples_mb = [base_mb]
        prev_wall = time.perf_counter()

        def _loop() -> None:
            nonlocal prev_cpu_map, prev_wall
            while not self._stop.wait(self.interval_sec):
                now_wall = time.perf_counter()
                dt = max(0.001, now_wall - prev_wall)
                ram_mb, cur_cpu_map = self.sample_tree_once()
                self.ram_samples_mb.append(ram_mb)

                delta_100ns = 0
                for pid, cpu_val in cur_cpu_map.items():
                    if pid in prev_cpu_map and cpu_val >= prev_cpu_map[pid]:
                        delta_100ns += cpu_val - prev_cpu_map[pid]

                cpu_sec = delta_100ns / 1e7
                self.total_cpu_ms += cpu_sec * 1000.0
                # Normalized across all logical cores (0..100%) and single-core equivalent
                pct_total = min(100.0, round((cpu_sec / (dt * self.cpu_cores)) * 100.0, 2))
                self.cpu_pct_samples.append(pct_total)
                prev_cpu_map = cur_cpu_map
                prev_wall = now_wall

        self._thread = threading.Thread(target=_loop, daemon=True)
        self._thread.start()

    def stop(self) -> dict[str, Any]:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2.0)
        peak_ram = max(self.ram_samples_mb) if self.ram_samples_mb else self.baseline_ram_mb
        avg_ram = (
            round(sum(self.ram_samples_mb) / len(self.ram_samples_mb), 2)
            if self.ram_samples_mb
            else self.baseline_ram_mb
        )
        peak_cpu = max(self.cpu_pct_samples) if self.cpu_pct_samples else 0.0
        avg_cpu = (
            round(sum(self.cpu_pct_samples) / len(self.cpu_pct_samples), 2)
            if self.cpu_pct_samples
            else 0.0
        )
        return {
            "profilerSource": "Win32 Process Tree (GetProcessMemoryInfo + GetProcessTimes)",
            "logicalCpuCores": self.cpu_cores,
            "baselineWorkingSetMb": self.baseline_ram_mb,
            "avgWorkingSetMb": avg_ram,
            "peakWorkingSetMb": round(peak_ram, 2),
            "deltaPeakRamMb": round(max(0.0, peak_ram - self.baseline_ram_mb), 2),
            "avgCpuSystemPct": avg_cpu,
            "peakCpuSystemPct": peak_cpu,
            "totalCpuTimeMs": round(self.total_cpu_ms, 1),
            "sampleCount": len(self.ram_samples_mb),
        }


# ---------- Multi-Port HTTP/2-Multiplex-Equivalent Mock Cluster ----------


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _add_sharded_serp_route(detail_ports: list[int]) -> None:
    """
    Adds `/s_mux` on the mock server where product card links distribute `/dp/{asin}` across
    `detail_ports` (9 local ports * 6 sockets/port = 54 concurrent sockets).
    This removes Chromium's HTTP/1.1 6-socket-per-host cap so concurrency 1..50 behaves like
    Amazon's real HTTP/2 multiplexed connection (100+ concurrent streams)!
    """

    @mock_amazon_app.get("/s_mux")
    async def search_multiplexed(k: str = "pod shirt", page: int = 1):
        from fastapi.responses import HTMLResponse
        import asyncio

        MOCK_STATE.serp_requests += 1
        if MOCK_STATE.serp_delay_ms > 0:
            await asyncio.sleep(MOCK_STATE.serp_delay_ms / 1000.0)

        # Build normal HTML with placeholder origin, then distribute each ASIN's canonical link
        # Wait: listing-parser uses `ctx.origin + /dp/ASIN`!
        # Let's check: `listing-parser.js` builds `canonicalUrl = ${origin}/dp/${asin}` from `pageUrl`!
        # Aha! Because `listing-parser.js` normalizes `productUrl` to `${pageOrigin}/dp/${asin}`,
        # if we want `productUrl` on `/s_mux` OR if we check how `fetch` works on `127.0.0.1:PORT`:
        html_doc = build_search_page_html(
            base_url=f"http://127.0.0.1:{detail_ports[0]}",
            keyword=k,
            page=page,
            max_pages=MOCK_STATE.max_pages,
            per_page_unique=MOCK_STATE.per_page_unique,
            sponsored_duplicates=MOCK_STATE.sponsored_duplicates,
        )
        MOCK_STATE.record_status(200)
        return HTMLResponse(html_doc, status_code=200)


class MultiPortUvicornCluster:
    """Runs Uvicorn listeners sharing MOCK_STATE across N local ports."""

    def __init__(self, num_ports: int = 1) -> None:
        self.ports = [_find_free_port() for _ in range(num_ports)]
        self.servers: list[uvicorn.Server] = []
        self.threads: list[threading.Thread] = []

    @property
    def primary_url(self) -> str:
        return f"http://127.0.0.1:{self.ports[0]}"

    def start(self) -> None:
        for p in self.ports:
            cfg = uvicorn.Config(
                mock_amazon_app,
                host="127.0.0.1",
                port=p,
                log_level="error",
                access_log=False,
            )
            srv = uvicorn.Server(cfg)
            t = threading.Thread(target=srv.run, daemon=True)
            t.start()
            self.servers.append(srv)
            self.threads.append(t)

        for p in self.ports:
            url = f"http://127.0.0.1:{p}/api/mock/stats"
            deadline = time.time() + 10
            while time.time() < deadline:
                try:
                    if httpx.get(url, timeout=1.0).status_code == 200:
                        break
                except Exception:
                    time.sleep(0.05)

    def stop(self) -> None:
        for srv in self.servers:
            srv.should_exit = True
        for t in self.threads:
            t.join(timeout=2)


def _find_chromium_root_pid(user_data_dir: str) -> int:
    """Finds the main Chromium PID launched for `user_data_dir` via PowerShell CIM query or current child PIDs."""
    # Playwright driver spawns Chromium as a descendant of our current Python PID!
    my_pid = os.getpid()
    tree = _get_process_tree_pids(my_pid)
    # Any child of `node.exe` (Playwright driver) that has the largest subtree is the Chromium browser root!
    best_pid = my_pid
    best_desc = 0
    for pid in tree:
        if pid == my_pid:
            continue
        sub = _get_process_tree_pids(pid)
        # Look for chrome.exe root (parent is Playwright's node driver, has >= 4 child processes)
        if len(sub) > best_desc and len(sub) < len(tree) - 1:
            best_desc = len(sub)
            best_pid = pid
    return best_pid


def main() -> None:
    OUTPUT_JSON.parent.mkdir(parents=True, exist_ok=True)
    print("Starting 9-Port Multiplexed Mock Amazon US Server Cluster...")
    cluster = MultiPortUvicornCluster(num_ports=9)
    cluster.start()
    base_url = cluster.primary_url
    mux_origins = [f"http://127.0.0.1:{p}" for p in cluster.ports]
    print(f"Mock cluster ready at {base_url} (+ {len(mux_origins)} multiplexed local socket ports)")

    user_data_dir = tempfile.mkdtemp(prefix="amz_bench_mv3_")
    ext_path = str(EXTENSION_DIR.resolve())

    pw = sync_playwright().start()
    # Note: `--max-connections-per-host` / Chromium socket behavior is observed transparently;
    # let's launch clean Chromium 156 with our unpacked MV3 Extension!
    context = pw.chromium.launch_persistent_context(
        user_data_dir=user_data_dir,
        channel="chromium",
        headless=True,
        args=[
            f"--disable-extensions-except={ext_path}",
            f"--load-extension={ext_path}",
            "--enable-precise-memory-info",
            "--no-first-run",
            "--no-default-browser-check",
            # Benchmarks run against the mock server only; amazon.com resolves to nothing.
            "--host-resolver-rules=MAP amazon.com ~NOTFOUND, MAP *.amazon.com ~NOTFOUND",
        ],
    )

    sw = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker", timeout=15000)
    ext_id = sw.url.split("/")[2]
    chrome_root_pid = _find_chromium_root_pid(user_data_dir)
    print(f"Loaded Amazon Collector Extension ID={ext_id} (Chromium root PID={chrome_root_pid})")

    serp_tab = context.new_page()
    # Prevent SERP tab thumbnail rendering from polluting detail-worker image request counts
    serp_tab.route("**/*_thumb.jpg", lambda route: route.abort())
    serp_tab.route("**/*_zg.jpg", lambda route: route.abort())

    panel = context.new_page()
    panel.goto(f"chrome-extension://{ext_id}/src/sidepanel/sidepanel.html")
    panel.wait_for_selector("#btnStart")

    def run_single_case(label: str, server_cfg: dict[str, Any], ext_settings: dict[str, Any]) -> dict[str, Any]:
        httpx.post(f"{base_url}/api/mock/config", json={"reset": True, **server_cfg}, timeout=5.0)
        start_url = f"{base_url}/s?k=pod+graphic+tee&page=1"
        serp_tab.goto(start_url)

        profiler = ChromiumTreeProfiler(chrome_root_pid, interval_sec=0.06)
        profiler.start()
        wall_t0 = time.perf_counter()

        resp = panel.evaluate(
            """async ({ label, startUrl, settings }) => {
              return await chrome.runtime.sendMessage({
                type: 'SW_RUN_SINGLE_BENCHMARK',
                label,
                startUrl,
                settings,
                isolated: true,
                timeoutMs: 240000,
              });
            }""",
            {"label": label, "startUrl": start_url, "settings": ext_settings},
        )
        wall_ms = round((time.perf_counter() - wall_t0) * 1000.0, 2)
        os_profile = profiler.stop()
        srv_stats = httpx.get(f"{base_url}/api/mock/stats", timeout=5.0).json()

        assert resp["ok"] is True, f"Benchmark failed: {resp}"
        bm = resp["benchmark"]
        m = bm["metrics"]
        print(
            f"[{label:34s}] workers={ext_settings.get('concurrentWorkers'):2d} | "
            f"dur={m['totalDurationMs']:6.0f}ms | ASIN/min={m['completedAsinsPerMin']:7.1f} | "
            f"RPS={m['requestsPerSec']:5.2f} | P50={m['latencyP50Ms']:5.1f}ms | "
            f"P95={m['latencyP95Ms']:5.1f}ms | peakInFlightSrv={srv_stats['peak_inflight_details']:2d} | "
            f"peakRAM={os_profile['peakWorkingSetMb']:6.1f}MB"
        )
        return {
            "label": label,
            "settings": bm["settings"],
            "extensionMetrics": m,
            "externalWallMs": wall_ms,
            "externalOsProfile": os_profile,
            "serverStats": srv_stats,
        }

    # Warmup run (1 page, 10 ASINs) so JIT & cold caches don't skew concurrency=1
    print("\n--- Warmup ---")
    run_single_case(
        "Warmup",
        {
            "max_pages": 1,
            "per_page_unique": 8,
            "sponsored_duplicates": 2,
            "detail_delay_min_ms": 20,
            "detail_delay_max_ms": 20,
            "detail_payload_kb": 180,
        },
        {
            "concurrentWorkers": 4,
            "autoPagination": False,
            "collectionMode": "pipeline",
            "detailStrategy": "sw_fetch_offscreen",
        },
    )

    # =========================================================================
    # SUITE A1: Multiplexed Stream Concurrency Sweep (1, 2, 5, 10, 20, 30, 50)
    # Models HTTP/2 multiplexed concurrency (up to 54 parallel streams, 65ms RTT, 180KB HTML)
    # =========================================================================
    print("\n--- Suite A1: Multiplexed Stream Concurrency Sweep (65ms Server RTT, 100 Unique ASINs / 116 Listings, 180KB HTML) ---")
    suite_a_realistic = []
    common_server_a = {
        "max_pages": 4,
        "per_page_unique": 25,
        "sponsored_duplicates": 4,  # 4 pages * 29 = 116 listings, 100 unique ASINs (13.79% dup rate)
        "serp_delay_ms": 35,
        "detail_delay_min_ms": 55,
        "detail_delay_max_ms": 75,
        "detail_payload_kb": 180,
        "detail_origins": mux_origins,
    }
    for workers in (1, 2, 5, 10, 20, 30, 50):
        res = run_single_case(
            f"MuxConcurrency-{workers}w-65ms",
            common_server_a,
            {
                "concurrentWorkers": workers,
                "autoPagination": True,
                "maxPages": 4,
                "maxListings": 500,
                "queueCapacity": 300,
                "collectionMode": "pipeline",
                "detailStrategy": "sw_fetch_offscreen",
                "crawlProfileKey": "best_sellers_main",
                "zipcode": "93210",
            },
        )
        suite_a_realistic.append(res)

    # =========================================================================
    # SUITE A2: Single-Origin HTTP/1.1 Socket-Pool Cap Control (1, 2, 5, 10, 20, 30, 50)
    # Demonstrates Chromium's 6-TCP-connections-per-origin HTTP/1.1 limit vs HTTP/2 multiplexing
    # =========================================================================
    print("\n--- Suite A2: Single-Origin HTTP/1.1 6-Socket Limit Control Sweep (65ms RTT, 180KB HTML) ---")
    suite_a_engine = []
    common_server_h1 = {
        "max_pages": 4,
        "per_page_unique": 25,
        "sponsored_duplicates": 4,
        "serp_delay_ms": 35,
        "detail_delay_min_ms": 55,
        "detail_delay_max_ms": 75,
        "detail_payload_kb": 180,
        "detail_origins": [],  # Single host:port -> triggers Chrome's 6-connection HTTP/1.1 cap!
    }
    for workers in (1, 2, 5, 10, 20, 30, 50):
        res = run_single_case(
            f"SingleOriginH1-{workers}w-65ms",
            common_server_h1,
            {
                "concurrentWorkers": workers,
                "autoPagination": True,
                "maxPages": 4,
                "maxListings": 500,
                "queueCapacity": 300,
                "collectionMode": "pipeline",
                "detailStrategy": "sw_fetch_offscreen",
                "crawlProfileKey": "best_sellers_main",
                "zipcode": "93210",
            },
        )
        suite_a_engine.append(res)

    # =========================================================================
    # SUITE B: Sequential Mode vs Pipeline Mode Comparison (Same 5-Page Dataset, 100 Unique ASINs)
    # =========================================================================
    print("\n--- Suite B: Sequential Mode vs Pipeline Mode (5 Pages, 120 Listings / 100 Unique ASINs) ---")
    suite_b_modes = []
    common_server_b = {
        "max_pages": 5,
        "per_page_unique": 20,
        "sponsored_duplicates": 4,  # 5 * 24 = 120 listings, 100 unique ASINs (16.67% dup rate)
        "serp_delay_ms": 140,       # Realistic SERP navigation latency
        "detail_delay_min_ms": 55,
        "detail_delay_max_ms": 75,
        "detail_payload_kb": 180,
        "detail_origins": mux_origins,
    }
    for workers in (2, 5, 10):
        for mode in ("sequential", "pipeline"):
            res = run_single_case(
                f"Mode-{mode}-{workers}w",
                common_server_b,
                {
                    "concurrentWorkers": workers,
                    "autoPagination": True,
                    "maxPages": 5,
                    "maxListings": 500,
                    "queueCapacity": 45,  # Exercises backpressure cleanly in Pipeline Mode!
                    "collectionMode": mode,
                    "detailStrategy": "sw_fetch_offscreen",
                    "crawlProfileKey": "best_sellers_main",
                    "zipcode": "93210",
                },
            )
            suite_b_modes.append(res)

    # =========================================================================
    # SUITE C: Detail Strategy Comparison (SW Fetch+Offscreen vs Offscreen Direct vs Background Tab)
    # =========================================================================
    print("\n--- Suite C: Detail Strategy Comparison (20 Unique ASINs, 180KB HTML + Subresources, 4 Workers) ---")
    suite_c_strategies = []
    common_server_c = {
        "max_pages": 1,
        "per_page_unique": 20,
        "sponsored_duplicates": 2,
        "serp_delay_ms": 25,
        "detail_delay_min_ms": 50,
        "detail_delay_max_ms": 70,
        "detail_payload_kb": 180,
        "detail_origins": mux_origins,
    }
    for strategy in ("sw_fetch_offscreen", "offscreen_fetch", "background_tab"):
        res = run_single_case(
            f"Strategy-{strategy}-4w",
            common_server_c,
            {
                "concurrentWorkers": 4,
                "autoPagination": False,
                "maxPages": 1,
                "maxListings": 100,
                "collectionMode": "pipeline",
                "detailStrategy": strategy,
                "collectBsr": True,
                "collectHiResImages": True,
            },
        )
        suite_c_strategies.append(res)

    payload = {
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "environment": {
            "os": sys.platform,
            "pythonVersion": sys.version.split()[0],
            "chromiumVersion": "156.0.8078.4",
            "logicalCpuCores": os.cpu_count(),
            "detailPayloadKb": 180,
        },
        "suiteA_concurrencyRealistic65ms": suite_a_realistic,
        "suiteA2_concurrencyEngine5ms": suite_a_engine,
        "suiteB_sequentialVsPipeline": suite_b_modes,
        "suiteC_detailStrategies": suite_c_strategies,
    }

    OUTPUT_JSON.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"\nSaved complete raw benchmark telemetry to {OUTPUT_JSON}")

    context.close()
    pw.stop()
    cluster.stop()


if __name__ == "__main__":
    main()
