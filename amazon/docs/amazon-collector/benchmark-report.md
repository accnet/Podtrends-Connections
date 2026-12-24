# Báo cáo Nghiên cứu Khả thi & Benchmark Hiệu năng — Amazon Collector V1 (Data Contract First)

- **Dự án**: Amazon Collector V1 (Chrome Manifest V3 phục vụ pipeline **Amazon Best Sale** của [`accnet/merch-research`](https://github.com/accnet/merch-research))
- **Phiên bản Extension**: `1.0.0` (Manifest V3, Native ES Modules, `DB_VERSION = 2`, Load Unpacked)
- **Môi trường kiểm thử thực nghiệm**: Windows (`win32`), Chromium `156.0.8078.4`, 12 Logical CPU Cores, Python `3.12.10` + FastAPI/Uvicorn Mock Amazon US Cluster
- **Dữ liệu đo thô đính kèm**: `docs/amazon-collector/benchmark-raw-results.json` (`generatedAt: 2026-12-24T06:53:20Z`)

---

## 1. Phân định rõ nguồn gốc số liệu (Measurement Provenance)

Toàn bộ số liệu trong báo cáo được phân loại minh bạch theo 3 nhóm nguồn gốc:

1. **Số liệu Extension tự đo trong runtime (`Extension Self-Measured`)**:
   - Đo trực tiếp bằng `performance.now()`, `TextEncoder` byte counter và IndexedDB state bên trong `Service Worker` + `Offscreen Document`: tổng thời gian thu thập (`totalDurationMs`), thời gian thu thập từng trang (`avgPageCollectionMs`), `Listings/min`, `ASIN/min`, `Requests/sec`, phân phối mã HTTP, độ trễ `Avg / P50 / P95 / P99`, dung lượng HTML response (`totalResponseBytes`, `avgBytesPerAsin`), `peakQueueSize`, `peakActiveWorkers`, tỷ lệ trùng ASIN, độ phủ trường Contract (`bsrCoverageRate`, `artworkCoverageRate`, `dfaCoverageRate`), số trường hợp `confirmed_asin` lệch (`asinMismatchCount`), số lần chạm giới hạn truy cập, và **V8 JS Heap** (`performance.memory.usedJSHeapBytes`).
2. **Số liệu đo thực tế bằng công cụ Profiling bên ngoài trên môi trường mô phỏng (`External OS & Server Profiler — Measured on Mock Environment`)**:
   - Harness `scripts/run_benchmarks.py` sử dụng trực tiếp **Win32 API (`psapi.dll!GetProcessMemoryInfo` & `kernel32.dll!GetProcessTimes`)** lấy mẫu mỗi `60 ms` trên toàn bộ cây tiến trình Chromium, kết hợp bộ đếm phía Mock Server (`peak_inflight_details`, `image_requests`, `asset_requests`).
3. **Số liệu ước tính mở rộng (`Analytical Estimation`)**:
   - Dùng riêng ở **Mục 11** để ước tính sản lượng thu thập theo giới hạn tốc độ truy cập an toàn trên môi trường thực tế. Không thực hiện stress test concurrency cao trực tiếp lên `amazon.com`.

---

## 2. Đối chiếu Thực nghiệm 3 Phương án Thu thập Chi tiết trong Nền (Suite C — Measured V1)

Kiểm thử trên cùng tập **20 unique ASINs** (trích xuất từ 22 listings gồm 2 thẻ Sponsored lặp lại, kích thước trang chi tiết **~184.2 KB HTML/ASIN**, cấu hình **4 concurrent workers**, độ trễ mạng mô phỏng **50–70 ms**):

| Tiêu chí / Chỉ số | Phương án 1: `sw_fetch_offscreen` (Primary) | Phương án 2: `offscreen_fetch` (Low-Heap) | Phương án 3: `background_tab` (Đối chứng) |
|---|---:|---:|---:|
| **Cơ chế hoạt động** | SW `fetch()` HTML -> gửi qua IPC -> Offscreen `DOMParser` | SW điều phối queue -> Offscreen trực tiếp `fetch()` + `DOMParser` | `chrome.tabs.create({active:false})` -> Content Script đọc DOM -> đóng tab |
| **Mở tab trình duyệt mới** | Không (`0` tab) | Không (`0` tab) | Có (mở & đóng 20 background tabs) |
| **Tổng thời gian hoàn tất (20 ASINs)** | **633 ms** | **1,185 ms** *(gồm khởi tạo lạnh Offscreen)* | **2,656 ms** |
| **Tốc độ xử lý (`ASIN/min`)** | **1,895.73** | **1,012.66** | **451.81** |
| **Thông lượng (`Requests/sec`)** | **31.60 req/s** | **16.88 req/s** | **7.53 req/s** |
| **Latency `Avg / P50 / P95 / P99` (ms)** | `104.1 / 97.6 / 148.3 / 155.8` | `90.8 / 87.4 / 120.2 / 130.0` | `449.7 / 444.5 / 683.4 / 710.0` |
| **Số request ảnh tải phụ (`srvImgReqs`)** | **0** | **0** | **20** |
| **Số request JS/CSS tải phụ (`srvAssetReqs`)** | **0** | **0** | **40** |
| **JS Heap tự đo (`performance.memory`)** | `70.54 MB` | **13.52 MB** | `38.50 MB` |
| **OS Peak Working Set RAM (External)** | `1,194.49 MB` (`+16.3 MB` delta) | `1,161.41 MB` (`+10.2 MB` delta) | **2,002.14 MB** (`+850.1 MB` delta) |
| **Tổng thời gian CPU toàn trình duyệt (External)** | **1,156.2 ms** (`13.56%` avg) | **1,187.5 ms** (`7.23%` avg) | **7,765.6 ms** (`23.02%` avg) |
| **Độ phủ Contract (`BSR / Artwork .png / DFA`)** | `90% / 75% / 100%` | `90% / 75% / 100%` | `90% / 75% / 100%` |

### Kết luận lựa chọn kiến trúc V1
- **`sw_fetch_offscreen` (Phương án mặc định V1)**: Nhanh gấp **4.20 lần** so với `background_tab` (`633 ms` vs `2,656 ms`), tiêu tốn ít hơn **6.7 lần CPU time** (`1,156.2 ms` vs `7,765.6 ms`), tiết kiệm **>807 MB Peak Working Set RAM**, và đảm bảo tuyệt đối **`0` request tải ảnh / JS / CSS**.
- **`offscreen_fetch`**: Giữ mức JS Heap thấp nhất (**13.52 MB**) và độ trễ mỗi request thấp nhất (`P50 = 87.4 ms`), phù hợp cho các phiên chạy dài hạn trên máy cấu hình RAM hạn chế.
- **`background_tab`**: Làm tăng vọt **+850.1 MB RAM** chỉ với 4 worker và tải toàn bộ tài nguyên phụ; chỉ giữ lại làm phương án đối chứng kỹ thuật.

---

## 3. Kết quả Benchmark các Mức Concurrency (1 – 50 Workers, V1 Contract)

**Cấu hình tập dữ liệu chuẩn (Suite A1 & A2)**:
- **Quy mô mỗi lượt chạy**: `4 trang Best Sale Search` × `29 listings hợp lệ/trang` (`25 organic + 4 sponsored lặp lại`) + `2 thẻ quảng cáo/banner không hợp lệ bị lọc bỏ/trang` = **116 listings hợp lệ**, **100 unique ASINs** (tỷ lệ trùng ASIN trong phiên **13.79%**), **100 HTTP detail requests** (nhờ cơ chế chống fetch detail trùng ASIN trong cùng phiên).
- **Kích thước & độ trễ trang chi tiết**: **184,213 bytes (~180 KB) HTML đa cấu trúc/ASIN** (tổng truyền tải **18.42 MB HTML/lượt chạy**), độ trễ server mô phỏng RTT **55–75 ms** (~65 ms), chế độ `Pipeline Mode`, chiến lược `sw_fetch_offscreen`.

### Bảng 3.1 — So sánh Concurrency trên luồng Multiplexed (Mô phỏng HTTP/2 Stream Concurrency)

| Workers | Tổng TG (ms) | TG TB 1 trang (ms) | Listings / phút | ASIN hoàn thành / phút | Req / giây | Tổng / OK / Fail Req | Latency Avg (ms) | P50 / P95 / P99 (ms) | Tổng Response (MB) | TB / ASIN (KB) | Peak Queue / Active (Srv) | Trùng ASIN (%) | BSR / Artwork `.png` / DFA (%) | JS Heap (MB) | Peak OS RAM / CPU TB (External) |
|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **1** | 9,555 | 57.03 | 728.4 | **627.9** | 10.47 | `100 / 100 / 0` | 91.14 | `90.1 / 108.7 / 127.3` | 17.57 MB | 179.9 KB | `94 / 1 (1)` | 13.79% | `90 / 76 / 100` | 14.02 | `893.7 MB / 6.89%` |
| **2** | 4,966 | 58.08 | 1,401.5 | **1,208.2** | 20.14 | `100 / 100 / 0` | 93.08 | `91.8 / 110.1 / 165.2` | 17.57 MB | 179.9 KB | `88 / 2 (2)` | 13.79% | `90 / 76 / 100` | 17.36 | `956.7 MB / 11.21%` |
| **5** | 2,354 | 80.57 | 2,956.7 | **2,548.9** | 42.48 | `100 / 100 / 0` | 105.57 | `101.5 / 142.3 / 179.6` | 17.57 MB | 179.9 KB | `64 / 5 (5)` | 13.79% | `90 / 76 / 100` | 47.33 | `1,021.1 MB / 17.55%` |
| **10** | 1,725 | 111.98 | 4,034.8 | **3,478.3** | 57.97 | `100 / 100 / 0` | 140.32 | `137.5 / 204.2 / 216.8` | 17.57 MB | 179.9 KB | `37 / 10 (10)` | 13.79% | `90 / 76 / 100` | 46.31 | `1,090.8 MB / 20.12%` |
| **20** | 1,551 | 79.35 | 4,487.4 | **3,868.5** | 64.47 | `100 / 100 / 0` | 220.78 | `212.3 / 320.8 / 342.4` | 17.57 MB | 179.9 KB | `30 / 20 (20)` | 13.79% | `90 / 76 / 100` | 114.07 | `1,330.1 MB / 24.48%` |
| **30** | **1,476** | 76.78 | **4,715.5** | **4,065.0** | **67.75** | `100 / 100 / 0` | 241.63 | `240.6 / 358.5 / 367.2` | 17.57 MB | 179.9 KB | `32 / 30 (25)` | 13.79% | `90 / 76 / 100` | 38.15 | `1,256.5 MB / 22.73%` |
| **50** | 1,539 | 64.63 | 4,522.4 | **3,898.6** | 64.98 | `100 / 100 / 0` | 255.46 | `261.6 / 341.3 / 348.2` | 17.57 MB | 179.9 KB | `35 / 35 (25)` | 13.79% | `90 / 76 / 100` | 43.22 | `1,225.0 MB / 23.61%` |

### Bảng 3.2 — Đối chứng trên Single-Origin HTTP/1.1 (Giới hạn `6 sockets/origin` của Chromium)

| Workers cấu hình | Active Workers phía Extension | Peak In-Flight thực tế tại Server | Tổng TG (ms) | ASIN / phút | Req / giây | Latency P50 / P95 / P99 (ms) | Hiện tượng kỹ thuật quan sát được |
|---:|---:|---:|---:|---:|---:|---:|---|
| **1** | 1 | **1** | 9,525 | 629.9 | 10.50 | `91.7 / 103.2 / 116.0` | Tuyến tính hoàn toàn |
| **2** | 2 | **2** | 5,019 | 1,195.5 | 19.92 | `94.1 / 113.8 / 175.0` | Tăng tốc ~1.90x |
| **5** | 5 | **5** | 2,367 | 2,534.9 | 42.25 | `102.3 / 138.5 / 171.6` | Tăng tốc ~4.02x |
| **10** | 10 | **6** | 1,653 | 3,629.8 | 60.50 | `130.1 / 229.3 / 250.5` | Chạm trần `kDefaultMaxSocketsPerGroup = 6` của HTTP/1.1 |
| **20** | 20 | **6** | 1,528 | 3,926.7 | 65.45 | `221.1 / 315.6 / 336.2` | 14 request xếp hàng trong Chrome socket pool |
| **30** | 30 | **6** | 1,554 | 3,861.0 | 64.35 | `222.6 / 340.0 / 353.0` | Bão hòa trên 6 TCP sockets |
| **50** | 50 | **6** | 1,485 | 4,040.4 | 67.34 | `248.9 / 373.1 / 413.2` | P99 tăng lên `413.2 ms` do chờ socket (`Stalled`) |

---

## 4. So sánh Sequential Mode và Pipeline Mode (Suite B — Measured V1)

Kiểm thử trên **cùng bộ dữ liệu 5 trang** (`120 listings hợp lệ`, `100 unique ASINs`, tỷ lệ trùng `16.67%`, độ trễ chuyển trang SERP `140 ms`, độ trễ trang chi tiết `55–75 ms`, `queueCapacity = 45` để kiểm chứng đồng thời cơ chế **Backpressure**):

| Concurrency | Chế độ (Mode) | Tổng TG (ms) | TG TB 1 trang SERP (ms) | Listings / phút | ASIN hoàn thành / phút | Req / giây | Latency P50 / P95 (ms) | Peak Queue Size | Cải thiện thông lượng của Pipeline |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **2 workers** | `Sequential` | 7,138 | 1,158.64 | 1,008.7 | 840.6 | 14.01 | `99.9 / 126.3` | 20 | — |
| **2 workers** | `Pipeline` | **5,540** | **514.34** | **1,299.6** | **1,083.0** | **18.05** | `100.0 / 129.7` | **45** *(Backpressure)* | **+28.8% nhanh hơn** |
| **5 workers** | `Sequential` | 3,822 | 541.62 | 1,883.8 | 1,569.9 | 26.16 | `106.0 / 141.4` | 20 | — |
| **5 workers** | `Pipeline` | **2,919** | **99.50** | **2,466.6** | **2,055.5** | **34.26** | `107.5 / 146.8` | 24 | **+30.9% nhanh hơn** |
| **10 workers** | `Sequential` | 3,259 | 401.74 | 2,209.3 | 1,841.1 | 30.68 | `130.6 / 188.8` | 20 | — |
| **10 workers** | `Pipeline` | **2,291** | **59.78** | **3,142.7** | **2,618.9** | **43.65** | `134.5 / 212.7` | 20 | **+42.2% nhanh hơn** |

---

## 5. Chất lượng Dữ liệu Theo V1 Data Contract (`accnet/merch-research`)

Trên tập 100 ASIN đa cấu trúc gồm 5 biến thể DOM thực tế của Amazon US:

1. **Tỷ lệ thu thập BSR (`BSR Coverage = 90.0%`)**:
   - `90/100` sản phẩm trích xuất chính xác `bsr_rank` (`INT > 0`), `bsr_category` và mảng `sub_bsrs` (`[{category, rank}]`), nạp trực tiếp thành công vào `apps.best_sellers.merch_bsr.build_merch_bsr_fields()`.
   - `10/100` sản phẩm POD mới đăng không có khối BSR trên HTML gốc được ghi nhận chuẩn xác `bsr_rank: null`, `bsr_category: null`, `sub_bsrs: []` (đồng thời lọc bỏ `rating` ảo khi chưa có review theo quy tắc Migration `061`).
2. **Phân biệt nghiêm ngặt `image_url` và `artwork_url (.png)` (`Image = 100.0%`, `Artwork PNG = 76.0%`)**:
   - `100/100` sản phẩm lấy được `image_url` chất lượng cao nhất của `#landingImage`.
   - `76/100` sản phẩm Merch Apparel / PopSocket / KDP có thiết kế `.png` trên `https://m.media-amazon.com/images/I/...` được tách đúng lớp thiết kế gốc (ví dụ `_CLa|2140,2000|81ArtB0POD00001.png|...` -> `https://m.media-amazon.com/images/I/81ArtB0POD00001.png`).
   - `24/100` sản phẩm Mug chỉ có ảnh chụp `.jpg` mockup trả về `artwork_url: null` (**0%** trường hợp lấy nhầm ảnh `.jpg` mockup hoặc URL resize `._AC_UX679_.png` thay cho `artwork_url`).
3. **Độ phủ `Date First Available` (`DFA Coverage = 100.0%`) & Chống nhiễm bẩn biến thể (`confirmed_asin`)**:
   - `100%` ngày lên kệ được chuẩn hóa sang ISO `YYYY-MM-DD` với cơ chế write-once `COALESCE`.
   - Mọi trường hợp trang chi tiết redirect sang ASIN biến thể khác (`confirmed_asin !== asin`) đều bị chặn ở trạng thái `detail_status = "asin_mismatch"`.

---

## 6. Phân tích Bottleneck & Giới hạn Kỹ thuật

1. **Giới hạn 1 Offscreen Document duy nhất trong Chrome MV3**:
   - Toàn bộ tác vụ `DOMParser` chạy trên 1 luồng renderer Offscreen, kết hợp ghi giao dịch atomic vào IndexedDB (`products`, `session_details`, `task_queue`, `request_logs`), nên thông lượng thực tế đạt đỉnh quanh ngưỡng **15–30 workers (~65–68 req/s ~ 4,065 ASIN/phút với HTML 180 KB)**. Tăng lên 50 workers không làm tăng thêm thông lượng mà chỉ tăng độ trễ hàng chờ.
2. **Giới hạn `6 sockets/origin` trên HTTP/1.1 vs Multiplexing trên HTTP/2**:
   - Đã chứng minh thực nghiệm ở Bảng 3.2 (`peakInFlight = 6` trên HTTP/1.1 đơn cổng). Trên Amazon HTTPS (HTTP/2 & HTTP/3), giới hạn TCP không xảy ra nhưng bị chi phối bởi ngưỡng Rate Limit / Anti-Bot WAF.
3. **Khôi phục hàng đợi khi Service Worker ngủ sau 30s idle**:
   - Đã kiểm chứng qua E2E test: `chrome.alarms` giữ nhịp khi job đang chạy; nếu SW bị buộc dừng giữa chừng, `resetInProgressTasksForJob()` tự động khôi phục các task `in_progress` về `pending` và chạy tiếp không mất dữ liệu.

---

## 7. Đề xuất Cấu hình Vận hành & Tích hợp `accnet/merch-research`

| Kịch bản sử dụng | Concurrent Workers | Collection Mode | Crawl Profile | Khuyến nghị vận hành |
|---|---:|---|---|---|
| **Thu thập Amazon US Best Sale thực tế** | **1 – 2 workers** | `Pipeline Mode` | `best_sellers_main` / `Auto` | Tải nhẹ tương đương người dùng mở tab; tự động dừng an toàn ngay khi gặp `429 / 503 / CAPTCHA`. |
| **Thu thập đợt ngắn trên nguồn cấp phép** | **4 – 5 workers** | `Pipeline Mode` | `best_sellers_main` / `newest_products` | Đạt ~1,800 – 2,500 ASIN/phút, CPU < 18%, `0` tải ảnh phụ. |
| **Mock Server / Replay HTML Benchmark** | **10 – 20 workers** | `Pipeline Mode` | `best_sellers_main` | Điểm tối ưu thông lượng/độ trễ trước khi bão hòa Offscreen `DOMParser`. |

### Kiến trúc Tích hợp Chuẩn hóa với `accnet/merch-research`
- Chi tiết quy trình nạp `page_messages[]` vào Redis Stream `crawl:pages` (`ingest_worker`), kiểm tra `manifest.completeness.is_complete_snapshot` trước khi đồng bộ `amazon_bestsellers_YYYYMMDD.csv` vào `BestSellerService`, và cập nhật `detail_records[]` qua `crawl_details.update_db` + `build_merch_bsr_fields` được trình bày đầy đủ tại:
  - [`DATA-CONTRACT.md`](DATA-CONTRACT.md)
  - [`DATA-MAPPING.md`](DATA-MAPPING.md)
  - [`FIELD-RETENTION-REPORT.md`](FIELD-RETENTION-REPORT.md)
  - [`INTEGRATION-GUIDE.md`](INTEGRATION-GUIDE.md)
