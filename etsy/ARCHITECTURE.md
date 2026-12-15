# ARCHITECTURE: Etsy Ads Collector V1.1

## 1. Tổng quan Thay đổi Kiến trúc V1.0 → V1.1

Phiên bản V1.1 giữ nguyên kiến trúc nền tảng **Passive DOM Observation + Persistent IndexedDB + Backend Bulk API v3 Enrichment**, đồng thời nâng cấp 5 cơ chế cốt lõi để khắc phục triệt để các lỗi phát hiện qua phiên chạy thực tế:

1. **Lazy Two-Tier Queue (`ScanJob` → `ScanTask`)**:
   - Thay vì sinh trước hàng trăm `ScanTask` ngay lúc bắt đầu Round (gây 1.409 bản ghi `skipped`), mỗi tổ hợp `(run_id, target_id, sort_mode)` được quản lý bởi một **`ScanJob`** lưu checkpoint `next_page_to_scan` và `effective_max_pages`.
   - Tại mỗi thời điểm, mỗi `ScanJob` chỉ có tối đa **1 `ScanTask` đang chờ/chạy**. Trang `page + 1` chỉ được cấp phát khi trang `page` trả về `SUCCESS_WITH_ADS` hoặc `SUCCESS_ZERO_ADS`, `has_next_page === true`, xác thực đúng `Page Identity` (không bị redirect về Page 1, không lặp nguyên tập listing trang trước), và chưa chạm `daily_page_budget` hay `daily_unique_ads_target`.
2. **Outcome-Driven Extractor & Pagination Verifier**:
   - Mọi lượt trích xuất trang trả về một trong 8 `ExtractionOutcome`:
     `SUCCESS_WITH_ADS` | `SUCCESS_ZERO_ADS` | `INVALID_PAGE` | `INCOMPLETE_RENDER` | `EXTRACTOR_ERROR` | `NETWORK_ERROR` | `ACCESS_RESTRICTED` | `CAPTCHA_DETECTED`.
   - Bộ nhận diện quảng cáo xử lý chính xác cặp thẻ accessibility của Etsy trên cả `/search` lẫn `/c/` (`<span aria-hidden="true">Ad by ...</span>` + `<span class="wt-screen-reader-only">Ad from shop ...</span>`), vẫn loại trừ chặt chẽ vùng tiêu đề sản phẩm.
3. **Independent Safety Lock State Machine**:
   - Cờ `safety_lock_active` tồn tại độc lập với trạng thái kết thúc của một Run đơn lẻ. Bấm `Stop` khi đang `SAFETY_PAUSED` sẽ đóng Run hiện tại với lý do `STOPPED_ACCESS_RESTRICTED` nhưng **không mở khóa scheduler**, ngăn chặn tuyệt đối việc alarm định kỳ tự chạy lại khi chưa có xác nhận quyền truy cập của người vận hành.
4. **IndexedDB Schema v2 (O(1) Rollups & Cursor Pagination)**:
   - Bổ sung 3 object stores mới (`scan_jobs`, `daily_rollups`, `run_unique_index`) và nâng cấp không mất dữ liệu từ DB v1.
   - Popup và Overview đọc trực tiếp từ `daily_rollups` trong **O(1)** mà không bao giờ gọi `getAll()` trên bảng `ad_observations`.
   - Màn hình `Collected Ads` duyệt qua index cursor `by_last_seen_at` / `by_sync_status` để phản hồi tức thời ở quy mô `40.000 – 100.000+` master listings.
5. **Decoupled Target Health & Bayesian Discovery Score**:
   - `target_health` phản ánh độ tin cậy kỹ thuật của nguồn quét (`valid_pages / attempted_pages`).
   - `discovery_score` chỉ đánh giá tiềm năng phát hiện mẫu quảng cáo mới trên các `valid_pages`, dùng Bayesian shrinkage với cỡ mẫu tối thiểu `MIN_SAMPLE_PAGES = 5` để tránh bão hòa điểm `100` hoặc `40` sau 1–2 trang.

---

## 1b. Đồng bộ với Merch Research (V1.3)

```text
Phiên quét kết thúc ─► planner: gom trang thành lô ─► sync_queue (nội dung + SHA-256 + số thứ tự)
                                                        │ PUT /sessions/{id}
                                                        │ PUT /sessions/{id}/batches/{seq}   (gửi lại đúng từng byte)
                                                        ▼ POST /sessions/{id}/finalize ─► "finalized" ─► synced
```

- Hợp đồng: `docs/merch-research/collector-sync-api.v1.json` (nguồn chuẩn nằm ở Merch Research). Mã nguồn: `src/sync/`.
- Đơn vị đồng bộ là phiên. `synced` chỉ được ghi sau khi máy chủ trả `finalized`; trước đó nội dung lô được giữ lại.
- Mỗi lúc có một lượt đồng bộ, lưu trong `kv_state` (`sync_job`). Alarm và lúc mở trình duyệt sẽ chạy tiếp lượt dở dang.
- Lỗi token hoặc quyền dừng cả lượt. Lỗi của một phiên chỉ dừng phiên đó. Lỗi mạng và lỗi 5xx được thử lại, chờ 5 giây rồi gấp đôi tới 15 phút.
- `Collection` (lượt quét) và `Sync` (đồng bộ) là hai trạng thái riêng. Trạng thái làm giàu dữ liệu chỉ có ở Merch Research.

---

