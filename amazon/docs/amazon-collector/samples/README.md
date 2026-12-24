# Sample Export Packages — Amazon Collector V1

These sample packages verify conformance with `docs/amazon-collector/schemas/amazon-best-sale-export.v1.schema.json` and direct compatibility with `accnet/merch-research`.

## 1. `valid-best-sellers-main/`
- **`crawl-best-sellers-main-20261224T060000Z-a1b2_package.json`**: Complete 2-page `best_sellers_main` session (`collection_status: "success"`, `is_complete_snapshot: true`) covering:
  - Duplicate ASIN (`B0POD00001`) appearing both as `is_sponsored: true` (position 1) and `is_sponsored: false` (position 2) in `page_messages`, while fetched **once** in `detail_records`.
  - Merch Apparel composite `_CLa|2140,2000|81Art....png|` URL in `image_url` paired with clean raw artwork layer `https://m.media-amazon.com/images/I/81Art....png` in `artwork_url`.
  - `.jpg`-only product (`B0POD00004`) where `image_url` is `.jpg` and `artwork_url` is `null` (never substituting a `.jpg` photo for `artwork_url`).
  - Fresh upload (`B0POD00005`) with `bsr_rank: null`, `review_count: null`, `rating: null`.
- **`amazon_bestsellers_20261224.csv`**: Exact 13-column snapshot CSV directly loadable by `apps/best_sellers/service.py :: BestSellerService.load_rows()`.

## 2. `partial-blocked-session/`
- **`crawl-best-sellers-20261224T061500Z-c3d4_package.json`**: Demonstrates safe handling when Amazon returns a CAPTCHA challenge on Page 2 of 3 (`collection_status: "blocked"`, `missing_page_numbers: [2, 3]`, `is_complete_snapshot: false`) plus a rejected cross-ASIN variation redirect (`detail_status: "asin_mismatch"`).
  - Downstream `ingest_worker` can safely ingest Page 1's valid `page_messages` and `B0POD00011`'s verified detail record, while `BestSellerService` skips promoting this incomplete session over a complete daily `best_seller_snapshots` baseline (`is_complete_snapshot == false`).
