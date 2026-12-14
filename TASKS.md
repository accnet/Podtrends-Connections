# TASKS CHECKLIST: Etsy Ads Collector

## Phase 0 – Research & Architecture
- [x] Audit repository hiện tại và xác minh công cụ môi trường (Linux WSL2 + Windows Host)
- [x] Khởi tạo Git repository (`main`) và tách nhánh phát triển `feat/etsy-ads-collector`
- [x] Sao lưu đặc tả gốc tại `docs/ORIGINAL_SPEC.md`
- [x] Nghiên cứu cấu trúc DOM Etsy, tham số sort URL và cơ chế nhận diện quảng cáo an toàn
- [x] Nghiên cứu Etsy Open API v3 `GET /v3/application/listings/batch` (giới hạn 100 IDs, `views`, `num_favorers`, hành vi với inactive listings)
- [x] Viết `PLAN.md`, `TASKS.md`, `ARCHITECTURE.md`

## Phase 1 – Extension Foundation
- [ ] Khởi tạo dự án WXT + React 18 + TypeScript (`strict: true`) + Tailwind CSS + Vitest
- [ ] Xây dựng `BrowserAdapter` xử lý khác biệt Chrome MV3 Service Worker và Firefox Background Scripts (`alarms`, `tabs`, `downloads`, `storage`, `runtime`)
- [ ] Thiết kế Zod schemas cho toàn bộ domain entities (`AdObservation`, `ScanTarget`, `ScanTask`, `ScanRun`, `CollectorSettings`, `SyncBatch`)
- [ ] Xây dựng lớp lưu trữ IndexedDB (`EtsyCollectorDB`) với schema migration, transactional batch writes, retention cleanup (bảo toàn dữ liệu chưa sync) và storage monitor
- [ ] Cài đặt quản lý `CollectorSettings` mặc định (timezone `Asia/Ho_Chi_Minh`, UTC timestamps, presets 1k–40k, safety limits)

## Phase 2 – Category Management & Ads Extractor
- [ ] Tạo danh mục mặc định gồm 5 nhóm lớn / 21 danh mục POD ưu tiên (Clothing, Home & Living, Accessories, Art & Collectibles, Paper & Party Supplies) kèm CRUD + Import/Export JSON
- [ ] Xây dựng URL Builder & Parser cho 5 chế độ Sort (`relevancy` 70%, `most_recent` 30%, `top_reviews`, `lowest_price`, `highest_price`) và pagination
- [ ] Xây dựng Multi-strategy Ads Detector & Listing Card Extractor (có version `extractor_version`, trả về `ad`, `organic`, hoặc `unknown`, tuyệt đối không đoán theo vị trí)
- [ ] Xây dựng Detector phát hiện CAPTCHA / HTTP 429 / 403 / Access Restriction trên trang
- [ ] Tạo bộ HTML Fixtures phong phú (search results, category pages, 16-ads page, organic cards, missing/ambiguous labels, duplicate cards, lazy/dynamic cards, empty results, captcha/error pages)
- [ ] Viết Unit & Regression Tests kiểm chứng độ chính xác extractor (0% false positive từ organic sang ad)

## Phase 3 – Persistent Scan Engine & Adaptive Discovery
- [ ] Xây dựng Persistent Task Queue trên IndexedDB (`pending` → `running` → `completed` / `failed` / `paused` / `skipped`) không giữ toàn bộ queue trong RAM
- [ ] Hỗ trợ Manual scan, Scheduled scan, Continuous scan và Multiple Scan Rounds mỗi ngày (mỗi round có `run_id` riêng)
- [ ] Tách bạch **Discovery Scan** và **Tracking Scan** (không tự ý đổi cấu hình của fixed tracking targets)
- [ ] Cài đặt thuật toán **Adaptive Discovery** có thể giải thích và cấu hình (chấm điểm theo new discovery rate, unique ads/page, error rate)
- [ ] Cài đặt Pause / Resume / Stop, giới hạn retry, page timeout, tab cleanup, watchdog xử lý treo và cơ chế Recovery tự động khi browser/service worker khởi động lại
- [ ] Cài đặt kiểm soát Daily Targets & Page Budget + Allowed Operating Hours

