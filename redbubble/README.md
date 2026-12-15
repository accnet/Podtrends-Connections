# Merch Collector v1.3 — Verifiable Redbubble Trending Snapshot Collector

**Merch Collector** là Browser Extension nhẹ (~420 KB unpacked), hỗ trợ **Google Chrome**, **Microsoft Edge** và **Mozilla Firefox** (Manifest V3), phục vụ thu thập snapshot xếp hạng **Redbubble Trending** có kiểm chứng chất lượng cho hệ thống **Merch Research**.

> **Phạm vi kiến trúc:** Extension chỉ đảm nhiệm **Thu thập DOM → Xác minh ngữ cảnh & Chất lượng (Page Quality Validator) → Lưu trữ Checkpoint (IndexedDB) → Lập lịch 24/7 → Xuất dữ liệu (`CSV` / `ZIP`) → Đồng bộ sang Merch Research (tùy chọn)**. Extension **không** chứa Trend Engine, **không** deduplicate `work_id` hay đánh lại `rank` khi export, **không** crawl trang chi tiết sản phẩm, **không** tải file ảnh nhị phân, **không** dùng Playwright và **không** gọi API nội bộ trái phép.

---

## 0. Điểm Mới Trong Phiên Bản v1.3: Giao diện

Bố cục theo extension Etsy. Cách thu thập, lưu trữ, lập lịch, xuất file và đồng bộ không đổi.

- **Popup:** chỉ để vận hành: trang đang mở, nút hợp với trạng thái (Pause / Resume / Finish), tiến độ, bốn chỉ số, CSV/ZIP.
- **Dashboard** (nút **Dashboard** trong popup, mở thành tab riêng) và **Side Panel** dùng chung một giao diện, sáu mục:
  - **Collector:** trang đang mở, snapshot mới, snapshot đang chạy với lưới trang và Data quality.
  - **Schedules:** lịch chạy, auto-export, retention và **Stability check** (nhiều snapshot liên tiếp, dừng khi gặp Cloudflare).
  - **Snapshots:** lịch sử kèm nhãn `VERIFIED` / `DEGRADED` / `INVALID`, CSV/ZIP, Details, xóa, Copy diagnostics.
  - **Sync:** kết nối và đồng bộ với Merch Research.
  - **Logs:** lọc theo mức độ và nhóm, kèm chi tiết.
  - **Settings:** chế độ quét, số trang, thời gian chờ, schema CSV, tên file.
- Dashboard tự tìm tab Redbubble đang mở và không bao giờ thao tác trên tab của trang khác.
- Có chế độ sáng và tối.

---

## 0.1. Phiên Bản v1.2: Đồng bộ với Merch Research

Màn hình **Sync** gửi snapshot đã kết thúc sang Merch Research. Không có kết nối thì thu thập và xuất CSV/ZIP vẫn chạy như trước.

1. Trong Merch Research, mở **Settings › Connections › Redbubble**, tạo kết nối rồi bấm **Copy configuration**.
2. Trong extension, mở **Sync**, bấm **Paste configuration**, dán vào, rồi bấm **Test connection**. Trình duyệt hỏi quyền truy cập đúng một địa chỉ đó.
3. Bấm **Sync Now**. Snapshot chỉ được ghi là đã gửi sau khi Merch Research xác nhận đã nhận đủ.

- **Địa chỉ:** cùng máy (`http://localhost:8100`), cùng mạng LAN (`http://192.168.x.x:8100`) hoặc qua Internet. Ngoài mạng riêng thì bắt buộc `https://`.
- **Tự động gửi** mặc định tắt. Khi bật, mỗi snapshot `completed` được gửi ngay sau khi quét xong, nếu Merch Research cho phép.
- **Mất mạng hoặc tắt trình duyệt:** dữ liệu nằm lại trong IndexedDB, lần sau gửi tiếp phần còn thiếu. Gửi lặp không tạo bản ghi trùng.
- **Kết nối thử (`synthetic`):** nút **Send test snapshot** gửi 60 sản phẩm giả để kiểm tra đường truyền. Merch Research kiểm tra rồi bỏ, không lưu.
- **Không gửi:** tên artist, link trang artist và `raw_title`. Link sản phẩm được gửi nguyên, trong link có phần định danh shop.
- Snapshot đã gửi thì không quét tiếp được nữa; bắt đầu snapshot mới. Dọn snapshot cũ theo `retention_max_snapshots` bỏ qua snapshot còn chờ gửi.
- Merch Research từ chối snapshot cũ hơn thời hạn lưu của nó; extension đánh dấu những snapshot này là **NOT SENT** và giữ nguyên dữ liệu.

Tài liệu giao thức: [docs/merch-research/INTEGRATION-GUIDE.md](docs/merch-research/INTEGRATION-GUIDE.md) và contract JSON cùng thư mục (bản gốc ở repo Merch Research). **Firefox cần bản 128 trở lên** vì extension xin quyền theo từng địa chỉ.

---

## 1. Điểm Mới Trong Phiên Bản v1.1

