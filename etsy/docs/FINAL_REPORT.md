# FINAL ENGINEERING REPORT: Etsy Ads Collector V1

- **Branch phát triển**: `feat/etsy-ads-collector` (giữ nguyên `main`, không tự động merge theo đúng quy định).
- **Phiên bản**: `1.0.0` (`schema_version: 1`, `extractor_version: 1.0.0`).

---

## 1. Implemented (Đã Triển khai Hoàn chỉnh)

1. **Cross-Browser Extension Foundation (`WXT` + TypeScript Strict + Tailwind CSS)**:
   - Xây dựng từ một codebase thống nhất, xuất đồng thời bản Chrome/Chromium MV3 (`dist/chrome`) và bản Firefox/Firefox ESR (`dist/firefox` kèm `browser_specific_settings.gecko.id = etsy-ads-collector@merch-research.internal`), cùng gói ZIP phát hành tại `dist/packages/`.
   - Lớp trừu tượng `BrowserAdapter` (`src/adapters/browser-adapter.ts`) xử lý khác biệt giữa Chrome MV3 Service Worker (`Data URL` download, `return true` giữ kênh message async, ephemeral lifecycle) và Firefox Background Scripts (`Blob URL` download, `browser.*` promises).
2. **Multi-Strategy Evidence-Only Ads Extractor & Safety Guard (`src/extractor/`)**:
   - Hỗ trợ 4 chiến lược bằng chứng rõ ràng: `visible_ad_label`, `aria_ad_badge`, `data_ad_attribute`, `logging_ad_url`.
   - Loại trừ vùng tiêu đề sản phẩm (`h2`, `h3`, `[data-listing-card-title]`) để không bao giờ nhận diện nhầm sản phẩm organic có tiêu đề chứa chữ `"Sponsored"` hoặc `"Ad"`.
   - Phân loại `unknown` cho các thẻ mập mờ/ẩn, tuyệt đối không suy đoán quảng cáo theo vị trí.
   - `detectPageSafetySignal` tự động phát hiện CAPTCHA (DataDome, Cloudflare, reCAPTCHA), HTTP 429, HTTP 403 và chuyển ngay sang trạng thái `paused_safety`.
3. **Category Management & Sort Strategies (`src/categories/`)**:
   - Đầy đủ 21 danh mục POD ưu tiên thuộc 5 nhóm lớn (`Clothing`, `Home & Living`, `Accessories`, `Art & Collectibles`, `Paper & Party Supplies`) với CRUD + Import/Export JSON.
   - Hỗ trợ đủ 5 chế độ Sort (`relevancy` 70%, `most_recent` 30%, `top_reviews`, `lowest_price`, `highest_price`).
4. **Persistent Scan Engine & Adaptive Discovery (`src/engine/`)**:
   - Hàng đợi task lưu hoàn toàn trên IndexedDB (`pending` → `running` → `completed` / `failed` / `paused` / `skipped`), sử dụng `alarms` định kỳ thay vì `setInterval`.
   - Hỗ trợ nhiều Round mỗi ngày, tách biệt **Tracking Scan** (cố định phục vụ chuỗi thời gian) và **Discovery Scan** (chấm điểm hiệu quả động theo `AdaptiveDiscovery`), kèm Watchdog và tự động khôi phục task dở dang sau khi browser/worker restart.
5. **Data Pipeline, 3-Level Deduplication, Export & Backend Sync (`src/pipeline/`, `src/storage/`)**:
   - IndexedDB `EtsyAdsCollectorDB` gồm 9 Object Stores, cập nhật transactional nguyên tử cho Master Listings, Daily Unique Ads (theo `Asia/Ho_Chi_Minh`, lưu chuẩn UTC) và Observation History (idempotent).
   - Chính sách Retention an toàn: không bao giờ xóa observation chưa đồng bộ (`sync_status !== 'synced'`).
   - Xuất 5 file CSV + `manifest.json` + nén gói `.zip` qua Downloads API và hỗ trợ tùy chọn Native Messaging Host có giới hạn đường dẫn (`tools/native-host/etsy_collector_host.py`).
   - Đồng bộ lô bất đồng bộ có Offline Queue, Exponential Backoff, Bearer Token, `Idempotency-Key` và Heartbeat.
6. **Merch Research Backend Contract & Etsy Bulk API v3 Planner (`src/backend-contract/`, `server/merch-research-adapter/`)**:
   - Hợp đồng API chuẩn cho `/api/collectors/etsy/ads/observations/batch`, `/runs`, `/heartbeat`.
   - Bộ lập lịch làm giàu dữ liệu `GET /v3/application/listings/batch` gom tối đa 100 listing IDs/request, tận dụng snapshot tươi trong ngày từ Shop Tracking / Listing Signal, giữ nguyên `views: null` khi thiếu (không gán `0`), gắn cờ `unavailable_or_inactive` cho listing đối thủ bị ẩn/hết hạn và hỗ trợ chế độ `favorites_only`.
