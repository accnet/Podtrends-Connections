"""
Comprehensive V1 Data-Contract-First Unit & Integration Tests executing real ES Modules
inside headless Chromium (DOMParser + IndexedDB DB_VERSION=3 + Parsers + Session Update Rules +
Dynamic Worker Pool + Normalized Exporters).
"""

from __future__ import annotations
import json
import pytest
from playwright.sync_api import Page, sync_playwright

from mock_server.fixtures_gen import build_not_found_html
from tests.conftest import NO_REAL_AMAZON


EXPECTED_PRODUCT_PAYLOAD_KEYS = {
    "position",
    "asin",
    "title",
    "image_url",
    "product_url",
    "is_sponsored",
    "rating",
    "review_count",
    "bought_past_month",
}

FORBIDDEN_REMOVED_KEYS = {
    "brand",
    "price",
    "currency",
    "parent_asin",
    "parentAsin",
    "product_type",
    "productType",
    "category_hierarchy",
    "categoryHierarchy",
    "hi_res_image_urls",
    "hiResImageUrls",
    "searchKeyword",
    "search_keyword",
    "merch_bsr_rank",
    "trend_score",
    "growth_score",
}


@pytest.fixture(scope="module")
def unit_page(esm_static_server_url: str):
    pw = sync_playwright().start()
    browser = pw.chromium.launch(headless=True, args=[NO_REAL_AMAZON])
    page = browser.new_page()
    page.goto(f"{esm_static_server_url}/extension/src/offscreen/offscreen.html")
    yield page, esm_static_server_url
    browser.close()
    pw.stop()


def test_listing_parser_v1_product_payload_contract_and_quirks(unit_page: tuple[Page, str]) -> None:
    page, base_url = unit_page
    result = page.evaluate(
        """async (baseUrl) => {
          const { parseListingDocument } = await import(`${baseUrl}/extension/src/shared/parsers/listing-parser.js`);
          const parser = new DOMParser();

          const searchHtml = await (await fetch(`${baseUrl}/tests/fixtures/search_results_p1.html`)).text();
          const searchDoc = parser.parseFromString(searchHtml, 'text/html');
          const searchRes = parseListingDocument(searchDoc, {
            pageUrl: 'https://www.amazon.com/s?i=fashion-novelty&bbn=12035955011&rh=n%3A7141123011%2Cn%3A12035955011%2Cp_6%3AATVPDKIKX0DER&s=exact-aware-popularity-rank&page=1',
          });
          const searchMainProfileRes = parseListingDocument(searchDoc, {
            pageUrl: 'https://www.amazon.com/s?i=fashion-novelty&bbn=12035955011&s=exact-aware-popularity-rank&page=1',
            crawlProfileKey: 'best_sellers_main',
          });

          const zgHtml = await (await fetch(`${baseUrl}/tests/fixtures/bestsellers_category.html`)).text();
          const zgDoc = parser.parseFromString(zgHtml, 'text/html');
          const zgRes = parseListingDocument(zgDoc, {
            pageUrl: 'https://www.amazon.com/gp/bestsellers/fashion/9056921011?pg=1',
          });

          // Live Amazon US 2026 dual-<h2> Apparel card regression (unlinked brand h2 + linked title h2)
          const dualH2Doc = parser.parseFromString(`
            <div id="search"><div class="s-main-slot">
              <div data-asin="B01L86GVAC" data-component-type="s-search-result" class="s-result-item">
                <img class="s-image" src="https://m.media-amazon.com/images/I/test.jpg" alt="Disney Mickey Mouse Vintage Retro Sunset Graphic T-Shirt">
                <div data-cy="title-recipe">
                  <div class="a-row a-color-secondary"><h2 class="a-size-mini s-line-clamp-1"><span>Disney</span></h2></div>
                  <a class="a-link-normal s-line-clamp-2" href="/dp/B01L86GVAC">
                    <h2><span>Disney Mickey Mouse Vintage Retro Sunset Graphic T-Shirt</span></h2>
                  </a>
                </div>
                <span class="a-price"><span class="a-offscreen">$15.54</span></span>
              </div>
            </div></div>`, 'text/html');
          const dualH2Res = parseListingDocument(dualH2Doc, {
            pageUrl: 'https://www.amazon.com/s?i=fashion-novelty&s=date-desc-rank',
          });

          return { searchRes, searchMainProfileRes, zgRes, dualH2Res };
        }""",
        base_url,
    )

    # 1. Dual-<h2> regression + newest_products profile auto-detection
    dual_item = result["dualH2Res"]["items"][0]
    assert dual_item["title"] == "Disney Mickey Mouse Vintage Retro Sunset Graphic T-Shirt"
    assert set(dual_item.keys()) == EXPECTED_PRODUCT_PAYLOAD_KEYS
    assert FORBIDDEN_REMOVED_KEYS.isdisjoint(dual_item.keys())
    assert result["dualH2Res"]["pageContext"]["crawlProfileKey"] == "newest_products"

    # 2. Search Results Page (`best_sellers_main` URL + zipcode `93210` from `#glow-ingress-line2`)
    sr = result["searchRes"]
    assert sr["ok"] is True
    assert sr["restricted"] is False
    assert len(sr["items"]) == 10  # 2 sponsored + 8 organic; 2 invalid cards filtered out
    assert sr["invalidFilteredCount"] == 2
    assert len(sr["uniqueAsinsOnPage"]) == 8
    assert sr["duplicateCountOnPage"] == 2
    assert sr["pageContext"]["crawlProfileKey"] == "best_sellers"
    assert result["searchMainProfileRes"]["pageContext"]["crawlProfileKey"] == "best_sellers_main"
    assert sr["pageContext"]["detectedZipcode"] == "93210"
    assert sr["pageContext"]["pageNumber"] == 1
    assert sr["pageContext"]["hasNextPage"] is True

    for item in sr["items"]:
        assert set(item.keys()) == EXPECTED_PRODUCT_PAYLOAD_KEYS
        assert FORBIDDEN_REMOVED_KEYS.isdisjoint(item.keys())

    first_sp = sr["items"][0]
    assert first_sp["asin"] == "B0POD00001"
    assert first_sp["is_sponsored"] is True
    assert first_sp["position"] == 1
    assert first_sp["product_url"] == "https://www.amazon.com/dp/B0POD00001"
    assert first_sp["bought_past_month"] == 100  # strictly integer, never raw string!

    # Compact "1.4K" review count on organic B0POD00005
    org_5 = [x for x in sr["items"] if x["asin"] == "B0POD00005"][0]
    assert org_5["is_sponsored"] is False
    assert org_5["review_count"] == 1400
    assert org_5["rating"] is not None

    # Generic `<h2>T-Shirt</h2>` enriched from `<img alt="...">` on B0POD00008 (idx=8)
    org_8 = [x for x in sr["items"] if x["asin"] == "B0POD00008"][0]
    assert "Funny Cat Pod Shirt Retro Sunset POD" in org_8["title"]
    assert org_8["title"] != "T-Shirt"

    # Compact "1K+ bought in past month" -> integer 1000 on B0POD00007 (idx=7)
    org_7 = [x for x in sr["items"] if x["asin"] == "B0POD00007"][0]
    assert org_7["bought_past_month"] == 1000

    # Best Sellers Category Grid (`#zg`)
    zg = result["zgRes"]
    assert zg["ok"] is True
    assert zg["pageContext"]["crawlProfileKey"] == "best_sellers"
    assert zg["pageContext"]["detectedZipcode"] == "93210"
    assert len(zg["items"]) == 6
    assert set(zg["items"][0].keys()) == EXPECTED_PRODUCT_PAYLOAD_KEYS
    assert zg["items"][0]["asin"] == "B0POD00001"
    assert zg["items"][0]["rating"] == 4.7
    assert zg["items"][0]["review_count"] == 258


