# REPOSITORY AUDIT REPORT — Etsy Ads Collector V1.0.0 → V1.1

## 1. End-to-End Data Flow Trace (V1.0.0)

Luồng dữ liệu thực tế đã được trace xuyên suốt toàn bộ codebase V1.0.0 và đối chiếu trực tiếp với dữ liệu chạy thử thực tế (`etsy_ads_2026-12-15_listings.csv`, 512 raw observations, 264 daily unique ads, 65 pages scanned, 1.409 skipped tasks):

```text
Start Round (Popup/Dashboard/Alarm)
  └─> ScanEngine.startScan() [src/engine/scan-engine.ts:103]
       ├─> Target Selection & Eager Task Generation: buildRoundRunAndTasks() [src/engine/scheduler.ts:60]
       │     (Sinh trước toàn bộ N trang * M targets vào bảng scan_tasks, ví dụ 606 tasks ở Round 5)
       └─> ScanEngine.processQueueLoop() [src/engine/scan-engine.ts:342]
             ├─> claimNextPendingTask() [src/storage/repositories.ts:221]
             ├─> Page Navigation: updateTab() + waitForTabComplete() [src/adapters/browser-adapter.ts:163, 191]
             ├─> Content Script Settling & Passive DOM Read [src/entrypoints/etsy.content.ts:59]
             ├─> Page Validation & Extraction: extractAdsFromDocument() [src/extractor/page-extractor.ts:80]
             │     ├─> detectPageSafetySignal() [src/extractor/safety-detector.ts:17]
             │     ├─> findListingCardElements() & evaluateListingCard() [src/extractor/strategies.ts:65, 182]
             │     └─> detectNextPage() [src/extractor/page-extractor.ts:47]
             ├─> Storage & 3-Level Deduplication: ingestObservationsBatch() [src/pipeline/deduplicator.ts:24]
             ├─> Run & Adaptive Stats Update: applyAdaptiveTargetUpdate() [src/engine/adaptive-discovery.ts:19]
             └─> Export & Sync: triggerExportDownload() / BackendSyncClient [src/pipeline/exporter.ts, sync-client.ts]
```

---

## 2. Tổng hợp Đối chiếu Triệu chứng Thực tế (Empirical Reconciliation)

Mọi con số từ phiên chạy thử của người vận hành đều khớp 100% với lỗi logic cụ thể trong mã nguồn V1.0.0:

- **21 Scan Targets** gồm đúng **10 target nhóm `/c/...` (Category/Subcategory)** và **11 target nhóm `/search?q=...` (Search)**.
- Trong `etsy_ads_2026-12-15_listings.csv`, **100% listing thu được** đến từ 10 target `/c/...` (`home-mugs`, `home-blankets`, `home-drinkware`, `home-decor`, `acc-hats`, `art-wall-art`, `paper-greeting-cards`, `clothing-womens`, `clothing-mens`, `clothing-kids`); **0 listing** nào đến từ 11 target `/search?q=...` (`T-shirts`, `Sweatshirts`, `Hoodies`, `Stickers`, `Canvas Prints`, `Phone Cases`, ...).
- **Round 1**: `21 pages scanned, 160 raw ads` = `10 trang /c/ × 16 ads + 11 trang /search/ × 0 ads`. Tức mỗi target chỉ quét đúng **Page 1** rồi toàn bộ Page `2..N` bị đánh dấu `SKIPPED`.
- **Tổng cộng 65 pages, 512 raw ads (`7.88 ads/page`)**: `32 lượt trang /c/ × 16 ads = 512 raw ads` cộng với `33 lượt trang /search/ × 0 ads = 65 trang` (`512 / 65 = 7.8769 ≈ 7.88 ads/page`).
- **Round 5**: Tạo trước `606 page tasks` (do nâng `max_pages = 250`), nhưng ngay sau Page 1 của 20 targets (`20 pages scanned`), toàn bộ `586` page tasks còn lại bị skip hàng loạt dẫn tới tổng **1.409 skipped tasks** và run kết thúc giả tạo với `COMPLETED (QUEUE_COMPLETED)`.
- **Tổng cột `Unique` của 5 Rounds**: `137 + 78 + 0 + 35 + 14 = 264` — bằng đúng `Daily Unique Ads (264)` vì trường `run.unique_ads_found` đang cộng dồn nhầm `newlyAddedToDailyUnique` thay vì `Round Unique Ads`.

