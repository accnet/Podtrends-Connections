"""
Data Contract Validation & `merch-research` Compatibility Test Suite for Amazon Collector V1.

Validates:
  1. Direct Draft 2020-12 JSON Schema conformance against
     `docs/amazon-collector/schemas/amazon-best-sale-export.v1.schema.json`.
  2. Semantic invariants not expressible in pure JSON Schema alone:
     - Migration 061 phantom-rating rule (`review_count` is None or <= 0 => `rating` MUST be None)
     - Cross-ASIN verification (`detail_status == 'ok'` => `confirmed_asin` is None or `confirmed_asin == asin`)
     - Session scoping (`detail_records` ASINs must be a subset of ASINs observed in `page_messages`)
     - Snapshot completeness formula (`is_complete_snapshot` iff `collection_status == 'success'` and 0 missing/failed pages and 0 pending details)
     - Strict `artwork_url` `.png` on `https://m.media-amazon.com/images/I/<file>.png`
  3. Negative rejection tests (extra fields like `brand`/`price`/`parent_asin`/`merch_bsr_rank`, `.jpg` in `artwork_url`, non-ISO date, phantom rating, unflagged ASIN mismatch).
  4. Direct compatibility with `accnet/merch-research` Python modules (`apps.shared.contracts.PageMessage`,
     `apps.ingest_worker.core.build_product_upserts` & `build_observation_rows`,
     `apps.best_sellers.service.BestSellerService.load_rows` & `_build_organic_asin_rank_rows`,
     and `apps.best_sellers.merch_bsr.build_merch_bsr_fields`), plus live MV3 extension export validation.
"""

from __future__ import annotations
import copy
import csv
import io
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
from pydantic import BaseModel, ConfigDict, Field
from playwright.sync_api import BrowserContext

ROOT_DIR = Path(__file__).resolve().parent.parent
SCHEMA_PATH = ROOT_DIR / "docs" / "amazon-collector" / "schemas" / "amazon-best-sale-export.v1.schema.json"
SAMPLES_DIR = ROOT_DIR / "docs" / "amazon-collector" / "samples"


def _resolve_optional_merch_research_dir() -> Path | None:
    env_path = os.environ.get("MERCH_RESEARCH_PATH", "").strip()
    if env_path:
        candidate = Path(env_path)
        if candidate.exists():
            return candidate
    sibling = ROOT_DIR.parent.parent / "merch-research"
    return sibling if sibling.exists() else None


class _ContractProductPayload(BaseModel):
    """Exact mirror of `apps/shared/contracts.py :: ProductPayload`."""

    model_config = ConfigDict(extra="forbid")

    position: int | None = None
    asin: str
    title: str
    image_url: str = ""
    product_url: str
    is_sponsored: bool = False
    rating: float | None = None
    review_count: int | None = None
    bought_past_month: int | None = None


class _ContractPageMessage(BaseModel):
    """Exact mirror of `apps/shared/contracts.py :: PageMessage`."""

    model_config = ConfigDict(extra="forbid")

    crawl_job_id: str
    crawl_time: str
    source: str
    zipcode: str = ""
    page_number: int
    source_url: str
    crawl_profile_key: str = "unknown"
    status: str
    error: str = ""
    items: list[_ContractProductPayload] = Field(default_factory=list)
    pages_planned: int | None = None
    page_start: int | None = None
    page_end: int | None = None


# ---------- Zero-Dependency Draft 2020-12 JSON Schema Validator ----------


class SchemaValidationError(AssertionError):
    pass


def _matches_json_type(value: Any, expected_type: str) -> bool:
    if expected_type == "null":
        return value is None
    if expected_type == "boolean":
        return isinstance(value, bool)
    if expected_type == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected_type == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected_type == "string":
        return isinstance(value, str)
    if expected_type == "array":
        return isinstance(value, list)
    if expected_type == "object":
        return isinstance(value, dict)
    raise ValueError(f"Unsupported JSON Schema type: {expected_type}")