## 2. Sơ đồ Máy Trạng thái Vận hành (V1.1 State Machine)

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> RUNNING: Start Round (Manual / Scheduled)
    RUNNING --> PAUSED: Operator Pause / Outside Operating Hours
    PAUSED --> RUNNING: Operator Resume
    RUNNING --> STOPPING: Operator Stop
    PAUSED --> STOPPING: Operator Stop
    STOPPING --> STOPPED: In-flight Tab Safely Released
    RUNNING --> SAFETY_PAUSED: CAPTCHA / HTTP 429 / 403 / Restricted
    SAFETY_PAUSED --> SAFETY_PAUSED: Scheduled Alarm Ignored (Lock Active)
    SAFETY_PAUSED --> RUNNING: Operator Confirms Access & Resumes
    SAFETY_PAUSED --> IDLE: Operator Confirms Access After Stopping Run
    RUNNING --> COMPLETED: Planned / Budget / Target / Pagination End
    RUNNING --> PARTIALLY_COMPLETED: Queue Drained With Partial Page Errors
    RUNNING --> FAILED: 0 Valid Pages Across Attempted Tasks
    COMPLETED --> IDLE
    PARTIALLY_COMPLETED --> IDLE
    STOPPED --> IDLE: Next Authorized Start
    FAILED --> IDLE
```

---

## 3. Lược đồ IndexedDB `EtsyAdsCollectorDB` — Version 4

| Object Store | Key Path | Indexes chính | Vai trò trong V1.1 |
|---|---|---|---|
| `scan_targets` | `id` | `by_scan_mode`, `by_priority`, `by_parent_category` | Lưu cấu hình `configured_max_pages`, `target_health`, `discovery_score` |
| `scan_jobs` *(Mới v2)* | `job_id` | `by_run_id`, `by_status` | Quản lý tiến độ lazy pagination cho từng `(run, target, sort)` |
| `scan_tasks` | `task_id` | `by_status`, `by_run_id`, `by_job_id`, `by_dedupe_signature` | Lưu từng trang thực thi kèm `outcome`, `skip_reason`, `diagnostics` |
| `scan_runs` | `run_id` | `by_report_date`, `by_status` | Thống kê chuẩn xác `round_unique_ads` vs `daily_new_additions`, page outcomes |
| `ad_observations` | `idempotency_key` | `by_report_date`, `by_listing_id`, `by_sync_status`, `by_category_id`, `by_run_id` | Lịch sử quan sát quảng cáo (`local_only` / `ready_to_sync` / `synced` / ...) |
| `master_listings` | `listing_id` | `by_last_seen_at`, `by_sync_status`, `by_first_report_date`, `by_observed_count` | Bản ghi listing duy nhất kèm `observed_days_count`, passive `image_url` |
| `daily_unique_listings` | `key` | `by_report_date`, `by_listing_id` | Đảm bảo đếm `Daily Unique Ads` O(1) theo ngày báo cáo |
| `daily_rollups` *(Mới v2)* | `report_date` | — | Tổng hợp sẵn KPI ngày, page outcomes & mảng 24 giờ cho Overview/Popup O(1) |
| `run_unique_index` *(Mới v2)* | `key` (`run_id:listing_id`) | `by_run_id` | Đảm bảo đếm `Round Unique Ads` chính xác tuyệt đối O(1) |
| `page_scans` *(v3)* | `page_scan_id` | `by_session_id`, `by_target_id`, `by_report_date` | Kết quả của từng trang đã mở |
| `sync_queue` *(v4)* | `batch_id` | `by_session_id` | Lô đã đóng gói: nội dung, SHA-256, số thứ tự, trạng thái `stored` / `confirmed` / `abandoned` |
| `sync_sessions` *(v4)* | `session_id` | `by_status` | Trạng thái đồng bộ của từng phiên |
| `error_logs` | `id` (auto) | `by_level`, `by_timestamp`, `by_code` | Nhật ký vận hành & chẩn đoán đã lọc bỏ dữ liệu nhạy cảm |
| `kv_state` | `key` | — | Lưu `collector_settings`, `engine_runtime_state`, `v1_migration_backup` |

---

## 4. Định nghĩa Thống kê Thống nhất (Single Source of Truth)

Mọi màn hình (`Popup`, `Overview`, `Scan Targets`, `Scan History`, `Collected Ads`, `Export Manifest`) bắt buộc dùng chung các công thức sau:

- **Raw Observations** ($R$): Tổng số bản ghi quảng cáo hợp lệ được trích xuất.
- **Daily Unique Ads** ($U_{\text{day}}$): `COUNT(DISTINCT listing_id)` trong ngày báo cáo (`Asia/Ho_Chi_Minh`).
- **Round Unique Ads** ($U_{\text{round}}$): `COUNT(DISTINCT listing_id)` xuất hiện bên trong đúng `run_id` đó (lưu qua `run_unique_index`).
- **Daily New Additions (per Round)** ($\Delta U_{\text{day}}$): Số `listing_id` xuất hiện **lần đầu tiên trong ngày** tại round đó ($\sum_{\text{rounds}} \Delta U_{\text{day}} = U_{\text{day}}$).
- **New Master Listings** ($N_{\text{master}}$): Số `listing_id` xuất hiện **lần đầu tiên trong toàn bộ cơ sở dữ liệu**.
- **Duplicate Rate**: $\max(0, R - U_{\text{day}}) / R$ (trả về `0` khi $R = 0$).
- **Ads per Valid Page**: $R / P_{\text{valid}}$ (chỉ tính trên các trang có `outcome` là `SUCCESS_WITH_ADS` hoặc `SUCCESS_ZERO_ADS`; trả về `0` khi $P_{\text{valid}} = 0$).
- **Unique Yield per Attempt**: $U_{\text{day}} / P_{\text{attempted}}$ (trả về `0` khi $P_{\text{attempted}} = 0$).