1. **Chuẩn hóa trích xuất Product Card (Verified trên 1.792 records thực tế):**
   - Hỗ trợ đầy đủ cấu trúc URL mới `/i/<product-type>/<slug>/<workId>/<variantCode>` (ví dụ `/186515142/rh5j`), bên cạnh `/<workId>.<variantCode>`, `/shop/ap/<workId>` và `/people/<artist>/works/<workId>`.
   - **Title & Raw Title:** Ưu tiên tiêu đề hiển thị trực tiếp trên card, fallback sang tách sạch nhãn accessibility (`"Item preview, <Title> designed and sold by <Artist>."`) và giữ nguyên chuỗi gốc trong `raw_title` để debug.
   - **Artist & Artist URL:** Bóc tách chính xác tên hiển thị của artist từ card DOM hoặc nhãn accessibility (100% coverage), **tuyệt đối không tự tạo `artist_url`** khi card không có link `/people/...` đã xác minh.
   - **Product Type & Product Variant:** Chuẩn hóa `product_type` trực tiếp từ URL (`/i/t-shirt/...` → `t-shirt`), đồng thời trích xuất `product_variant` từ cấu trúc ảnh CDN Redbubble đã xác minh (`ssrco,<product_variant>,...` như `classic_tee`, `essential_tee`, `oversize_tee`, `premium_tee`, `active_tshirt`, `boxy_tee`...).
   - **Cô lập lưới sản phẩm chính (Primary Grid Isolation):** Loại bỏ các dải carousel / sản phẩm gợi ý phụ nằm ngoài container lưới chính.

2. **Page Quality Validator & Evidence-based Ranking Engine:**
   - **Không hardcode page size 84 hoặc 90:** Tự động phân biệt `product_count` (số card thu thập được trên từng trang, kể cả trang cuối lẻ như 82 items) với `inferred_page_size` (kích thước trang xếp hạng thực tế suy ra từ đồng thuận các trang không phải trang cuối hoặc khai báo DOM).
   - Kiểm tra 8 tiêu chí trên mỗi trang & toàn snapshot: `product_count`, `unique_work_ids`, `page_fingerprint` (FNV-1a), `cross_page_overlap`, `is_duplicate_page`, `rank_consistent`, `missing_fields`, `snapshot_completeness`.
   - **Chỉ gán `rank` toàn cục khi đủ bằng chứng:** Gán `rank_method` tường minh (`page_1_direct`, `cumulative_verified`, `unverified_duplicate_page`, `unverified_high_overlap`, `unverified_missing_prior_page`, `unverified_inconsistent_page_size`). Khi phát hiện trang trùng hoặc dịch chuyển cửa sổ bất thường từ backend (`overlap >= 35%`), `rank` được để trống (`""`) thay vì gán sai thứ hạng, trong khi vẫn giữ nguyên 100% raw observations (`page`, `position`).

3. **CSV Schema v1.1 (Tương thích ngược v1.0) & Gói ZIP 3 thành phần:**
   - `products.csv` (v1.1 gồm 22 cột: giữ nguyên thứ tự 18 cột đầu của v1.0, nối thêm `raw_title`, `product_variant`, `page_size`, `rank_method`; có tùy chọn xuất thuần `v1.0` 18 cột).
   - `pages.csv` (21 cột báo cáo chi tiết chất lượng, fingerprint, tỷ lệ overlap, missing fields từng trang).
   - `manifest.json` (đầy đủ thông số phiên, `quality_grade`, `duplicate_rate`, `high_overlap_pairs`, `verified_rank_records`).

4. **Scheduler 24/7 cho Ubuntu Desktop (Chrome):**
   - Dùng `chrome.alarms` bền vững, tự động khôi phục lịch khi trình duyệt hoặc máy khởi động lại (`runtime.onStartup`).
   - Cơ chế khóa mutex chống chạy chồng session (`skipped_overlap`), tự động xuất file ngầm qua `chrome.downloads` vào thư mục `Downloads/merch-collector/`, tự động dọn snapshot cũ theo `retention_max_snapshots`.
   - Chỉ kích hoạt khi người dùng xác nhận nguồn cho phép thu thập tự động và dừng ngay lập tức (`paused_blocked`) khi gặp Cloudflare challenge, CAPTCHA, HTTP 403 hoặc 429.

---

## 2. Cài Đặt & Build

### Cài đặt nhanh bản đã build (`.output/`)
- **Chrome / Edge:** Mở `chrome://extensions` → bật **Developer mode** → bấm **Load unpacked** → chọn `.output/chrome-mv3` (nếu cập nhật từ bản cũ, bấm biểu tượng **Reload ⟳** và F5 lại tab Redbubble).
- **Firefox:** Mở `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on...** → chọn `.output/firefox-mv3/manifest.json`.

### Lệnh phát triển & kiểm thử
```bash
npm install
npm test            # Chạy toàn bộ unit tests + 1,792-row CSV regression suite
npm run typecheck   # Kiểm tra kiểu TypeScript nghiêm ngặt
npm run build       # Build Chrome/Edge (.output/chrome-mv3)
npm run build:firefox
npm run zip
npm run zip:firefox
```

---

## 3. Vận Hành 24/7 Trên Ubuntu Desktop (Chrome)

1. Cài extension từ `.output/chrome-mv3` trên Google Chrome (Ubuntu Desktop).
2. Trong cài đặt Chrome (`chrome://settings/downloads`), **tắt** tùy chọn *"Ask where to save each file before downloading"* để chức năng Auto-Export chạy ngầm lưu thẳng file vào `~/Downloads/merch-collector/` mà không bật hộp thoại chờ.
3. Mở Side Panel của **Merch Collector** → chuyển sang mục **Schedules**, bấm **Add schedule**:
   - Chọn preset danh mục (ví dụ `T-Shirts (Trending)`), số trang mục tiêu (`20`), chu kỳ (`Every N minutes` hoặc `Daily (UTC)`), định dạng Auto-Export (`ZIP`) và giới hạn lưu trữ (`Snapshots to keep`: 50).
   - Tích xác nhận quyền thu thập từ nguồn và bấm **Add schedule**.
4. Khi Chrome khởi động cùng Ubuntu (`google-chrome --no-first-run`), Service Worker tự động đồng bộ lại toàn bộ `chrome.alarms` và bảo toàn mọi phiên dở dang.
