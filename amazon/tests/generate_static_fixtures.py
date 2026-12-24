"""Generate static diverse HTML fixture files in tests/fixtures/ for V1 Data Contract unit testing."""
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from mock_server.fixtures_gen import (
    build_bestsellers_category_html,
    build_captcha_html,
    build_dog_503_html,
    build_product_detail_html,
    build_search_page_html,
)

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"


def ensure_static_fixtures() -> Path:
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)
    base = "https://www.amazon.com"

    (FIXTURES_DIR / "search_results_p1.html").write_text(
        build_search_page_html(
            base_url=base,
            keyword="funny cat pod shirt",
            page=1,
            max_pages=3,
            per_page_unique=8,
            sponsored_duplicates=2,
        ),
        encoding="utf-8",
    )
    (FIXTURES_DIR / "bestsellers_category.html").write_text(
        build_bestsellers_category_html(
            base_url=base,
            category_name="Men's Novelty T-Shirts",
            page=1,
            max_pages=2,
            per_page=6,
        ),
        encoding="utf-8",
    )
    # Layout A: Merch Apparel with _CLa|2140,2000|81ArtB0POD00001.png| composite artwork (idx=1)
    (FIXTURES_DIR / "detail_merch_tshirt.html").write_text(
        build_product_detail_html(asin="B0POD00001", base_url=base, target_payload_kb=16),
        encoding="utf-8",
    )
    # Layout B: Product Details Table + .jpg-only mockup -> artwork_url must be null (idx=2)
    (FIXTURES_DIR / "detail_table_mug.html").write_text(
        build_product_detail_html(asin="B0POD00002", base_url=base, target_payload_kb=16),
        encoding="utf-8",
    )
    # Layout C: poExpander + prodDetails + direct .png artwork (idx=3)
    (FIXTURES_DIR / "detail_popsocket.html").write_text(
        build_product_detail_html(asin="B0POD00003", base_url=base, target_payload_kb=16),
        encoding="utf-8",
    )
    # Layout D: No BSR + 0 reviews with spurious 5.0 stars -> rating & bsr_rank must be null (idx=10)
    (FIXTURES_DIR / "detail_no_bsr_new_pod.html").write_text(
        build_product_detail_html(asin="B0POD00010", base_url=base, target_payload_kb=16),
        encoding="utf-8",
    )
    # Layout E: Legacy #SalesRank + max-area dynamic PNG (idx=17)
    (FIXTURES_DIR / "detail_salesrank_kdp.html").write_text(
        build_product_detail_html(asin="B0POD00017", base_url=base, target_payload_kb=16),
        encoding="utf-8",
    )
    # Malformed parser-error fixture (broken ASIN + broken BSR + broken date + broken dynamic-image JSON)
    (FIXTURES_DIR / "detail_malformed_parser_error.html").write_text(
        """<!DOCTYPE html>
<html>
<head><title>Malformed Product Page</title></head>
<body>
  <div id="dp">
    <input type="hidden" id="ASIN" value="TOO_SHORT">
    <img id="landingImage" src="" data-a-dynamic-image="{INVALID_JSON_HERE">
    <div id="detailBullets_feature_div">
      <ul>
        <li><span class="a-text-bold">Best Sellers Rank :</span> <span>Rank temporarily unavailable</span></li>
        <li><span class="a-text-bold">Date First Available :</span> <span>NotADateValue</span></li>
      </ul>
    </div>
  </div>
</body>
</html>""",
        encoding="utf-8",
    )
    # Soft-404 HTTP 200 Amazon Dogs page ("Looking for something that isn't here?")
    (FIXTURES_DIR / "detail_soft404_dog.html").write_text(
        """<!DOCTYPE html>
<html>
<head><title>Page Not Found</title></head>
<body>
  <div class="a-container">
    <img alt="Dogs of Amazon" src="https://images-na.ssl-images-amazon.com/images/G/01/error/dog._TTD_.jpg">
    <h2>Looking for something?</h2>
    <p>We're sorry. The Web address you entered is not a functioning page on our site.</p>
  </div>
</body>
</html>""",
        encoding="utf-8",
    )
    (FIXTURES_DIR / "captcha_challenge.html").write_text(build_captcha_html(), encoding="utf-8")
    (FIXTURES_DIR / "dog_503_throttle.html").write_text(build_dog_503_html(), encoding="utf-8")
    return FIXTURES_DIR


if __name__ == "__main__":
    out = ensure_static_fixtures()
    print(f"Generated static fixtures in {out}")