---

## 3. Danh sách Lỗi Đã Xác nhận (Confirmed Bugs) & Vấn đề Nghi vấn (Suspected Issues)

### Nhóm P0 — Critical Collection, Pagination, Queue, Lifecycle & Safety Bugs

#### [P0-01] Confirmed Bug — Search Pages (`/search?q=...`) trả về 0 Ads do kiểm tra sai `aria-hidden="true"` và cấu trúc badge nhiều node con
- **Severity**: **P0 (Blocker cho Search Targets)**
- **Affected Modules**: `src/extractor/strategies.ts` (dòng 34–48, 198–232, 274–312), `src/extractor/page-extractor.ts`
- **Evidence**:
  - 0% dữ liệu trong `etsy_ads_2026-12-15_listings.csv` thuộc về `source_type = 'search'`.
  - Trên trang `/search` của Etsy, nhãn quảng cáo hiển thị cho người dùng thường được bọc trong `<span aria-hidden="true">Ad by Etsy seller</span>` hoặc `<span aria-hidden="true">Ad by ShopName</span>` đi kèm một thẻ `<span class="wt-screen-reader-only">Ad from shop ShopName</span>` (để trình đọc màn hình không đọc lặp hai lần).
- **Root Cause**:
  1. Hàm `isElementVisiblyRendered(el)` tại `strategies.ts:36` viết: `if (el.getAttribute('aria-hidden') === 'true') return false;`. Thuộc tính `aria-hidden="true"` chỉ ẩn phần tử với assistive screen-reader chứ **hoàn toàn hiển thị trên giao diện người dùng**. Việc trả về `false` khiến badge hiển thị bị bác bỏ, bật cờ `sawHiddenAdBadge = true`, và rơi xuống dòng 302 phân loại toàn bộ 16 thẻ quảng cáo trên trang `/search` thành `unknown` (`hidden_ad_badge_without_visible_evidence`) → `0 confirmed ads`!
  2. Thẻ `.wt-screen-reader-only` đi kèm trên trang `/search` dùng mẫu câu `"Ad from shop <Shop>"` / `"Advertisement from shop ..."` chưa có trong `EXPLICIT_AD_TEXT_PATTERNS`, trong khi thẻ `<p>` cha chứa nhiều hơn 2 thẻ con (`el.children.length > 2` bị bỏ qua ở dòng 208).
  3. Ngoài ra, kết quả trích xuất `PageExtractionResult` thiếu enum `ExtractionOutcome` (`SUCCESS_WITH_ADS`, `SUCCESS_ZERO_ADS`, `INCOMPLETE_RENDER`, `INVALID_PAGE`, `ACCESS_RESTRICTED`, `CAPTCHA_DETECTED`, `EXTRACTOR_ERROR`) và thiếu thông tin chẩn đoán (`expected_url`, `actual_url`, `expected_page`, `detected_page`), khiến trang lỗi render hoặc trang bị chặn ngầm bị đối xử giống trang hợp lệ có 0 ads.
- **Proposed Fix**:
  - Bỏ điều kiện loại trừ `aria-hidden="true"` khỏi kiểm tra hiển thị thị giác; tách rõ kiểm tra CSS ẩn thực sự (`hidden`, `display: none`, `visibility: hidden`, `.wt-display-none`) và kiểm tra cặp nhãn quảng cáo Etsy (`Ad by ...`, `Ad from shop ...`, `Sponsored`, badge `data-ad-*`, link có `plkey` đi kèm chỉ báo ad).
  - Bổ sung đầy đủ `ExtractionOutcome` và đối tượng `PageDiagnostics` vào `PageExtractionResult`.
