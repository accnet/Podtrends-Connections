# Tasks Checklist — Etsy Ads Collector V1.2 (`feature/etsy-collector-deep-scan`)

## 1. Audit & Architecture Planning
- [x] Tạo nhánh `feature/etsy-collector-deep-scan` từ nền tảng V1.1 đã kiểm chứng
- [x] Audit toàn bộ extractor, pagination, queue, adaptive discovery, storage, UI và export hiện tại
- [x] Cập nhật `PLAN.md` và `TASKS.md`

## 2. Curated POD Targets & 250-Page Deep Scan Strategy
- [x] Thay thế default targets bằng 19 danh mục POD chủ đạo chia theo 4 nhóm ưu tiên (`Clothing`, `Home & Living`, `Accessories`, `Art & Other POD`) + `Custom Targets` (chỉ bật mặc định 10 danh mục lá cốt lõi, tắt mặc định các danh mục cha chồng lấn & danh mục phụ)
- [x] Chuẩn hóa 3 chiến lược quét: `deep_scan` (mặc định, tối đa 250 trang tuần tự, không bị Adaptive cap xuống 25), `discovery` (tùy chọn) và `tracking` (tùy chọn)
- [x] Đặt `Relevancy` làm sort mặc định (`Most Recent` tùy chọn), tắt mặc định Automatic Collection và Automatic Sync
- [x] Lưu đầy đủ trạng thái tiến độ & checkpoint trên từng target (`configured_max_pages`, `effective_max_pages`, `current_page`, `last_successful_page`, `next_page`, `last_status`, `last_stop_reason`) và hỗ trợ quét theo danh sách targets được chọn

## 3. Card Image URL & Rich Listing Metadata Extraction
- [x] Xây dựng `src/extractor/image-extractor.ts` trích xuất `primary_image_url`, `image_urls`, `image_width`, `image_height`, `image_source`, `image_observed_at` từ `src`, `currentSrc`, `srcset`, `picture/source`, lazy attributes của thẻ quảng cáo
- [x] Loại bỏ tuyệt đối shop avatar, logo, icon, SVG, placeholder, skeleton, tracking pixel `<= 32px` và URL không an toàn
- [x] Trích xuất bổ sung `price`, `original_price`, `currency`, `discount` và gắn nhãn `metadata_source = 'captured_card'`
- [x] Thực thi quy tắc cập nhật ảnh trong `deduplicator.ts` (khử trùng URL ảnh, không ghi đè ảnh hợp lệ bằng `null` hoặc placeholder)

## 4. IndexedDB v3 (`page_scans`), Statistics & 3-Tier Factory Reset
- [x] Nâng cấp IndexedDB lên `DB_VERSION = 3` (thêm bảng `page_scans` với `page_scan_id` ổn định, liên kết `session_id` và `observation_id`, tương thích ngược dữ liệu cũ)
- [x] Bổ sung thống kê `Image Coverage`, `Unique Ads Per Valid Page`, `Expected Max Raw Ads`, `Remaining Page Budget`, `Remaining Unique Target` đồng nhất trên toàn hệ thống
- [x] Xây dựng `src/storage/reset-manager.ts` hỗ trợ 3 mức: **Reset Settings**, **Clear Collection Data** và **Factory Reset** (quy trình an toàn 14 bước, cảnh báo unsynced + cho phép export backup, tự hồi phục nếu đóng browser giữa chừng, giữ nguyên khóa an toàn `safety_lock_active`)

## 5. UI/UX & Sync/Export Compatibility
- [x] Cập nhật **Scan Targets**: 5 nhóm danh mục, cảnh báo overlap cha-con, nút `Set 250 Pages`, `Start Selected`, `Move Up/Down`, `Restore Default Targets`, cột `Current Page` & `Image Coverage`
- [x] Cập nhật **Overview & Popup**: Thanh tiến độ target hiện tại (`Current Page / Max Pages`) + tổng phiên, KPI `Image Coverage`, Popup tinh gọn không chứa Factory Reset
- [x] Cập nhật **Collected Ads**: Lazy-load thumbnail an toàn, cột `Shop`, `Price`, `Image Count`, lọc theo `Category`, `Session`, `Date`, `Missing Images`, `Newly Discovered`, copy ID/Image URL và xem Captured Metadata
- [x] Cập nhật **Settings → Advanced → Reset & Maintenance** và **Exporter** (`listings.csv` có JSON `image_urls`, `observations.csv`, `page_scans.csv`, `sessions.csv`, `manifest.json` không chứa secret)

## 6. Testing, Benchmark, Cross-Browser Build & Architect Deliverables
- [x] Viết và chạy pass toàn bộ Collection tests (gồm target 250 pages synthetic), Image tests (12 kịch bản) và Factory Reset tests (16 kịch bản) — `38 / 38` Vitest PASS
- [x] Chạy Benchmark synthetic datasets (250-page Deep Scan, Sort & Category overlap, Image extraction latency, 1,000,000-observation storage scale)
- [x] Build sạch `dist/chrome`, `dist/firefox` và `dist/packages/etsy-ads-collector-{chrome,firefox}-v1.2.0.zip`
- [x] Xuất đầy đủ `COLLECTION-STRATEGY.md`, `DATA-SCHEMA.md`, `FACTORY-RESET.md`, `TEST-REPORT.md`, `BENCHMARK.md`, `CHANGELOG.md`, `EXTENSION-REPORT-FOR-ARCHITECT.md` và `EXTENSION-CONTEXT.json` + commit trên `feature/etsy-collector-deep-scan`