def test_detail_parser_v1_contract_artwork_bsr_and_errors(unit_page: tuple[Page, str]) -> None:
    page, base_url = unit_page
    res = page.evaluate(
        """async (baseUrl) => {
          const { parseProductDetailDocument, normalizeArtworkUrl } = await import(
            `${baseUrl}/extension/src/shared/parsers/detail-parser.js`
          );
          const parser = new DOMParser();

          async function loadAndParse(file) {
            const html = await (await fetch(`${baseUrl}/tests/fixtures/${file}`)).text();
            const doc = parser.parseFromString(html, 'text/html');
            return parseProductDetailDocument(doc, html, { httpStatus: 200, url: 'https://www.amazon.com/dp/TEST' });
          }

          return {
            merch: await loadAndParse('detail_merch_tshirt.html'),
            tableMug: await loadAndParse('detail_table_mug.html'),
            popsocket: await loadAndParse('detail_popsocket.html'),
            noBsr: await loadAndParse('detail_no_bsr_new_pod.html'),
            salesRank: await loadAndParse('detail_salesrank_kdp.html'),
            malformed: await loadAndParse('detail_malformed_parser_error.html'),
            soft404Dog: await loadAndParse('detail_soft404_dog.html'),
            artworkChecks: {
              merchComposite: normalizeArtworkUrl(
                'https://m.media-amazon.com/images/I/B1pppR4gVKL._CLa%7C2140%2C2000%7C71RawArt99.png%7C0%2C0%2C2140%2C2000_AC_SL1500_.png'
              ),
              directCanonicalPng: normalizeArtworkUrl(
                'https://m.media-amazon.com/images/I/81CleanDesign.png'
              ),
              resizedPngRejected: normalizeArtworkUrl(
                'https://m.media-amazon.com/images/I/81CleanDesign._AC_UX679_.png'
              ),
              jpgRejected: normalizeArtworkUrl(
                'https://m.media-amazon.com/images/I/71MockupPhoto._AC_SL1500_.jpg'
              ),
              wrongHostRejected: normalizeArtworkUrl(
                'https://images-na.ssl-images-amazon.com/images/I/81CleanDesign.png'
              ),
              httpRejected: normalizeArtworkUrl(
                'http://m.media-amazon.com/images/I/81CleanDesign.png'
              ),
            },
          };
        }""",
        base_url,
    )

    # 1. Exact `normalizeArtworkUrl` unit checks matching `apps/crawler/app/detail_parser.py`
    ac = res["artworkChecks"]
    assert ac["merchComposite"] == "https://m.media-amazon.com/images/I/71RawArt99.png"
    assert ac["directCanonicalPng"] == "https://m.media-amazon.com/images/I/81CleanDesign.png"
    assert ac["resizedPngRejected"] is None
    assert ac["jpgRejected"] is None
    assert ac["wrongHostRejected"] is None
    assert ac["httpRejected"] is None

    # 2. Layout A: Merch Apparel (`_CLa|2140,2000|81ArtB0POD00001.png|` -> separate `image_url` vs `artwork_url`)
    merch = res["merch"]
    assert merch["ok"] is True
    assert FORBIDDEN_REMOVED_KEYS.isdisjoint(merch.keys())
    assert merch["confirmed_asin"] == "B0POD00001"
    assert "_CLa" in merch["image_url"]
    assert merch["artwork_url"] == "https://m.media-amazon.com/images/I/81ArtB0POD00001.png"
    assert merch["bsr_rank"] > 0
    assert merch["bsr_category"] == "Clothing, Shoes & Jewelry"
    assert len(merch["sub_bsrs"]) == 2
    assert set(merch["sub_bsrs"][0].keys()) == {"category", "rank"}
    assert merch["date_first_available"].startswith("2025-")
    assert len(merch["date_first_available"]) == 10  # YYYY-MM-DD
    assert merch["rating"] == 4.6
    assert merch["review_count"] == 15
    assert merch["parserErrors"] == []

    # 3. Layout B: Mug `.jpg`-only product -> `image_url` is `.jpg`, `artwork_url` is strictly `None` (`NOT_PRESENT`)
    mug = res["tableMug"]
    assert mug["confirmed_asin"] == "B0POD00002"
    assert mug["image_url"].endswith(".jpg")
    assert mug["artwork_url"] is None
    assert mug["fieldStatuses"]["artwork_url"] == "NOT_PRESENT"
    assert mug["bsr_rank"] > 0
    assert len(mug["sub_bsrs"]) == 1

    # 4. Layout C: PopSocket direct `.png` -> normalized canonical PNG
    pop = res["popsocket"]
    assert pop["confirmed_asin"] == "B0POD00003"
    assert pop["artwork_url"] == "https://m.media-amazon.com/images/I/61GripB0POD00003.png"
    assert len(pop["sub_bsrs"]) == 2

    # 5. Layout D: Brand-new POD upload with NO BSR and 0 reviews + spurious 5.0 stars
    no_bsr = res["noBsr"]
    assert no_bsr["confirmed_asin"] == "B0POD00010"
    assert no_bsr["bsr_rank"] is None
    assert no_bsr["bsr_category"] is None
    assert no_bsr["sub_bsrs"] == []
    assert no_bsr["fieldStatuses"]["bsr_rank"] == "NOT_PRESENT"
    # Migration 061 rule: spurious 5.0 star DOM without reviews MUST yield rating=None!
    assert no_bsr["review_count"] is None
    assert no_bsr["rating"] is None
    assert no_bsr["parserErrors"] == []

    # 6. Layout E: `#SalesRank` + max-area dynamic PNG
    sr = res["salesRank"]
    assert sr["confirmed_asin"] == "B0POD00017"
    assert sr["bsr_rank"] > 0
    assert sr["artwork_url"] == "https://m.media-amazon.com/images/I/71KdpB0POD00017.png"

    # 7. Malformed tokens -> strictly PARSER_ERROR (distinct from NOT_PRESENT)
    mal = res["malformed"]
    assert mal["fieldStatuses"]["confirmed_asin"] == "PARSER_ERROR"
    assert mal["fieldStatuses"]["bsr_rank"] == "PARSER_ERROR"
    assert mal["fieldStatuses"]["date_first_available"] == "PARSER_ERROR"
    assert mal["fieldStatuses"]["image_url"] == "PARSER_ERROR"
    assert len(mal["parserErrors"]) == 4

    # 8. Soft-404 HTTP 200 Amazon Dogs page
    dog = res["soft404Dog"]
    assert dog["isDogPage"] is True
    assert dog["hasSubstantiveData"] is False