- **Regression Risk**: Trung bình — cần bộ regression test chặt chẽ đảm bảo thẻ organic có tiêu đề chứa chữ `"Sponsored"` hoặc `"Ad"` và template ẩn thực sự (`display:none`) vẫn đạt **0% false positive**.

---

#### [P0-02] Confirmed Bug — `detectNextPage()` khớp nhầm `.wt-action-group` ở đầu trang khiến mọi Target dừng ở Page 1
- **Severity**: **P0 (Phá hỏng toàn bộ Pagination)**
- **Affected Modules**: `src/extractor/page-extractor.ts` (dòng 47–75), `src/adapters/browser-adapter.ts` (dòng 191–241), `src/engine/scan-engine.ts` (dòng 473–475, 587–603)
- **Evidence**:
  - Mọi round đều chỉ quét đúng 1 trang/target (Round 1: 21 trang cho 21 targets; Round 5: 20 trang cho 20 targets dù lập lịch 606 trang).
  - Trong `etsy_ads_2026-12-15_listings.csv` (dòng 32, 39, 43, 88), cùng một nhóm listing của `clothing-womens` xuất hiện lặp lại cách nhau đúng 10 giây (`20:45:02Z` và `20:45:12Z`).
- **Root Cause**:
  1. **Selector khớp nhầm phần tử đầu trang (`page-extractor.ts:48-50`)**: `doc.querySelector('nav[aria-label*="Pagination" i], [data-clg-id="WtPagination"], .wt-action-group')` trả về phần tử **đầu tiên trong DOM** khớp bất kỳ selector nào. Trên Etsy, `.wt-action-group` được dùng cho cụm nút bộ lọc / sắp xếp nằm **phía trên danh sách sản phẩm**. Vì `paginationNav` trỏ nhầm vào thanh filter này (không chứa link `page=2` hay nút `Next`) và khác `null`, nhánh fallback dòng 53 cũng không bao giờ chạy → `detectNextPage()` luôn trả về `false` ngay tại Page 1!
  2. **Race condition khi tái sử dụng tab (`browser-adapter.ts:191-195`)**: Ngay sau `updateTab(tabId, nextUrl)`, hàm `waitForTabComplete()` gọi `getTab(tabId)`. Trong vài chục mili-giây trước khi trình duyệt bắt đầu điều hướng mới, tab vẫn giữ `status === 'complete'` và `url` của trang cũ, khiến `waitForTabComplete()` trả về ngay lập tức và đọc lại DOM trang cũ!
  3. **Thiếu xác thực Page Identity**: Không kiểm tra `actualUrl` / số trang active trên thanh phân trang DOM có khớp `expectedPage` hay không, không phát hiện trường hợp Etsy redirect `page=999` về `page=1` hoặc lặp nguyên xi tập listing của trang trước.
  4. **Xung đột `max_pages = 250` và `max_pages_cap = 25`**: `AdaptiveDiscovery` ghi đè trực tiếp trường `target.max_pages` của người dùng thay vì tách `configured_max_pages` (do người dùng đặt) và `effective_max_pages` (giới hạn thực thi theo adaptive/budget).
- **Proposed Fix**:
  - Viết lại bộ phân tích phân trang `analyzePagination(doc, expectedPage, actualUrl)` chỉ tìm trong các vùng pagination chuẩn (`nav[aria-label*="Pagination" i]`, `[data-clg-id="WtPagination"]`, `[data-search-pagination]`, `.search-pagination`), trích xuất `detectedCurrentPage`, `maxDetectedPage`, `hasNextPage` và đối chiếu chữ ký tập listing (`pageSignature`) với trang liền trước để chặn redirect về Page 1 / lặp nội dung.
  - Sửa `navigateScannerTab()` đợi sự kiện điều hướng thực sự hoàn tất tới URL đích thay vì tin vào `status === 'complete'` tức thời của tab cũ.
  - Tách bạch `configured_max_pages`, `effective_max_pages`, `detected_available_pages`, `scanned_pages`, `skipped_pages`.
