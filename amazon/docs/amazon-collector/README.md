# Amazon Collector V1 — Chrome Manifest V3 (Data Contract First)

**Amazon Collector** (`v1.3.3`) là Chrome Extension (Manifest V3) được thiết kế theo nguyên tắc **Data Contract First** để phục vụ chuyên biệt pipeline **Amazon Best Sale** hiện tại của hệ thống [`accnet/merch-research`](https://github.com/accnet/merch-research) (PodTrends).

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
├── extension/                                      # Thư mục cài đặt trực tiếp qua Load Unpacked (v1.1.0)
│   ├── manifest.json                               # Chrome Manifest V3
│   ├── icons/                                      # Icon 16 / 32 / 48 / 128 px
│   └── src/
│       ├── shared/
│       │   ├── constants.js                        # Contract ID, DB_VERSION=3, Crawl Profiles, Status Enums
│       │   ├── models.js                           # Chuẩn hóa ProductPayload, PageMessage, Session Detail Merge
│       │   ├── db.js                               # IndexedDB: 3 Contract Stores, 5 Operational Stores, 2 Sync Outbox Stores
│       │   ├── metrics.js                          # P50/P95/P99 latency, RPS, BSR/Artwork/DFA Coverage
│       │   ├── presets.js                          # Preset MAIN / New Arrivals 90D, giới hạn worker & pause theo host
│       │   ├── sync-contract.js                    # Sync API Merch Research: địa chỉ, cấu hình, cắt batch, SHA-256, lỗi
│       │   ├── outbox.js                           # Outbox IndexedDB (sync_sessions, sync_batches)
│       │   ├── sync-store.js                       # chrome.storage.local: địa chỉ, token, collector_id, hello
│       │   ├── exporters.js                        # Xuất Normalized Package JSON, Snapshot CSV & Benchmark MD
│       │   └── parsers/
│       │       ├── access-detector.js              # Phát hiện CAPTCHA, HTTP 429/403/503, Robot Check
│       │       ├── listing-parser.js               # SERP / Best Sale Grid -> ProductPayload + Zipcode DOM
│       │       └── detail-parser.js                # Detail -> BSR, Sub-BSRs, DFA, image_url vs artwork_url (.png)
│       ├── background/
│       │   ├── service-worker.js                   # Entrypoint MV3 Service Worker & RPC Router
│       │   ├── job-controller.js                   # Điều phối Session Queue, Auto Pagination, Crash Recovery
│       │   ├── sync-client.js                      # hello → session → batches → finalize, retry, resume
│       │   ├── sync-view.js                        # Trạng thái sync cho Side Panel (không bao giờ trả token)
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
│           ├── sidepanel.js                        # Bộ điều khiển Side Panel thời gian thực + preset
│           └── sync-panel.js                       # Kết nối Merch Research, Sync now, kết quả snapshot
├── mock_server/
│   ├── fixtures_gen.py                             # Sinh HTML đa layout (Merch _CLa .png, .jpg mockup, zipcode, phantom rating)
│   ├── server.py                                   # FastAPI/Uvicorn Mock Amazon US Server phục vụ test & benchmark
│   └── fake_collector.py                           # Fake Merch Research Collector Sync API (Amazon) cho test sync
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
   - **Concurrent Workers**: Mặc định `2`. Trên amazon.com tối đa `10` worker (sau lần bị chặn đầu tiên trong một run chỉ còn tối đa `4` cho tới hết run) và mỗi worker nghỉ ngẫu nhiên 0,8–1,6 s trước mỗi request (trừ request đầu); `1–50` chỉ dành cho Mock Server (127.0.0.1/localhost). Thanh trượt hiển thị đúng giới hạn của host.
   - **Crawl Profile**: `Auto (Infer URL)` tự động suy luận `best_sellers` / `newest_products` theo đúng `apps/shared/crawl_profiles.py`, hoặc chọn tường minh `best_sellers_main` cho luồng quét Best Sellers chính.
   - **US Zipcode**: Mặc định `93210` (tự động cập nhật nếu DOM Amazon hiển thị mã ZIP giao hàng).
   - **Collection Mode**: `Pipeline Mode` (chuyển trang song song hàng đợi với backpressure) hoặc `Sequential Mode`.
   - Các trường bắt buộc của pipeline Best Sale (`BSR`, `Sub-BSRs`, `Date First Available`, `Image URL`, `Artwork URL (.png)`, `Rating`, `Review Count`) được **khóa bật cố định (`Contract Locked`)**.
3. Xuất dữ liệu sau khi thu thập:
   - **Snapshot CSV**: Xuất file `amazon_bestsellers_YYYYMMDD.csv` (hoặc `amazon_newarrivals90_YYYYMMDD.csv`) khớp 100% với `BestSellerService.load_rows()`.
   - **Package JSON**: Xuất gói `<crawl_job_id>_package.json` gồm `{ manifest, page_messages, detail_records }` tuân thủ `schemas/amazon-best-sale-export.v1.schema.json`.
   - **Benchmark MD**: Xuất báo cáo hiệu năng vận hành riêng biệt.

---

## 4. Preset và đồng bộ Merch Research (1.1.0)

1. **Preset**: chọn *Best Sellers MAIN* (trang 1–200) hoặc *New Arrivals 90D* (trang 1–40) trong thẻ *Run*. Giá trị lấy từ `hello.amazon.presets`; khi chưa kết nối được server thì dùng bản sao tích hợp sẵn (bằng giá trị trong integration guide). Run preset tự mở URL preset trong một tab nền riêng, tự phân trang, mỗi ASIN chỉ lấy detail một lần. Nếu ZIP giao hàng trên trang Amazon khác ZIP của preset, Start hiện cảnh báo và cần bấm lần hai (*Start anyway*).
2. **Kết nối**: mở *Merch Research connection*, dán cấu hình (*Paste configuration*) hoặc nhập địa chỉ + token, bấm *Test connection* (gọi `hello`, xin quyền truy cập đúng host đó). Token chỉ lưu trong `chrome.storage.local`.
3. **Sync**: *Sync now* gửi phần đã thu thập; finalize chỉ khi run đã kết thúc. Batch được lưu nguyên byte + SHA-256 trong outbox IndexedDB và gửi lại y nguyên cho tới khi server xác nhận; service worker khởi động lại sẽ tiếp tục. Sau finalize, Side Panel hiển thị kết quả snapshot của server (`eligible`, `reasons`, `business_day`, `primary`, `detail_coverage`), nút *Refresh* đọc lại. Tự động sync sau run mặc định tắt, chỉ chạy khi bật công tắc và `hello` gần nhất trả `sync.automatic: true`.
4. Chỉ run preset được sync; run thủ công chỉ xuất file.
5. **CAPTCHA (1.1.1)**: gặp form CAPTCHA, bị chuyển tới `/checkpoint/...` hoặc bị mở sang trang khác không có sản phẩm thì extension dừng ngay cả trình đọc danh sách lẫn mọi worker. Icon hiện `!`, nút *Open the CAPTCHA page* đưa trang bị chặn ra trước. Người dùng tự giải rồi bấm *Resume*; run tiếp tục đúng trang bị chặn, kể cả khi tab đã đóng hoặc service worker đã khởi động lại. Extension không tự giải CAPTCHA và không tự chạy lại. Bấm *Stop* thì run được ghi là `stopped`.
6. **Trang lặp và sync tự động (1.1.2)**: Amazon thỉnh thoảng lặp lại nguyên một trang rồi danh sách vẫn tiếp tục; trang đó được giữ và run chạy tiếp. Chỉ khi 3 trang liên tiếp đều lặp thì run mới dừng vì vòng lặp phân trang (`ABNORMAL_DUPLICATE_PAGE`); bản 1.1.1 dừng ngay ở trang lặp đầu tiên. Sync tự động không còn phụ thuộc vào câu trả lời lưu từ lần *Test connection* gần nhất: bật công tắc là hỏi lại server ngay, và run kết thúc khi câu trả lời đã lưu còn là "tắt" sẽ hỏi lại một lần trước khi để dữ liệu ở máy.
7. **Tối đa 10 worker và Continue (1.1.3)**: thanh trượt trên amazon.com lên tới 10. Run live 136 trang ở 4 worker không bị chặn lần nào; trên 4 worker chưa đo, nên lần bị chặn đầu tiên trong một run (CAPTCHA, 429, 403, 503) sẽ hạ run về 4 worker cho tới khi kết thúc, và Side Panel cảnh báo khi chọn trên 4. Nút *Continue at page N* hiện với run preset đã kết thúc ở một trang lặp trước trang cuối và chưa được gửi ở trạng thái kết thúc: run được mở lại và đọc tiếp trong cùng session, không tải lại thứ đã có.
8. **Trang danh sách không có sản phẩm là bị chặn (1.1.4)**: trong run preset, và sau trang đầu của mọi run, trang danh sách không hiện sản phẩm nào sẽ làm run tạm dừng như khi gặp CAPTCHA (và hạ về 4 worker) thay vì kết thúc. Ngày 2026-12-25 amazon.com trả trang 168 bằng một trang riêng ngay tại địa chỉ danh sách, không có form CAPTCHA quen thuộc; bản 1.1.3 đã kết thúc run ở trạng thái completed và gửi đi. Người dùng vượt qua trang đó rồi bấm *Resume*; run đọc lại đúng trang ấy.
9. **Trang danh sách không tải được (1.1.5)**: extension tự mở lại tối đa 2 lần (sau 3 giây và 10 giây). Nếu vẫn không tải được, run tạm dừng, icon hiện `!`, bấm *Resume* để mở lại đúng trang đó; run không bị kết thúc. Ngày 2026-12-26 một trang tải quá 25 giây (115/200) đã kết thúc run của bản 1.1.4; run bị gửi đi và không quét tiếp được.
10. **Update BSR (1.2.0)**: dùng cho ngày Merch Research đã tự quét hai danh sách. Bấm *Start* thì extension hỏi server danh sách sản phẩm có BSR chưa đọc lại trong 20 giờ (server quyết định số giờ) và chỉ mở trang sản phẩm của chúng, bán chạy trước, với đúng số worker, thời gian nghỉ, cách dừng khi gặp CAPTCHA, *Resume* và *Stop* như run preset. Không mở trang danh sách nào. Kết quả được sync với kind `bsr_refresh`, kể cả khi bấm *Stop* giữa chừng; run này không bao giờ là snapshot của ngày. Cần Merch Research có contract 1.1.0; server cũ hoặc danh sách rỗng thì Side Panel báo rõ và không đọc gì.
11. **Số lượng và tiến trình Update BSR (1.3.0)**: chọn *Update BSR* là Side Panel hiện ngay số sản phẩm cần đọc (MAIN / New Arrivals), thời gian ước tính theo số worker và giờ của danh sách; danh sách không phải của hôm nay thì có cảnh báo. Bước này chỉ hỏi Merch Research, không mở Amazon. Khi chạy có hai thanh: *Read from Amazon* (kèm tốc độ 5 phút gần nhất và thời gian còn lại) và *Updated in Merch Research* (số kết quả server đã xác nhận). Khi automatic sync bật, kết quả được gửi sau mỗi 100 sản phẩm và khi run dừng chờ (Pause, CAPTCHA), phiên chỉ được finalize một lần khi run kết thúc; khi tắt thì bấm *Sync now*.
12. **Trang thiếu BSR (1.3.1)**: sau CAPTCHA, Amazon có thể vẫn trả trang sản phẩm nhưng bỏ dòng Best Sellers Rank. Khi 25 sản phẩm liên tiếp không có BSR, run *Update BSR* tự tạm dừng, báo rõ và đưa các sản phẩm đó về cuối hàng đợi; *Resume* sẽ đọc lại chúng. Kết quả không có BSR chỉ được gửi khi một sản phẩm đọc sau đó có BSR, hoặc khi run đã kết thúc.
13. **Update BSR chậm hơn (1.3.2)**: ngày 2026-12-28 Amazon bỏ BSR sau 3–5 phút ở tốc độ 74 sản phẩm/phút, lúc đầu chỉ ở một số trang. Run *Update BSR* nay mặc định 1 worker và nghỉ 1,5–3 giây giữa các sản phẩm (số worker này không lưu cho run khác). Sản phẩm MAIN gần như luôn có BSR: sản phẩm nào thiếu được đọc lại ở cuối run, và 5 trong 20 sản phẩm MAIN gần nhất thiếu thì run tự tạm dừng.
14. **Sản phẩm đã bị xóa không phải CAPTCHA (1.3.3)**: trang "Page Not Found" (HTTP 404) của Amazon có cùng dòng ghi chú ẩn dành cho robot như trang chặn, nên bản 1.3.2 tạm dừng ở sản phẩm đã xóa và *Resume* lại gặp đúng trang đó. Nay sản phẩm được ghi là `not_found` và run chạy tiếp; CAPTCHA, 403, 429, 503 vẫn làm run tạm dừng như trước.

---

## 5. Chạy Kiểm thử Xác thực Contract, Regression Tests và Benchmark

```powershell
# 1. Sinh lại HTML fixtures tĩnh và chạy toàn bộ bộ kiểm thử (Contract + Unit/Integration + MV3 E2E)
python tests/generate_static_fixtures.py
python -m pytest -p no:cacheprovider -q

# 2. Chạy toàn bộ hệ thống Benchmark hiệu năng (1–50 workers, Sequential vs Pipeline, Strategies)
python scripts/run_benchmarks.py
```