def test_access_restriction_detector(unit_page: tuple[Page, str]) -> None:
    page, base_url = unit_page
    res = page.evaluate(
        """async ([baseUrl, deletedHtml]) => {
          const { detectAccessRestriction } = await import(`${baseUrl}/extension/src/shared/parsers/access-detector.js`);
          const captchaHtml = await (await fetch(`${baseUrl}/tests/fixtures/captcha_challenge.html`)).text();
          const dogHtml = await (await fetch(`${baseUrl}/tests/fixtures/dog_503_throttle.html`)).text();
          const normalHtml = await (await fetch(`${baseUrl}/tests/fixtures/detail_merch_tshirt.html`)).text();

          return {
            r429: detectAccessRestriction({ httpStatus: 429, html: '' }),
            r403: detectAccessRestriction({ httpStatus: 403, html: '' }),
            r503Dog: detectAccessRestriction({ httpStatus: 503, html: dogHtml }),
            rCaptcha200: detectAccessRestriction({ httpStatus: 200, html: captchaHtml }),
            rNormalWithRobotWord: detectAccessRestriction({
              httpStatus: 200,
              html: normalHtml.replace('Retro Cat', 'Retro Robot Toy'),
            }),
            r404Deleted: detectAccessRestriction({ httpStatus: 404, html: deletedHtml }),
            r200Deleted: detectAccessRestriction({ httpStatus: 200, html: deletedHtml }),
            r503Deleted: detectAccessRestriction({ httpStatus: 503, html: deletedHtml }),
            r404Captcha: detectAccessRestriction({ httpStatus: 404, html: captchaHtml }),
            rNoticeOnly200: detectAccessRestriction({
              httpStatus: 200, html: deletedHtml.replace('Page Not Found', 'Amazon.com'),
            }),
            r404Normal: detectAccessRestriction({ httpStatus: 404, html: '<html><body>Not Found</body></html>' }),
            rCheckpoint: detectAccessRestriction({
              httpStatus: 200, url: 'https://www.amazon.com/checkpoint/continue?token=v1.x', html: '<html></html>',
            }),
            rCheckpointWordInSearch: detectAccessRestriction({
              httpStatus: 200, url: 'https://www.amazon.com/s?k=/checkpoint/continue', html: normalHtml,
            }),
          };
        }""",
        [base_url, build_not_found_html()],
    )

    assert res["r429"]["restricted"] is True and res["r429"]["signal"] == "HTTP_429"
    assert res["r403"]["restricted"] is True and res["r403"]["signal"] == "HTTP_403"
    assert res["r503Dog"]["restricted"] is True and res["r503Dog"]["signal"] == "DOG_ERROR_PAGE"
    assert res["rCaptcha200"]["restricted"] is True
    assert res["rNormalWithRobotWord"]["restricted"] is False
    assert res["r404Normal"]["restricted"] is False
    # A deleted product: Amazon's 404 page carries its notice to robots, and is no block (1.3.3).
    assert res["r404Deleted"]["restricted"] is False and res["r200Deleted"]["restricted"] is False
    assert res["r503Deleted"]["restricted"] is True
    assert res["r404Captcha"]["restricted"] is True
    assert res["rNoticeOnly200"]["restricted"] is True and res["rNoticeOnly200"]["signal"] == "ROBOT_CHECK"
    assert res["rCheckpoint"]["restricted"] is True and res["rCheckpoint"]["signal"] == "CAPTCHA_PAGE"
    assert res["rCheckpointWordInSearch"]["restricted"] is False