- **Regression Risk**: Thấp khi có bộ unit/integration test cho Page 1 → Page 2 → Middle → Final → Redirect-to-1 → Duplicate-content.

---

#### [P0-03] Confirmed Bug — Eager Task Generation sinh hàng nghìn bản ghi `SKIPPED` không rõ nguyên nhân và Race Condition đóng tab khi Stop/Pause
- **Severity**: **P0**
- **Affected Modules**: `src/engine/scheduler.ts` (dòng 96–130), `src/engine/scan-engine.ts` (dòng 210, 248–274, 511–524, 650–667), `src/storage/repositories.ts`
- **Evidence**:
  - `Skipped Tasks: 1.409`; Round 5 sinh trước `606` tasks cho 1 round.
  - Log ghi nhận lỗi `Scan tab <id> was closed before completing load`.
- **Root Cause**:
  1. **Eager Queue Explosion**: Khi `max_pages = 250`, scheduler chèn trước cả 250 dòng vào IndexedDB trước khi biết danh mục đó có trang 2 hay không, hoặc có chạm page budget / safety pause trước đó hay không.
  2. **Tab Close Race khi Stop/Pause**: `pauseScan()` và `stopScan()` gọi `releaseScannerTab()` (`chrome.tabs.remove`) ngay khi một `executeSingleTask()` đang chờ `waitForTabComplete()`. Sự kiện `tabs.onRemoved` ném lỗi `"Scan tab X was closed before completing load"`, rơi vào khối `catch` của `executeSingleTask()`, bị log nhầm thành lỗi hệ thống (`TASK_ERROR`) và thậm chí bị đẩy ngược về `status: 'pending'` sau khi `cancelPendingTasksForStop()` đã chạy xong!
- **Proposed Fix**:
  - Chuyển sang kiến trúc **Parent `ScanJob` (`run_id + target_id + sort_mode`) + Lazy Child `ScanTask` (từng trang)**: khi bắt đầu Round, chỉ khởi tạo các `ScanJob` và sinh `ScanTask` cho `page = 1` (hoặc `checkpoint_next_page` khi resume). Trang `page + 1` chỉ được sinh khi trang `page` hoàn tất hợp lệ (`SUCCESS_WITH_ADS` hoặc `SUCCESS_ZERO_ADS`), `has_next_page === true`, chưa lặp nội dung, và còn trong `effective_max_pages` + `daily_page_budget` + `daily_unique_target`.
  - Trang bị chuẩn hóa `SkipReason` (`DAILY_TARGET_REACHED`, `DAILY_PAGE_BUDGET_REACHED`, `PAGINATION_END`, `OPERATOR_STOPPED`, `TARGET_DISABLED`, `DUPLICATE_TASK`, `ADAPTIVE_LIMIT_REACHED`, `ACCESS_RESTRICTED`, `CONFIG_CHANGED`).
  - Bổ sung cờ trạng thái chuyển tiếp `STOPPING` / abort token theo từng lượt điều hướng để phân biệt rõ operator đóng/dừng tab, browser shutdown, và lỗi mạng thực sự.
- **Regression Risk**: Trung bình — cần đảm bảo migration tương thích ngược với bảng `scan_tasks` hiện có của V1.0.

---

