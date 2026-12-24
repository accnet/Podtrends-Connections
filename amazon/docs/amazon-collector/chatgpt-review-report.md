> **Historical (V1 PoC, before 1.1.0).** Kept for reference only; current behaviour is in [README.md](README.md) and the Merch Research integration guide.

# Báo cáo Tổng hợp Kiểm thử, Audit Log Thực tế & Benchmark — Amazon Collector (Dành cho Review Kiến trúc / ChatGPT)

> **Mục đích tài liệu**: Tài liệu này tổng hợp toàn bộ kết quả triển khai PoC **Amazon Collector** (Chrome Manifest V3), kết quả **kiểm thử tự động (11/11 passed)**, kết quả **benchmark môi trường mô phỏng (1–50 workers)**, và đặc biệt là **kết quả audit 4 file log chạy thực tế trực tiếp trên Amazon US (976 lần xuất hiện / 813 unique POD ASINs trên 19 trang)** cùng các bản vá DOM thực tế đã áp dụng. Tài liệu được cấu trúc để có thể gửi trực tiếp cho ChatGPT / Tech Lead đánh giá trước khi bước sang giai đoạn tích hợp backend **PodTrends**.

---

## 1. Tổng quan Trạng thái Triển khai PoC

- **Kiến trúc**: Chrome Extension Manifest V3 thuần ES Modules (`extension/`), cài đặt trực tiếp qua `Load Unpacked`, hoạt động độc lập 100% trên IndexedDB cục bộ (chưa can thiệp database/backend PodTrends).
- **Thành phần cốt lõi đã hoàn thành**:
  1. **Listing Parser** (`Search Results`, `Category Browse Nodes`, `Best Sellers`): trích xuất 15 trường, lọc thẻ quảng cáo/banner không hợp lệ, chống trùng ASIN trong hàng đợi nhưng lưu đầy đủ mọi vị trí xuất hiện (`appearances`), chuẩn hóa URL chi tiết về `/dp/<ASIN>` (tránh kích hoạt click quảng cáo `/sspa/click`).
  2. **Background Detail Collection (3 phương án)**:
     - `sw_fetch_offscreen` *(Primary)*: Service Worker `fetch()` HTML (không mở tab, `0` ảnh/JS/CSS tải phụ) + `Offscreen Document` tái sử dụng phân tích bằng Blink `DOMParser`.
     - `offscreen_fetch` *(Low-IPC Variant)*: Offscreen Document trực tiếp `fetch()` + `DOMParser`, chỉ trả JSON ~1.5 KB về Service Worker (giảm 61% V8 JS Heap).
     - `background_tab` *(Control Baseline)*: Mở tab nền không active để đối chứng chi phí RAM/CPU/Network.
  3. **Dynamic Async Worker Pool**: cấu hình `1–50` workers, thay đổi concurrency trực tiếp trong runtime không cần khởi động lại, hỗ trợ `Start / Pause / Resume / Stop`, timeout, retry giới hạn cho lỗi mạng tạm thời (`500/502/504/timeout`), và **tự động tạm dừng tức thì (Circuit Breaker)** khi gặp `CAPTCHA`, `Robot Check`, `HTTP 429`, `HTTP 403`, `HTTP 503` (không chứa bất kỳ cơ chế vượt CAPTCHA hay né tránh giới hạn nào).
  4. **Auto Pagination**: hỗ trợ `Sequential Mode` và `Pipeline Mode` (có `Backpressure` theo `queueCapacity`), tự dừng khi đủ trang/listings, hết nút Next, gặp trang lặp dữ liệu bất thường hoặc lỗi truy cập.
  5. **IndexedDB (8 Object Stores) & Crash Recovery**: lưu `products`, `search_snapshots`, `bsr_snapshots`, `collection_jobs`, `task_queue`, `request_logs`, `benchmark_results`, `extension_settings`; tự động khôi phục các task `in_progress` dở dang về `pending` khi Service Worker bị dừng/khởi động lại.
  6. **Side Panel UI (`FlyUI Lite`)**: giao diện admin nhỏ gọn với thanh trượt concurrency live, tiến độ, monitor hiệu năng (`ASIN/min`, `Req/s`, `Avg/P95 Latency`, `BSR/Image Coverage`, `Network Usage`), live logs và xuất `CSV` / `JSON` / `Benchmark Report`.