7. **Operational UI/UX (`Popup` + `Full Dashboard` 8 Tabs, Light/Dark Mode)**:
   - Popup điều khiển nhanh và Full Dashboard 8 trang (`Overview`, `Scan Targets`, `Scan Queue`, `Collected Ads`, `Scan History`, `Sync & Export`, `Logs`, `Settings` với đủ 10 phân nhóm cấu hình).

---

## 2. Tested (Đã Kiểm thử Tự động)

- **Unit Tests (`tests/unit/`)**:
  - Xây dựng/phân tích URL Etsy cho 5 chế độ sort, phân trang, trích xuất listing ID từ link trực tiếp và link `/aclick`.
  - CRUD và Import/Export 21 danh mục POD.
  - Deduplication 3 cấp, thống kê theo ngày/giờ theo múi giờ báo cáo, bảo vệ dữ liệu chưa sync khi dọn dẹp retention.
  - Lập kế hoạch batch 100 IDs cho Etsy Bulk API v3, tái sử dụng snapshot tươi, chuẩn hóa `views: null` và `favorites_only`.
- **Regression Tests (`tests/regression/ads-extractor.test.ts`)**:
  - Kiểm thử trang 64 thẻ (16 ads xen kẽ + 48 organic), đủ 4 loại bằng chứng quảng cáo, thẻ tiêu đề chứa chữ `"Sponsored"`, thẻ có badge ẩn/mập mờ (`unknown`), trang danh mục con, trang cuối không còn phân trang, trang kết quả rỗng, trang CAPTCHA và HTTP 429 (**0% false positive**).
- **Integration & UI Tests (`tests/integration/`)**:
  - Chạy đa vòng (`Round 1: Relevancy` + `Round 2: Most Recent`), xác nhận Fixed Tracking target không bị thay đổi bởi Adaptive Discovery, xuất và giải nén kiểm chứng nội dung gói `.zip`, giả lập mất kết nối Backend (HTTP 503) → xếp hàng offline → đồng bộ idempotent khi có mạng lại và gom đủ lô 100 IDs gọi Bulk API.
  - Khôi phục task `running` mồ côi sau sự cố sập worker/browser và khóa an toàn `paused_safety` khi gặp CAPTCHA.
  - Mount trực tiếp React `<PopupApp />` và `<DashboardApp />`, kiểm chứng chuyển đổi Dark mode, duyệt 8 tabs, hiển thị 21 danh mục POD, bấm Start/Stop phiên quét dry-run và cập nhật danh sách listing thu thập.

---

## 3. Verified (Đã Xác minh Thực tế)

- `pnpm typecheck` (`wxt prepare && tsc --noEmit` ở chế độ `strict: true`): **Pass (0 lỗi)**.
- `pnpm lint` (`eslint` trên toàn bộ `src`, `tests`, `server`, `benchmarks`): **Pass (0 lỗi, 0 cảnh báo)**.
- `pnpm test` (`vitest run` — 5 test files, 16 tests): **Pass 100% (16/16)**.
- `pnpm build:chrome`, `pnpm build:firefox`, `pnpm zip:chrome`, `pnpm zip:firefox`: **Build & đóng gói thành công 100% không cảnh báo**, tạo đầy đủ `dist/chrome/`, `dist/firefox/`, `dist/packages/etsy-ads-collector-chrome-v1.0.0.zip` (227.19 kB) và `dist/packages/etsy-ads-collector-firefox-v1.0.0.zip` (227.23 kB).
- Thực thi bundle production `dist/chrome/dashboard.html` bằng Google Chrome thực tế trên Windows 11 (`chrome.exe --headless=new --dump-dom`): **Khởi chạy sạch, 0 lỗi JavaScript runtime**.
- Xác minh đặc tả Etsy Open API v3 `GET /v3/application/listings/batch` (`getListingsByListingIds`): hỗ trợ tối đa 100 `listing_ids`/request, có trường `views` và `num_favorers` cho active public listings.

---

## 4. Not Verified (Chưa Xác minh Trực tiếp & Lý do)

1. **Chạy cào trực tiếp trên `https://www.etsy.com` thực tế**: Chưa chạy live scraping theo đúng lựa chọn an toàn đã thống nhất và quy tắc Compliance mục 20 (phát triển & kiểm thử hoàn toàn trên HTML fixtures cho đến khi người vận hành xác nhận quyền truy cập hợp lệ).
2. **Gọi trực tiếp `openapi.etsy.com` bằng Production Etsy API Key**: Chưa có API key thật trong môi trường; đã kiểm thử thông qua Mock Merch Research Server mô phỏng đúng schema phản hồi của Etsy API v3.
3. **Soak test vật lý kéo dài 6h–24h trên máy Ubuntu Desktop + Firefox ESR thật**: Môi trường hiện tại là WSL2 AlmaLinux 9 không gắn X11 desktop; thay vào đó đã thực hiện **mô phỏng Soak 1.250 trang / 20.000 raw observations** trên Node/WSL2 Linux và cung cấp đầy đủ cấu hình `systemd --user` + hướng dẫn kiểm thử thực tế tại `docs/LINUX_SETUP.md` và `docs/WINDOWS_SETUP.md`.
4. **Tương tác DevTools trực tiếp qua MCP `chrome_devtools`**: Kết nối `chrome_devtools` MCP chưa bật remote debugging trên profile Chrome mặc định của máy host; đã thay thế bằng kiểm thử DOM/bundle trên `chrome.exe` headless và bộ kiểm thử tích hợp giao diện React 18.