#### [P0-04] Confirmed Bug — Đánh dấu sai `COMPLETED (QUEUE_COMPLETED)` cho Run bị cắt cụt hoặc lỗi hàng loạt
- **Severity**: **P0**
- **Affected Modules**: `src/engine/scan-engine.ts` (dòng 400–402, 669–697), `src/types/schemas.ts`
- **Evidence**: Round 5 lên kế hoạch 606 trang, chỉ quét 20 trang, skip 586 trang nhưng kết thúc với trạng thái xanh `Completed` và lý do `QUEUE_COMPLETED`.
- **Root Cause**: `completeActiveRun()` luôn gán `status: 'completed'` bất kể số trang hợp lệ đạt bao nhiêu hay tất cả các trang đều gặp lỗi / bị chặn.
- **Proposed Fix**:
  - Chuẩn hóa máy trạng thái Run & Engine: `IDLE`, `RUNNING`, `PAUSED`, `SAFETY_PAUSED`, `STOPPING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `STOPPED`, `FAILED`.
  - Phân biệt rõ `CompletionReason`: `COMPLETED_AS_PLANNED`, `COMPLETED_PAGINATION_END`, `COMPLETED_DAILY_TARGET_REACHED`, `COMPLETED_PAGE_BUDGET_REACHED`, `PARTIALLY_COMPLETED_WITH_ERRORS`, `STOPPED_BY_OPERATOR`, `STOPPED_ACCESS_RESTRICTED`, `FAILED_ALL_TASKS`.
  - Nếu có lỗi trích xuất / target bị bỏ dở khiến chỉ một phần kế hoạch hoàn thành → `PARTIALLY_COMPLETED`; nếu `valid_pages === 0 && attempted_pages > 0` → `FAILED`.
- **Regression Risk**: Thấp.

---

#### [P0-05] Confirmed Bug — Safety Lock (`SAFETY_PAUSED`) bị xóa ngầm khi bấm `Stop`, cho phép Scheduled Alarm tự động chạy lại sau khi dính CAPTCHA
- **Severity**: **P0 (Rủi ro Compliance & An toàn truy cập)**
- **Affected Modules**: `src/engine/scan-engine.ts` (dòng 248–274, 300–303, 435–452), `src/entrypoints/popup/PopupApp.tsx` (dòng 94)
- **Evidence**: Trong log thực tế xuất hiện chuỗi `CAPTCHA_DETECTED` → `SAFETY_PAUSE` → các Round `Stopped` → `RESUMED` / Round mới tiếp tục chạy, đồng thời Popup vẫn hiện cảnh báo CAPTCHA cũ.
- **Root Cause**:
  1. Khi hệ thống đang ở `paused_safety`, nếu người vận hành nhấn nút **Stop**, hàm `stopScan()` ghi đè `runtimeState.status = 'stopped'` nhưng **giữ nguyên** `safety_block_reason` khác `null`.
  2. Ở phút tiếp theo, alarm `handleSchedulerTick()` kiểm tra `if (state.status === 'paused' || state.status === 'paused_safety') return;`. Vì `status` đã thành `'stopped'`, scheduler **tự động kích hoạt Round mới** bất chấp lệnh khóa an toàn CAPTCHA chưa hề được xác nhận!
  3. Khi phát hiện CAPTCHA, engine cũng chưa hủy ngay các pending tasks/jobs còn lại trong run hiện tại.
- **Proposed Fix**:
  - Tách cờ khóa độc lập `safety_lock_active: boolean` + `safety_lock_reason` + `safety_locked_at` trong `EngineRuntimeState`.
  - Khi gặp CAPTCHA / HTTP 403 / 429 / Access Restriction: bật `safety_lock_active = true`, chuyển engine sang `safety_paused`, hủy toàn bộ pending navigations với lý do `ACCESS_RESTRICTED`, đóng/ngắt phiên quét hiện tại và chặn tuyệt đối cả `handleSchedulerTick()` lẫn `startScan()` cho đến khi người vận hành thực hiện thao tác `ACKNOWLEDGE_AND_CLEAR_SAFETY_LOCK` tường minh.
  - Bấm `Stop` khi đang `safety_paused` sẽ kết thúc Run hiện tại với `STOPPED_ACCESS_RESTRICTED` nhưng **vẫn giữ `safety_lock_active = true`** để scheduler không tự ý chạy nền.
- **Regression Risk**: Thấp.

---

### Nhóm P1 — Data Integrity, Statistics, Adaptive Discovery, Scheduler, Storage & Sync

#### [P1-01] Confirmed Bug — Cột `Unique` của từng Round thực chất là `Daily New Additions`, không phải `Round Unique Ads`
- **Severity**: **P1 (Sai lệch số liệu phân tích)**
- **Affected Modules**: `src/engine/scan-engine.ts` (dòng 485), `src/storage/repositories.ts` (dòng 403–456), `src/entrypoints/dashboard/DashboardApp.tsx`
- **Evidence**: Tổng cột `Unique` của Round 1..5 (`137 + 78 + 0 + 35 + 14 = 264`) bằng y hệt `Daily Unique Ads = 264`. Round 5 quét 144 raw ads nhưng chỉ báo `Unique = 14`.
- **Root Cause**: Dòng 485 của `scan-engine.ts` cộng `ingested.newlyAddedToDailyUnique` vào `run.unique_ads_found` thay vì đếm tập `listing_id` phân biệt xuất hiện trong phạm vi `run_id` đó. Ngoài ra, `ads_per_page` chia cho tổng trang quét kể cả trang lỗi / trang bị chặn thay vì `valid_pages`.
- **Proposed Fix**:
  - Định nghĩa và lưu trữ tách biệt, nhất quán trên mọi màn hình:
    - `raw_observations`
    - `round_unique_ads` (`COUNT DISTINCT listing_id` trong round)
    - `daily_new_additions` (số listing xuất hiện lần đầu trong ngày tại round đó)
    - `daily_unique_ads` (`COUNT DISTINCT listing_id` trong ngày báo cáo theo `Asia/Ho_Chi_Minh`)
    - `new_master_listings` (số listing lần đầu xuất hiện trong toàn database)
    - `existing_master_listings`
    - `duplicate_observations` & `duplicate_rate = (raw_observations - daily_unique_ads) / raw_observations`
    - `attempted_pages`, `valid_pages`, `pages_with_ads`, `zero_ads_pages`, `extraction_errors`, `restricted_pages`, `skipped_tasks`
    - `ads_per_valid_page = raw_observations / valid_pages` (an toàn khi `valid_pages = 0`)
    - `unique_yield_per_attempt = daily_unique_ads / attempted_pages`
- **Regression Risk**: Thấp.

---

#### [P1-02] Confirmed Bug — Adaptive Score bão hòa ở `100` hoặc `40` ngay từ trang đầu tiên và trộn lẫn lỗi kỹ thuật với hiệu quả danh mục
- **Severity**: **P1**
- **Affected Modules**: `src/engine/adaptive-discovery.ts` (dòng 53–106)
- **Evidence**: Nhiều category nhảy vọt lên `Score = 100` ngay sau 1 trang, trong khi toàn bộ search targets (0 ads do lỗi extractor) nhận đúng `Score = 40`.
- **Root Cause**: Công thức tuyến tính `40 + 14 * newListingsPerPage + 4 * uniqueAdsPerPage` cho ra `328` → cắt trần `100` ngay ở trang đầu tiên có 16 ads mới, và cho ra `40` khi `0 ads`; không có cỡ mẫu tối thiểu (`MIN_SAMPLE_PAGES`), đồng thời ghi đè trực tiếp `target.max_pages`.
- **Proposed Fix**:
  - Tách thành 2 chỉ số độc lập:
    1. **`target_health_score` (0–100 & trạng thái `healthy | degraded | Failing | restricted | untested`)**: dựa trên tỷ lệ `valid_pages / attempted_pages`, lỗi trích xuất, page identity mismatch và access restriction.
    2. **`discovery_score` (0–100)**: chỉ tính trên `valid_pages` với Bayesian shrinkage về prior `50` khi `valid_pages < MIN_SAMPLE_PAGES (5)`, kết hợp `new_listings_per_valid_page`, `daily_unique_yield_per_page`, `shop_diversity` và xu hướng gần nhất.
  - Tuyệt đối không sửa `configured_max_pages`, và giữ Fixed Tracking targets độc lập 100%.
- **Regression Risk**: Thấp.

---

#### [P1-03] Confirmed Bug — Ngữ nghĩa Sort Mix 70/30, giới hạn Rounds/Day (Round #5 khi giới hạn là 4) và kiểm tra Feasibility
- **Severity**: **P1**
- **Affected Modules**: `src/engine/scheduler.ts`, `src/engine/scan-engine.ts` (dòng 323–335), `src/entrypoints/dashboard/`
- **Evidence**: Cài đặt `4 rounds/day`, `interval 180 min` nhưng xuất hiện `Round #5` trong vài phút; `5.000 target` với `650 page budget` ở mức `4.06 unique/page` chỉ dự kiến đạt `~2.640 unique ads` nhưng không có cảnh báo khả thi.
- **Root Cause**:
  1. `startScan({ trigger: 'manual' })` dùng chung bộ đếm round với `scheduled` mà không phân biệt trên UI, và `handleSchedulerTick()` bỏ qua kiểm tra `round_interval_minutes` nếu `latestRun.ended_at === null`.
  2. Sort Mix `70% Relevancy / 30% Most Recent` chỉ xoay vòng chẵn/lẻ theo số thứ tự round (50%/50% khi chạy 2 round!) thay vì phân bổ ngân sách trang / job theo đúng tỷ trọng 70/30 cho Discovery và giữ cố định có kiểm soát cho Tracking.
  3. Thiếu bộ tính toán **Target & Budget Feasibility** dựa trên `measured_unique_yield` và cỡ mẫu.
