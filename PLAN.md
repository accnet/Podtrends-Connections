# IMPLEMENTATION PLAN: Etsy Ads Collector (V1)

> Bản đặc tả yêu cầu gốc được lưu nguyên vẹn tại [docs/ORIGINAL_SPEC.md](docs/ORIGINAL_SPEC.md).

## 1. Kết quả Audit Repository & Quyết định Kiến trúc (Phase 0)

### 1.1 Audit hiện trạng
- Workspace `c:\Users\tuttn\Desktop\etsy` là một greenfield repository (chỉ chứa đặc tả dự án ban đầu, chưa có sẵn source code của Merch Collector hoặc Redbubble Collector).
- Môi trường phát triển có sẵn:
  - **Linux (WSL2 AlmaLinux 9)**: Node.js `v22.23.3`, `pnpm 10.34.7`, `git`, `zip` — dùng làm môi trường build, test, lint, typecheck và benchmark chính.
  - **Windows 11 Host**: Google Chrome, Mozilla Firefox, Git — dùng để kiểm chứng cross-OS packaging và hướng dẫn vận hành Windows.

### 1.2 Đánh giá 2 phương án kiến trúc
| Tiêu chí | Phương án 1: Gộp vào Merch Collector cũ | Phương án 2: Extension độc lập (`Etsy Ads Collector`) |
|---|---|---|
| Phụ thuộc codebase | Không khả thi tại chỗ vì repo hiện tại độc lập | Độc lập hoàn toàn, dễ đóng gói và cấp quyền tối thiểu |
| Host permissions | Phải xin quyền trên nhiều marketplace (Redbubble, Amazon, Etsy) | Chỉ xin quyền tối thiểu (`https://*.etsy.com/*` + backend URL cấu hình) |
| Độ ổn định dài hạn | Rủi ro xung đột service worker / quota IndexedDB giữa các platform | Cô lập IndexedDB, queue, alarms và memory footprint riêng cho Etsy |
| Khả năng tích hợp | Dùng chung code trực tiếp | Tích hợp sạch qua REST contract chuẩn + Zod schema dùng chung với Merch Research Backend |

**Quyết định**: Chọn **Phương án 2 — Xây dựng Extension độc lập `Etsy Ads Collector`**, đồng thời cung cấp module **`src/backend-contract/` & Reference Merch Research Adapter (`server/merch-research-adapter/`)** để chuẩn hóa payload đồng bộ và worker gọi Etsy Bulk API v3 (`GET /v3/application/listings/batch`).

---

## 2. Kết quả Nghiên cứu Kỹ thuật (Phase 0 Findings)

### 2.1 Khác biệt Cross-Browser (Chrome/Chromium vs Firefox/Firefox ESR)
1. **Background Lifecycle**:
   - **Chrome / Chromium (MV3)**: Sử dụng ephemeral `service_worker`. Worker sẽ tự suspend sau ~30 giây không hoạt động; mọi `setInterval` hoặc biến in-memory sẽ mất. Bắt buộc dùng `chrome.alarms` + lưu checkpoint trong IndexedDB sau từng bước chuyển trạng thái.
   - **Firefox / Firefox ESR**: Hỗ trợ `background.scripts` (event page / non-persistent background trong MV3 hoặc MV2). Cần xử lý cả `browser.*` (Promise-based) lẫn `chrome.*`.
2. **Giải pháp**:
   - Sử dụng **WXT Framework** + `webextension-polyfill` kết hợp lớp **`BrowserAdapter`** (`src/adapters/browser-adapter.ts`) bọc toàn bộ `tabs`, `alarms`, `storage`, `downloads`, `runtime`, và lifecycle listeners.
   - Build riêng hai target sạch: `dist/chrome` (MV3 service worker) và `dist/firefox` (Firefox-compatible manifest với `browser_specific_settings.gecko.id` để cài đặt ổn định và ký AMO/self-distribution).

### 2.2 Nghiên cứu Cấu trúc Trang Etsy & Nhận diện Quảng cáo (Ads Detection)
- **Listing Cards**: Etsy render listing trong các thẻ `.v2-listing-card`, `[data-listing-id]`, `[data-behat-listing-card]`, hoặc `li.wt-list-unstyled` chứa link `/listing/<id>/...`.
- **Listing ID**: Trích xuất ưu tiên từ `data-listing-id` (chuỗi số), đối chiếu chéo với URL `/listing/(\d+)` hoặc `click_key` metadata.
- **Bằng chứng Quảng cáo (Strict Evidence-Only)**:
  - `visible_ad_label`: Nhãn văn bản hiển thị rõ (`"Ad by Etsy seller"`, `"Ad by ..."`, `"Sponsored"` bên trong badge/span quảng cáo, kiểm tra không bị ẩn bởi class `wt-screen-reader-only` giả hoặc text của tiêu đề sản phẩm).
  - `aria_ad_badge`: Thuộc tính `aria-label` dành riêng cho chỉ báo quảng cáo (ví dụ: `aria-label="Ad by Etsy seller"`).
  - `data_ad_attribute`: Thuộc tính DOM đánh dấu ad slot rõ ràng (`data-is-ad="true"`, `[data-ad-indicator]`, `.ad-indicator`).
  - `logging_ad_url`: Link click điều hướng qua endpoint quảng cáo nội bộ của Etsy (`/aclick?` hoặc chứa `plkey=` kèm cờ ad badge).
  - **Quy tắc chống False Positive**: Không bao giờ suy luận quảng cáo theo vị trí (ví dụ hàng đầu hay 16 thẻ đầu). Nếu thẻ có dấu hiệu mập mờ (thiếu badge rõ ràng nhưng có attribute lạ), trả về trạng thái `unknown` (`is_ad: false`, `classification: 'unknown'`) và không tính vào quảng cáo đã xác nhận.
