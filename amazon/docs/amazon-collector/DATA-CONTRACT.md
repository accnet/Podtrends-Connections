# Amazon Collector V1 — Data Contract Specification (`DATA-CONTRACT.md`)

- **Contract ID**: `amazon-best-sale-collector-contract`
- **Contract Version**: `1.0.0`
- **Source of Truth**: `https://github.com/accnet/merch-research` (`HEAD: 819c6c555f8e38c2bc6697505a52215705e50f0c`)
- **Target Pipeline**: **Amazon Best Sale** (`apps/shared/contracts.py`, `apps/crawler/app/parser.py`, `apps/crawler/app/detail_parser.py`, `apps/crawler/app/crawl_details.py`, `apps/ingest_worker/`, `apps/best_sellers/`)

---

## 1. Nguyên tắc Thiết kế (Data Contract First)

1. **Phục vụ duy nhất pipeline Amazon Best Sale hiện tại**: Mọi trường dữ liệu thu thập đều phải ánh xạ trực tiếp vào contract, bảng dữ liệu hoặc bộ tính toán đang hoạt động của `merch-research`.
2. **Không thu thập dữ liệu phòng hờ**: Loại bỏ hoàn toàn `parent_asin`, `brand`, `product_type`, `category_hierarchy`, `price`/`currency`, `hi_res_image_urls` (gallery nhiều ảnh), mô tả, variations, review text và raw HTML sau khi parse.
3. **Không tính toán chỉ số phía Backend trong Extension**: Extension **không** tính `Merch BSR` (`select_primary_merch_bsr`), `Sales Estimate`, `Rank Surge` (`score_v3` / `v4`), `Daily Signals`, `Niche Key` hay `IP Risk`. Extension chỉ cung cấp dữ liệu quan sát thô đã chuẩn hóa kiểu dữ liệu và đơn vị.
4. **Tách biệt tuyệt đối Dữ liệu Sản phẩm và Metadata Vận hành**: Logs mạng (`request_logs`), hàng đợi worker (`task_queue`), trạng thái recovery và kết quả benchmark (`benchmark_results`) được giữ riêng trong các object stores nội bộ của extension, không trộn vào gói dữ liệu xuất sang backend.

---

## 2. Luồng Dữ liệu Backend Hiện Tại Đã Xác Minh

```mermaid
flowchart LR
  subgraph Collector["Amazon Collector V1 (Chrome MV3)"]
    LP["Listing Parser\n(SERP / Best Sale Grid)"]
    DP["Detail Parser\n(Offscreen DOMParser)"]
    PKG["Normalized Export Package\n(manifest + page_messages + snapshot CSV + details)"]
    LP --> PKG
    DP --> PKG
  end

  subgraph MerchResearch["merch-research Backend (Unmodified)"]
    PM["PageMessage & ProductPayload\n(apps/shared/contracts.py)"]
    IW["Ingest Worker\n(apps/ingest_worker/run_worker.py)"]
    BSS["BestSellerService.sync_latest_snapshot\n(apps/best_sellers/service.py)"]
    CD["crawl_details.update_db\n(apps/crawler/app/crawl_details.py)"]
    PG[("PostgreSQL\nproducts, crawl_jobs, crawl_pages,\nproduct_profile_stats, product_bsr_history,\nproduct_review_history, best_seller_snapshots,\nbest_seller_asin_ranks, detail_crawl_failures")]
    CH[("ClickHouse\nmerch.product_observations")]
    ENG["Analysis Engine\n(merch_bsr, SurgeBuilder v4,\nDailySignalsBuilder, NicheClusters,\nsales_estimator)"]
    UI["Dashboard Best Sale\n(/best-sale & /best-sale/[asin])"]
  end

  PKG -->|"page_messages[]"| PM --> IW
  IW --> PG
  IW --> CH
  PKG -->|"bestsellers_snapshot.csv"| BSS --> PG
  PKG -->|"detail_records[]"| CD --> PG
  PG --> ENG --> UI
```

---

## 3. Đặc tả Chi tiết Từng Thực thể trong Contract

### 3.1. `SessionManifest` (Collection Metadata & Snapshot Completeness)

Tương thích trực tiếp với bảng `crawl_jobs`, `best_seller_snapshots` và cơ chế kiểm tra tính toàn vẹn phiên thu thập.