- **Proposed Fix**:
  - Phân tách rõ `scheduled_runs_today` (bị chặn nghiêm ngặt bởi `rounds_per_day` và `round_interval_minutes` tính từ `latestRun.ended_at ?? latestRun.started_at`) với `manual_runs_today`.
  - Cài đặt phân bổ Sort Mix rõ ràng ở cấp **Job / Page Allocation** cho Discovery (ví dụ 70% page budget của target cho `relevancy`, 30% cho `most_recent`) và cố định cấu hình cho Tracking, hiển thị minh bạch trên UI.
  - Thêm module `evaluateCollectionFeasibility()` tính `projected_daily_unique_ads`, `confidence_level` (`low | medium | high` theo số `valid_pages`) và hiển thị cảnh báo ngay trên Overview & Settings mà không tự ý tăng budget/rate.
- **Regression Risk**: Thấp.

---

#### [P1-04] Confirmed Bug — Truy vấn `getAll()` toàn bảng trên IndexedDB gây nghẽn ở quy mô 40K–1M bản ghi
- **Severity**: **P1 (Scalability & Memory)**
- **Affected Modules**: `src/storage/db.ts`, `src/storage/repositories.ts` (dòng 407, 467)
- **Root Cause**: `getDailyStatsSummary()` nạp toàn bộ `ad_observations` trong ngày vào RAM mỗi 2 giây; `queryMasterListings()` gọi `db.getAll('master_listings')` rồi lọc và sắp xếp trong bộ nhớ JavaScript.
- **Proposed Fix**:
  - Nâng cấp không phá hủy dữ liệu lên **IndexedDB Schema v2 (`DB_VERSION = 2`)**:
    - Bổ sung bảng `scan_jobs` (quản lý parent jobs cho lazy pagination).
    - Bổ sung bảng `daily_rollups` (lưu thống kê cộng dồn nguyên tử theo `report_date`, đọc O(1) cho Popup/Overview).
    - Bổ sung bảng `run_unique_index` (khóa `${run_id}:${listing_id}` để tính `round_unique_ads` chính xác O(1) không cần nạp mảng vào RAM).
    - Bổ sung trường `observed_days_count` trên `master_listings` và dùng cursor theo index `by_last_seen_at` / `by_sync_status` kèm giới hạn trang để tìm kiếm mượt ở mức `40.000 – 100.000+` listings và `1.000.000` observations.
    - Tự động snapshot backup metadata vào `kv_state` trước khi chạy migration v1 → v2 và bảo toàn 100% dữ liệu V1 đang có.