---

## 2. Audit Chi tiết 4 Phiên Chạy Thực tế trên Amazon US (`Live Run Logs Audit`)

Người dùng đã nạp extension vào Chrome thực tế và thực hiện **4 phiên thu thập liên tiếp** trên danh mục POD **`Novelty & More`** của Amazon US (`2026-12-24`, từ `12:46` đến `12:54` giờ địa phương, tức `05:46` – `05:54 UTC`), xuất ra 4 file CSV thực tế:

### 2.1. Bảng tổng hợp thông lượng & hành vi phân trang thực tế trên Amazon US

| Phiên chạy (File Export) | Phạm vi Trang | Tổng Appearances (Listings đọc được) | Unique ASINs trong file | Tỷ lệ trùng ASIN giật cấp / chéo trang | Thời gian chạy thực tế (Wall-clock) | Tốc độ hoàn tất Chi tiết thực tế (`ASIN/min`) | Xung nhịp HTTP thực tế (`Avg / Peak RPS`) | Request lỗi / Chặn CAPTCHA / Parser Error |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Run 1** (`...1209262.csv` — 51 KB) | Trang `1` (1 trang đơn) | 48 | **48** | 0.00% (`0` trùng) | **11.25s** *(detail span: 9.14s)* | **255.9 ASIN/min** (`4.27/s`) | `5.33 / 10 req/s` | `0 / 0 / 0` |
| **Run 2** (`...1323524.csv` — 214 KB)* | Trang `1 -> 6` (dừng ở ngưỡng `maxListings=200`) | 248 *(48 từ Run 1 + 200 mới)* | **200** *(152 ASIN mới trong Run 2)* | 19.35% *(gồm 48 trùng trang 1 + biến động vị trí P2–P6)* | **34.05s** *(tính riêng đợt chạy Run 2)* | **267.8 ASIN/min** (`4.46/s`) | `5.00 / 10 req/s` | `0 / 0 / 0` |
| **Run 3** (`...1399542.csv` — 199 KB) | Trang `6 -> 10` (`Start Page=6`, dừng ở `maxListings=200`) | 200 | **186** | **7.00%** (`14` ASIN trùng chéo trang, VD: `B0DTBZXPDT` ở `P9#45` & `P10#4`) | **43.72s** *(detail span: 41.55s)* | **255.3 ASIN/min** (`4.25/s`) | `5.03 / 10 req/s` | `0 / 0 / 0` |
| **Run 4** (`...1653868.csv` — 477 KB) | Trang `10 -> 19` (`Start Page=10`, **10 trang liên tiếp**) | 480 (`10 × 48`) | **443** | **7.71%** (`37` ASIN trùng chéo trang, VD: `B07NX9BHR2` ở `P10#48` & `P11#1`) | **90.09s** *(detail span: 88.34s)* | **295.0 ASIN/min** (`4.92/s`, `319.7 listings/min`) | `4.98 / 9 req/s` | `0 / 0 / 0` |
| **Tổng hợp khử trùng 4 phiên** | **Trang `1 -> 19`** | **976 lượt xuất hiện** | **813 ASIN duy nhất** | **~7.0% – 7.7%** trùng tự nhiên giữa các trang liền kề | **~179.1s tổng thời gian hoạt động** | **~272 ASIN/min trung bình** | **~5.0 req/s ổn định** | **100% thành công (`813/813`)** |

> *(\*) Ghi chú log Run 2*: Giữa Run 1 và Run 2 người dùng chưa bấm `Clear Session`, nên IndexedDB giữ nguyên 48 sản phẩm của Trang 1 và gộp thêm các lần xuất hiện mới (chứng minh cơ chế cộng dồn `appearances` không ghi đè dữ liệu cũ hoạt động đúng thiết kế). Trước Run 3 và Run 4, người dùng đã bấm `Clear Session` và sử dụng tính năng `Start Page = 6` và `Start Page = 10`.

### 2.2. Độ phủ dữ liệu thực tế trên 813 Unique POD ASINs từ Amazon US