| Trường (`extension`) | Kiểu dữ liệu | Bắt buộc | Ràng buộc & Ngữ nghĩa |
|---|---|---|---|
| `schema_version` | `string` | Required | Cố định `"1.0.0"`. |
| `contract_id` | `string` | Required | Cố định `"amazon-best-sale-collector-contract"`. |
| `crawl_job_id` | `string` | Required | Định danh phiên duy nhất, format `crawl-<profile_slug>-YYYYMMDDTHHMMSSZ` (khớp `crawl_50_pages.py` và `PageMessage.crawl_job_id`). |
| `source` | `string` | Required | Mặc định `"amazon_collector_ext"` (tối đa 32 ký tự để tương thích `product_bsr_history.source VARCHAR(32)` và `crawl_jobs.source`). |
| `marketplace` | `string` | Required | Cố định `"US"` (`amazon.com`). |
| `zipcode` | `string` | Required | Zipcode giao hàng US đang áp dụng trên phiên trình duyệt (tự động đọc từ `#glow-ingress-line2` trên DOM Amazon nếu có, hoặc cấu hình mặc định `"93210"` / `"10001"`). |
| `crawl_profile_key` | `string` | Required | Một trong `["best_sellers_main", "best_sellers", "newest_products", "unknown", "mixed"]` — tuân thủ đúng `apps/shared/crawl_profiles.py` (`infer_crawl_profile`). |
| `source_url` | `string` | Required | URL trang bắt đầu của phiên thu thập. |
| `started_at` | `string` | Required | ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`) khi bắt đầu phiên. |
| `finished_at` | `string \| null` | Required | ISO-8601 UTC timestamp khi kết thúc/xuất phiên (`null` nếu đang chạy). |
| `collection_status` | `string` | Required | Một trong `["running", "success", "partial", "blocked", "stopped", "failed"]` (ánh xạ trực tiếp vào `crawl_jobs.status`). |
| `stop_reason` | `string` | Required | Chuỗi mã lý do kết thúc (`""` hoặc mã chuẩn như `"MAX_PAGES_REACHED"`, `"NO_NEXT_PAGE"`, `"ACCESS_RESTRICTED"`, `"USER_STOPPED"`). |
| `error_summary` | `string` | Required | Chuỗi mô tả lỗi cấp phiên (`""` nếu không có lỗi). |
| `page_start` | `integer` | Required | Trang bắt đầu theo kế hoạch (`>= 1`). |
| `page_end` | `integer` | Required | Trang kết thúc mục tiêu (`>= page_start`). |
| `pages_planned` | `integer` | Required | Tổng số trang dự kiến (`page_end - page_start + 1`, `>= 1`). |
| `completeness` | `object` | Required | Khối xác nhận tính đầy đủ của Best Sale snapshot (xem Mục 3.2). |

### 3.2. `SnapshotCompleteness` (Xác nhận tính đầy đủ của Best Sale Snapshot)

Đảm bảo `BestSellerService.sync_latest_snapshot()` và `SurgeBuilder` không tính toán sai `DEFAULT_BASELINE_SCORE = 9601.0` trên một phiên thu thập bị đứt quãng:

| Trường | Kiểu | Ý nghĩa & Công thức chuẩn `merch-research` |
|---|---|---|
| `pages_total` | `integer` | Tổng số trang thực tế đã quét (`len(page_messages)`). |
| `pages_succeeded` | `integer` | Số trang có `status === "success"`. |
| `pages_failed` | `integer` | Số trang có `status` thuộc `["blocked", "error", "empty"]`. |
| `collected_page_numbers` | `integer[]` | Danh sách số trang đã thu thập thành công (sắp xếp tăng dần). |
| `missing_page_numbers` | `integer[]` | Các trang nằm trong `[page_start..page_end]` chưa thu thập thành công. |
| `row_count` | `integer` | Tổng số dòng listing hợp lệ trong phiên (gồm cả organic, sponsored và ASIN lặp). |
| `organic_row_count` | `integer` | Số dòng listing có `is_sponsored === false`. |
| `sponsored_row_count` | `integer` | Số dòng listing có `is_sponsored === true`. |
| `unique_asins` | `integer` | Số lượng ASIN duy nhất xuất hiện trong phiên. |
| `unique_titles` | `integer` | Số lượng `title` không rỗng duy nhất trong phiên. |
| `repeat_rate_rows` | `number` | `round((row_count - unique_asins) / row_count, 4)` (khớp chính xác `BestSellerService._build_snapshot`). |
| `repeat_rate_asins` | `number` | `round(repeated_asin_count / unique_asins, 4)` (tỷ lệ ASIN xuất hiện `> 1` lần). |
| `detail_target_count` | `integer` | Tổng số ASIN duy nhất thuộc phiên được đưa vào hàng đợi detail (`=== unique_asins`). |
| `detail_completed_count` | `integer` | Số ASIN đã hoàn tất thu thập trang chi tiết (`detail_status === "ok"`). |
| `detail_failed_count` | `integer` | Số ASIN lỗi khi tải trang chi tiết (`not_found`, `timeout`, `blocked`, `error`, `asin_mismatch`). |
| `detail_pending_count` | `integer` | Số ASIN chưa hoàn tất thu thập chi tiết tại thời điểm xuất. |
| `confirmed_asin_mismatch_count` | `integer` | Số trang chi tiết trả về `confirmed_asin !== asin` (bị chặn ghi để chống nhiễm bẩn dữ liệu). |
| `is_complete_snapshot` | `boolean` | `true` khi và chỉ khi `collection_status === "success"`, `pages_failed === 0`, `missing_page_numbers.length === 0` và `detail_pending_count === 0`. |

---

### 3.3. `PageMessage` & `ProductPayload` (Listing Observation Contract)

Khớp **100% tên trường, alias và kiểu dữ liệu** với `apps/shared/contracts.py`:

#### `PageMessage`
| Trường | Kiểu | Required | Quy định giá trị |
|---|---|---|---|
| `crawl_job_id` | `string` | Required | Trùng với `SessionManifest.crawl_job_id`. |
| `crawl_time` | `string` | Required | ISO-8601 UTC timestamp tại thời điểm đọc xong DOM trang danh sách đó. |
| `source` | `string` | Required | `"amazon_collector_ext"`. |
| `zipcode` | `string` | Required | Chuỗi US zipcode (ví dụ `"93210"` hoặc `"10001"`). Không để `null` (`""` nếu không xác định được). |
| `page_number` | `integer` | Required | Số thứ tự trang (`>= 1`). |
| `source_url` | `string` | Required | URL đầy đủ của trang danh sách vừa đọc. |
| `crawl_profile_key` | `string` | Required | `"best_sellers_main"` \| `"best_sellers"` \| `"newest_products"` \| `"unknown"` \| `"mixed"`. |
| `status` | `string` | Required | `"success"` \| `"empty"` \| `"blocked"` \| `"error"`. |
| `error` | `string` | Required | `""` khi `status === "success"`, ngược lại ghi rõ thông điệp lỗi. |
| `items` | `ProductPayload[]` | Required | Mảng các sản phẩm hợp lệ trên trang theo đúng thứ tự xuất hiện (`[]` nếu trang lỗi/rỗng). |
| `pages_planned` | `integer \| null` | Optional | Tổng số trang dự kiến của phiên. |
| `page_start` | `integer \| null` | Optional | Trang bắt đầu của phiên. |
| `page_end` | `integer \| null` | Optional | Trang kết thúc của phiên. |

#### `ProductPayload` (Mỗi phần tử trong `PageMessage.items`)
| Trường | Kiểu | Required | Quy tắc chuẩn hóa theo `apps/crawler/app/parser.py` & Migration `061` |
|---|---|---|---|
| `position` | `integer \| null` | Required | Vị trí xuất hiện 1-based (`1, 2, ...`) của thẻ sản phẩm hợp lệ trên trang hiện tại. |
| `asin` | `string` | Required | Mã ASIN 10 ký tự in hoa (`^[A-Z0-9]{10}$`). Thẻ không có ASIN hợp lệ bị loại bỏ. |
| `title` | `string` | Required | Tiêu đề sản phẩm đã chuẩn hóa khoảng trắng. Ưu tiên tiêu đề gắn link sản phẩm (`a h2` / `h2[aria-label]`); nếu tiêu đề chung chung (`"T-Shirt"`, `"Hoodie"`, ...) hoặc bị cắt ngắn mà `img.s-image[alt]` chứa đầy đủ hơn (`len(alt) >= len(title) + 12`), dùng `alt` theo đúng logic `parser.py`. |
| `image_url` | `string` | Required | URL ảnh thumbnail trên thẻ danh sách (`""` nếu thiếu). |
| `product_url` | `string` | Required | URL tuyệt đối chuẩn hóa `https://www.amazon.com/dp/<ASIN>` (không trỏ vào `/sspa/click` để tránh phát sinh click quảng cáo; cờ quảng cáo đã lưu riêng ở `is_sponsored`). |
| `is_sponsored` | `boolean` | Required | `true` nếu phát hiện nhãn/class quảng cáo hoặc link gốc chứa `/sspa/click`, `/gp/slredirect/`, `picassoRedirect`, `sp_csd=`; ngược lại `false`. |
| `rating` | `number \| null` | Optional | Điểm sao `0.0 – 5.0` làm tròn 1 chữ số thập phân. **Quy tắc bắt buộc (Migration 061)**: nếu `review_count === null` hoặc `review_count <= 0` thì `rating` **bắt buộc phải là `null`**. |
| `review_count` | `integer \| null` | Optional | Số lượng đánh giá nguyên không âm (hỗ trợ giải mã `"1,420"` -> `1420`, `"1.4K"` -> `1400`; `null` nếu sản phẩm chưa có đánh giá). |
| `bought_past_month` | `integer \| null` | Optional | Số nguyên ngưỡng dưới trích từ badge `"X+ bought in past month"` (ví dụ `"200+ bought in past month"` -> `200`, `"1K+ bought in past month"` -> `1000`; `null` nếu không có badge). |