- **Regression Risk**: Trung bình — bắt buộc kiểm thử migration từ DB v1 có sẵn dữ liệu sang DB v2.

---

#### [P1-05] Confirmed Bug — Hiển thị `512 Pending Sync` gây hiểu nhầm khi đang ở chế độ `Local Only`
- **Severity**: **P1**
- **Affected Modules**: `src/pipeline/deduplicator.ts`, `src/pipeline/sync-client.ts`, `src/pipeline/exporter.ts`, `src/entrypoints/popup/PopupApp.tsx`, `src/entrypoints/dashboard/DashboardApp.tsx`
- **Evidence**: Người dùng chạy `Local Only` (`backend_enabled = false`), hàng đợi batch trống nhưng UI báo `512 pending` như thể đồng bộ bị kẹt.
- **Proposed Fix**:
  - Chuẩn hóa vòng đời trạng thái đồng bộ: `local_only`, `ready_to_sync`, `queued`, `uploading`, `synced`, `failed`, `retry_scheduled`. Khi `backend_enabled = false`, bản ghi mới mang trạng thái `local_only` (và tự động chuyển sang `ready_to_sync` nếu người dùng bật Backend Sync).
  - Hỗ trợ **Partial Batch Success** trong hợp đồng Backend Sync, hỗ trợ xuất dữ liệu theo **Date Range** (`startDate..endDate`), xuất kèm `diagnostics.json`, và giữ `listing_id` luôn ở kiểu chuỗi chuẩn trong CSV/JSON.
