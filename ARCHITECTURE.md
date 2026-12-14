# ARCHITECTURE: Etsy Ads Collector

## 1. Tổng quan Kiến trúc Hệ thống

`Etsy Ads Collector` được thiết kế theo mô hình **Passive DOM Observation + Persistent Queue + Backend Bulk Enrichment**:
- **Browser Extension** chỉ đóng vai trò thu thập `listing_id` và ngữ cảnh xuất hiện quảng cáo từ các trang danh mục / tìm kiếm Etsy bằng cách đọc DOM thụ động (không vào trang chi tiết sản phẩm, không click quảng cáo, không giữ Etsy API secret).
- **Merch Research Backend** nhận luồng observation theo lô (batch), hợp nhất vào cơ sở dữ liệu listing chung, đối chiếu snapshot sẵn có trong ngày và điều phối worker gọi `GET /v3/application/listings/batch` (tối đa 100 IDs/request) để làm giàu dữ liệu (`views`, `num_favorers`, `price`, `shop_id`, `tags`, ...).

```mermaid
flowchart LR
    subgraph Browser["Cross-Browser Extension (Chrome / Chromium / Firefox)"]
        UI["Popup & 8-Tab Dashboard (React + Tailwind)"]
        BG["Background Coordinator (Service Worker / Event Page)"]
        ENG["Scan Engine & Adaptive Scheduler"]
        CS["Content Script (Multi-Strategy Ads Extractor)"]
        IDB[("IndexedDB (8 Object Stores)")]
        EXP["CSV / JSON / ZIP Exporter"]
        SYNC["Batch Sync Client (Idempotent + Offline Queue)"]
    end

    subgraph Etsy["Etsy Marketplace Pages"]
        CAT["Category / Search / Market DOM"]
    end

    subgraph Backend["Merch Research Backend"]
        API["Collector Ingestion API (/api/collectors/...)"]
        DB[("Listings + Snapshots + Signals DB")]
        BULK["Etsy Bulk API v3 Worker (100 IDs/req)"]
    end

    CAT -->|Passive DOM Read| CS
    CS -->|ExtractionResult + SafetySignal| BG
    UI <-->|Typed Messaging| BG
    BG <--> ENG
    ENG <--> IDB
    BG --> EXP
    BG --> SYNC
    SYNC -->|HTTPS Batch + Bearer Token| API
    API --> DB
    DB -->|Stale or New IDs Only| BULK
```

---

## 2. Cấu trúc Thư mục Dự án

```text
etsy-ads-collector/
├── wxt.config.ts                 # Cấu hình build đa trình duyệt (Chrome MV3 & Firefox)
├── package.json                  # Scripts chuẩn: dev, build, zip, test, lint, typecheck
├── src/
│   ├── adapters/
│   │   └── browser-adapter.ts    # Chuẩn hóa Tabs, Alarms, Downloads, Storage, Messaging
│   ├── types/
│   │   └── schemas.ts            # Zod schemas & TypeScript types cho toàn hệ thống
│   ├── storage/
│   │   ├── db.ts                 # IndexedDB schema, migrations, batch transactions
│   │   └── repositories.ts       # Truy vấn tối ưu cho targets, tasks, runs, ads, logs
│   ├── categories/
│   │   ├── default-targets.ts    # 21 danh mục POD ưu tiên (Clothing, Home, Accessories...)
│   │   └── url-builder.ts        # Xây dựng & phân tích URL Etsy + 5 Sort modes
│   ├── extractor/
│   │   ├── strategies.ts         # Các chiến lược nhận diện quảng cáo có bằng chứng rõ ràng
│   │   ├── safety-detector.ts    # Phát hiện CAPTCHA, 429/403, login wall, rate limit
│   │   └── page-extractor.ts     # Bộ trích xuất chính có version & thống kê trang
│   ├── engine/
│   │   ├── adaptive-discovery.ts # Chấm điểm & điều chỉnh độ ưu tiên cho Discovery targets
│   │   ├── scheduler.ts          # Quản lý rounds, operating hours, alarms, watchdog
│   │   └── scan-engine.ts        # Vòng đời task, tab lifecycle, checkpoint & crash recovery
│   ├── pipeline/
│   │   ├── deduplicator.ts       # Deduplication 3 cấp & cập nhật thống kê ngày/giờ
│   │   ├── exporter.ts           # Xuất CSV, JSON manifest & nén ZIP
│   │   └── sync-client.ts        # Hàng đợi đồng bộ Backend (retry, idempotency, heartbeat)
│   ├── backend-contract/
│   │   ├── payloads.ts           # Hợp đồng API chuẩn giữa Extension và Merch Research
│   │   └── bulk-refresh-planner.ts # Logic gom batch 100 IDs, lọc fresh snapshot & xử lý Views
│   ├── entrypoints/
│   │   ├── background.ts         # Entrypoint background cho Chrome SW & Firefox
│   │   ├── etsy.content.ts       # Content script đọc trang Etsy theo lệnh điều phối
│   │   ├── popup/                # Giao diện điều khiển nhanh
│   │   └── dashboard/            # Giao diện quản trị vận hành 8 tabs
│   └── ui/                       # Design system components (Theme, Tables, Charts, Badges)
├── server/
│   └── merch-research-adapter/   # Reference Backend Endpoint & Mock Server kiểm thử E2E
├── tools/
│   ├── native-host/              # Native Messaging Host tùy chọn (Python, giới hạn path an toàn)
│   └── scripts/                  # Scripts đóng gói dist/chrome, dist/firefox, dist/packages
├── tests/
│   ├── fixtures/                 # Bộ HTML mẫu mô phỏng các kịch bản DOM Etsy
│   ├── unit/                     # Unit tests cho từng module
│   ├── regression/               # Regression tests chống false-positive quảng cáo
│   └── integration/              # Integration tests cho pipeline, recovery & backend sync
├── benchmarks/                   # Kịch bản đo latency, memory, IndexedDB growth & soak test
└── docs/                         # Hướng dẫn cài đặt, vận hành Linux/Windows, Firefox signing
```