---

### 3.4. `ProductDetailRecord` (Detail Enrichment Contract)

Khớp **100% ngữ nghĩa và quy tắc trích xuất** với `apps/crawler/app/detail_parser.py` và `apps/crawler/app/crawl_details.py` (`update_db`):

| Trường | Kiểu | Required | Quy tắc chuẩn hóa theo `detail_parser.py` & `crawl_details.py` |
|---|---|---|---|
| `asin` | `string` | Required | ASIN mục tiêu từ phiên Best Sale hiện tại (`^[A-Z0-9]{10}$`). |
| `confirmed_asin` | `string \| null` | Required | ASIN trích xuất thực tế từ DOM trang chi tiết (`input#ASIN`, canonical `/dp/<ASIN>`, bảng thông số). Dùng để kiểm chứng `confirmed_asin === asin`. Nếu khác `asin` thì đánh dấu `detail_status = "asin_mismatch"` và **không** gộp dữ liệu sai vào sản phẩm. |
| `captured_at` | `string` | Required | ISO-8601 UTC timestamp thời điểm quan sát trang chi tiết (dùng cho `product_bsr_history.captured_at`, `product_review_history.captured_at`, `products.details_updated_at`). |
| `detail_status` | `string` | Required | `"ok"` \| `"not_found"` \| `"empty_detail"` \| `"blocked"` \| `"timeout"` \| `"asin_mismatch"` \| `"error"`. |
| `error_type` | `string \| null` | Optional | `null` khi `"ok"`; hoặc mã lỗi tương thích `detail_crawl_failures.error_type`: `"http_404"`, `"dog_page"`, `"empty_detail"`, `"timeout"`, `"rate_limit"`, `"blocked_captcha"`, `"asin_mismatch"`, `"network_error"`. |
| `http_status` | `integer \| null` | Optional | Mã HTTP phản hồi (`200`, `404`, `429`, `503`, hoặc `null` nếu lỗi mạng/timeout). |
| `date_first_available` | `string \| null` | Optional | Chuỗi ngày chuẩn ISO **`YYYY-MM-DD`** (tương thích cột PostgreSQL `DATE`); `null` nếu không tồn tại trên trang. |
| `bsr_rank` | `integer \| null` | Optional | Thứ hạng BSR danh mục chính (`integer > 0`); `null` nếu sản phẩm chưa có BSR. |
| `bsr_category` | `string \| null` | Optional | Tên danh mục BSR chính (ví dụ `"Clothing, Shoes & Jewelry"`); `null` nếu không có. |
| `sub_bsrs` | `SubBsrItem[]` | Required | Mảng `[{"category": string, "rank": integer}, ...]` (`rank > 0`, `category` không rỗng). Mặc định `[]` nếu không có BSR phụ. |
| `image_url` | `string \| null` | Optional | URL ảnh sản phẩm chính chất lượng cao nhất trên `#landingImage` / `#imgTagWrapperId img` theo thứ tự: `data-old-hires` -> ảnh có diện tích `width * height` lớn nhất trong `data-a-dynamic-image` -> `src`. |
| `artwork_url` | `string \| null` | Optional | **Chỉ nhận URL ảnh artwork `.png` chuẩn trên `https://m.media-amazon.com/images/I/...`** theo đúng thuật toán `_normalize_artwork_url` của `detail_parser.py` (xem Mục 4). Nếu không trích xuất được file `.png` hợp lệ thì bắt buộc là **`null`** (tuyệt đối không gán ảnh `.jpg` mockup hay URL resize tùy tiện). |
| `rating` | `number \| null` | Optional | Điểm đánh giá `0.0 – 5.0` (1 chữ số thập phân). **Bắt buộc `null` nếu `review_count === null` hoặc `review_count <= 0`**. |
| `review_count` | `integer \| null` | Optional | Tổng số lượt đánh giá (`integer >= 0` hoặc `null`). |