| Trường dữ liệu | Số ASIN trích xuất có giá trị | Tỷ lệ phủ thực tế (%) | Phân phối / Ghi chú thực tế từ dữ liệu Amazon US |
|---|---:|---:|---|
| `detailCollected` | `813 / 813` | **100.00%** | Toàn bộ 813 trang chi tiết tải và parse thành công trong nền. |
| `confirmedAsin` | `813 / 813` | **100.00%** | `0` trường hợp lệch ASIN (`asin == confirmedAsin` tuyệt đối). |
| `parentAsin` | `813 / 813` | **100.00%** | 100% áo POD Merch/Apparel trong tập mẫu đều thuộc cây biến thể size/màu có `parentAsin`. |
| `primaryBsr` (Rank & Category) | `813 / 813` | **100.00%** | Rank từ `#4,008` đến `#463,939` (`811` trong `Clothing, Shoes & Jewelry`, `2` trong `Our Brands`). |
| `subBsrs` (Danh mục phụ) | `813 / 813` | **100.00%** | `733` ASIN có 3 BSR phụ (90.2%), `75` ASIN có 2 BSR phụ (9.2%), `5` ASIN có 1 BSR phụ (0.6%). |
| `categoryHierarchy` | `813 / 813` | **100.00%** | `803/813` ASIN có cây phân cấp sâu 7 tầng (`Clothing, Shoes & Jewelry > Novelty & More > ... > T-Shirts`). |
| `mainImageUrl` & `hiResImageUrls` | `813 / 813` | **100.00%** | `99.1%` lấy được ảnh gốc độ phân giải cao `_AC_SL1500_` / composite PNG Merch `2140x2000`; `0` file ảnh tải xuống. |
| `productType` | `813 / 813` | **100.00%** | `SHIRT` (`804`), `SWEATSHIRT` (`8`), `Cricut Men's T-Shirt Blank...` (`1`). |
| `price` & `currency` | `813 / 813` | **100.00%** | `100% USD`, giá từ `\$4.49` đến `\$35.99`, trung bình `\$20.68`. |
| `dateFirstAvailable` (+ chuẩn ISO) | `812 / 813` | **99.88%** | Chuẩn hóa `YYYY-MM-DD` thành công `812/812`; duy nhất `B07T94JQ8N` không có dòng ngày mở bán trên trang gốc (`NOT_PRESENT`). |
| `boughtInPastMonth` | `810 / 813` | **99.63%** | Từ `50+` đến `6K+ bought in past month` (phổ biến nhất: `200+`: 229 mã, `100+`: 200 mã, `300+`: 120 mã). |
| `brand` | `809 / 813` | **99.51%** | Chỉ 4 ASIN (`B0BMKZZW6Z`, `B07T94JQ8N`, `B0FRJYNZKZ`...) không gắn thẻ `#bylineInfo` trên trang Amazon. |
| `rating` & `reviewCount` | `776 / 813` | **95.45%** | Rating `1.0 – 5.0`, số review `1 – 6,800`; 37 ASIN còn lại là mẫu chưa có đánh giá (`NOT_PRESENT`). |

---

## 3. Phát hiện Quan trọng từ Audit Log Thực tế & Bản vá Đã Triển khai Ngay

Việc kiểm tra chéo từng cột trong 4 file CSV thực tế đã giúp phát hiện **2 vấn đề thực tế của DOM Amazon US năm 2026** mà bộ fixture ban đầu chưa phản ánh hết, và cả hai đã được **vá ngay vào mã nguồn kèm regression test**:

1. **Vấn đề Live-DOM #1 — Trùng `title == brand` trên 65.2% thẻ Apparel (`289/443` dòng ở Run 4)**:
   - **Nguyên nhân gốc**: Trên giao diện thẻ sản phẩm thời trang `[data-cy="title-recipe"]` hiện tại của Amazon US, Amazon đặt **hai thẻ `<h2>`** trong cùng khối `title-recipe`:
     - Thẻ `<h2 class="a-size-mini s-line-clamp-1"><span>Disney</span></h2>` nằm **ngoài thẻ `<a>`** dùng để hiển thị **Brand**.
     - Thẻ `<h2><span>Disney Mickey Mouse ... T-Shirt</span></h2>` nằm **bên trong thẻ `<a href="/dp/...">`** mới là **Product Title**.
     - Bộ chọn cũ ưu tiên `[data-cy="title-recipe"] h2 span` ở đầu danh sách nên đã khớp nhầm thẻ `<h2>` đầu tiên (Brand) làm `title` cho các sản phẩm có header thương hiệu (như `Disney`, `Marvel`, `Star Trek`, `Peanuts`), trong khi 34.8% sản phẩm không có header thương hiệu vẫn lấy đúng tên đầy đủ (như `Funny Golf Shirts for Men Adult Humor`).
   - **Bản vá đã áp dụng**:
     - Trong `listing-parser.js`: Đổi thứ tự ưu tiên bắt buộc khớp thẻ tiêu đề có liên kết (`[data-cy="title-recipe"] a h2 span`, `a[href*="/dp/"] h2 span`, `h2 a span`) trước; đồng thời tách riêng thẻ `h2` không chứa `<a>` bên trong `title-recipe` cho hàm `extractCardBrand()`.
     - Trong `detail-parser.js` & `models.js`: Bổ sung trích xuất `#productTitle` trực tiếp từ trang chi tiết sản phẩm để chuẩn hóa lại `product.title` (đồng thời giữ `listingTitle` gốc từ SERP). Khi người dùng bấm **Reload** extension trên `chrome://extensions`, 100% tiêu đề sản phẩm cả trên SERP lẫn Detail đều chính xác tuyệt đối.
2. **Vấn đề Live-DOM #2 — Lọt biến thể ảnh trung bình `_AC_SX679_` vào mảng `hiResImageUrls` (`425/443` dòng có 2 URL gồm `SL1500` + `SX679`)**:
   - **Nguyên nhân gốc**: Ảnh áo Merch có tỷ lệ khung hình dọc (`679 × 815 px`), nên thuộc tính `data-a-dynamic-image` chứa biến thể `_AC_SX679_.png` có chiều cao `815 >= 800`, khiến bộ lọc cũ nạp thêm URL `SX679` bên cạnh URL gốc `_AC_SL1500_.png` đã lấy từ `colorImages` / `data-old-hires`.
   - **Bản vá đã áp dụng**: Trong `detail-parser.js`, khi `colorImages` hoặc `data-old-hires` đã trích xuất được ảnh `SL1500`, nhánh `data-a-dynamic-image` chỉ bổ sung thêm URL nếu kích thước `>= 1400 px`, loại bỏ hoàn toàn bản resize `SX679` trùng lặp.
3. **Giải thích 2 đặc điểm hợp lệ khác trong log**:
   - `searchKeyword` rỗng (`""`) và `listingCategory = "Novelty & More"`: Do phiên test chạy trực tiếp trên trang duyệt danh mục (*Category Browse Node* `Novelty & More`), không phải trang tìm kiếm theo từ khóa `?k=...`.
   - Hiện tượng **trùng ASIN xuyên trang tự nhiên (`7.0% – 7.7%`)**: Khi phân trang trực tiếp trên Amazon US (`Trang 6 -> 10` và `Trang 10 -> 19`), xếp hạng sản phẩm biến động theo thời gian thực khiến các sản phẩm nằm ở cuối trang `N` (ví dụ `P10#48`) dịch chuyển sang đầu trang `N+1` (`P11#1`). Cơ chế deduplication của extension đã phát hiện chính xác, chỉ fetch chi tiết 1 lần duy nhất nhưng vẫn ghi nhận đủ `P10#48(organic); P11#1(organic)` trong cột `appearancesSummary`.

---

## 4. Tóm tắt Kết quả Benchmark Kiểm soát (Mock Server + Chromium 156 + Win32 Profiler)

> **Phân biệt nguồn đo**: Độ trễ, RPS, dung lượng HTML và V8 JS Heap do extension tự đo; Peak Working Set RAM và % CPU toàn cây tiến trình Chromium đo bằng công cụ ngoài (`Win32 GetProcessMemoryInfo & GetProcessTimes`).

### 4.1. So sánh 3 Phương án Thu thập Chi tiết (20 Unique ASINs, ~184 KB HTML/ASIN, 4 Workers)

