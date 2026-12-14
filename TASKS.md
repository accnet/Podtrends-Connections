# TASKS CHECKLIST: Etsy Ads Collector V1.1

## Phase 0 – Audit & Root Cause Analysis
- [x] Trace toàn bộ luồng dữ liệu V1.0.0 và đối chiếu với dữ liệu chạy thử thực tế
- [x] Tạo nhánh `refactor/etsy-ads-collector-v1.1`
- [x] Viết báo cáo phân tích lỗi gốc `AUDIT.md` (phân loại P0, P1, P2)
- [x] Cập nhật `PLAN.md`, `TASKS.md`, `ARCHITECTURE.md` cho kiến trúc V1.1

## P0 – Critical Collection, Pagination, Queue, Run Lifecycle & Safety Fixes
- [x] **Ads Detection**: Sửa lỗi `aria-hidden="true"` trên badge hiển thị và `.wt-screen-reader-only` (`"Ad from shop ..."`) trên trang `/search`, bổ sung nhận diện đa cấu trúc DOM Search/Category/Subcategory/Market mà vẫn giữ 0% false positive
- [x] **Extraction Outcomes & Diagnostics**: Chuẩn hóa 8 kết quả (`SUCCESS_WITH_ADS`, `SUCCESS_ZERO_ADS`, `INVALID_PAGE`, `INCOMPLETE_RENDER`, `EXTRACTOR_ERROR`, `NETWORK_ERROR`, `ACCESS_RESTRICTED`, `CAPTCHA_DETECTED`) kèm chẩn đoán URL/Page
- [x] **Pagination Engine**: Loại bỏ selector `.wt-action-group` gây đứt phân trang ở Page 1; xây dựng `analyzePagination()` xác minh Page Identity, phát hiện redirect về Page 1 và lặp nội dung listing giữa hai trang liên tiếp
- [x] **Tab Navigation Race**: Sửa `BrowserAdapter` đợi điều hướng URL mới thực sự commit và xử lý an toàn sự kiện đóng tab khi `STOPPING` / `PAUSED` (loại bỏ lỗi giả `Scan tab closed before completing load`)
- [x] **Page Depth Semantics**: Tách `configured_max_pages` (tối đa 250, không bao giờ bị ghi đè) khỏi `effective_max_pages`
- [x] **Lazy Scan Queue & Skip Reasons**: Bổ sung Parent `ScanJob` + Lazy Child `ScanTask` (chỉ sinh trang kế tiếp khi trang hiện tại hoàn tất hợp lệ) và enum `SkipReason` tường minh
- [x] **Run Lifecycle**: Hỗ trợ đầy đủ `IDLE`, `RUNNING`, `PAUSED`, `SAFETY_PAUSED`, `STOPPING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `STOPPED`, `FAILED` cùng `CompletionReason` chính xác (không báo `COMPLETED` giả)
- [x] **Strict Safety Lock**: Tách cờ `safety_lock_active` bền vững; hủy pending navigations khi dính CAPTCHA/403/429, không cho phép `Stop` hoặc `Scheduled Alarm` tự vượt khóa khi chưa có xác nhận quyền truy cập của operator

## P1 – Statistics, Adaptive Discovery, Scheduler, Storage v2 & Sync/Export
- [x] **IndexedDB v2 Migration**: Nâng cấp không mất dữ liệu từ DB v1 lên DB v2 (thêm `scan_jobs`, `daily_rollups`, `run_unique_index`, backup metadata trước migration, cursor pagination cho >40K–100K listings)
- [x] **Unified Statistics**: Tách biệt chính xác `Round Unique Ads` vs `Daily New Additions` vs `Daily Unique Ads` vs `New Master Listings`; tính `Ads per Valid Page` và xử lý midnight rollover theo `Asia/Ho_Chi_Minh`
- [x] **Target Health vs Discovery Score**: Tách điểm sức khỏe kỹ thuật của nguồn khỏi điểm hiệu quả khám phá (có cỡ mẫu tối thiểu, không bão hòa 100/40 ở trang đầu, bảo vệ tuyệt đối Fixed Tracking targets)
- [x] **Sort Strategy & Feasibility**: Phân bổ rõ tỷ trọng Sort Mix (70% Relevancy / 30% Most Recent), tách giới hạn round `scheduled` khỏi `manual`, và cảnh báo **Target vs Page Budget Feasibility**
- [x] **Sync & Export**: Phân biệt `local_only`, `ready_to_sync`, `queued`, `uploading`, `synced`, `failed`, `retry_scheduled`; hỗ trợ Partial Batch Success, xuất theo Date Range, xuất `diagnostics.json` và giữ `listing_id` dạng string

## P2 – UI/UX Operational Optimization
- [x] **Overview**: Thu gọn KPI cards, thêm Feasibility Projection banner, Page Outcomes breakdown, Round Performance chart, Collector Health và Issues Requiring Attention
- [x] **Scan Targets**: Nhóm theo Parent Category (collapse/expand), Bulk Enable/Disable & Bulk Edit, hiển thị Configured/Effective/Scanned pages, Health badge và Target Diagnostics drawer
- [x] **Scan Queue**: Mặc định hiển thị Running/Pending/Failed/Safety Paused, nhóm theo Round & Job, ẩn bớt Skipped/Completed (cho phép mở rộng), hiển thị rõ `SkipReason` và phân trang
- [x] **Collected Ads**: Hiển thị thêm `Observed Days`, `New/Existing`, passive thumbnail (nếu có sẵn từ card DOM), tìm kiếm & lọc hiệu năng cao
- [x] **Scan History**: Hiển thị Duration, Planned/Attempted/Valid pages, tách `Round Unique` và `Daily Additions`, click mở chi tiết Run
- [x] **Sync & Export / Logs / Settings / Popup**: Hiển thị rõ trạng thái `Local Mode`, lọc Logs theo từ khóa/round/target/error code + export diagnostics, chia Settings thành tab dọc 10 nhóm có báo `unsaved changes`, làm sạch cảnh báo lịch sử vs khóa an toàn hiện tại trên Popup

## Verification, Benchmark & Release V1.1
- [x] Viết và chạy vượt qua toàn bộ 25+ kịch bản kiểm thử bắt buộc (Unit, Regression, Integration, Migration, Scale & Browser UI verification)
- [x] Chạy Benchmark Before/After (bao gồm kiểm tra hiệu năng với tập dữ liệu tổng hợp `10K`, `40K`, `100K` listings & `1M` observations)
- [x] Build sạch `dist/chrome`, `dist/firefox` và `dist/packages/*.zip`
- [x] Viết `TEST_REPORT.md`, `BENCHMARK.md`, `CHANGELOG.md` và commit theo từng nhóm logic trên `refactor/etsy-ads-collector-v1.1`