---

## 4. Quy tắc Phân biệt `image_url` và `artwork_url` (Bảo toàn 100% logic `merch-research`)

Theo `apps/crawler/app/detail_parser.py` và `migrations/postgres/038_product_artwork_url.sql`:

1. **`image_url` (Ảnh hiển thị sản phẩm / Mockup)**:
   - Là ảnh sản phẩm hoàn chỉnh hiển thị trên trang Amazon (áo thun kèm nền/mẫu, thường là `.jpg` hoặc URL composite `_CLa|...|..._AC_SL1500_.png`).
   - Được Dashboard Best Sale (`ProductCard.tsx`, `BestSaleDetailPage.tsx`) dùng để hiển thị thumbnail sản phẩm.
2. **`artwork_url` (File thiết kế đồ họa `.png` gốc phục vụ Artwork Pipeline / 4K Upscaler)**:
   - Được `apps/artwork/` và `ArtworkDownloadButton` sử dụng để tải lớp artwork gốc của Merch.
   - Thuật toán trích xuất bắt buộc trên các ứng viên của `#landingImage` (`data-old-hires`, các URL trong `data-a-dynamic-image` sắp giảm dần theo `w * h`, và `src`):
     - Chỉ chấp nhận URL có giao thức `https`, host đúng bằng `m.media-amazon.com` và đường dẫn bắt đầu bằng `/images/I/`.
     - Giải mã URL (`decodeURIComponent`), thay `\_` thành `_`:
       1. Nếu khớp mẫu composite Merch `\|\d+,\d+\|([A-Za-z0-9_+\-]+\.png)\|` (ví dụ `..._CLa|2140,2000|91uvjObmBxL.png|0,0,2140,2000...`), trích xuất lớp thiết kế gốc: `https://m.media-amazon.com/images/I/91uvjObmBxL.png`.
       2. Nếu không, kiểm tra mẫu `/images/I/([A-Za-z0-9_+\-]+\.png)` -> trả về `https://m.media-amazon.com/images/I/<file.png>`.
       3. Nếu đường dẫn gốc đã khớp chính xác `^/images/I/[A-Za-z0-9_+\-]+\.png$` (không query, không fragment) -> giữ nguyên.
       4. Mọi trường hợp còn lại (ví dụ ảnh `.jpg`, `.webp`, host khác): trả về **`null`**.