def test_indexeddb_v1_session_update_rules_isolation_and_recovery(unit_page: tuple[Page, str]) -> None:
    """
    Verifies all Section 5 & Section 6 Data Contract invariants:
      1. New ASIN collects full contract fields.
      2. Existing ASIN from Session 1 re-appearing in Session 2 refreshes BSR & volatile metrics,
         while preserving `first_seen_at` and write-once `date_first_available`.
      3. Duplicate ASIN in Session 2 creates only ONE detail task while preserving ALL page appearances.
      4. Old ASIN from Session 1 NOT appearing in Session 2 (`B0OLD99999`) is NEVER enqueued in Session 2
         and NEVER exported in Session 2's package JSON or Snapshot CSV.
      5. `confirmed_asin` mismatch (`asin_mismatch`) and network failure do NOT overwrite valid `products` fields.
      6. Operational stores (`request_logs`, `benchmark_results`, `task_queue`, `collection_jobs`) never leak into exports.
    """
    page, base_url = unit_page
    res = page.evaluate(
        """async (baseUrl) => {
          const db = await import(`${baseUrl}/extension/src/shared/db.js`);
          const { TASK_STATUS, JOB_STATUS } = await import(`${baseUrl}/extension/src/shared/constants.js`);
          const { buildSessionDetailRecord } = await import(`${baseUrl}/extension/src/shared/models.js`);
          const {
            exportBestSellerSnapshotCsv,
            exportNormalizedBestSalePackageJson,
          } = await import(`${baseUrl}/extension/src/shared/exporters.js`);

          await db.clearSessionData({ keepProductsHistory: false, keepSettings: false, keepBenchmarks: false });

          // --- SESSION 1 (Yesterday) ---
          const job1Id = 'crawl-best-sellers-20261223T010000Z-s001';
          const seen1 = new Set();
          await db.persistPageObservationBatch({
            crawlJobId: job1Id,
            crawlTime: '2026-12-23T01:00:05.000Z',
            source: 'amazon_ext',
            zipcode: '93210',
            pageNumber: 1,
            sourceUrl: 'https://www.amazon.com/s?i=fashion-novelty&s=exact-aware-popularity-rank&page=1',
            crawlProfileKey: 'best_sellers',
            items: [
              {
                position: 1,
                asin: 'B0POD00001',
                title: 'Retro Cat Tee V1',
                image_url: 'https://m.media-amazon.com/images/I/1_thumb.jpg',
                product_url: 'https://www.amazon.com/dp/B0POD00001',
                is_sponsored: false,
                rating: 4.5,
                review_count: 80,
                bought_past_month: 200,
              },
              {
                position: 2,
                asin: 'B0OLD99999',
                title: 'Old Session Only Shirt',
                image_url: 'https://m.media-amazon.com/images/I/old_thumb.jpg',
                product_url: 'https://www.amazon.com/dp/B0OLD99999',
                is_sponsored: false,
                rating: 4.8,
                review_count: 500,
                bought_past_month: 400,
              },
            ],
            pagesPlanned: 1,
            pageStart: 1,
            pageEnd: 1,
            seenAsinsInSession: seen1,
          });

          const d1 = buildSessionDetailRecord({
            crawlJobId: job1Id,
            asin: 'B0POD00001',
            httpStatus: 200,
            capturedAt: '2026-12-23T01:00:10.000Z',
            detailParsed: {
              confirmed_asin: 'B0POD00001',
              title: 'Retro Cat Tee V1',
              date_first_available: '2025-03-02',
              bsr_rank: 9200,
              bsr_category: 'Clothing, Shoes & Jewelry',
              sub_bsrs: [{ category: "Men's Novelty T-Shirts", rank: 88 }],
              image_url: 'https://m.media-amazon.com/images/I/B1shirt._CLa|2140,2000|81ArtB0POD00001.png|_AC_SL1500_.png',
              artwork_url: 'https://m.media-amazon.com/images/I/81ArtB0POD00001.png',
              rating: 4.5,
              review_count: 80,
            },
          });
          await db.persistSessionDetailOutcome({
            crawlJobId: job1Id,
            taskId: `${job1Id}:B0POD00001`,
            asin: 'B0POD00001',
            detailRecord: d1,
            taskCompleted: true,
          });

          // --- SESSION 2 (Today — Active Best Sale Session) ---
          const job2Id = 'crawl-best-sellers-main-20261224T020000Z-s002';
          const job2 = {
            jobId: job2Id,
            source: 'amazon_ext',
            marketplace: 'US',
            zipcode: '93210',
            crawlProfileKey: 'best_sellers_main',
            initialUrl: 'https://www.amazon.com/s?i=fashion-novelty&bbn=12035955011&rh=p_6%3AATVPDKIKX0DER&s=exact-aware-popularity-rank&page=1',
            status: JOB_STATUS.COMPLETED,
            isFinished: true,
            stopReason: 'MAX_PAGES_REACHED',
            lastAlert: '',
            pageStart: 1,
            pageEnd: 1,
            pagesPlanned: 1,
            startedAt: '2026-12-24T02:00:00.000Z',
            endedAt: '2026-12-24T02:00:30.000Z',
          };
          await db.saveJob(job2);

          const seen2 = new Set();
          // Note: B0POD00001 appears TWICE (pos 1 sponsored & pos 8 organic); B0NEW00002 is brand new;
          // B0MIS00003 will hit an ASIN mismatch; B0OLD99999 is NOT in Session 2!
          const batch2 = await db.persistPageObservationBatch({
            crawlJobId: job2Id,
            crawlTime: '2026-12-24T02:00:04.000Z',
            source: 'amazon_ext',
            zipcode: '93210',
            pageNumber: 1,
            sourceUrl: job2.initialUrl,
            crawlProfileKey: 'best_sellers_main',
            items: [
              {
                position: 1,
                asin: 'B0POD00001',
                title: 'Retro Cat Tee, "Holiday" Edition',
                image_url: 'https://m.media-amazon.com/images/I/1_thumb.jpg',
                product_url: 'https://www.amazon.com/dp/B0POD00001',
                is_sponsored: true,
                rating: 4.7,
                review_count: 110,
                bought_past_month: 500,
              },
              {
                position: 8,
                asin: 'B0POD00001',
                title: 'Retro Cat Tee, "Holiday" Edition',
                image_url: 'https://m.media-amazon.com/images/I/1_thumb.jpg',
                product_url: 'https://www.amazon.com/dp/B0POD00001',
                is_sponsored: false,
                rating: 4.7,
                review_count: 110,
                bought_past_month: 500,
              },
              {
                position: 9,
                asin: 'B0NEW00002',
                title: 'Brand New Best Sale Hoodie',
                image_url: 'https://m.media-amazon.com/images/I/2_thumb.jpg',
                product_url: 'https://www.amazon.com/dp/B0NEW00002',
                is_sponsored: false,
                rating: 4.9,
                review_count: 25,
                bought_past_month: 300,
              },
              {
                position: 10,
                asin: 'B0MIS00003',
                title: 'Variation Redirect Shirt',
                image_url: 'https://m.media-amazon.com/images/I/3_thumb.jpg',
                product_url: 'https://www.amazon.com/dp/B0MIS00003',
                is_sponsored: false,
                rating: 4.4,
                review_count: 19,
                bought_past_month: 100,
              },
            ],
            pagesPlanned: 1,
            pageStart: 1,
            pageEnd: 1,
            seenAsinsInSession: seen2,
          });

          // Session 2 refresh of B0POD00001: new BSR=4100, tries passing different date_first_available='2026-01-01'
          // Write-once rule MUST keep Session 1's '2025-03-02'!
          const d2Existing = buildSessionDetailRecord({
            crawlJobId: job2Id,
            asin: 'B0POD00001',
            httpStatus: 200,
            capturedAt: '2026-12-24T02:00:12.000Z',
            detailParsed: {
              confirmed_asin: 'B0POD00001',
              title: 'Retro Cat Tee, "Holiday" Edition',
              date_first_available: '2026-01-01',
              bsr_rank: 4100,
              bsr_category: 'Clothing, Shoes & Jewelry',
              sub_bsrs: [{ category: "Men's Novelty T-Shirts", rank: 21 }],
              image_url: 'https://m.media-amazon.com/images/I/B1shirt._CLa|2140,2000|81ArtB0POD00001.png|_AC_SL1500_.png',
              artwork_url: 'https://m.media-amazon.com/images/I/81ArtB0POD00001.png',
              rating: 4.7,
              review_count: 112,
            },
          });
          await db.persistSessionDetailOutcome({
            crawlJobId: job2Id,
            taskId: `${job2Id}:B0POD00001`,
            asin: 'B0POD00001',
            detailRecord: d2Existing,
            taskCompleted: true,
            logEntry: { taskType: 'DETAIL_FETCH', httpStatus: 200, responseTimeMs: 35, ok: true },
          });

          // Session 2 new ASIN B0NEW00002
          const d2New = buildSessionDetailRecord({
            crawlJobId: job2Id,
            asin: 'B0NEW00002',
            httpStatus: 200,
            capturedAt: '2026-12-24T02:00:15.000Z',
            detailParsed: {
              confirmed_asin: 'B0NEW00002',
              title: 'Brand New Best Sale Hoodie',
              date_first_available: '2026-11-10',
              bsr_rank: 6300,
              bsr_category: 'Clothing, Shoes & Jewelry',
              sub_bsrs: [{ category: 'Novelty Hoodies', rank: 14 }],
              image_url: 'https://m.media-amazon.com/images/I/B1hoodie._CLa|2140,2000|81ArtB0NEW00002.png|_AC_SL1500_.png',
              artwork_url: 'https://m.media-amazon.com/images/I/81ArtB0NEW00002.png',
              rating: 4.9,
              review_count: 25,
            },
          });
          await db.persistSessionDetailOutcome({
            crawlJobId: job2Id,
            taskId: `${job2Id}:B0NEW00002`,
            asin: 'B0NEW00002',
            detailRecord: d2New,
            taskCompleted: true,
          });

          // Session 2 ASIN mismatch on B0MIS00003 (detail page returned B0OTHER999)
          const d2Mismatch = buildSessionDetailRecord({
            crawlJobId: job2Id,
            asin: 'B0MIS00003',
            httpStatus: 200,
            capturedAt: '2026-12-24T02:00:18.000Z',
            detailParsed: {
              confirmed_asin: 'B0OTHER999',
              title: 'Wrong Redirected Variation Title',
              date_first_available: '2020-01-01',
              bsr_rank: 99,
              bsr_category: 'Clothing, Shoes & Jewelry',
              sub_bsrs: [],
              image_url: 'https://m.media-amazon.com/images/I/wrong.png',
              artwork_url: 'https://m.media-amazon.com/images/I/81Wrong.png',
              rating: 1.5,
              review_count: 999,
            },
          });
          await db.persistSessionDetailOutcome({
            crawlJobId: job2Id,
            taskId: `${job2Id}:B0MIS00003`,
            asin: 'B0MIS00003',
            detailRecord: d2Mismatch,
            taskCompleted: false,
            errorReason: 'asin_mismatch',
          });

          // Test crash recovery helper on an arbitrary IN_PROGRESS task
          await db.updateTaskStatus(`${job2Id}:B0MIS00003`, { status: TASK_STATUS.IN_PROGRESS });
          const recovered = await db.resetInProgressTasksForJob(job2Id);
          await db.updateTaskStatus(`${job2Id}:B0MIS00003`, { status: TASK_STATUS.FAILED });

          const job2Tasks = await db.getTasksByJob(job2Id);
          const job2Pages = await db.getPageMessagesByJob(job2Id);
          const job2Details = await db.getSessionDetailsByJob(job2Id);
          const p1Product = await db.getProduct('B0POD00001');
          const p3MismatchProduct = await db.getProduct('B0MIS00003');
          const oldProduct = await db.getProduct('B0OLD99999');

          const snapshotCsv = exportBestSellerSnapshotCsv(job2Pages);
          const packageJson = exportNormalizedBestSalePackageJson({
            job: job2,
            pageMessages: job2Pages,
            detailRecords: job2Details,
            pendingDetailCount: 0,
            exportedAt: '2026-12-24T02:00:35.000Z',
          });

          return {
            batch2,
            job2TaskAsins: job2Tasks.map((t) => t.asin),
            p1Product,
            p3MismatchProduct,
            oldProduct,
            recoveredCount: recovered.length,
            snapshotCsv,
            packageObj: JSON.parse(packageJson),
          };
        }""",
        base_url,
    )

    # 1. Session 2 queue & deduplication checks
    assert res["batch2"]["acceptedListings"] == 4
    assert res["batch2"]["newUniqueCount"] == 3
    assert res["batch2"]["duplicateCount"] == 1
    assert res["batch2"]["existingFromPriorSessionsCount"] == 1
    assert sorted(res["job2TaskAsins"]) == ["B0MIS00003", "B0NEW00002", "B0POD00001"]
    assert "B0OLD99999" not in res["job2TaskAsins"]  # Old ASIN outside Session 2 NEVER enqueued!

    # 2. Existing ASIN update rules (`first_seen_at` & write-once `date_first_available` preserved; BSR refreshed)
    p1 = res["p1Product"]
    assert p1["first_seen_at"] == "2026-12-23T01:00:05.000Z"
    assert p1["date_first_available"] == "2025-03-02"  # Write-once preserved!
    assert p1["bsr_rank"] == 4100                      # Updated to Session 2 BSR!
    assert p1["seen_count"] == 3                       # 1 in Session 1 + 2 appearances in Session 2
    assert p1["bought_past_month"] == 500

    # 3. Confirmed ASIN mismatch guard prevented corrupting B0MIS00003 with B0OTHER999's BSR/title!
    p3 = res["p3MismatchProduct"]
    assert p3["title"] == "Variation Redirect Shirt"
    assert p3["bsr_rank"] is None
    assert p3["artwork_url"] is None

    # 4. Old ASIN (`B0OLD99999`) untouched in local DB and completely absent from Session 2 exports!
    assert res["oldProduct"]["last_crawl_job_id"] == "crawl-best-sellers-20261223T010000Z-s001"
    assert "B0OLD99999" not in res["snapshotCsv"]
    pkg_str = json.dumps(res["packageObj"])
    assert "B0OLD99999" not in pkg_str

    # 5. Crash recovery & CSV/JSON export checks
    assert res["recoveredCount"] == 1
    assert res["snapshotCsv"].startswith(
        "\ufeffcrawl_time,page_number,position,asin,title,image_url,product_url,is_sponsored,rating,review_count,bought_past_month,source_url,error"
    )
    assert '""Holiday""' in res["snapshotCsv"]

    pkg = res["packageObj"]
    assert set(pkg.keys()) == {"manifest", "page_messages", "detail_records"}
    assert pkg["manifest"]["completeness"]["row_count"] == 4
    assert pkg["manifest"]["completeness"]["organic_row_count"] == 3
    assert pkg["manifest"]["completeness"]["sponsored_row_count"] == 1
    assert pkg["manifest"]["completeness"]["unique_asins"] == 3
    assert pkg["manifest"]["completeness"]["confirmed_asin_mismatch_count"] == 1