---

## 3. Thiết kế Chi tiết các Thành phần Cốt lõi

### 3.1 Browser Adapter & Lifecycle (`src/adapters/browser-adapter.ts`)
- Không dùng biến toàn cục giữ trạng thái sống còn: mọi chuyển đổi trạng thái (`engineState`, `activeRunId`, `activeTabId`, `currentTaskId`) đều ghi xuyên suốt xuống IndexedDB (`settings` / `runtime_state` store).
- **Scheduling**: Dùng `alarms.create()` định kỳ (1 phút cho scheduler tick & watchdog, 5 phút cho sync & auto-export) kết hợp chuỗi sự kiện hoàn tất task để chạy liên tục khi đang trong phiên quét mà không cần `setInterval` giữ worker.
- **Tab Management**: Mở tối đa `maxConcurrentTabs` (mặc định `1` tab chuyên dụng được tái sử dụng hoặc đóng sạch sau mỗi task qua khối `finally`), đặt timeout cứng (mặc định 25 giây) và gỡ bỏ toàn bộ event listener khi xong task.

### 3.2 Multi-Strategy Ads Extractor (`src/extractor/`)
Mỗi listing card trên trang được đánh giá độc lập qua chuỗi chiến lược theo thứ tự độ tin cậy:
1. **`visible_ad_label`**: Tìm badge hiển thị văn bản quảng cáo chuẩn của Etsy (`/^ad(\s+by\b.*)?$/i`, `/^sponsored$/i`, `/ad by etsy seller/i`) trong các phần tử nhãn/metadata của card (loại trừ tiêu đề sản phẩm để không bắt nhầm áo in chữ `"Sponsored"`!).
2. **`aria_ad_badge`**: Kiểm tra `aria-label` trên phần tử chỉ báo quảng cáo (`aria-label="Ad by Etsy seller"` hoặc tương đương).
3. **`data_ad_attribute`**: Kiểm tra thuộc tính dữ liệu rõ ràng (`data-is-ad="true"`, `data-ad-listing="1"`, `.ad-indicator`).
4. **`logging_ad_url`**: Kiểm tra href chứa đường dẫn tracking quảng cáo đặc thù của Etsy (`/aclick?` kết hợp tham số quảng cáo).

Kết quả phân loại cho từng card:
- **`ad`**: Ít nhất 1 bằng chứng rõ ràng khớp → được thu thập thành `AdObservation`.
- **`organic`**: Trích xuất được `listing_id` hợp lệ, cấu trúc card đầy đủ và không có bất kỳ dấu hiệu quảng cáo nào → đếm vào `organicCount` để kiểm soát tỷ lệ quảng cáo/trang.
- **`unknown`**: Có dấu hiệu bất thường (ví dụ link `/aclick` nhưng bị lỗi cấu trúc DOM hoặc badge rỗng không xác minh được) → **không ghi nhận là ad**, chỉ tăng bộ đếm `unknownCount` và ghi cảnh báo nếu tỷ lệ `unknown` vượt ngưỡng để phát hiện sớm khi Etsy đổi giao diện.

