"""
Pytest fixtures starting the local FastAPI Mock Amazon Server, serving extension ES modules
for fast unit/integration tests, and launching Chromium with the unpacked MV3 Extension for E2E tests.
"""

from __future__ import annotations
import http.server
import socket
import tempfile
import threading
import time
from pathlib import Path
from typing import Generator

import httpx
import pytest
import uvicorn
from playwright.sync_api import BrowserContext, sync_playwright

from mock_server.fake_collector import app as fake_collector_app
from mock_server.server import app as mock_amazon_app
from tests.generate_static_fixtures import ensure_static_fixtures

ROOT_DIR = Path(__file__).resolve().parent.parent
EXTENSION_DIR = ROOT_DIR / "extension"


# Tests never reach the real Amazon: any amazon.com name resolves to nothing inside the test browsers.
NO_REAL_AMAZON = "--host-resolver-rules=MAP amazon.com ~NOTFOUND, MAP *.amazon.com ~NOTFOUND"


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture(scope="session", autouse=True)
def static_fixtures_dir() -> Path:
    return ensure_static_fixtures()


def _serve(app, probe_path: str) -> Generator[str, None, None]:
    port = _find_free_port()
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
        access_log=False,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    base_url = f"http://127.0.0.1:{port}"
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            r = httpx.get(f"{base_url}{probe_path}", timeout=1.0)
            if r.status_code == 200:
                break
        except Exception:
            time.sleep(0.05)
    else:
        raise RuntimeError(f"Test server for {probe_path} failed to start")

    yield base_url
    server.should_exit = True
    thread.join(timeout=3)


@pytest.fixture(scope="session")
def mock_server_url() -> Generator[str, None, None]:
    yield from _serve(mock_amazon_app, "/api/mock/stats")


@pytest.fixture(scope="session")
def fake_collector_url() -> Generator[str, None, None]:
    """Fake Merch Research Collector Sync API (Amazon) on 127.0.0.1, recording what it receives."""
    yield from _serve(fake_collector_app, "/api/fake/state")


@pytest.fixture()
def reset_fake_collector(fake_collector_url: str) -> str:
    r = httpx.post(f"{fake_collector_url}/api/fake/reset", timeout=5.0)
    assert r.status_code == 200
    return fake_collector_url


@pytest.fixture(scope="session")
def esm_static_server_url() -> Generator[str, None, None]:
    """Serves workspace files over localhost so Chromium unit-test pages can import ES modules + IndexedDB."""
    port = _find_free_port()

    class QuietHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

        def log_message(self, format, *args):
            pass

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), QuietHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{port}"
    httpd.shutdown()
    thread.join(timeout=2)


@pytest.fixture()
def reset_mock_server(mock_server_url: str) -> str:
    r = httpx.post(f"{mock_server_url}/api/mock/reset", timeout=5.0)
    assert r.status_code == 200
    return mock_server_url


@pytest.fixture(scope="module")
def mv3_extension_context() -> Generator[tuple[BrowserContext, str], None, None]:
    """
    Launches real Chromium 156 with `--headless=new` and loads our unpacked MV3 Extension!
    Yields `(context, extension_id)`.
    """
    user_data_dir = tempfile.mkdtemp(prefix="amz_collector_mv3_")
    ext_path = str(EXTENSION_DIR.resolve())

    pw = sync_playwright().start()
    context = None
    try:
        context = pw.chromium.launch_persistent_context(
            user_data_dir=user_data_dir,
            channel="chromium",
            headless=True,
            args=[
                f"--disable-extensions-except={ext_path}",
                f"--load-extension={ext_path}",
                "--no-first-run",
                "--no-default-browser-check",
                NO_REAL_AMAZON,
            ],
        )

        if len(context.service_workers) == 0:
            sw = context.wait_for_event("serviceworker", timeout=15000)
        else:
            sw = context.service_workers[0]

        extension_id = sw.url.split("/")[2]
        yield context, extension_id
    finally:
        if context is not None:
            context.close()
        pw.stop()