def test_worker_pool_runtime_scaling_backpressure_retry_and_rate_limit(unit_page: tuple[Page, str]) -> None:
    page, base_url = unit_page
    res = page.evaluate(
        """async (baseUrl) => {
          const { AsyncWorkerPool, POOL_STATE } = await import(`${baseUrl}/extension/src/background/worker-pool.js`);

          let activeNow = 0;
          let maxObservedAtPhase1 = 0;
          let maxObservedAtPhase2 = 0;
          let phase = 1;
          const attemptsByAsin = {};

          const pool = new AsyncWorkerPool({
            concurrency: 2,
            queueCapacity: 8,
            maxRequestsPerCollection: 200,
            maxRetries: 2,
            retryBaseDelayMs: 25,
            executeTaskFn: async (task) => {
              activeNow += 1;
              if (phase === 1 && activeNow > maxObservedAtPhase1) maxObservedAtPhase1 = activeNow;
              if (phase === 2 && activeNow > maxObservedAtPhase2) maxObservedAtPhase2 = activeNow;

              attemptsByAsin[task.asin] = (attemptsByAsin[task.asin] || 0) + 1;
              await new Promise((r) => setTimeout(r, 35));
              activeNow -= 1;

              if (task.asin === 'B0TEST0003' && attemptsByAsin[task.asin] === 1) {
                return { ok: false, restricted: false, transient: true, httpStatus: 502, errorReason: 'HTTP 502' };
              }
              return { ok: true, restricted: false, httpStatus: 200, responseBytes: 1024 };
            },
          });

          const tasks = Array.from({ length: 28 }, (_, i) => ({
            taskId: `t_${i + 1}`,
            asin: `B0TEST${String(i + 1).padStart(4, '0')}`,
          }));

          let backpressureWaits = 0;
          pool.start();
          let idx = 0;
          while (idx < tasks.length) {
            if (pool.currentQueueLoad >= pool.queueCapacity) {
              backpressureWaits += 1;
              await pool.waitForBackpressureRelief();
            }
            const slots = Math.max(1, pool.queueCapacity - pool.currentQueueLoad);
            pool.enqueueMany(tasks.slice(idx, idx + slots));
            idx += slots;

            if (idx >= 10 && phase === 1) {
              phase = 2;
              pool.setConcurrency(12);
              pool.updateConfig({ queueCapacity: 50 });
            }
          }

          await new Promise((r) => setTimeout(r, 45));
          pool.setConcurrency(3);
          await pool.waitForIdle();
          const finalStats = pool.getStats();

          let rateLimitPaused = false;
          let callCountOn429Task = 0;
          const rlPool = new AsyncWorkerPool({
            concurrency: 4,
            maxRetries: 3,
            executeTaskFn: async (task) => {
              if (task.asin === 'B0RL000002') {
                callCountOn429Task += 1;
                return {
                  ok: false,
                  restricted: true,
                  accessSignal: 'HTTP_429',
                  httpStatus: 429,
                  errorReason: 'HTTP 429 Too Many Requests',
                };
              }
              await new Promise((r) => setTimeout(r, 30));
              return { ok: true, restricted: false, httpStatus: 200 };
            },
            onAccessRestricted: async () => {
              rateLimitPaused = true;
            },
          });

          rlPool.enqueueMany([
            { taskId: 'rl1', asin: 'B0RL000001' },
            { taskId: 'rl2', asin: 'B0RL000002' },
            { taskId: 'rl3', asin: 'B0RL000003' },
            { taskId: 'rl4', asin: 'B0RL000004' },
          ]);
          rlPool.start();
          await new Promise((r) => setTimeout(r, 90));
          const rlState = rlPool.state;
          const rlPending = rlPool.pendingCount;
          rlPool.stop();

          return {
            maxObservedAtPhase1,
            maxObservedAtPhase2,
            backpressureWaits,
            finalStats,
            retryAttemptsOnTask3: attemptsByAsin['B0TEST0003'],
            rateLimitPaused,
            rlState,
            rlPending,
            callCountOn429Task,
            expectedPausedConst: POOL_STATE.PAUSED_RATE_LIMIT,
          };
        }""",
        base_url,
    )

    assert res["maxObservedAtPhase1"] <= 2
    assert res["maxObservedAtPhase2"] >= 5
    assert res["backpressureWaits"] >= 1
    assert res["finalStats"]["completed"] == 28
    assert res["finalStats"]["failed"] == 0
    assert res["retryAttemptsOnTask3"] == 2
    assert res["rateLimitPaused"] is True
    assert res["rlState"] == res["expectedPausedConst"]
    assert res["callCountOn429Task"] == 1
    assert res["rlPending"] >= 1