def validate_against_json_schema(instance: Any, schema: dict[str, Any], root_schema: dict[str, Any] | None = None, path: str = "$") -> None:
    """Recursively enforces every keyword in `amazon-best-sale-export.v1.schema.json`."""
    root = root_schema or schema

    if "$ref" in schema:
        ref = schema["$ref"]
        assert ref.startswith("#/$defs/"), f"Unsupported $ref {ref}"
        def_name = ref.split("#/$defs/", 1)[1]
        target = root["$defs"][def_name]
        validate_against_json_schema(instance, target, root, path)
        return

    if "anyOf" in schema:
        errors = []
        for branch in schema["anyOf"]:
            try:
                validate_against_json_schema(instance, branch, root, path)
                return
            except SchemaValidationError as exc:
                errors.append(str(exc))
        raise SchemaValidationError(f"{path}: value {instance!r} did not match anyOf branches: {errors}")

    if "const" in schema and instance != schema["const"]:
        raise SchemaValidationError(f"{path}: expected const {schema['const']!r}, got {instance!r}")

    if "enum" in schema and instance not in schema["enum"]:
        raise SchemaValidationError(f"{path}: value {instance!r} not in enum {schema['enum']!r}")

    if "type" in schema:
        expected = schema["type"]
        allowed = expected if isinstance(expected, list) else [expected]
        if not any(_matches_json_type(instance, t) for t in allowed):
            raise SchemaValidationError(f"{path}: expected type {allowed}, got {type(instance).__name__} ({instance!r})")

    if isinstance(instance, str):
        if "minLength" in schema and len(instance) < schema["minLength"]:
            raise SchemaValidationError(f"{path}: string length {len(instance)} < minLength {schema['minLength']}")
        if "maxLength" in schema and len(instance) > schema["maxLength"]:
            raise SchemaValidationError(f"{path}: string length {len(instance)} > maxLength {schema['maxLength']}")
        if "pattern" in schema and not re.search(schema["pattern"], instance):
            raise SchemaValidationError(f"{path}: string {instance!r} does not match pattern {schema['pattern']!r}")

    if isinstance(instance, (int, float)) and not isinstance(instance, bool):
        if "minimum" in schema and instance < schema["minimum"]:
            raise SchemaValidationError(f"{path}: number {instance} < minimum {schema['minimum']}")
        if "maximum" in schema and instance > schema["maximum"]:
            raise SchemaValidationError(f"{path}: number {instance} > maximum {schema['maximum']}")

    if isinstance(instance, list) and "items" in schema:
        for idx, elem in enumerate(instance):
            validate_against_json_schema(elem, schema["items"], root, f"{path}[{idx}]")

    if isinstance(instance, dict):
        for req_key in schema.get("required", []):
            if req_key not in instance:
                raise SchemaValidationError(f"{path}: missing required property {req_key!r}")

        props = schema.get("properties", {})
        if schema.get("additionalProperties") is False:
            extras = set(instance.keys()) - set(props.keys())
            if extras:
                raise SchemaValidationError(f"{path}: forbidden additionalProperties {sorted(extras)}")

        for k, v in instance.items():
            if k in props:
                validate_against_json_schema(v, props[k], root, f"{path}.{k}")