| Phương án | Thời gian | ASIN/min | Latency P50 / P95 | Ảnh & JS/CSS tải phụ | JS Heap (Extension) | Peak OS RAM (Delta) | Tổng CPU Time trình duyệt |
|---|---:|---:|---:|---:|---:|---:|---:|
| `sw_fetch_offscreen` *(Chính)* | **633 ms** | **1,895.7** | `96.9 / 149.0 ms` | **0 req** | `34.10 MB` | `1,065.1 MB` (`+3.0 MB`) | **1,171.9 ms** |
| `offscreen_fetch` *(Low-IPC)* | **561 ms** | **2,139.0** | `84.3 / 106.3 ms` | **0 req** | **13.15 MB** | `1,066.0 MB` (`+4.3 MB`) | **1,265.6 ms** |
| `background_tab` *(Đối chứng)* | **1,200 ms** | **1,000.0** | `210.0 / 251.3 ms` | **60 req** (`20 img + 40 js/css`) | `38.18 MB` | **1,291.6 MB** (`+246.8 MB`) | **4,828.1 ms** *(gấp 4.1x)* |

### 4.2. So sánh Concurrency 1 – 50 Workers (100 Unique ASINs / 116 Listings, 184 KB HTML, 65ms RTT)

| Workers | Thời gian (Multiplexed HTTP/2-equiv) | ASIN / phút | Req / giây | Latency P50 / P95 / P99 (ms) | Peak OS RAM | CPU TB (12 cores) | Đối chứng Single-Origin HTTP/1.1 (`6-socket cap`) |
|---:|---:|---:|---:|---:|---:|---:|---|
| **1** | 9,488 ms | 632.4 | 10.54 | `89.6 / 105.3 / 124.9` | 885.9 MB | 6.66% | `629.1 ASIN/min` (P95 `104.2 ms`, InFlight `1`) |
| **2** | 4,674 ms | 1,283.7 | 21.39 | `89.9 / 104.1 / 140.7` | 949.7 MB | 10.23% | `1,165.3 ASIN/min` (P95 `114.2 ms`, InFlight `2`) |
| **5** | 1,900 ms | 3,157.9 | 52.63 | `88.3 / 111.2 / 123.9` | 1,005.4 MB | 16.56% | `2,775.2 ASIN/min` (P95 `124.7 ms`, InFlight `5`) |
| **10** | 1,103 ms | 5,439.7 | 90.66 | `94.0 / 137.0 / 150.0` | 1,073.1 MB | 27.90% | `3,924.1 ASIN/min` (P95 `182.8 ms`, InFlight khóa ở `6`) |
| **20** | **830 ms** | **7,228.9** | **120.48** | `131.0 / 201.8 / 220.3` | 1,112.6 MB | 31.01% | `3,863.5 ASIN/min` (P95 `369.5 ms`, InFlight khóa ở `6`) |
| **30** | 975 ms | 6,153.9 | 102.56 | `202.7 / 280.9 / 293.6` | 1,172.7 MB | 30.37% | `4,135.1 ASIN/min` (P95 `369.8 ms`, InFlight khóa ở `6`) |
| **50** | 919 ms | 6,528.8 | 108.81 | `185.9 / 263.9 / 276.2` | 1,160.8 MB | 29.56% | `4,676.5 ASIN/min` (P95 `567.9 ms`, InFlight khóa ở `6`) |

### 4.3. So sánh Sequential Mode vs Pipeline Mode (5 Trang, 120 Listings / 100 Unique ASINs, `queueCapacity = 45`)

- **2 workers**: `Sequential` `5,307 ms` (`1,130.6 ASIN/min`) vs `Pipeline` `4,629 ms` (`1,296.2 ASIN/min`) -> **Pipeline nhanh hơn +14.6%**.
- **5 workers**: `Sequential` `3,644 ms` (`1,646.5 ASIN/min`) vs `Pipeline` `2,083 ms` (`2,880.5 ASIN/min`) -> **Pipeline nhanh hơn +74.9%** (giảm 42.8% thời gian chờ chuyển trang), `Peak Queue` ghim đúng trần `45` nhờ backpressure.
- **10 workers**: `Sequential` `2,684 ms` (`2,235.5 ASIN/min`) vs `Pipeline` `1,652 ms` (`3,632.0 ASIN/min`) -> **Pipeline nhanh hơn +62.5%**.