---

## 5. Quy tắc Cập nhật theo Phiên (Session Update Rules)

1. **Phạm vi phiên (`Session-Scoped Queue`)**:
   - Hàng đợi detail (`task_queue`) chỉ nhận các ASIN xuất hiện trên các trang danh sách thuộc `crawl_job_id` hiện tại.
   - Các ASIN cũ lưu trong IndexedDB từ phiên trước nhưng không xuất hiện trong phiên hiện tại **tuyệt đối không** được đẩy vào `task_queue` và không xuất ra gói dữ liệu của phiên hiện tại.
2. **ASIN mới**:
   - Tạo bản ghi `products` với `first_seen_at = crawl_time`, thu thập đầy đủ các trường listing và detail theo contract.
3. **ASIN đã tồn tại trong IndexedDB và xuất hiện lại ở phiên mới**:
   - Bảo toàn `first_seen_at` và `date_first_available` đã biết (`COALESCE(existing.date_first_available, incoming.date_first_available)` — khớp chính xác SQL trong `crawl_details.py`).
   - Fetch detail **1 lần trong phiên mới** để cập nhật `bsr_rank`, `bsr_category`, `sub_bsrs`, `rating`, `review_count`, `bought_past_month`, `image_url`, `artwork_url`, `details_updated_at`, `last_seen_at`.
4. **ASIN trùng lặp nhiều lần trong cùng một phiên**:
   - Chỉ tạo **1 task detail duy nhất** cho `(crawl_job_id, asin)`.
   - Vẫn ghi nhận **đầy đủ mọi lần xuất hiện** trong `PageMessage.items` của từng trang và trong `bestsellers_snapshot.csv` để backend tính chính xác `repeat_rate_rows`, `repeat_rate_asins` và chọn `best organic rank_score` trong `_build_organic_asin_rank_rows()`.
