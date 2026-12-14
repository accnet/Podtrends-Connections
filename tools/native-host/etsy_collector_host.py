#!/usr/bin/env python3
"""
Optional Native Messaging Host for Etsy Ads Collector (`com.merchresearch.etsy_collector`)
Allows controlled, sandboxed writing of exported CSV/JSON files into a dedicated export directory
without granting arbitrary filesystem access to the browser extension.

Security hardening (Section 15):
- Output root strictly confined to `ETSY_EXPORT_ROOT` env var or `~/merch-research-exports/etsy-ads`.
- Strict filename regex (`^etsy_ads_[0-9A-Za-z._-]{1,80}\\.(csv|json)$`), rejecting `..`, `/`, `\\`.
- Maximum payload size enforced (16 MB).
"""

import json
import os
import re
import struct
import sys
from pathlib import Path

MAX_MESSAGE_BYTES = 16 * 1024 * 1024
SAFE_FILENAME_RE = re.compile(r"^etsy_ads_[0-9A-Za-z._-]{1,80}\.(csv|json)$")
SAFE_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def get_export_root() -> Path:
    configured = os.environ.get("ETSY_EXPORT_ROOT", "").strip()
    if configured:
        root = Path(configured).expanduser().resolve()
    else:
        root = (Path.home() / "merch-research-exports" / "etsy-ads").resolve()
    root.mkdir(parents=True, exist_ok=True)
    return root


def read_message():
    raw_length = sys.stdin.buffer.read(4)
    if len(raw_length) == 0:
        return None
    msg_length = struct.unpack("@I", raw_length)[0]
    if msg_length <= 0 or msg_length > MAX_MESSAGE_BYTES:
        raise ValueError(f"Invalid message size: {msg_length}")
    payload = sys.stdin.buffer.read(msg_length).decode("utf-8")
    return json.loads(payload)


def send_message(obj):
    encoded = json.dumps(obj).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("@I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def handle_export(msg: dict) -> dict:
    if msg.get("action") != "write_export_bundle":
        return {"ok": False, "error": "Unsupported action"}

    report_date = str(msg.get("report_date", ""))
    if not SAFE_DATE_RE.match(report_date):
        return {"ok": False, "error": "Invalid report_date format"}

    files = msg.get("files")
    if not isinstance(files, dict) or len(files) == 0 or len(files) > 12:
        return {"ok": False, "error": "Invalid files map"}

    export_root = get_export_root()
    day_dir = (export_root / report_date).resolve()

    # Prevent path traversal outside export_root
    if export_root not in day_dir.parents:
        return {"ok": False, "error": "Resolved directory escaped sandbox root"}

    day_dir.mkdir(parents=True, exist_ok=True)
    written = []

    for fname, content in files.items():
        if not isinstance(fname, str) or not SAFE_FILENAME_RE.match(fname):
            return {"ok": False, "error": f"Rejected unsafe filename: {fname}"}
        if not isinstance(content, str):
            return {"ok": False, "error": f"Invalid file content for {fname}"}

        target_path = (day_dir / fname).resolve()
        if target_path.parent != day_dir:
            return {"ok": False, "error": "Path traversal attempt blocked"}

        target_path.write_text(content, encoding="utf-8")
        written.append(fname)

    return {"ok": True, "written_dir": str(day_dir), "files": written}


def main():
    try:
        msg = read_message()
        if msg is None:
            return
        send_message(handle_export(msg))
    except Exception as exc:
        send_message({"ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
