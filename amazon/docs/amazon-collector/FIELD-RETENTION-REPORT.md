# Báo cáo Các Trường Dữ liệu Đã Giữ Lại, Loại Bỏ và Lý Do (`FIELD-RETENTION-REPORT.md`)

Báo cáo này tổng hợp quyết định chuẩn hóa phạm vi thu thập của **Amazon Collector V1** theo nguyên tắc **Data Contract First**, dựa trên kết quả kiểm toán mã nguồn và toàn bộ database migrations (`PostgreSQL 001..134`, `ClickHouse 001..003`) của repository [`accnet/merch-research`](https://github.com/accnet/merch-research) (`HEAD: 819c6c555f8e38c2bc6697505a52215705e50f0c`).

---

## 1. Các Trường Đã Giữ Lại (31 Trường — Đủ 100% Cho Pipeline Best Sale Hiện Tại)

### 1.1. Listing Observation Fields (`ProductPayload` — 9 trường)

| Trường | Bắt buộc | Nơi sử dụng trong `merch-research` | Lý do giữ lại |
|---|---|---|---|
| `position` | Required | `PageMessage`, ClickHouse `product_observations`, `best_seller_asin_ranks`, `BestSellerService._build_organic_asin_rank_rows` | Tính vị trí xếp hạng organic `rank_score = (page - 1) * 48 + organic_pos` cho `SurgeBuilder`. |
| `asin` | Required | Khóa chính trên toàn bộ bảng `products`, `product_observations`, `best_seller_asin_ranks`, `asin_daily_signals`, `surge_list_items` | Định danh sản phẩm duy nhất (`^[A-Z0-9]{10}$`). |
| `title` | Required | `products.latest_title`, `make_title_hash`, `extract_niche_tokens` (`daily_signals.py`), `has_ip_risk` (`ip_terms.py`), UI `ProductCard` | Hiển thị, gom nhóm Niche Clusters, kiểm tra từ khóa bản quyền (IP Risk) và tìm kiếm. |
| `image_url` | Required | `products.latest_image_url`, `best_seller_asin_ranks`, `asin_daily_signals`, UI `ProductCard` | Ảnh thumbnail hiển thị trên danh sách Best Sale ngay cả trước khi detail hoàn tất. |
| `product_url` | Required | `products.latest_product_url`, `best_seller_asin_ranks`, ClickHouse `product_observations` | Đường dẫn chuẩn `https://www.amazon.com/dp/<ASIN>` mở trang sản phẩm trên Amazon. |
| `is_sponsored` | Required | `products.is_sponsored`, `best_seller_asin_ranks.is_sponsored`, `_build_organic_asin_rank_rows` | Bắt buộc để tách thẻ quảng cáo khỏi thuật toán biến động thứ hạng organic (`Rank Surge`). |
| `rating` | Optional | `products.latest_rating`, ClickHouse `product_observations`, `sales_estimator.py`, UI `ProductCard` | Hệ số chất lượng sản phẩm trong ước tính doanh số và hiển thị UI (ràng buộc `null` khi `review_count <= 0` theo Migration `061`). |
| `review_count` | Optional | `products.latest_review_count`, ClickHouse `product_observations`, `best_sellers_filters.py`, `sales_estimator.py` | Bộ lọc `min_reviews`/`max_reviews` trên Dashboard Best Sale và tín hiệu vận tốc review. |
| `bought_past_month` | Optional | `PageMessage`, `products.latest_bought_past_month`, ClickHouse `product_observations`, `sales_estimator.py` | Đóng vai trò sàn doanh số thực tế (`bought_past_month_floor`) trong `sales_estimator.py` và hiển thị badge trên `BestSaleDetailPage.tsx`. Đã chuẩn hóa sang **số nguyên** (`200`, `1000`) thay vì chuỗi thô. |

### 1.2. Detail Enrichment Fields (`ProductDetailRecord` — 14 trường)

| Trường | Bắt buộc | Nơi sử dụng trong `merch-research` | Lý do giữ lại |
|---|---|---|---|
| `asin` | Required | `crawl_details.update_db`, `products`, `product_bsr_history`, `product_review_history` | Khóa đối chiếu bản ghi sản phẩm thuộc phiên hiện tại. |
| `confirmed_asin` | Required | Tầng kiểm chứng toàn vẹn trước khi gọi `update_db` | Ngăn chặn lỗi Amazon redirect biến thể màu/size hoặc lỗi cache làm ghi nhầm BSR/ảnh của ASIN khác vào ASIN đang quét. |
| `captured_at` | Required | `products.details_updated_at`, `product_bsr_history.captured_at`, `product_review_history.captured_at` | Bảo toàn đúng mốc thời gian quan sát thực tế cho chuỗi thời gian BSR/Review và TTL 24h/48h. |
| `detail_status` | Required | `crawl_details._track_detail_result`, `products.crawl_status` | Phân biệt rõ `"ok"`, `"not_found"` (`crawl_status = 'not_found'`), `"empty_detail"`, `"asin_mismatch"`, `"blocked"`, `"timeout"`. |
| `error_type` | Optional | `detail_crawl_failures.error_type` | Tương thích bảng theo dõi lỗi detail (`http_404`, `dog_page`, `timeout`, `rate_limit`, `blocked_captcha`, ...). |
| `http_status` | Optional | `detail_crawl_failures.status_code` | Lưu mã HTTP phục vụ phân loại lỗi `404` vs `429`/`503`. |
| `date_first_available` | Optional | `products.date_first_available` (`DATE`), `new_top.py`, `daily_signals.py`, `sales_estimator.py` | Tính tuổi sản phẩm (`age_days`), phân loại **New Winners (`<=90d`)** và **Early Breakouts (`<=365d`)**. Chuẩn hóa cứng sang `YYYY-MM-DD`, cập nhật write-once. |
| `bsr_rank` | Optional | `products.latest_bsr_rank`, `product_bsr_history.bsr_rank`, `merch_bsr.py`, `sales_estimator.py`, `BSRChart` | Trường P0 cốt lõi để tính doanh số, lọc khoảng BSR và vẽ biểu đồ lịch sử BSR. |
| `bsr_category` | Optional | `products.latest_bsr_category`, `product_bsr_history.category`, `merch_bsr.py`, `bsr_category_classifier.py` | Xác định danh mục gốc (`Clothing, Shoes & Jewelry`, ...) để quy đổi đường cong BSR -> doanh số. |
| `sub_bsrs` | Required (`[]`) | `products.latest_sub_bsrs` (`JSONB`), `merch_bsr.py` (`select_primary_merch_bsr`), `BestSaleDetailPage.tsx` | Bắt buộc để `merch_bsr.py` chọn BSR ngách Merch (`Men's Novelty T-Shirts`, ...) với `confidence = 1.0`. |
| `image_url` | Optional | `products.latest_image_url`, UI `ProductCard` & `BestSaleDetailPage` | Nâng cấp ảnh sản phẩm từ thumbnail SERP lên ảnh chính độ phân giải cao nhất của `#landingImage`. |
| `artwork_url` | Optional | `products.latest_artwork_url` (`038_product_artwork_url.sql`), `apps/artwork/` (Artwork Cleaner & 4K Upscaler) | Cung cấp URL file thiết kế `.png` gốc trên `https://m.media-amazon.com/images/I/...` (tách từ URL composite `_CLa\|w,h\|<id>.png\|`). |
| `rating` | Optional | `products.latest_rating`, `product_review_history.rating` | Làm mới điểm đánh giá từ trang chi tiết (kèm quy tắc chống phantom rating). |
| `review_count` | Optional | `products.latest_review_count`, `product_review_history.review_count`, `products.review_updated_at` | Ghi chuỗi lịch sử tăng trưởng số lượng review theo ngày. |

### 1.3. Collection & Snapshot Metadata (`SessionManifest` & `PageMessage` — 8 nhóm trường)

Giữ lại đầy đủ các trường điều phối phiên của `PageMessage`, `crawl_jobs` và `best_seller_snapshots`:
- `crawl_job_id`, `source`, `marketplace` (`"US"`), `zipcode`, `crawl_time`, `crawl_profile_key`, `page_number`, `source_url`, `status` / `collection_status`, `error` / `error_summary`, `pages_planned`, `page_start`, `page_end`, và khối `completeness` (`pages_total`, `pages_succeeded`, `pages_failed`, `missing_page_numbers`, `row_count`, `unique_asins`, `unique_titles`, `repeat_rate_rows`, `repeat_rate_asins`, `is_complete_snapshot`).

---

## 2. Các Trường Đã Loại Bỏ Khỏi V1 Và Lý Do Xác Thực Từ Backend

Toàn bộ các trường dưới đây từng xuất hiện trong bản PoC V0 hoặc các yêu cầu nghiên cứu tổng quát nhưng đã được chứng minh **không có cột lưu trữ và không có module nào sử dụng** trong pipeline Amazon Best Sale của `merch-research`:

| Trường / Dữ liệu đã loại bỏ | Bằng chứng từ mã nguồn `accnet/merch-research` | Quyết định trong V1 |
|---|---|---|
| **`parent_asin`** | Không tồn tại cột `parent_asin` trong bất kỳ migration PostgreSQL (`001..134`) hay ClickHouse (`001..003`) nào; `detail_parser.py` không parse twister `parentAsin`. | **Loại bỏ hoàn toàn** khỏi parser, IndexedDB và schema xuất. |
| **`brand`** | Không tồn tại cột `brand` trong bảng `products` hay `best_seller_asin_ranks`. Kiểm tra bản quyền dùng `apps/best_sellers/ip_terms.py` quét trên `title`, không dùng `brand`. | **Loại bỏ hoàn toàn** (chỉ giữ logic nhận diện thẻ `<h2>` brand không gắn link trên SERP để tránh lấy nhầm làm `title`). |
| **`product_type`** | Không tồn tại cột `product_type` trong DB; phân loại áo/ngách của backend dựa vào `bsr_category`, `sub_bsrs` (`bsr_category_classifier.py`) và hậu tố `title`. | **Loại bỏ hoàn toàn**. |
| **`category_hierarchy` (Full Breadcrumbs)** | Backend không lưu mảng breadcrumbs `#wayfinding-breadcrumbs_feature_div`; chỉ sử dụng `bsr_category` và `sub_bsrs`. | **Loại bỏ hoàn toàn**. |
| **`hi_res_image_urls` (Full Image Gallery)** | Backend không có bảng hay cột lưu gallery nhiều ảnh (`PT01`, `PT02`, size chart); chỉ lưu duy nhất 1 `latest_image_url` và 1 `latest_artwork_url`. | **Loại bỏ hoàn toàn** (giảm mạnh kích thước JSON/IndexedDB và loại bỏ trùng lặp ảnh preview). |
| **`price` & `currency`** | Không có cột `price` trong `products`, `product_observations` hay `ProductPayload`. Trong `apps/shared/sales_estimator.py`, doanh thu ước tính dùng hằng số cố định `avg_price: float = 19.99`. | **Loại bỏ hoàn toàn**. |
| **`bought_in_past_month` dạng chuỗi thô** (`"200+ bought in past month"`) | `ProductPayload.bought_past_month` (`contracts.py`) và `products.latest_bought_past_month` (`057_add_bought_past_month.sql`) có kiểu **`INTEGER`**, không lưu chuỗi văn bản. | **Thay thế hoàn toàn** bằng trường số nguyên `bought_past_month`. |
| **`search_keyword` & `listing_category` tự đặt** | `PageMessage` không có 2 trường này; backend phân loại ngữ cảnh crawl qua `crawl_profile_key` và `source_url`. | **Loại bỏ hoàn toàn**. |
| **`bsr_raw_string`** (`"#4,820 in Clothing..."`) | Backend chỉ lưu `bsr_rank` (`INT`), `bsr_category` (`TEXT`) và `sub_bsrs` (`JSONB`). | **Loại bỏ hoàn toàn**. |
| **Variations, Bullet Points, Descriptions, Review Text, Seller Info** | Không sử dụng trong bất kỳ bảng hoặc giao diện Best Sale nào. | **Không thu thập, không lưu trữ**. |
| **Raw HTML sau khi parse & File ảnh nhị phân** | Tốn bộ nhớ RAM/IndexedDB và băng thông mạng không cần thiết; tải ảnh gốc thuộc trách nhiệm của `apps/artwork/artwork_worker.py` phía server. | **Giải phóng chuỗi HTML ngay lập tức sau `DOMParser`; tuyệt đối không tải file ảnh (`0` image requests ở chế độ SW Fetch)**. |

### Loại bỏ Toggles UI Không Hợp Lệ
- Đã gỡ bỏ 2 công tắc **`Collect BSR`** và **`Collect High-Res Gallery`** khỏi Side Panel:
  - `BSR`, `Date First Available`, `Image URL`, `Artwork URL`, `Rating`, `Review Count` là dữ liệu bắt buộc của pipeline Best Sale -> luôn khóa bật (**Contract Locked**), không cho phép tắt tùy ý.
  - Gallery nhiều ảnh đã bị loại bỏ -> không hiển thị cài đặt dư thừa trên giao diện.

---

## 3. Các Trường Do Backend Tính Toán — Không Thực Hiện Trong Extension

Để đảm bảo nguyên tắc **Single Source of Truth** và tránh lệch công thức giữa trình duyệt và server khi backend nâng cấp thuật toán (ví dụ nâng cấp `SurgeBuilder` từ `v3` lên `v4`):

1. **`Merch BSR` (`latest_merch_bsr_rank`, `latest_merch_bsr_category`, `latest_merch_bsr_source`, `latest_merch_bsr_confidence`)** -> Do `apps/best_sellers/merch_bsr.py` tính từ `bsr_rank`, `bsr_category`, `sub_bsrs`.
2. **`bsr_category_verdict`** -> Do `apps/best_sellers/bsr_category_classifier.py` phân loại.
3. **`Sales Estimate` & `Monthly Revenue`** -> Do `apps/shared/sales_estimator.py` tính.
4. **`Organic Continuous Rank Score`** -> Do `BestSellerService._build_organic_asin_rank_rows()` tính trên toàn bộ tập trang của snapshot.
5. **`Rank Surge` (`surge_score`, `score_v3`, `classification`)** -> Do `apps/best_sellers/surge_builder.py` tính từ chuỗi lịch sử nhiều ngày.
6. **`Daily Signals` (`unified_state`, `breakout_score`, `evergreen_score`, `niche_key`)** -> Do `apps/best_sellers/daily_signals.py` & `niche_clusters.py` tính.
7. **`title_hash` & `ip_risk`** -> Do `apps/ingest_worker/core.py` và `apps/best_sellers/ip_terms.py` tính.

---

## 4. Tác động Tối ưu Hóa Dữ liệu Đạt Được

- **Giảm ~58% kích thước bản ghi mỗi sản phẩm** trong IndexedDB và JSON xuất nhờ loại bỏ mảng `hiResImageUrls`, `categoryHierarchy`, `appearances[]` lồng trong `products`, chuỗi `raw` BSR và các trường metadata dư thừa.
- **Tách biệt 100% dữ liệu vận hành**: 5 object stores vận hành (`collection_jobs`, `task_queue`, `request_logs`, `benchmark_results`, `extension_settings`) tách rời hoàn toàn khỏi 3 object stores dữ liệu contract (`products`, `page_messages`, `session_details`).
- **Tương thích trực tiếp (Zero-Translation Schema)**: Gói xuất JSON đi qua kiểm tra `additionalProperties: false` của JSON Schema và nạp thẳng vào `apps.shared.contracts.PageMessage.model_validate()` mà không cần bước lọc bỏ trường thừa.