def validate_semantic_contract_invariants(pkg: dict[str, Any]) -> None:
    """Enforces cross-field business & data-integrity rules from `DATA-CONTRACT.md`."""
    manifest = pkg["manifest"]
    pages = pkg["page_messages"]
    details = pkg["detail_records"]

    observed_asins: set[str] = set()
    total_rows = 0
    for pm in pages:
        if pm["crawl_job_id"] != manifest["crawl_job_id"]:
            raise SchemaValidationError("page_messages.crawl_job_id must match manifest.crawl_job_id")
        for item in pm["items"]:
            total_rows += 1
            observed_asins.add(item["asin"])
            # Migration 061 phantom-rating invariant on listing rows
            if (item["review_count"] is None or item["review_count"] <= 0) and item["rating"] is not None:
                raise SchemaValidationError(
                    f"Listing {item['asin']} violates Migration 061: rating={item['rating']} with review_count={item['review_count']}"
                )

    seen_detail_asins: set[str] = set()
    for dr in details:
        asin = dr["asin"]
        if asin in seen_detail_asins:
            raise SchemaValidationError(f"Duplicate detail_records entry for ASIN {asin} in same session")
        seen_detail_asins.add(asin)

        # Rule 5: Never collect/export ASINs outside the current Best Sale session
        if asin not in observed_asins:
            raise SchemaValidationError(f"detail_records contains out-of-session ASIN {asin}")

        # Cross-ASIN verification rule
        if dr["detail_status"] == "ok" and dr["confirmed_asin"] is not None and dr["confirmed_asin"] != asin:
            raise SchemaValidationError(
                f"Detail {asin} marked 'ok' despite confirmed_asin mismatch ({dr['confirmed_asin']})"
            )

        # Migration 061 phantom-rating invariant on detail rows
        if (dr["review_count"] is None or dr["review_count"] <= 0) and dr["rating"] is not None:
            raise SchemaValidationError(
                f"Detail {asin} violates Migration 061: rating={dr['rating']} with review_count={dr['review_count']}"
            )

        # BSR consistency
        if dr["bsr_rank"] is None and dr["bsr_category"] is not None:
            raise SchemaValidationError(f"Detail {asin} has bsr_category without bsr_rank")

    comp = manifest["completeness"]
    if comp["row_count"] != total_rows:
        raise SchemaValidationError(f"completeness.row_count ({comp['row_count']}) != actual items ({total_rows})")
    if comp["unique_asins"] != len(observed_asins):
        raise SchemaValidationError(
            f"completeness.unique_asins ({comp['unique_asins']}) != observed ({len(observed_asins)})"
        )

    expected_complete = (
        manifest["collection_status"] == "success"
        and comp["pages_failed"] == 0
        and len(comp["missing_page_numbers"]) == 0
        and comp["detail_pending_count"] == 0
        and total_rows > 0
    )
    if comp["is_complete_snapshot"] != expected_complete:
        raise SchemaValidationError(
            f"completeness.is_complete_snapshot={comp['is_complete_snapshot']} != expected {expected_complete}"
        )


def validate_full_v1_package(pkg: dict[str, Any], schema: dict[str, Any]) -> None:
    validate_against_json_schema(pkg, schema)
    validate_semantic_contract_invariants(pkg)


# ---------- Fixtures ----------


@pytest.fixture(scope="module")
def export_schema() -> dict[str, Any]:
    return json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))


# ---------- Tests ----------


def test_sample_packages_conform_to_v1_schema_and_invariants(export_schema: dict[str, Any]) -> None:
    valid_pkg_path = (
        SAMPLES_DIR
        / "valid-best-sellers-main"
        / "crawl-best-sellers-main-20261224T060000Z-a1b2_package.json"
    )
    partial_pkg_path = (
        SAMPLES_DIR
        / "partial-blocked-session"
        / "crawl-best-sellers-20261224T061500Z-c3d4_package.json"
    )

    valid_pkg = json.loads(valid_pkg_path.read_text(encoding="utf-8"))
    validate_full_v1_package(valid_pkg, export_schema)
    assert valid_pkg["manifest"]["completeness"]["is_complete_snapshot"] is True

    partial_pkg = json.loads(partial_pkg_path.read_text(encoding="utf-8"))
    validate_full_v1_package(partial_pkg, export_schema)
    assert partial_pkg["manifest"]["collection_status"] == "blocked"
    assert partial_pkg["manifest"]["completeness"]["is_complete_snapshot"] is False
    assert partial_pkg["manifest"]["completeness"]["missing_page_numbers"] == [2, 3]
    assert partial_pkg["manifest"]["completeness"]["confirmed_asin_mismatch_count"] == 1