---

## 5. Benchmark Results (Số liệu Đo đạc Thực tế)

Chi tiết lưu tại [benchmarks/latest-results.json](../benchmarks/latest-results.json) (chạy trên Linux x64, Node `v22.23.3`):

| Hạng mục Đo | Kết quả Thực tế | Nhận xét |
|---|---|---|
| **Page Extraction Latency (Avg / P50 / P95)** | **40.75 ms / 39.05 ms / 48.73 ms** | Đo trên 200 trang (64 thẻ/trang, 16 ads/trang) |
| **Extractor Precision & Recall** | **100.0% (3.200/3.200 ads), 0 False Positives** | Không bắt nhầm thẻ organic hay thẻ mập mờ |
| **IndexedDB Soak Throughput (20.000 raw ads)** | **1.443 ms tổng (~13.862 obs/giây)** | 1.250 trang qua 21 danh mục, gom thành 13.264 unique ads |
| **Memory Footprint (Start → Mid → End)** | **108.31 MB → 76.28 MB → 113.72 MB** | Chênh lệch chỉ +5.41 MB sau 20.000 bản ghi; không rò rỉ bộ nhớ |
| **Phân tích trùng lặp Sort Modes** | `top_reviews` trùng **94.4%**, `lowest_price` trùng **85.9%** với `relevancy` | Khẳng định cấu hình mặc định **Relevancy 70% + Most Recent 30%** là tối ưu nhất; nên giữ tắt 3 chế độ còn lại |
| **Đánh giá Mục tiêu 40.000 Unique Ads/ngày** | **Chưa khuyến nghị cho 1 browser đơn lẻ** | Ở nhịp độ an toàn ~6,8 giây/trang, 40.000 *raw* ads cần ~2.500 trang (~4,7 giờ), nhưng do tỷ lệ trùng phiên đấu giá quảng cáo 34%–55%, để đạt 40.000 *unique* ads cần **4.200–5.500 trang/ngày**, dễ chạm ngưỡng HTTP 429/CAPTCHA trên 1 phiên đơn lẻ. **Throughput an toàn thực tế cho 1 node V1: 5.000 – 15.000 unique ads/ngày**. |

---

## 6. Known Limitations & Blockers

- **Known Limitations**:
  - Etsy làm mới trường `views` trên API v3 khoảng 1 lần/ngày và lược bỏ hoàn toàn các listing `inactive`/`expired` của đối thủ khỏi mảng `results` của `/v3/application/listings/batch` (hệ thống đã xử lý bằng trạng thái `unavailable_or_inactive` và giữ `views: null`).
  - Extension không thể thu thập khi trình duyệt bị đóng hoặc hệ điều hành chuyển sang chế độ Sleep.
  - Trên bản Firefox Release tiêu chuẩn, bản cài tạm qua `about:debugging` sẽ tự gỡ khi đóng trình duyệt; để chạy lâu dài bắt buộc ký kênh `unlisted` trên AMO hoặc dùng **Firefox ESR** theo `docs/FIREFOX_SIGNING.md`.
- **Blockers**:
  - **Không có blocker kỹ thuật nào đối với mã nguồn Extension V1**.
  - Trước khi chuyển từ chế độ Fixture Dry-Run sang quét live trên `etsy.com`, đội vận hành cần: (1) xác nhận tuân thủ chính sách truy cập Etsy ở tần suất mục tiêu, và (2) cấu hình `ETSY_API_KEY` thực tế trên Merch Research Backend.

---

## 7. Recommended Next Steps

1. **Triển khai thử nghiệm an toàn (Pilot Run)**: Cài bản `dist/chrome` hoặc Firefox `.xpi` đã ký lên 1 máy Ubuntu Desktop chuyên dụng, đặt preset **1.000 – 5.000 unique ads/ngày** với giãn cách trang `4.000–7.000 ms`, theo dõi tỷ lệ `unknown_count` và nhật ký `safety` trong 48 giờ đầu.
2. **Kết nối Merch Research Production Backend**: Triển khai 3 endpoint theo hợp đồng tại `src/backend-contract/payloads.ts` và gắn worker `planEtsyBulkRefreshBatches` vào hàng đợi làm mới listing sẵn có của Merch Research để dùng chung snapshot với Shop Tracking & Listing Signal.
3. **Mở rộng quy mô (Scale-out nếu cần >15.000 unique ads/ngày)**: Thay vì ép 1 trình duyệt quét >4.000 trang/ngày, phân mảnh 21 danh mục POD cho 2–3 collector nodes độc lập (mỗi node phụ trách một nhóm danh mục riêng và gửi `collector_id` riêng về Backend để hợp nhất).
