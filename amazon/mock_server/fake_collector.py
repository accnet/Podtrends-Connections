"""
Fake Merch Research Collector Sync API (Amazon, protocol 1) for tests.

Implements hello / PUT session / PUT batch / POST finalize / GET session / GET bsr-targets with the rules of the Amazon integration
guide of Merch Research and the shared protocol (Redbubble guide sections 2-3, 6-7):

  - Bearer token + `X-Collector-Protocol: 1` (426 otherwise); the first `collector_id` binds the connection.
  - Session id pattern; immutable session fields -> 409 session_conflict; `trigger: automatic` refused with
    403 automatic_sync_disabled while automatic sync is off.
  - Batch: `X-Content-SHA256` must be the lower-case hex SHA-256 of the exact body (400 checksum_mismatch); limits
    (413 payload_too_large, 422 invalid_payload); same bytes under the same seq -> `duplicate`, other bytes ->
    409 batch_conflict; an expired session answers 410 session_expired until it is registered again.
  - Finalize: 409 incomplete (missing_batches) and 409 count_mismatch (differences); then the snapshot verdict.
  - Fault injection: `/api/fake/config` (`fail`: {"batch:<seq>": [503, 503]}, `expire_session_once`,
    `forget_batches_once`, `seed_batches`, `sync`, `presets`, `limits`, `session_status`).
  - `/api/fake/state` returns everything that was received (requests, sessions, batches with every attempt's sha).
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

TOKEN = "ptc_live_" + "A" * 32
ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:\-]{7,199}$")
IMMUTABLE = ("kind", "market", "data_class", "started_at", "source_url", "zipcode", "page_start", "page_end")
KINDS = ("best_sellers_main", "new_arrivals_90d", "bsr_refresh")
PAGE_STATUSES = ("success", "empty", "blocked", "error")
DETAIL_STATUSES = ("ok", "empty_detail", "not_found", "blocked", "timeout", "asin_mismatch", "error")
ITEM_KEYS = {"position", "asin", "title", "image_url", "product_url", "is_sponsored", "rating", "review_count", "bought_past_month"}
PAGE_KEYS = {"page_number", "crawl_time", "source_url", "status", "error", "items"}
DETAIL_KEYS = {
    "asin", "captured_at", "detail_status", "confirmed_asin", "date_first_available", "bsr_rank", "bsr_category",
    "sub_bsrs", "image_url", "artwork_url", "rating", "review_count",
}

app = FastAPI(title="Fake Merch Research Collector Sync API")
LOCK = threading.Lock()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class FakeState:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.token = TOKEN
        self.collector_id: str | None = None
        self.sync = {"manual": True, "automatic": False}
        self.policy = {"live_collection": True, "synthetic_only": False}
        self.primary_enabled = False
        self.bsr_targets: list[str] | None = []  # None: a server before contract 1.1.0
        self.bsr_about: dict[str, Any] = {}  # other values of the bsr-targets answer
        self.presets: dict[str, Any] = {}
        self.limits = {"max_body_bytes": 1_000_000, "max_pages": 10, "max_items_per_page": 100, "max_details": 400}
        self.minimum_extension_version = "1.1.0"
        self.session_status: str | None = None  # force "finalized" / "voided" on registration
        self.fail: dict[str, list[int]] = {}
        self.expire_session_once = False
        self.forget_batches_once: list[int] = []
        self.seed_batches: dict[str, str] = {}  # "seq" -> sha of other bytes already held
        self.requests: list[dict[str, Any]] = []
        self.sessions: dict[str, dict[str, Any]] = {}


STATE = FakeState()


def _error(status: int, code: str, message: str, retry_after: int | None = None, **extra: Any) -> JSONResponse:
    headers = {"Retry-After": str(retry_after)} if retry_after is not None else {}
    return JSONResponse({"detail": message, "error_code": code, **extra}, status_code=status, headers=headers)


def _auth(request: Request) -> JSONResponse | None:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or token.strip() != STATE.token:
        return _error(401, "invalid_token", "The token is not valid")
    if request.headers.get("x-collector-protocol") != "1":
        return _error(426, "unsupported_protocol", "Update the collector", protocols=[1])
    return None


def _injected(key: str) -> JSONResponse | None:
    queue = STATE.fail.get(key)
    if queue:
        status = queue.pop(0)
        if status in (429, 503):
            return _error(status, "rate_limited" if status == 429 else "store_unavailable", "Try again later", retry_after=1)
        return _error(status, "store_unavailable", "Injected failure")
    return None


def _record(request: Request, kind: str, **fields: Any) -> None:
    STATE.requests.append({"kind": kind, "method": request.method, "path": request.url.path, "at": _now(), **fields})


def _public(session: dict[str, Any]) -> dict[str, Any]:
    return {
        "session_id": session["session_id"],
        "status": session["status"],
        "collection_status": session["body"].get("collection_status"),
        "kind": session["body"].get("kind"),
        "batches": [
            {"seq": seq, "payload_sha256": b["sha256"], "pages": b["pages"], "items": b["items"], "details": b["details"]}
            for seq, b in sorted(session["batches"].items())
        ],
        "snapshot": session.get("snapshot"),
    }


@app.post("/api/fake/reset")
async def fake_reset() -> JSONResponse:
    with LOCK:
        STATE.reset()
    return JSONResponse({"ok": True})


@app.post("/api/fake/config")
async def fake_config(payload: dict[str, Any]) -> JSONResponse:
    with LOCK:
        for key in ("sync", "policy", "primary_enabled", "bsr_targets", "bsr_about", "presets", "limits", "minimum_extension_version",
                    "session_status", "fail", "expire_session_once", "forget_batches_once", "seed_batches"):
            if key in payload:
                setattr(STATE, key, payload[key])
    return JSONResponse({"ok": True})


@app.get("/api/fake/state")
async def fake_state() -> JSONResponse:
    with LOCK:
        return JSONResponse({"collector_id": STATE.collector_id, "requests": STATE.requests, "sessions": STATE.sessions})


@app.post("/collectors/v1/hello")
async def hello(request: Request) -> JSONResponse:
    if (refused := _auth(request)) is not None:
        return refused
    body = json.loads(await request.body() or b"{}")
    with LOCK:
        _record(request, "hello", body=body)
        collector_id = body.get("collector_id")
        if not isinstance(collector_id, str) or not ID_PATTERN.fullmatch(collector_id):
            return _error(422, "invalid_payload", "Bad body", fields=[{"field": "collector_id", "rule": "pattern"}])
        if STATE.collector_id is None:
            STATE.collector_id = collector_id
        elif STATE.collector_id != collector_id:
            return _error(409, "collector_mismatch", "Another installation")
        version = tuple(int(x) for x in str(body.get("extension_version", "0")).split(".")[:3] if x.isdigit())
        minimum = tuple(int(x) for x in STATE.minimum_extension_version.split("."))
        if version < minimum:
            return _error(426, "extension_outdated", "Update the extension", minimum_extension_version=STATE.minimum_extension_version)
        return JSONResponse({
            "connection_id": "00000000-0000-4000-8000-000000000001",
            "platform": "amazon",
            "protocols": [1],
            "contract_version": "1.0.0" if STATE.bsr_targets is None else "1.1.0",
            "minimum_extension_version": STATE.minimum_extension_version,
            "server_time": _now(),
            "limits": STATE.limits,
            "accept_observations_after": "2026-01-01T00:00:00Z",
            "sync": STATE.sync,
            "config_version": 1,
            "policy": STATE.policy,
            "amazon": {
                "presets": STATE.presets,
                "cutoff": {"timezone": "Asia/Ho_Chi_Minh", "local_time": "11:00", "utc_time": "04:00"},
                "primary_enabled": STATE.primary_enabled,
                **({} if STATE.bsr_targets is None else {"bsr_refresh": {"max_age_hours": 20}}),
            },
        })


@app.get("/collectors/v1/bsr-targets")
async def bsr_targets(request: Request) -> JSONResponse:
    if (refused := _auth(request)) is not None:
        return refused
    with LOCK:
        _record(request, "bsr_targets")
        if (injected := _injected("bsr_targets")) is not None:
            return injected
        asins = STATE.bsr_targets or []
        return JSONResponse({"generated_at": _now(), "max_age_hours": 20, "snapshot_id": "bestsellers_20261224",
                             "snapshot_captured_at": _now(), "total": len(asins), "main": 0, "new_arrivals": len(asins),
                             "asins": asins, **STATE.bsr_about})


@app.put("/collectors/v1/sessions/{session_id}")
async def put_session(request: Request, session_id: str) -> JSONResponse:
    if (refused := _auth(request)) is not None:
        return refused
    body = json.loads(await request.body() or b"{}")
    with LOCK:
        _record(request, "session", session_id=session_id, body=body)
        if not ID_PATTERN.fullmatch(session_id):
            return _error(422, "invalid_payload", "Bad id", fields=[{"field": "session_id", "rule": "string_pattern_mismatch"}])
        if (injected := _injected("session")) is not None:
            return injected
        missing = [k for k in (*IMMUTABLE, "trigger", "collection_status", "crawl_profile_key") if k not in body]
        if missing or body.get("kind") not in KINDS or not re.fullmatch(r"\d{5}", str(body.get("zipcode"))):
            return _error(422, "invalid_payload", "Bad body", fields=[{"field": f, "rule": "required"} for f in missing] or [{"field": "kind", "rule": "enum"}])
        if body.get("trigger") == "automatic" and not STATE.sync["automatic"]:
            return _error(403, "automatic_sync_disabled", "Automatic sync is off")
        session = STATE.sessions.get(session_id)
        if session is None:
            session = {"session_id": session_id, "status": STATE.session_status or "open", "body": body,
                       "batches": {}, "attempts": {}, "registrations": 0, "expired": False, "snapshot": None, "finalize": None}
            STATE.sessions[session_id] = session
        else:
            changed = [k for k in IMMUTABLE if session["body"].get(k) != body.get(k)]
            if changed:
                return _error(409, "session_conflict", "Other values", fields=changed)
            session["body"] = {**session["body"], **body}
        session["registrations"] += 1
        session["expired"] = False
        return JSONResponse(_public(session))


def _check_batch(doc: Any) -> str | None:
    if not isinstance(doc, dict) or set(doc.keys()) != {"pages", "details"}:
        return "body"
    pages, details = doc["pages"], doc["details"]
    if not isinstance(pages, list) or not isinstance(details, list) or (not pages and not details):
        return "pages"
    if len(pages) > STATE.limits["max_pages"] or len(details) > STATE.limits["max_details"]:
        return "limits"
    for page in pages:
        if set(page.keys()) != PAGE_KEYS or page["status"] not in PAGE_STATUSES:
            return "pages.keys"
        if len(page["items"]) > STATE.limits["max_items_per_page"]:
            return "pages.items"
        for item in page["items"]:
            if set(item.keys()) != ITEM_KEYS or not isinstance(item["is_sponsored"], bool):
                return "items.keys"
    for detail in details:
        if set(detail.keys()) != DETAIL_KEYS or detail["detail_status"] not in DETAIL_STATUSES:
            return "details.keys"
    return None


@app.put("/collectors/v1/sessions/{session_id}/batches/{seq}")
async def put_batch(request: Request, session_id: str, seq: int) -> JSONResponse:
    if (refused := _auth(request)) is not None:
        return refused
    raw = await request.body()
    digest = hashlib.sha256(raw).hexdigest()
    with LOCK:
        _record(request, "batch", session_id=session_id, seq=seq, sha256=digest, bytes=len(raw))
        session = STATE.sessions.get(session_id)
        if session is None:
            return _error(404, "session_not_found", "Unknown session")
        session["attempts"].setdefault(str(seq), []).append(digest)
        if (injected := _injected(f"batch:{seq}")) is not None:
            return injected
        if request.headers.get("x-content-sha256", "").lower() != digest:
            return _error(400, "checksum_mismatch", "X-Content-SHA256 does not match the received bytes")
        if len(raw) > STATE.limits["max_body_bytes"]:
            return _error(413, "payload_too_large", "The body is too large", max_body_bytes=STATE.limits["max_body_bytes"])
        if session["status"] == "finalized":
            return _error(409, "session_finalized", "Finalized")
        if session["status"] == "voided":
            return _error(409, "session_voided", "Voided")
        if STATE.expire_session_once:
            STATE.expire_session_once = False
            session["expired"] = True
        if session["expired"]:
            return _error(410, "session_expired", "Register again")
        held = STATE.seed_batches.get(str(seq))
        if held is not None and seq not in session["batches"]:
            session["batches"][seq] = {"sha256": held, "pages": 0, "items": 0, "details": 0, "doc": None}
        if seq in session["batches"]:
            if session["batches"][seq]["sha256"] == digest:
                b = session["batches"][seq]
                return JSONResponse({"seq": seq, "status": "duplicate", "pages": b["pages"], "items": b["items"],
                                     "details": b["details"], "details_written": 0, "warnings": {}, "payload_sha256": digest})
            return _error(409, "batch_conflict", "Other bytes under this seq", seq=seq)
        doc = json.loads(raw)
        problem = _check_batch(doc)
        if not problem and doc["pages"] and session["body"]["kind"] == "bsr_refresh":
            problem = "pages"
        if problem:
            return _error(422, "invalid_payload", "Bad batch", fields=[{"field": problem, "rule": "contract"}])
        entry = {
            "sha256": digest,
            "pages": len(doc["pages"]),
            "items": sum(len(p["items"]) for p in doc["pages"]),
            "details": len(doc["details"]),
            "doc": doc,
        }
        session["batches"][seq] = entry
        return JSONResponse({"seq": seq, "status": "imported", "pages": entry["pages"], "items": entry["items"],
                             "details": entry["details"], "details_written": entry["details"], "warnings": {},
                             "payload_sha256": digest})


def _verdict(session: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    reg = session["body"]
    if reg["kind"] == "bsr_refresh":
        return {"eligible": False, "reasons": [], "business_day": reg["started_at"][:10], "primary": "not_eligible",
                "detail_coverage": None}
    pages: dict[int, dict[str, Any]] = {}
    details: dict[str, str] = {}
    for b in session["batches"].values():
        for page in (b["doc"] or {}).get("pages", []):
            known = pages.get(page["page_number"])
            if known is None or page["crawl_time"] > known["crawl_time"]:
                pages[page["page_number"]] = page
        for d in (b["doc"] or {}).get("details", []):
            details[d["asin"]] = d["detail_status"]
    reasons = []
    if body.get("collection_status") != "completed":
        reasons.append("not_completed")
    preset = STATE.presets.get(reg["kind"]) or {}
    if preset and reg["source_url"] != preset.get("source_url"):
        reasons.append("wrong_source_url")
    if preset and reg["zipcode"] != preset.get("zipcode"):
        reasons.append("wrong_zipcode")
    wanted = range(reg["page_start"], reg["page_end"] + 1)
    if any(n not in pages for n in wanted):
        reasons.append("missing_pages")
    if any(p["status"] in ("blocked", "error") for p in pages.values()):
        reasons.append("failed_pages")
    asins = {it["asin"] for p in pages.values() for it in p["items"]}
    if not asins:
        reasons.append("no_items")
    ok = sum(1 for a in asins if details.get(a) == "ok")
    return {
        "eligible": not reasons,
        "reasons": reasons,
        "business_day": reg["started_at"][:10],
        "primary": "pending" if not reasons else "not_eligible",
        "detail_coverage": round(ok / len(asins), 4) if asins else 0.0,
    }


@app.post("/collectors/v1/sessions/{session_id}/finalize")
async def finalize(request: Request, session_id: str) -> JSONResponse:
    if (refused := _auth(request)) is not None:
        return refused
    body = json.loads(await request.body() or b"{}")
    with LOCK:
        _record(request, "finalize", session_id=session_id, body=body)
        session = STATE.sessions.get(session_id)
        if session is None:
            return _error(404, "session_not_found", "Unknown session")
        if session["status"] == "finalized":
            return _error(409, "session_finalized", "Finalized")
        if STATE.forget_batches_once:
            for seq in STATE.forget_batches_once:
                session["batches"].pop(seq, None)
            STATE.forget_batches_once = []
        expected = body.get("expected") or {}
        missing = sorted(set(expected.get("batches", [])) - set(session["batches"].keys()))
        if missing:
            return _error(409, "incomplete", "Batches are missing", missing_batches=missing)
        received = {
            "pages": sum(b["pages"] for b in session["batches"].values()),
            "items": sum(b["items"] for b in session["batches"].values()),
            "details": sum(b["details"] for b in session["batches"].values()),
        }
        differences = {k: {"expected": expected.get(k), "received": v} for k, v in received.items() if expected.get(k) != v}
        if differences:
            return _error(409, "count_mismatch", "Counts differ", differences=differences)
        session["status"] = "finalized"
        session["finalize"] = body
        session["snapshot"] = _verdict(session, body)
        return JSONResponse({"status": "finalized", "expected": expected, "received": received,
                             "snapshot": session["snapshot"], "warnings": []})


@app.get("/collectors/v1/sessions/{session_id}")
async def get_session(request: Request, session_id: str) -> JSONResponse:
    if (refused := _auth(request)) is not None:
        return refused
    with LOCK:
        _record(request, "get", session_id=session_id)
        session = STATE.sessions.get(session_id)
        if session is None:
            return _error(404, "session_not_found", "Unknown session")
        return JSONResponse(_public(session))