### 3.3 Thiết kế Lưu trữ IndexedDB (`EtsyCollectorDB` - Version 1)
Gồm 8 Object Stores có đánh chỉ mục tối ưu:
1. `scan_targets`: Khóa chính `id`, indexes `by_enabled`, `by_priority`, `by_mode` (`discovery` | `tracking`).
2. `scan_tasks`: Khóa chính `task_id`, indexes `by_status`, `by_run_id`, `by_status_priority` (cho phép lấy từng lô nhỏ `pending` từ đĩa mà không nạp cả hàng nghìn task vào bộ nhớ).
3. `scan_runs`: Khóa chính `run_id`, indexes `by_date`, `by_status`.
4. `ad_observations`: Khóa chính `idempotency_key` (`${run_id}:${task_id}:${listing_id}:${position}`), indexes `by_observed_date`, `by_listing_id`, `by_sync_status`, `by_category_id`.
5. `master_listings`: Khóa chính `listing_id`, lưu `first_seen_at`, `last_seen_at`, `observed_count`, `categories`, `sort_modes`, `sync_status`.
6. `daily_unique_listings`: Khóa chính `${report_date}:${listing_id}`, index `by_report_date` (đảm bảo đếm Daily Unique Ads chính xác tuyệt đối trong O(1) lookup).
7. `sync_queue`: Khóa chính `batch_id`, indexes `by_status`, `by_next_retry_at`.
8. `logs_and_state`: Lưu `error_logs` (khóa tự tăng, index `by_level`, `by_timestamp`) và `kv_state` (`collector_settings`, `engine_checkpoint`).

**Chính sách Retention an toàn**: Tác vụ dọn dẹp định kỳ chỉ xóa các bản ghi `ad_observations` đã vượt quá `retentionDays` **VÀ** có `sync_status === 'synced'` (hoặc khi người dùng tắt hoàn toàn chế độ backend sync và đã xác nhận auto-export). Tuyệt đối không xóa dữ liệu `pending_sync`.

### 3.4 Discovery Scan vs Tracking Scan & Adaptive Discovery
- Mỗi `ScanTarget` có thuộc tính `scan_mode`: `'tracking'` hoặc `'discovery'`.
- **`tracking` targets**: Luôn giữ cố định danh mục, `sort_mode`, `market` và `max_pages` qua các ngày để tạo chuỗi thời gian chuẩn xác cho nghiên cứu lịch sử quảng cáo.
- **`discovery` targets**: Sau mỗi lượt quét, module `AdaptiveDiscovery` tính điểm hiệu quả:
  $$\text{Score} = 0.55 \times \text{NewListingsPerPage} + 0.30 \times \text{UniqueAdsPerPage} - 0.15 \times \text{DuplicateRate} - 0.50 \times \text{ErrorRate}$$
  Các target điểm cao được nâng độ ưu tiên và cấp thêm độ sâu trang (trong giới hạn `maxPagesCap`); các target bão hòa liên tiếp (ví dụ `newListings === 0` sau $N$ lần quét và `duplicateRate > 0.92`) sẽ tự động giảm tần suất (cooldown) nhưng không bị xóa.

### 3.5 Hợp đồng Tích hợp Backend & Etsy Bulk API v3
- **Endpoints**:
  - `POST /api/v1/collectors/etsy/ads/observations/batch` (alias tương thích `/api/collectors/etsy/ads/observations/batch`)
  - `POST /api/v1/collectors/etsy/ads/runs`
  - `POST /api/v1/collectors/heartbeat`
- **Bảo mật**: Extension chỉ gửi `Authorization: Bearer <collector_token>` (do người dùng nhập trong Settings, lưu cục bộ, không hardcode). Toàn bộ `ETSY_API_KEY` nằm hoàn toàn phía server.
- **Tối ưu gọi Etsy Bulk API v3**:
  1. Khi nhận danh sách `listing_id` từ batch quảng cáo, Backend kiểm tra bảng `listing_snapshots` xem hôm nay đã có snapshot mới (từ Shop Tracking, Listing Signal hoặc lượt quét trước trong vòng `freshnessHours`, mặc định 12h) hay chưa.
  2. Chỉ những `listing_id` mới hoặc đã cũ mới được đưa vào `bulk_refresh_queue`, chia thành từng gói **100 IDs** để gọi `GET /v3/application/listings/batch`.
  3. Trường `views` và `num_favorers`: giữ nguyên giá trị số nếu API trả về; nếu trường `views` bị khuyết hoặc `null`, lưu `views: null` (tuyệt đối không ghi `0`), đồng thời hỗ trợ cờ `enrichment_mode: 'full' | 'favorites_only'`.