def test_negative_contract_violations_are_strictly_rejected(export_schema: dict[str, Any]) -> None:
    base_pkg = json.loads(
        (
            SAMPLES_DIR
            / "valid-best-sellers-main"
            / "crawl-best-sellers-main-20261224T060000Z-a1b2_package.json"
        ).read_text(encoding="utf-8")
    )

    # 1. Extra non-contract listing field (`price` or `brand`) -> rejected!
    bad_extra_listing = copy.deepcopy(base_pkg)
    bad_extra_listing["page_messages"][0]["items"][0]["price"] = 19.99
    with pytest.raises(SchemaValidationError, match="additionalProperties"):
        validate_full_v1_package(bad_extra_listing, export_schema)

    # 2. Extra non-contract detail field (`parent_asin` or backend-computed `merch_bsr_rank`) -> rejected!
    bad_extra_detail = copy.deepcopy(base_pkg)
    bad_extra_detail["detail_records"][0]["parent_asin"] = "B0PAR00001"
    with pytest.raises(SchemaValidationError, match="additionalProperties"):
        validate_full_v1_package(bad_extra_detail, export_schema)

    bad_computed = copy.deepcopy(base_pkg)
    bad_computed["detail_records"][0]["merch_bsr_rank"] = 19
    with pytest.raises(SchemaValidationError, match="additionalProperties"):
        validate_full_v1_package(bad_computed, export_schema)

    # 3. `.jpg` mockup substituted into `artwork_url` -> rejected!
    bad_jpg_artwork = copy.deepcopy(base_pkg)
    bad_jpg_artwork["detail_records"][0]["artwork_url"] = "https://m.media-amazon.com/images/I/71Mockup.jpg"
    with pytest.raises(SchemaValidationError):
        validate_full_v1_package(bad_jpg_artwork, export_schema)

    # 4. Non-ISO `date_first_available` -> rejected!
    bad_date = copy.deepcopy(base_pkg)
    bad_date["detail_records"][0]["date_first_available"] = "September 14, 2024"
    with pytest.raises(SchemaValidationError):
        validate_full_v1_package(bad_date, export_schema)

    # 5. Migration 061 phantom rating (`review_count = 0` with `rating = 4.9`) -> rejected!
    bad_phantom = copy.deepcopy(base_pkg)
    bad_phantom["detail_records"][4]["review_count"] = 0
    bad_phantom["detail_records"][4]["rating"] = 4.9
    with pytest.raises(SchemaValidationError, match="Migration 061"):
        validate_full_v1_package(bad_phantom, export_schema)

    # 6. Out-of-session old ASIN leaked into `detail_records` -> rejected!
    bad_old_asin = copy.deepcopy(base_pkg)
    extra_rec = copy.deepcopy(bad_old_asin["detail_records"][0])
    extra_rec["asin"] = "B0OLD99999"
    extra_rec["confirmed_asin"] = "B0OLD99999"
    bad_old_asin["detail_records"].append(extra_rec)
    with pytest.raises(SchemaValidationError, match="out-of-session ASIN"):
        validate_full_v1_package(bad_old_asin, export_schema)

    # 7. Unflagged `confirmed_asin` mismatch marked `detail_status: "ok"` -> rejected!
    bad_mismatch = copy.deepcopy(base_pkg)
    bad_mismatch["detail_records"][0]["confirmed_asin"] = "B0WRONG999"
    with pytest.raises(SchemaValidationError, match="confirmed_asin mismatch"):
        validate_full_v1_package(bad_mismatch, export_schema)