## Phase 4 – Data Pipeline, Deduplication, Export & Backend Sync
- [ ] Cài đặt Deduplication 3 cấp (Master Listing Deduplication, Daily Unique Ads theo reporting timezone, Observation History kèm idempotency key)
- [ ] Tính toán thống kê theo ngày, theo giờ và theo danh mục (Raw Ads, Daily Unique Ads, New Listings, Existing Listings, Duplicate Ads)
- [ ] Xây dựng bộ xuất dữ liệu CSV / JSON (`listings.csv`, `observations.csv`, `runs.csv`, `categories.csv`, `errors.csv`, `manifest.json`) và đóng gói ZIP
- [ ] Hỗ trợ xuất thủ công và tự động theo lịch qua Downloads API + tài liệu & script tùy chọn Native Messaging Host (có path validation & giới hạn quyền)
- [ ] Xây dựng Offline Sync Queue gửi batch tới Backend (`POST /api/collectors/etsy/ads/observations/batch`, `/runs`, `/heartbeat`) với authentication header, idempotency key, retry backoff và checkpoint

## Phase 5 – Merch Research Integration & Bulk API v3 Module
- [ ] Xây dựng Reference Merch Research Backend Adapter & Mock Server phục vụ kiểm thử tích hợp
- [ ] Hiện thực hóa logic nhận batch observations, deduplicate với bảng master listings và kiểm tra snapshot tươi trong ngày (tránh gọi trùng với Shop Tracking / Listing Signal)
- [ ] Hiện thực hóa Bulk Refresh Queue chia batch tối đa 100 listing IDs gọi `GET /v3/application/listings/batch`, giữ nguyên `null` khi thiếu `views` (không gán `0`), và hỗ trợ fallback `favorites_only`

## Phase 6 – Extension UI/UX (Popup & Full Dashboard)
- [ ] Thiết kế hệ thống giao diện tối giản, chuyên nghiệp, hỗ trợ Light/Dark mode
- [ ] Xây dựng **Popup**: trạng thái collector, Start/Pause/Resume/Stop, tiến độ daily target, unique ads hôm nay, new listings, pages scanned, category/round hiện tại, pending sync, lỗi gần nhất, nút mở Dashboard
- [ ] Xây dựng **Full Dashboard** gồm đầy đủ 8 trang/tab:
  1. `Overview` (KPI cards, daily target progress, biểu đồ thu thập theo giờ, bảng hiệu quả category)
  2. `Scan Targets` (bảng danh mục, bật/tắt, thêm/sửa/xóa, import/export, lọc Discovery/Tracking)
  3. `Scan Queue` (danh sách task theo thời gian thực, lọc theo status, retry/clear/checkpoint)
  4. `Collected Ads` (bảng master listings + observations, tìm kiếm, lọc category/sort/sync status, phân trang, export nhanh)
  5. `Scan History` (lịch sử các Scan Runs / Rounds và thống kê chi tiết)
  6. `Sync & Export` (cấu hình & chạy xuất CSV/JSON/ZIP, trạng thái hàng đợi đồng bộ backend)
  7. `Logs` (nhật ký hệ thống & lỗi theo mức độ info/warn/error/safety)
  8. `Settings` (10 nhóm cấu hình đầy đủ với validation)

## Phase 7 – Testing, Benchmark, Packaging & Documentation
- [ ] Chạy toàn bộ Unit Tests, Regression Tests và Integration Tests (Vitest)
- [ ] Thực hiện Benchmark & Soak Simulation (đo P50/P95 page processing latency, memory growth, IndexedDB footprint, phân tích mô hình throughput 1k–40k ads/ngày & hiệu quả Sort modes)
- [ ] Kiểm tra giao diện Popup và Dashboard thực tế trên trình duyệt
- [ ] Build bản hoàn chỉnh cho Chrome (`dist/chrome`) và Firefox (`dist/firefox`) cùng gói ZIP (`dist/packages`)
- [ ] Viết tài liệu cài đặt, vận hành Linux (systemd user service / desktop autostart / Xvfb notes), vận hành Windows, hướng dẫn ký Firefox extension và Báo cáo tổng kết cuối cùng
