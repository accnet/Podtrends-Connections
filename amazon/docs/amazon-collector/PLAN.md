# Kế hoạch Hoàn thiện Amazon Collector V1 (`PLAN.md`)

## 1. Mục tiêu & Phạm vi

Hoàn thiện **Amazon Collector V1** (Chrome Manifest V3) theo nguyên tắc **Data Contract First**, chỉ thu thập và chuẩn hóa đúng tập dữ liệu phục vụ pipeline **Amazon Best Sale** hiện tại của `accnet/merch-research` (PodTrends), không thừa, không thiếu, không sửa đổi repository backend và chưa thực hiện kết nối mạng tới backend trong giai đoạn này.

---

## 2. Kiến trúc & Quyết định Kỹ thuật Cốt lõi

1. **Chuẩn hóa Parser theo Logic Gốc của `merch-research`**:
   - **Listing Parser (`listing-parser.js`)**:
     - Trích xuất đúng 9 trường của `ProductPayload`: `position`, `asin`, `title`, `image_url`, `product_url`, `is_sponsored`, `rating`, `review_count`, `bought_past_month` (số nguyên!).
     - Bổ sung trích xuất `zipcode` giao hàng US từ `#glow-ingress-line2` trên header Amazon và suy luận `crawl_profile_key` theo đúng hàm `infer_crawl_profile()` của `apps/shared/crawl_profiles.py`.
     - Áp dụng quy tắc `img.s-image[alt]` fallback cho tiêu đề chung chung/cắt ngắn theo `apps/crawler/app/parser.py` và quy tắc khử phantom rating (`review_count <= 0 => rating = null` theo Migration `061`).
     - Loại bỏ việc trích xuất `brand`, `price`, `currency`, `priceRaw`, `searchKeyword`, `listingCategory` khỏi dữ liệu sản phẩm.
   - **Detail Parser (`detail-parser.js`)**:
     - Trích xuất đúng các trường của `detail_parser.py` + `confirmed_asin`: `confirmed_asin`, `date_first_available` (`YYYY-MM-DD`), `bsr_rank`, `bsr_category`, `sub_bsrs` (`[{category, rank}]`), `image_url`, `artwork_url`, `rating`, `review_count`.
     - Cài đặt chính xác 100% thuật toán `_normalize_artwork_url` + `_extract_artwork_image` của `apps/crawler/app/detail_parser.py` (chỉ nhận file `.png` hợp lệ trên `https://m.media-amazon.com/images/I/...`, tách lớp thiết kế gốc từ URL composite `_CLa|w,h|<id>.png|`, tuyệt đối không lấy mockup `.jpg` hay URL resize thay thế).
     - Loại bỏ hoàn toàn việc trích xuất `parent_asin`, `brand`, `product_type`, `category_hierarchy`, `hi_res_image_urls` gallery.
     - Không giữ chuỗi HTML sau khi `DOMParser` hoàn tất.

2. **Quy tắc Cập nhật Phiên & Tách lớp Lưu trữ IndexedDB (`db.js`, `models.js`)**:
   - Đổi `DB_VERSION` lên `2` với phân tách rạch ròi giữa:
     - **Contract Data Stores**:
       1. `products`: trạng thái tích lũy theo ASIN (`asin`, `title`, `image_url`, `artwork_url`, `product_url`, `is_sponsored`, `date_first_available` write-once, `bsr_rank`, `bsr_category`, `sub_bsrs`, `rating`, `review_count`, `bought_past_month`, `crawl_status`, `first_seen_at`, `last_seen_at`, `details_updated_at`, `last_session_id`).
       2. `page_messages`: lưu nguyên vẹn từng `PageMessage` (`(crawl_job_id, page_number)`) kèm danh sách `items: ProductPayload[]` bảo toàn mọi lần xuất hiện ở các trang khác nhau.
       3. `session_details`: lưu bản ghi `ProductDetailRecord` gắn với từng phiên `(crawl_job_id, asin)` để xuất đúng phạm vi phiên hiện tại và lưu lịch sử quan sát BSR/Review mà không làm lẫn ASIN cũ ngoài phiên.
     - **Operational & Telemetry Stores (Tách biệt hoàn toàn khỏi Export sản phẩm)**:
       4. `collection_jobs`: trạng thái phiên, tiến độ phân trang, `completeness`.
       5. `task_queue`: hàng đợi worker chỉ chứa ASIN của phiên hiện tại (`${crawl_job_id}:${asin}`), hỗ trợ crash recovery khi Service Worker khởi động lại.
       6. `request_logs`: nhật ký vận hành HTTP & cảnh báo rate-limit.
       7. `benchmark_results`: kết quả đo hiệu năng.
       8. `extension_settings`: cấu hình vận hành.

3. **Giao diện Side Panel (`sidepanel.html`, `sidepanel.js`)**:
   - Xóa các công tắc cho phép tắt trường bắt buộc hoặc thu thập trường dư thừa (`Collect BSR`, `Collect High-resolution Images`).
   - Bổ sung cấu hình metadata bắt buộc của pipeline Best Sale:
     - `Crawl Profile Key` (`Auto (Infer from URL)`, `best_sellers_main`, `best_sellers`, `newest_products`).
     - `Fallback US Zipcode` (mặc định `93210`, tự động ưu tiên zipcode đọc thực tế từ DOM Amazon nếu có).
   - Cập nhật Performance Monitor hiển thị `BSR Coverage`, `Artwork (.png) Coverage`, `DFA Coverage`.
   - Cung cấp các định dạng xuất chuẩn hóa theo phiên hiện tại:
     - **Export Best Sale Package (JSON)**: gói chuẩn `{ manifest, page_messages, detail_records }` tuân thủ `amazon-best-sale-export.v1.schema.json`.
     - **Export Snapshot CSV**: đúng chuẩn `amazon_bestsellers_YYYYMMDD.csv` cho `BestSellerService.sync_latest_snapshot()`.
     - **Export Benchmark Report (MD)**: báo cáo telemetry vận hành riêng biệt.

4. **Kiểm chứng Tương thích Backend & Kiểm thử Hồi quy**:
   - Tạo gói dữ liệu mẫu chuẩn (`samples/`) cho cả phiên `best_sellers_main` hoàn chỉnh và phiên `partial/blocked`.
   - Viết bộ kiểm thử `tests/test_data_contract_validation.py` kiểm chứng trực tiếp gói dữ liệu xuất từ extension bằng chính logic/schema `PageMessage`, `ProductPayload`, `BestSellerService._parse_csv_row`, `merch_bsr.build_merch_bsr_fields` và JSON Schema Draft 2020-12.
   - Chạy lại toàn bộ Unit, Integration, Browser MV3 E2E Tests và Benchmark V1.