def test_direct_merch_research_backend_compatibility() -> None:
    """
    Feeds our sample export package & Snapshot CSV directly into `merch-research`
    data models, `ingest_worker/core.py`, `best_sellers/service.py`, and `best_sellers/merch_bsr.py`.
    """
    valid_dir = SAMPLES_DIR / "valid-best-sellers-main"
    pkg = json.loads(
        (valid_dir / "crawl-best-sellers-main-20261224T060000Z-a1b2_package.json").read_text(encoding="utf-8")
    )
    csv_path = valid_dir / "amazon_bestsellers_20261224.csv"

    # Always validate CSV structure & columns independently
    with csv_path.open(newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        assert reader.fieldnames == [
            "crawl_time",
            "page_number",
            "position",
            "asin",
            "title",
            "image_url",
            "product_url",
            "is_sponsored",
            "rating",
            "review_count",
            "bought_past_month",
            "source_url",
            "error",
        ]
        csv_rows = list(reader)
        assert len(csv_rows) == 6

    # Always validate against exact Pydantic PageMessage & ProductPayload contract + organic rank scoring
    for raw_pm in pkg["page_messages"]:
        validated_pm = _ContractPageMessage.model_validate(raw_pm)
        assert validated_pm.crawl_profile_key == "best_sellers_main"
        assert validated_pm.zipcode == "93210"

    organic_rows_portable = [
        r for r in csv_rows if r["asin"] and r["is_sponsored"].lower() not in ("true", "1", "yes")
    ]
    assert len(organic_rows_portable) == 5
    assert organic_rows_portable[0]["asin"] == "B0POD00001"

    merch_ref = _resolve_optional_merch_research_dir()
    if merch_ref is None:
        return

    if str(merch_ref) not in sys.path:
        sys.path.insert(0, str(merch_ref))

    from apps.shared.contracts import PageMessage
    from apps.ingest_worker.core import build_observation_rows, build_product_upserts
    from apps.best_sellers.merch_bsr import build_merch_bsr_fields
    from apps.best_sellers.service import BestSellerService, _build_organic_asin_rank_rows

    # 1. Validate every `PageMessage` via `apps.shared.contracts.PageMessage`
    # and run `ingest_worker/core.py` transforms (`products` upserts + ClickHouse `product_observations` rows)!
    total_upserts = 0
    total_ch_obs = 0
    for raw_pm in pkg["page_messages"]:
        msg = PageMessage.model_validate(raw_pm)
        assert msg.crawl_profile_key == "best_sellers_main"
        assert msg.zipcode == "93210"

        upserts = build_product_upserts(msg)
        obs_rows = build_observation_rows(msg)
        total_upserts += len(upserts)
        total_ch_obs += len(obs_rows)

        # Verify ClickHouse ObservationRow dataclass carries crawl metadata & integer bought_past_month
        for obs in obs_rows:
            assert obs.crawl_job_id == pkg["manifest"]["crawl_job_id"]
            assert obs.crawl_profile_key == "best_sellers_main"
            assert obs.zipcode == "93210"

    assert total_upserts == 6
    assert total_ch_obs == 6

    # 2. Load Snapshot CSV directly via `BestSellerService.load_rows` & compute organic rank scores!
    svc = BestSellerService(output_dir=valid_dir)
    loaded_path, parsed_rows = svc.load_rows(csv_path)
    assert loaded_path == csv_path
    assert len(parsed_rows) == 6
    organic_ranks = _build_organic_asin_rank_rows(parsed_rows)
    # 5 unique organic ASINs (sponsored slot on B0POD00001 excluded, organic slot retained!)
    assert len(organic_ranks) == 5
    assert organic_ranks[0]["asin"] == "B0POD00001"
    assert organic_ranks[0]["continuous_rank_score"] == 1.0

    # 3. Feed `detail_records` directly into `apps.best_sellers.merch_bsr.build_merch_bsr_fields`!
    merch_bsr_by_asin = {}
    for dr in pkg["detail_records"]:
        derived = build_merch_bsr_fields(
            main_rank=dr["bsr_rank"],
            main_category=dr["bsr_category"],
            sub_bsrs=dr["sub_bsrs"],
        )
        merch_bsr_by_asin[dr["asin"]] = derived

    # B0POD00001: Clothing, Shoes & Jewelry (#4820) + Men's Novelty T-Shirts (#19) -> Merch sub-BSR #19 (confidence 1.0)!
    assert merch_bsr_by_asin["B0POD00001"]["latest_merch_bsr_rank"] == 19
    assert merch_bsr_by_asin["B0POD00001"]["latest_merch_bsr_confidence"] == 1.0
    assert merch_bsr_by_asin["B0POD00005"]["latest_merch_bsr_rank"] is None


def test_live_extension_exports_pass_full_schema_and_merch_research_pipeline(
    mv3_extension_context: tuple[BrowserContext, str],
    reset_mock_server: str,
    export_schema: dict[str, Any],
) -> None:
    """
    Runs a live 2-page Best Sale collection in headless Chromium MV3 and validates the
    actual runtime JSON & CSV exports against the JSON Schema and `merch-research` modules.
    """
    context, ext_id = mv3_extension_context
    mock_url = reset_mock_server

    httpx.post(
        f"{mock_url}/api/mock/config",
        json={
            "reset": True,
            "max_pages": 2,
            "per_page_unique": 5,
            "sponsored_duplicates": 2,
            "detail_delay_min_ms": 10,
            "detail_delay_max_ms": 15,
            "serp_delay_ms": 5,
            "detail_payload_kb": 16,
        },
    )

    start_url = (
        f"{mock_url}/s?i=fashion-novelty&bbn=12035955011"
        f"&rh=n%3A7141123011%2Cn%3A12035955011%2Cp_6%3AATVPDKIKX0DER"
        f"&s=exact-aware-popularity-rank&page=1"
    )
    tab = context.new_page()
    tab.goto(start_url)

    panel = context.new_page()
    panel.goto(f"chrome-extension://{ext_id}/src/sidepanel/sidepanel.html")
    panel.wait_for_selector('body[data-ready="true"]', timeout=10000)

    panel.evaluate("() => chrome.runtime.sendMessage({ type: 'SW_CLEAR_SESSION' })")
    panel.evaluate(
        """(url) => chrome.runtime.sendMessage({
          type: 'SW_START_COLLECTION',
          startUrl: url,
          settings: {
            concurrentWorkers: 4,
            autoPagination: True,
            maxPages: 2,
            collectionMode: 'pipeline',
            detailStrategy: 'sw_fetch_offscreen',
            crawlProfileKey: 'best_sellers_main',
          },
        })""".replace("True", "true"),
        start_url,
    )
    panel.evaluate("() => chrome.runtime.sendMessage({ type: 'SW_WAIT_FOR_COMPLETION', timeoutMs: 25000 })")

    json_resp = panel.evaluate("() => chrome.runtime.sendMessage({ type: 'SW_EXPORT_DATA', format: 'json' })")
    csv_resp = panel.evaluate("() => chrome.runtime.sendMessage({ type: 'SW_EXPORT_DATA', format: 'csv' })")

    live_pkg = json.loads(json_resp["content"])
    validate_full_v1_package(live_pkg, export_schema)
    assert live_pkg["manifest"]["crawl_profile_key"] == "best_sellers_main"
    assert live_pkg["manifest"]["zipcode"] == "93210"
    assert live_pkg["manifest"]["completeness"]["is_complete_snapshot"] is True
    assert live_pkg["manifest"]["completeness"]["unique_asins"] == 10
    assert live_pkg["manifest"]["completeness"]["row_count"] == 14

    # Validate live CSV rows via csv.DictReader (stripping UTF-8-SIG BOM cleanly)
    csv_text = csv_resp["content"].lstrip("\ufeff")
    parsed_csv = list(csv.DictReader(io.StringIO(csv_text)))
    assert len(parsed_csv) == 14

    for pm in live_pkg["page_messages"]:
        _ContractPageMessage.model_validate(pm)

    merch_ref = _resolve_optional_merch_research_dir()
    if merch_ref is not None:
        if str(merch_ref) not in sys.path:
            sys.path.insert(0, str(merch_ref))
        from apps.shared.contracts import PageMessage
        from apps.best_sellers.service import _build_organic_asin_rank_rows, _parse_csv_row

        for pm in live_pkg["page_messages"]:
            PageMessage.model_validate(pm)

        svc_rows = [_parse_csv_row(r) for r in parsed_csv]
        organic_rows = _build_organic_asin_rank_rows(svc_rows)
        assert len(organic_rows) == 10

    panel.close()
    tab.close()
