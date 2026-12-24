# Amazon Collector V1 — Chrome Manifest V3 (Data Contract First)

**Amazon Collector V1** (`v1.0.0`) là Chrome Extension (Manifest V3) được thiết kế theo nguyên tắc **Data Contract First** để phục vụ chuyên biệt pipeline **Amazon Best Sale** hiện tại của hệ thống [`accnet/merch-research`](https://github.com/accnet/merch-research) (PodTrends).

Extension chỉ thu thập đúng các trường dữ liệu được backend Best Sale sử dụng (`ProductPayload`, `PageMessage`, `detail_records`, `SnapshotCompleteness`), không thu thập dữ liệu dư thừa, không tính toán trước các chỉ số thuộc trách nhiệm backend (`Merch BSR`, `Rank Surge`, `Sales Estimate`, `Daily Signals`), và tách biệt hoàn toàn metadata vận hành/logs/benchmark khỏi gói dữ liệu sản phẩm xuất sang backend.

---

## 1. Cài đặt Extension bằng `Load Unpacked`

Extension được viết bằng **Native ES Modules** chuẩn Manifest V3, không cần bước biên dịch để cài đặt trực tiếp:

1. Mở trình duyệt **Google Chrome** hoặc **Chromium** (phiên bản 116+).
2. Truy cập `chrome://extensions/`.
3. Bật **Developer mode** ở góc trên bên phải.
4. Nhấn **Load unpacked** và chọn thư mục:
   ```text
   extension/
   ```
5. Ghim biểu tượng **Amazon Collector** lên thanh công cụ và nhấn để mở bảng điều khiển **Side Panel**.

---

## 2. Cấu trúc Thư mục Dự án (V1)

```text
amazon/
├── README.md                                       # Tổng quan & Quickstart thư mục amazon/
├── .gitignore
├── extension/                                      # Thư mục cài đặt trực tiếp qua Load Unpacked (v1.0.0)
│   ├── manifest.json                               # Chrome Manifest V3
│   ├── icons/                                      # Icon 16 / 32 / 48 / 128 px
│   └── src/
│       ├── shared/
│       │   ├── constants.js                        # Contract ID, DB_VERSION=2, Crawl Profiles, Status Enums
│       │   ├── models.js                           # Chuẩn hóa ProductPayload, PageMessage, Session Detail Merge
│       │   ├── db.js                               # IndexedDB: 3 Contract Stores tách biệt 5 Operational Stores
│       │   ├── metrics.js                          # P50/P95/P99 latency, RPS, BSR/Artwork/DFA Coverage
│       │   ├── exporters.js                        # Xuất Normalized Package JSON, Snapshot CSV & Benchmark MD
│       │   └── parsers/
│       │       ├── access-detector.js              # Phát hiện CAPTCHA, HTTP 429/403/503, Robot Check
│       │       ├── listing-parser.js               # SERP / Best Sale Grid -> ProductPayload + Zipcode DOM
│       │       └── detail-parser.js                # Detail -> BSR, Sub-BSRs, DFA, image_url vs artwork_url (.png)
│       ├── background/
│       │   ├── service-worker.js                   # Entrypoint MV3 Service Worker & RPC Router
│       │   ├── job-controller.js                   # Điều phối Session Queue, Auto Pagination, Crash Recovery
│       │   ├── worker-pool.js                      # Worker Pool bất đồng bộ (1–50 workers, runtime scaling, backpressure)
│       │   └── fetch-strategies.js                 # SW Fetch + Offscreen, Offscreen Direct, Background Tab
│       ├── offscreen/
│       │   ├── offscreen.html
│       │   └── offscreen.js                        # Blink DOMParser trong Offscreen Document (0 tải ảnh/JS/CSS)
│       ├── content/
│       │   └── content-script.js                   # Đọc DOM trang danh sách hiện tại
│       └── sidepanel/
│           ├── flyui-lite.css                      # Hệ thống giao diện nhỏ gọn FlyUI Lite
│           ├── sidepanel.html                      # Giao diện Contract-Locked Best Sale Side Panel
│           └── sidepanel.js                        # Bộ điều khiển Side Panel thời gian thực
├── mock_server/
│   ├── fixtures_gen.py                             # Sinh HTML đa layout (Merch _CLa .png, .jpg mockup, zipcode, phantom rating)
│   └── server.py                                   # FastAPI/Uvicorn Mock Amazon US Server phục vụ test & benchmark
├── tests/
│   ├── fixtures/                                   # HTML fixtures tĩnh đa cấu trúc
│   ├── test_data_contract_validation.py            # Kiểm thử JSON Schema, Invariants & tương thích trực tiếp merch-research
│   ├── test_js_unit_and_integration.py             # Unit & Integration tests (Parsers, Session Update Rules, Worker Pool)
│   └── test_extension_e2e.py                       # Browser E2E tests trên Chromium MV3 thực tế
├── scripts/
│   ├── generate_icons.py                           # Sinh icon PNG
│   └── run_benchmarks.py                           # Benchmark 1–50 workers, Sequential vs Pipeline, Strategies
└── docs/
    └── amazon-collector/
        ├── README.md                               # Hướng dẫn cài đặt & sử dụng V1
        ├── PLAN.md                                 # Kế hoạch kiến trúc V1 (Data Contract First)
        ├── TASKS.md                                # Danh sách công việc hoàn thiện V1
        ├── DATA-CONTRACT.md                        # Đặc tả Data Contract chuẩn hóa theo merch-research
        ├── DATA-MAPPING.md                         # Bảng ánh xạ từng trường Extension <-> Backend
        ├── FIELD-RETENTION-REPORT.md               # Báo cáo các trường giữ lại, loại bỏ và lý do
        ├── INTEGRATION-GUIDE.md                    # Hướng dẫn tích hợp vào merch-research
        ├── benchmark-report.md                     # Báo cáo nghiên cứu khả thi & kết quả benchmark
        ├── schemas/
        │   └── amazon-best-sale-export.v1.schema.json
        └── samples/
            ├── valid-best-sellers-main/            # Sample package hoàn chỉnh + Snapshot CSV
            └── partial-blocked-session/            # Sample package bị chặn CAPTCHA giữa chừng
```

---

## 3. Hướng dẫn Sử dụng Side Panel (V1 Contract-Locked)

1. Mở trang **Amazon US Best Sale** (`s=exact-aware-popularity-rank`, `s=date-desc-rank` hoặc `/gp/bestsellers/...`) và đảm bảo địa chỉ giao hàng trên Amazon đang đặt tại US (extension tự động đọc mã ZIP từ `#glow-ingress-line2` nếu hiển thị trên header).
2. Mở **Side Panel** của **Amazon Collector V1**:
   - **Concurrent Workers (`1–50`)**: Mặc định `2` cho phiên duyệt thực tế; có thể thay đổi trực tiếp khi đang thu thập. Các mức `10–50` dành riêng cho Mock Server / môi trường benchmark được cấp phép.
   - **Crawl Profile**: `Auto (Infer URL)` tự động suy luận `best_sellers` / `newest_products` theo đúng `apps/shared/crawl_profiles.py`, hoặc chọn tường minh `best_sellers_main` cho luồng quét Best Sellers chính.
   - **US Zipcode**: Mặc định `93210` (tự động cập nhật nếu DOM Amazon hiển thị mã ZIP giao hàng).
   - **Collection Mode**: `Pipeline Mode` (chuyển trang song song hàng đợi với backpressure) hoặc `Sequential Mode`.
   - Các trường bắt buộc của pipeline Best Sale (`BSR`, `Sub-BSRs`, `Date First Available`, `Image URL`, `Artwork URL (.png)`, `Rating`, `Review Count`) được **khóa bật cố định (`Contract Locked`)**.
3. Xuất dữ liệu sau khi thu thập:
   - **Snapshot CSV**: Xuất file `amazon_bestsellers_YYYYMMDD.csv` (hoặc `amazon_newarrivals90_YYYYMMDD.csv`) khớp 100% với `BestSellerService.load_rows()`.
   - **Package JSON**: Xuất gói `<crawl_job_id>_package.json` gồm `{ manifest, page_messages, detail_records }` tuân thủ `schemas/amazon-best-sale-export.v1.schema.json`.
   - **Benchmark MD**: Xuất báo cáo hiệu năng vận hành riêng biệt.

---

## 4. Chạy Kiểm thử Xác thực Contract, Regression Tests và Benchmark

```powershell
# 1. Sinh lại HTML fixtures tĩnh và chạy toàn bộ bộ kiểm thử (Contract + Unit/Integration + MV3 E2E)
python tests/generate_static_fixtures.py
python -m pytest -v

# 2. Chạy toàn bộ hệ thống Benchmark hiệu năng (1–50 workers, Sequential vs Pipeline, Strategies)
python scripts/run_benchmarks.py
```
