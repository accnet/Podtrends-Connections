# Etsy Ads Collector — Cross-Browser Extension (Merch Research)

Cross-browser WebExtension (**Chrome**, **Chromium**, **Firefox**, **Firefox ESR**) thu thập thụ động `listing_id` và ngữ cảnh hiển thị quảng cáo trên Etsy cho các danh mục Clothing & Print on Demand, lưu tại máy và đồng bộ từng phiên về **Merch Research** khi người dùng kết nối. Việc làm giàu dữ liệu qua Etsy Open API do Merch Research thực hiện.

## Tính năng Cốt lõi

- **Cross-Browser Architecture**: Xây dựng trên WXT + TypeScript strict + React 18 + Tailwind CSS + IndexedDB + Zod, thông qua lớp `BrowserAdapter` xử lý khác biệt giữa Chrome MV3 Service Worker và Firefox Background Event Page.
- **Multi-Strategy Evidence-Only Ads Extractor**: Chỉ ghi nhận quảng cáo khi có bằng chứng DOM rõ ràng (`visible_ad_label`, `aria_ad_badge`, `data_ad_attribute`, `logging_ad_url`), loại trừ văn bản nằm trong tiêu đề sản phẩm để đạt **0% false positive**, phân loại `unknown` cho các thẻ mập mờ và tuyệt đối không đoán theo vị trí.
- **19 Danh mục POD Ưu tiên & 5 Chế độ Sort**: Quản lý danh mục đầy đủ CRUD + Import/Export JSON, tách bạch **Tracking Scan** (cố định phục vụ phân tích chuỗi thời gian) và **Discovery Scan** (tối ưu động qua `AdaptiveDiscovery`).
- **Persistent Queue & Crash Recovery**: Lưu toàn bộ hàng đợi và checkpoint trong IndexedDB, tự động khôi phục các task dở dang sau khi service worker suspend hoặc trình duyệt khởi động lại.
- **3-Level Deduplication & Export**: Phân tách Master Listing, Daily Unique Ads (theo reporting timezone, mặc định `Asia/Ho_Chi_Minh`) và Observation History; hỗ trợ xuất CSV, JSON Manifest và nén ZIP.
- **Compliance & Safety Guardrails**: Không truy cập trang chi tiết listing, không tự động click quảng cáo, không lưu Etsy API secret trong extension; tự động dừng an toàn (`PAUSED_SAFETY`) ngay khi gặp CAPTCHA, HTTP 429 hoặc 403.

---

## Kết nối với Merch Research

Extension hoạt động bình thường khi không có kết nối: dữ liệu nằm trên máy và xuất được ra ZIP/CSV.

1. Trong Merch Research: `Settings › Connections › Etsy Ads › Add connection`, rồi bấm `Copy configuration`. Token chỉ hiện một lần.
2. Trong extension: `Settings › 7. Merch Research › Paste configuration`, rồi bấm `Test connection`. Trình duyệt hỏi quyền cho đúng một địa chỉ; kiểm tra thành công thì địa chỉ và token được lưu.
3. Quét xong một phiên: mở `Sync & Export`, xem lại phiên, rồi bấm `Sync Now`. Phiên chỉ thành `synced` sau khi Merch Research xác nhận đã lưu.
4. Đồng bộ tự động mặc định tắt. Nó cần bật ở cả hai nơi: extension và Merch Research.

Một kết nối dùng cho một bản cài đặt. Sau `Factory Reset` hoặc khi dùng hồ sơ trình duyệt mới, hãy tạo kết nối mới. Khi Merch Research không trả lời, dữ liệu ở lại máy và được gửi lại sau.

Hợp đồng API, cấu trúc gói ZIP và hướng dẫn: [docs/merch-research/](docs/merch-research/). Merch Research là nguồn chuẩn; các file ở đây là bản sao.

---

## Lệnh Phát triển, Kiểm thử & Đóng gói

```bash
pnpm install

# Chế độ phát triển
pnpm dev:chrome
pnpm dev:firefox

# Build bản unpacked (xuất ra dist/chrome và dist/firefox)
pnpm build:chrome
pnpm build:firefox

# Đóng gói ZIP phát hành (xuất ra dist/packages/)
pnpm zip:chrome
pnpm zip:firefox

# Kiểm thử chất lượng & Benchmark
pnpm typecheck
pnpm lint
pnpm test
pnpm benchmark
pnpm benchmark:sync

# Từ lượt quét tới Etsy Ads Library, trên trình duyệt thật và một Merch Research thử nghiệm (xem đầu file e2e/run.ts)
pnpm e2e chrome
pnpm e2e firefox
```

Cấu trúc đầu ra sau khi build & zip:
```text
dist/
  chrome/                                         # Chrome / Chromium unpacked extension
  firefox/                                        # Firefox / Firefox ESR development build
  packages/
    etsy-ads-collector-chrome-v1.4.0.zip
    etsy-ads-collector-firefox-v1.4.0.zip
```

---

## Tài liệu Kiến trúc & Vận hành

- [PLAN.md](PLAN.md) — Kết quả nghiên cứu Phase 0, quyết định kỹ thuật & lộ trình triển khai
- [ARCHITECTURE.md](ARCHITECTURE.md) — Kiến trúc chi tiết, sơ đồ luồng dữ liệu, schema IndexedDB & hợp đồng Backend
- [TASKS.md](TASKS.md) — Danh sách hạng mục kiểm soát theo từng Phase
- [docs/LINUX_SETUP.md](docs/LINUX_SETUP.md) — Hướng dẫn cài đặt & vận hành 24/7 trên Ubuntu / Debian (Primary OS)
- [docs/WINDOWS_SETUP.md](docs/WINDOWS_SETUP.md) — Hướng dẫn cài đặt & kiểm thử trên Windows 10 / 11 (Secondary OS)
- [docs/FIREFOX_SIGNING.md](docs/FIREFOX_SIGNING.md) — Hướng dẫn ký Firefox extension (`unlisted` AMO / Firefox ESR)
