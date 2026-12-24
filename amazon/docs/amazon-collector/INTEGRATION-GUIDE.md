# Integration Guide for `accnet/merch-research` (`INTEGRATION-GUIDE.md`)

Tài liệu này hướng dẫn tích hợp gói dữ liệu chuẩn hóa từ **Amazon Collector V1** vào pipeline **Amazon Best Sale** hiện tại của [`accnet/merch-research`](https://github.com/accnet/merch-research) **mà không cần thay đổi schema PostgreSQL, ClickHouse hay thuật toán phân tích hiện có**.

> [!IMPORTANT]
> Trong giai đoạn V1 hiện tại, Amazon Collector hoạt động độc lập (chưa bật đồng bộ mạng trực tiếp sang backend production) và xuất ra 2 định dạng chuẩn hóa đã kiểm chứng tương thích 1:1 với `merch-research`:
> 1. **Normalized Best Sale Export Package (`<crawl_job_id>_package.json`)** tuân thủ `schemas/amazon-best-sale-export.v1.schema.json`.
> 2. **Best Seller Snapshot CSV (`amazon_bestsellers_YYYYMMDD.csv` / `amazon_newarrivals90_YYYYMMDD.csv`)** tương thích trực tiếp với `BestSellerService.load_rows()`.

---

## 1. Kiến trúc Tích hợp Tổng thể (3 Luồng Tiếp Nhận)

```mermaid
flowchart TD
  EXT["Amazon Collector V1\n(Chrome MV3 Side Panel)"]
  JSON["<crawl_job_id>_package.json\n{ manifest, page_messages, detail_records }"]
  CSV["amazon_bestsellers_YYYYMMDD.csv\n(13-column UTF-8-SIG CSV)"]

  EXT -->|"Package JSON"| JSON
  EXT -->|"Snapshot CSV"| CSV

  GATE{"manifest.completeness\n.is_complete_snapshot == true?"}
  JSON --> GATE

  REDIS["Redis Stream: crawl:pages\n(apps.shared.contracts.PageMessage)"]
  IW["apps/ingest_worker/run_worker.py\n-> PostgreSQL (products, crawl_jobs, crawl_pages,\nproduct_profile_stats) + ClickHouse (product_observations)"]

  DET["Detail Adapter -> crawl_details.update_db()\n-> PostgreSQL (products, product_bsr_history,\nproduct_review_history, detail_crawl_failures)\n+ build_merch_bsr_fields()"]

  BSS["apps/crawler/output/amazon_bestsellers_YYYYMMDD.csv\n-> POST /api/best-sellers/sync?force=true\n-> best_seller_snapshots, best_seller_asin_ranks,\nsurge_list_items, asin_daily_signals"]

  SKIP["Skip Snapshot Promotion\n(Tránh làm lệch Rank Surge baseline 9601.0;\nvẫn cho phép ingest page_messages & details hợp lệ)"]

  JSON -->|"1. page_messages[]"| REDIS --> IW
  JSON -->|"3. detail_records[]"| DET
  GATE -->|"Yes (+ best_sellers_main / best_sellers)"| BSS
  CSV --> BSS
  GATE -->|"No (partial / blocked / stopped)"| SKIP
```

---

## 2. Kiểm tra Cổng Toàn vẹn Phiên (`SnapshotCompleteness` Gate)

Trước khi nạp dữ liệu vào `merch-research`, tầng adapter phải đọc `package["manifest"]`:

1. **Kiểm tra phiên bản contract**:
   - `manifest.contract_id == "amazon-best-sale-collector-contract"`
   - `manifest.schema_version == "1.0.0"`
   - `manifest.marketplace == "US"`
2. **Quy tắc Gating bắt buộc cho Best Seller Snapshot (`best_seller_snapshots`)**:
   - `SurgeBuilder` (`apps/best_sellers/surge_builder.py`) gán điểm phạt `DEFAULT_BASELINE_SCORE = 9601.0` cho bất kỳ ASIN nào vắng mặt khỏi snapshot mới nhất.
   - Do đó, **chỉ** khi `manifest.completeness.is_complete_snapshot == true` (tức `collection_status == "success"`, `pages_failed == 0`, `missing_page_numbers == []`, `detail_pending_count == 0`, `row_count > 0`) và `manifest.crawl_profile_key in ("best_sellers_main", "best_sellers")` thì mới được phép ghi file `amazon_bestsellers_YYYYMMDD.csv` vào `apps/crawler/output/` và gọi `BestSellerService.sync_latest_snapshot()`.
   - Nếu `is_complete_snapshot == false` (ví dụ bị CAPTCHA ở trang 12/50 hoặc người dùng bấm Stop giữa chừng):
     - **Không** đồng bộ lên `best_seller_snapshots`.
     - **Vẫn an toàn** để nạp các trang thành công trong `page_messages[]` vào `ingest_worker` và các bản ghi `detail_status == "ok"` trong `detail_records[]` vào bảng `products` / `product_bsr_history`.

---

## 3. Luồng 1: Nạp `page_messages[]` vào `ingest_worker` (Redis Stream `crawl:pages`)

Mỗi phần tử trong `package["page_messages"]` đã khớp **100%** với `apps.shared.contracts.PageMessage` và `ProductPayload`.

### Cách 1A — Đẩy thẳng vào Redis Stream `crawl:pages` (Khuyến nghị, không sửa worker)

```python
import json
import redis
from apps.shared.contracts import PageMessage

def publish_package_pages_to_redis(package: dict, redis_url: str = "redis://localhost:6379/0") -> int:
    r = redis.Redis.from_url(redis_url, decode_responses=True)
    published = 0
    for raw_pm in package["page_messages"]:
        # Xác thực bằng đúng Pydantic contract hiện có của merch-research
        validated = PageMessage.model_validate(raw_pm)
        r.xadd("crawl:pages", {"payload": validated.model_dump_json()})
        published += 1
    return published
```

Khi `ingest_worker` tiêu thụ stream `crawl:pages`, hệ thống tự động:
- Tạo/cập nhật `crawl_jobs` và `crawl_pages` (với `source = "amazon_collector_ext"`, `zipcode`, `crawl_profile_key`, `pages_planned`, `page_start`, `page_end`).
- Upsert `products` (`latest_title`, `latest_image_url`, `latest_product_url`, `is_sponsored`, `latest_rating`, `latest_review_count`, `latest_bought_past_month`, `first_seen_at`, `last_seen_at`, `seen_count`).
- Cập nhật `product_profile_stats` và ghi lịch sử quan sát kèm `title_hash` vào ClickHouse `merch.product_observations`.

---

## 4. Luồng 2: Đồng bộ Daily Best Seller Snapshot (`BestSellerService`)

Khi `manifest.completeness.is_complete_snapshot is True`:

1. **Đối với `crawl_profile_key in ("best_sellers_main", "best_sellers")`**:
   - Sao chép file CSV xuất từ extension (`amazon_bestsellers_YYYYMMDD.csv`) vào thư mục `apps/crawler/output/amazon_bestsellers_YYYYMMDD.csv` (hoặc tái tạo trực tiếp từ `page_messages`).
   - Gọi endpoint đồng bộ hiện có của `merch-research`:
     ```bash
     curl -X POST "http://localhost:8000/api/best-sellers/sync?force=true"
     ```
     hoặc chạy CLI:
     ```bash
     python -m apps.api.run_best_seller_sync
     ```
2. **Đối với `crawl_profile_key == "newest_products"`**:
   - Extension tự động đặt tên file `amazon_newarrivals90_YYYYMMDD.csv`.
   - Khi đặt cùng thư mục `apps/crawler/output/` trong vòng `NEW_ARRIVALS_MAX_LAG = 12h` so với bản chụp chính, `BestSellerService.load_new_arrival_rows()` sẽ tự động ghép dữ liệu cho mục **New Winners (<=90d)** mà không làm nhiễu bảng xếp hạng Best Sellers chính.

---

## 5. Luồng 3: Nạp `detail_records[]` vào `products` & Lịch sử BSR / Reviews

Mỗi phần tử trong `package["detail_records"]` khớp trực tiếp với đầu ra của `detail_parser.py` và đầu vào của `apps/crawler/app/crawl_details.py :: update_db`:

```python
from datetime import date, datetime
from apps.best_sellers.merch_bsr import build_merch_bsr_fields

async def ingest_package_details(pool, package: dict) -> dict:
    source = package["manifest"]["source"][:32]  # VARCHAR(32) trên product_bsr_history.source
    stats = {"ok": 0, "not_found": 0, "skipped_invalid": 0}

    for rec in package["detail_records"]:
        asin = rec["asin"]
        status = rec["detail_status"]

        # 1. Chặn tuyệt đối trường hợp Amazon redirect biến thể sang ASIN khác
        if status == "asin_mismatch" or (rec["confirmed_asin"] and rec["confirmed_asin"] != asin):
            stats["skipped_invalid"] += 1
            continue

        # 2. Xử lý ASIN bị gỡ / 404 / Amazon Dogs page
        if status == "not_found":
            async with pool.acquire() as conn:
                await conn.execute(
                    "UPDATE products SET crawl_status = 'not_found', details_updated_at = $2 WHERE asin = $1",
                    asin,
                    datetime.fromisoformat(rec["captured_at"].replace("Z", "+00:00")),
                )
            stats["not_found"] += 1
            continue

        if status not in ("ok", "empty_detail"):
            stats["skipped_invalid"] += 1
            continue

        # 3. Tính toán Merch BSR bằng chính module chuẩn của backend
        merch_fields = build_merch_bsr_fields(
            main_rank=rec["bsr_rank"],
            main_category=rec["bsr_category"],
            sub_bsrs=rec["sub_bsrs"],
        )

        dfa_date = date.fromisoformat(rec["date_first_available"]) if rec["date_first_available"] else None
        captured_dt = datetime.fromisoformat(rec["captured_at"].replace("Z", "+00:00"))

        # Thực thi cùng câu lệnh UPSERT COALESCE write-once date_first_available như crawl_details.update_db()
        # và ghi product_bsr_history (source=source, captured_at=captured_dt) + product_review_history
        # ...
        stats["ok"] += 1

    return stats
```

### Bảo toàn Thời điểm Quan sát & Cơ chế Quét bù ASIN Cũ
- **Thời điểm quan sát (`captured_at`)**: Luôn truyền `rec["captured_at"]` vào `product_bsr_history.captured_at`, `product_review_history.captured_at` và `products.details_updated_at` để phản ánh chính xác thời điểm extension thu thập trên Amazon (không dùng `NOW()` lúc chạy script import muộn).
- **Write-once `date_first_available`**: Giữ nguyên `COALESCE(products.date_first_available, EXCLUDED.date_first_available)`.
- **Phân công với Playwright Detail Crawler**:
  - Amazon Collector V1 chỉ làm giàu detail cho các ASIN xuất hiện trong phiên Best Sale hiện tại -> khi các ASIN này vừa được cập nhật `details_updated_at`, truy vấn `get_target_asins()` của `run_detail_crawler.py` (vốn chỉ lấy ASIN có `details_updated_at IS NULL` hoặc quá hạn TTL 24h/48h) sẽ **tự động bỏ qua chúng**, không tốn tài nguyên quét trùng.
  - Các ASIN cũ từ những ngày trước đã rơi khỏi bảng xếp hạng Best Sale hiện tại sẽ tiếp tục do `run_detail_crawler.py` phía backend quét bù định kỳ theo lịch sẵn có.

---

## 6. Định hướng Giai đoạn 2 (HTTP Collector Endpoint)

Khi chuyển sang đồng bộ tự động (Phase 2), `merch-research` đã có sẵn mẫu thiết kế tại `apps/api/collector_routes.py` và `apps/api/collector_payload.py` (hiện đang phục vụ Etsy Ads Collector với cơ chế khóa idempotency theo package hash). Có thể bổ sung một route tương đồng `POST /api/collectors/amazon-best-sale/packages` nhận trực tiếp JSON theo `amazon-best-sale-export.v1.schema.json` và thực thi nguyên tử 3 luồng ở Mục 3–5.