- **Regression Risk**: Thấp.

---

### Nhóm P2 — Operational UI/UX Optimization

#### [P2-01] UI/UX — Tối ưu mật độ thông tin, xử lý tập dữ liệu lớn và cảnh báo ngữ cảnh trên 8 Tabs & Popup
- **Severity**: **P2**
- **Affected Modules**: `src/entrypoints/popup/PopupApp.tsx`, `src/entrypoints/dashboard/*`, `src/ui/components.tsx`
- **Root Cause & Vấn đề**:
  - **Popup**: Hiển thị lỗi/CAPTCHA lịch sử ngay cả khi không còn khóa an toàn đang hoạt động.
  - **Overview**: KPI cards hơi cao, thiếu phân rã `Page Outcomes` (`With Ads`, `Zero Ads`, `Invalid/Incomplete`, `Restricted`, `Errors`), thiếu `Feasibility Projection`, `Round Performance Chart`, `Collector Health` và khối `Issues Requiring Attention`; biểu đồ giờ chiếm nhiều chiều cao khi ít dữ liệu.
  - **Scan Targets**: Chưa nhóm theo `Parent Category` có đóng/mở (collapse/expand), thiếu thao tác **Bulk Enable/Disable & Bulk Edit**, thiếu cột `Effective Pages`, `Health`, và drawer xem chi tiết chẩn đoán từng target.
  - **Scan Queue**: Mặc định hiển thị trộn lẫn hàng nghìn task `skipped`, chưa nhóm theo `Round / Target Job`, thiếu cột `Skip Reason` và phân trang gọn.
  - **Collected Ads**: Thiếu `Observed Days`, `New vs Existing badge`, thumbnail thụ động (nếu DOM thẻ listing đã có sẵn `image_url`, tuyệt đối không tải trang chi tiết), và cần truy vấn cursor nhanh cho >40K bản ghi.
  - **Scan History**: Cần hiển thị `Duration`, `Planned / Attempted / Valid Pages`, tách rõ `Round Unique` và `Daily New Additions`, cho phép bấm vào một Run để xem chi tiết từng category và lỗi trong run đó.
  - **Logs**: Thiếu ô tìm kiếm từ khóa, lọc theo `Round`, `Target`, `Error Code`, ẩn thông tin nhạy cảm (token) và nút **Export Diagnostics**.
  - **Settings**: Form cuộn dọc quá dài; cần chia thanh điều hướng con 10 nhóm rõ ràng, giữ trạng thái nháp (`unsaved changes` indicator) không bị mất khi chuyển nhóm, kèm inline validation & help text.
- **Regression Risk**: Thấp.