- **Sort Modes & Tham số URL Etsy**:
  - `relevancy` → `order=most_relevant` (Mặc định 70%)
  - `most_recent` → `order=date_desc` (Mặc định 30%)
  - `top_reviews` → `order=highest_reviews` (Tắt mặc định)
  - `lowest_price` → `order=price_asc` (Tắt mặc định)
  - `highest_price` → `order=price_desc` (Tắt mặc định)
  - Hỗ trợ tham số phân trang `page=<n>` và giữ nguyên query/category path.

### 2.3 Khả thi của Etsy Bulk API v3 (`GET /v3/application/listings/batch`)
- **Endpoint chính thức**: `GET https://openapi.etsy.com/v3/application/listings/batch?listing_ids=...` (`getListingsByListingIds`).
- **Giới hạn**: Tối đa **100 `listing_ids` mỗi request**.
- **Dữ liệu trả về cho public active listings**:
  - Có trả về `views` (số lượt xem tích lũy, Etsy làm mới khoảng 1 lần/ngày) và `num_favorers`, `state`, `shop_id`, `title`, `price`, `taxonomy_id`, `creation_timestamp`, `tags`, `images` (khi kèm `includes=Images`).
  - **Lưu ý quan trọng**:
    1. Listing ở trạng thái `inactive`, `expired`, `sold_out` hoặc `draft` của đối thủ sẽ bị API lược bỏ khỏi mảng `results` (chỉ chủ shop có OAuth `listings_r` mới xem được listing ẩn của chính họ). Khi một ID vắng mặt trong batch response, backend phải ghi nhận trạng thái `unavailable_or_inactive` thay vì gán `views = 0` hay `num_favorers = 0`.
    2. Trường `views` của Etsy cập nhật theo chu kỳ ~24h và có thể `null`/`undefined` ở một số ngữ cảnh API; tuyệt đối giữ nguyên `null` nếu thiếu (không ép về `0`).
    3. Tận dụng snapshot trong ngày từ `Shop Tracking` / `Listing Signal`: kiểm tra `last_fetched_at` trong vòng freshness window (mặc định trong cùng ngày UTC hoặc < 12h) trước khi xếp hàng gọi Bulk API.

### 2.4 Compliance & Safety Guardrails
- Phát triển và chạy kiểm thử tự động hoàn toàn trên **HTML Fixtures** và **Mock Server** cho tới khi người vận hành cấu hình chạy thực tế trong phạm vi được phép.
- Tự động chuyển sang trạng thái `PAUSED_SAFETY` ngay lập tức khi phát hiện:
  - HTTP `429` (Too Many Requests) hoặc `403` (Forbidden).
  - Trang chứa CAPTCHA / anti-bot gate (DataDome, Cloudflare Turnstile, reCAPTCHA, `"Please verify you are a human"`).
  - Yêu cầu đăng nhập bắt buộc hoặc thông báo hạn chế truy cập.
- Tuyệt đối không tự động click vào quảng cáo (tránh gây thiệt hại ngân sách quảng cáo của seller trên Etsy), chỉ đọc DOM thụ động của trang danh mục/tìm kiếm.

---

## 3. Lộ trình Triển khai theo Phase

| Phase | Nội dung chính | Sản phẩm đầu ra |
|---|---|---|
| **Phase 0** | Audit, nghiên cứu cross-browser, Etsy DOM, Bulk API v3, thiết kế kiến trúc | `PLAN.md`, `TASKS.md`, `ARCHITECTURE.md` |
| **Phase 1** | Khởi tạo WXT + TS strict + Tailwind + BrowserAdapter + IndexedDB + Settings | Khung extension build được cho Chrome & Firefox |
| **Phase 2** | Category manager (21 danh mục POD ưu tiên), Sort URL builder, Multi-strategy Ads Extractor + HTML Fixtures | `src/extractor/`, `src/categories/`, bộ Regression Tests chống false positive |
| **Phase 3** | Persistent Scan Engine (IndexedDB queue), Scheduler (`alarms`), Rounds, Discovery vs Tracking, Adaptive Discovery, Safety Watchdog | `src/engine/`, recovery sau restart/suspend |
| **Phase 4** | Deduplication 3 cấp, Daily statistics, CSV/JSON/Manifest/ZIP exporter, Offline sync queue & Native Messaging host tùy chọn | `src/pipeline/`, `src/export/`, `src/sync/`, `tools/native-host/` |
| **Phase 5** | Merch Research Backend Contract & Reference Bulk API v3 Worker + Mock Server để test E2E | `src/backend-contract/`, `server/merch-research-adapter/` |
| **Phase 6** | UI/UX tối giản chuyên nghiệp (Light/Dark mode): Popup điều khiển nhanh + Full Dashboard 8 tabs | `src/entrypoints/popup/`, `src/entrypoints/dashboard/` |
| **Phase 7** | Unit, Regression, Integration tests, Benchmark & Soak simulation, kiểm tra UI trên trình duyệt, đóng gói Chrome/Firefox & Tài liệu vận hành Linux/Windows | `tests/`, `benchmarks/`, `dist/`, `docs/` |

---

## 4. Quy ước Commit & Chất lượng
- Làm việc hoàn toàn trên branch `feat/etsy-ads-collector`, **không tự ý merge vào `main`**.
- Commit rõ ràng theo từng nhóm tính năng sau khi pass `pnpm typecheck` và `pnpm test`.
- Mọi tuyên bố về hiệu năng (đặc biệt mục tiêu 1.000 – 40.000 unique ads/ngày) phải dựa trên số liệu đo từ benchmark và mô hình tỷ lệ trùng lặp thực tế.