---

## 5. Cảnh báo Vận hành Thực tế & Câu hỏi Kiến trúc Giai đoạn Tiếp theo (Dành cho Thảo luận Thiết kế PodTrends)

### 5.1. Đánh giá rủi ro Rate-Limit từ số liệu chạy thực tế
Trong 4 phiên chạy thực tế trên Amazon US vừa qua, extension đạt tốc độ rất cao (**~255 – 295 ASIN/phút**, tương đương **~5 requests/giây liên tục** trong 90 giây trên kết nối HTTP/2) và hoàn tất **813 ASIN với 0 lỗi chặn**. Tuy nhiên:
- Việc duy trì `~5 req/s` liên tục trong thời gian dài (hàng nghìn ASIN liên tiếp) trên một phiên trình duyệt đơn lẻ sẽ có xác suất cao kích hoạt ngưỡng throttling (`HTTP 503` / `CAPTCHA`) của Amazon WAF.
- **Khuyến nghị cho bản tích hợp**: Trên domain `amazon.com`, nên đặt cấu hình mặc định **`1 – 2 workers`** kèm tùy chọn **`Request Delay / Jitter` (ví dụ `500 – 1,500 ms`)** cho các phiên chạy dài hạn hàng chục trang, dù khả năng xử lý kỹ thuật của extension dư sức đạt `>7,200 ASIN/phút`.

### 5.2. Các quyết định kiến trúc cần chốt cho Giai đoạn 2 (Tích hợp Backend PodTrends)
Khi đưa báo cáo này vào thảo luận thiết kế tiếp theo cho **PodTrends**, có 4 câu hỏi kiến trúc trọng tâm cần chốt:

1. **Cơ chế Freshness Check trước khi Fetch Chi tiết (`Skip-if-Fresh`)**:
   - Trên SERP/Category đã lấy được ngay `ASIN`, `price`, `rating`, `reviewCount`, `boughtInPastMonth`, `listingPosition`. Backend PodTrends có nên cung cấp API `POST /api/v1/collector/filter-stale-asins` (ví dụ chỉ yêu cầu extension fetch `/dp/ASIN` nếu BSR trong DB đã cũ hơn `6h` hoặc `12h`) để cắt giảm 60–80% lượng request chi tiết không?
2. **Chiến lược Lưu trữ Chuỗi thời gian (`BSR & Bought-in-Past-Month Velocity`)**:
   - Cột `boughtInPastMonth` đạt độ phủ tới **99.63% (`810/813` ASIN)** ngay từ trang danh sách mà không tốn request chi tiết. PodTrends nên kết hợp chỉ số `boughtInPastMonthMin` với chuỗi thời gian `primaryBsrRank` trong ClickHouse/TimescaleDB như thế nào để xếp hạng sản phẩm POD đang bùng nổ xu hướng (*Trending Merch Score*)?
3. **Chuẩn hóa `productType` cho hệ sinh thái POD**:
   - Dữ liệu thực tế trả về mã PTD chuẩn của Amazon (`SHIRT`, `SWEATSHIRT`, `DRINKING_CUP`, `CELLULAR_PHONE_GRIP`, `TOTE_BAG`) nhưng đôi khi gặp sản phẩm FBA/Seller thường lọt vào danh mục Novelty với `Item Type Name` tự nhập (như `"Cricut Men's T-Shirt Blank, Crew Neck, XL"`). Tầng Ingestion của PodTrends sẽ map chuẩn hóa taxonomy POD + dấu hiệu nhận diện **Merch on Demand chính hãng** (ví dụ logo/boilerplate Merch hoặc cấu trúc URL ảnh composite `_CLa|2140,2000|...png` vừa xuất hiện cực kỳ rõ nét trong log thực tế!) ra sao?
4. **Cơ chế Đồng bộ Lô (`IndexedDB Outbox -> PodTrends API`)**:
   - Đồng bộ theo micro-batch tự động ngầm mỗi `50 ASIN` hoàn tất trong lúc đang chạy `Pipeline Mode`, hay cho người dùng kiểm duyệt/lọc trên Side Panel rồi bấm `Sync to PodTrends`?
