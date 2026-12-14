# IMPLEMENTATION PLAN: Etsy Ads Collector V1.1 (Audit, Refactor, Reliability & UI/UX)

> Kết quả phân tích nguyên nhân gốc từ phiên chạy thử V1.0.0 được ghi chi tiết tại [AUDIT.md](AUDIT.md). Bản đặc tả ban đầu lưu tại [docs/ORIGINAL_SPEC.md](docs/ORIGINAL_SPEC.md).

## 1. Mục tiêu Cốt lõi của Phiên bản V1.1

Không viết lại từ đầu; tập trung giải quyết triệt để các lỗi gốc đã xác minh trên nhánh `refactor/etsy-ads-collector-v1.1` theo đúng thứ tự ưu tiên:
1. **P0 — Collection Engine Correctness & Safety**:
   - Sửa lỗi nhận diện quảng cáo trên trang `/search?q=...` (do loại trừ sai thẻ hiển thị có `aria-hidden="true"` và nhãn `.wt-screen-reader-only` dạng `"Ad from shop ..."`), chuẩn hóa 8 trạng thái `ExtractionOutcome` và bộ chẩn đoán `PageDiagnostics`.
   - Sửa lỗi phân trang dừng ở Page 1 (do `detectNextPage` khớp nhầm `.wt-action-group` trên thanh filter đầu trang + race condition `waitForTabComplete` khi tái sử dụng tab), bổ sung kiểm tra **Page Identity**, phát hiện redirect về Page 1 và phát hiện lặp nội dung trang.
   - Tách `configured_max_pages` (cấu hình người dùng, tối đa 250) khỏi `effective_max_pages` (phân bổ thực tế), không bao giờ ghi đè cấu hình gốc của người dùng.
   - Chuyển hàng đợi từ **Eager Task Generation** sang **Parent `ScanJob` + Lazy Child `ScanTask`** (chỉ sinh trang $N+1$ sau khi trang $N$ hoàn thành hợp lệ), kèm enum `SkipReason` rõ ràng.
   - Sửa máy trạng thái `ScanRun` (`IDLE`, `RUNNING`, `PAUSED`, `SAFETY_PAUSED`, `STOPPING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `STOPPED`, `FAILED`) và khóa cứng `safety_lock_active` không cho phép `Stop` hay `Scheduled Alarm` tự động vượt khóa CAPTCHA / HTTP 429 / 403.
2. **P1 — Data Integrity, Statistics, Adaptive Discovery, Storage Scale & Sync**:
   - Tách bạch hoàn toàn `Round Unique Ads` (`COUNT DISTINCT listing_id` trong round) khỏi `Daily New Additions` (số listing mới đóng góp vào ngày tại round đó) và `New Master Listings`.
   - Tách **Target Health** (`healthy | degraded | failing | restricted | untested`) khỏi **Discovery Score** (có cỡ mẫu tối thiểu và shrinkage, chỉ tính trên `valid_pages`).
   - Chuẩn hóa phân bổ **Sort Mix 70/30** ở mức Job/Page budget, tách giới hạn `scheduled` rounds khỏi `manual` runs, và bổ sung bộ dự báo khả thi **Daily Target & Budget Feasibility**.
   - Nâng cấp không mất dữ liệu lên **IndexedDB v2 (`DB_VERSION = 2`)** với bảng `scan_jobs`, `daily_rollups`, `run_unique_index` và truy vấn cursor theo chỉ mục (chịu tải 40K–100K listings và 1M observations không dùng `getAll()` toàn bảng trên luồng đọc nóng).
   - Chuẩn hóa trạng thái đồng bộ (`local_only`, `ready_to_sync`, `queued`, `uploading`, `synced`, `failed`, `retry_scheduled`), hỗ trợ **Partial Batch Success**, xuất theo **Date Range** và gói `diagnostics.json`.
3. **P2 — Operational UI/UX Optimization**:
   - Giữ nguyên design system tối giản hiện tại (Light/Dark), thu gọn chiều cao thẻ KPI, bổ sung biểu đồ hiệu suất Round, Page Outcomes, Feasibility Alert, nhóm Scan Targets theo Parent Category kèm Bulk Actions, thu gọn Skipped Tasks trong Scan Queue, mở chi tiết Run trong Scan History, lọc nâng cao trong Logs và thanh điều hướng 10 phân mục có cảnh báo `unsaved changes` trong Settings.

---

## 2. Thứ tự Triển khai & Kiểm chứng

1. **Step 1 (Done)**: Audit mã nguồn + đối chiếu CSV thực tế → `AUDIT.md`.
2. **Step 2**: Cập nhật `PLAN.md`, `TASKS.md`, `ARCHITECTURE.md` trên nhánh `refactor/etsy-ads-collector-v1.1`.
3. **Step 3 (P0)**: Refactor `src/extractor/` (`strategies.ts`, `pagination.ts`, `page-extractor.ts`, `safety-detector.ts`) + HTML fixtures cho Search vs Category DOM & Pagination edge cases.
4. **Step 4 (P0 & P1 Storage Foundation)**: Nâng cấp schema Zod & IndexedDB v1 → v2 (`src/types/schemas.ts`, `src/storage/db.ts`, `src/storage/repositories.ts`) đảm bảo bảo toàn 100% dữ liệu V1.
5. **Step 5 (P0 & P1 Engine)**: Refactor `BrowserAdapter` tab navigation verification, Lazy Job/Task Queue, Run Lifecycle, Strict Safety Lock, Target Health vs Discovery Score, Sort Mix allocation, Feasibility Calculator (`src/engine/`).
6. **Step 6 (P1 Sync & Export)**: Cập nhật trạng thái `local_only` vs `ready_to_sync`, Partial Batch Success sync, Date-range & Diagnostics export (`src/pipeline/`).
7. **Step 7 (P2 UI/UX)**: Tối ưu toàn bộ `Popup` và 8 màn hình `Dashboard`.
8. **Step 8**: Viết & chạy toàn bộ 25+ kịch bản kiểm thử bắt buộc (Vitest + Playwright/Chromium headless verification), chạy Benchmark Before/After (`10K`, `40K`, `100K` listings / `1M` observations synthetic stress test).
9. **Step 9**: Build `dist/chrome` & `dist/firefox` + ZIP packages, cập nhật `TEST_REPORT.md`, `BENCHMARK.md`, `CHANGELOG.md` và commit theo từng nhóm logic.
