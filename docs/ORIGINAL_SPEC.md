# PROJECT: Etsy Ads Collector – Cross-browser Extension

## 1. Vai trò và mục tiêu

Bạn là Senior Software Engineer có kinh nghiệm về Browser Extension, WebExtensions API, TypeScript, browser automation, data collection và data pipeline.

Hãy nghiên cứu, thiết kế, triển khai và kiểm thử một browser extension có tên **Etsy Ads Collector**, phục vụ hệ thống Merch Research.

Mục tiêu:

- Thu thập listing được hiển thị dưới dạng quảng cáo trên Etsy.
- Tập trung vào Clothing và các danh mục Print on Demand.
- Chạy nhiều phiên thu thập mỗi ngày.
- Mục tiêu từ 1.000 đến 40.000 unique advertised listings/ngày, tùy kết quả benchmark và giới hạn truy cập được phép.
- Chỉ thu thập listing ID và ngữ cảnh xuất hiện quảng cáo.
- Không truy cập từng trang chi tiết sản phẩm để lấy Views hoặc Favorites.
- Chuyển listing IDs về backend để cập nhật thông tin thông qua Etsy Bulk API v3.
- Hoạt động ổn định trong thời gian dài, có khả năng resume và recovery.

Ưu tiên Linux làm môi trường vận hành chính, đồng thời hỗ trợ Windows.

## 2. Nghiên cứu codebase hiện tại

Trước khi viết code:

- Đọc toàn bộ cấu trúc repository Merch Research.
- Kiểm tra extension Redbubble hoặc Merch Collector hiện tại nếu tồn tại.
- Phân tích các module có thể tái sử dụng: scheduler, queue, extractor, storage, CSV export, session manager, logging và API integration.
- Kiểm tra Etsy API v3 client và cơ chế bulk listing update hiện tại.
- Kiểm tra database listing, listing snapshots và Listing Signal.
- Xác định phương án tích hợp tránh tạo dữ liệu listing trùng lặp.
- Không refactor những module không liên quan.

Đánh giá hai phương án:

1. Bổ sung Etsy Collector vào Merch Collector hiện tại.
2. Xây dựng extension độc lập.

Ưu tiên tái sử dụng kiến trúc hiện tại nếu phù hợp. Giải thích quyết định dựa trên codebase thực tế.

## 3. Technical Stack

Ưu tiên:

- WXT framework.
- TypeScript strict mode.
- WebExtensions API.
- webextension-polyfill nếu cần.
- React hoặc framework UI phù hợp với extension hiện tại.
- Tailwind CSS.
- IndexedDB.
- Zod validation.
- Vitest.
- Playwright cho các môi trường được hỗ trợ.

Yêu cầu sử dụng chung một codebase và build riêng cho:

- Chrome.
- Chromium.
- Firefox.
- Firefox ESR nếu khả thi.

Không giả định Chrome và Firefox có background lifecycle giống nhau.

Tạo browser adapter để xử lý khác biệt về:

- Background service worker.
- Background scripts.
- Tabs API.
- Alarms API.
- Storage API.
- Downloads API.
- Messaging.
- Permissions.
- Extension lifecycle.

Không hardcode đường dẫn hệ điều hành.

## 4. Operating System Support

### Linux – Primary

Ưu tiên hỗ trợ:

- Ubuntu Desktop.
- Debian Desktop.
- Chrome/Chromium.
- Firefox.
- Firefox ESR.

Thiết kế để có thể vận hành lâu dài trên máy Linux chuyên dụng.

Nghiên cứu phương án khởi động browser cùng hệ điều hành bằng desktop autostart hoặc systemd user service phù hợp.

Không mặc định extension có thể chạy khi browser đã đóng hoặc máy đang sleep.

Nếu cần môi trường Linux không có desktop, đánh giá riêng tính khả thi của Xvfb hoặc môi trường graphical session được hỗ trợ.

### Windows – Secondary

Hỗ trợ:

- Windows 10.
- Windows 11.
- Chrome.
- Firefox.

Có tài liệu cài đặt, build và vận hành riêng cho từng hệ điều hành.

## 5. Etsy Ads Detection – Research First

Nghiên cứu cấu trúc trang Etsy bằng dữ liệu HTML mẫu và thử nghiệm trực tiếp trong phạm vi được phép.

Các nguồn cần nghiên cứu:

- Search results.
- Category pages.
- Subcategory pages.
- Market pages.

Người dùng đã quan sát thấy mỗi trang có 16 ads. Xem đây là giả thuyết cần kiểm chứng, không hardcode thành điều kiện bắt buộc.

Nghiên cứu:

- Cấu trúc listing card.
- Nhãn Ad, Sponsored hoặc Ad by.
- Listing ID trong DOM và URL.
- Vị trí quảng cáo.
- Pagination.
- Lazy loading.
- Dynamic rendering.
- Sort modes.
- Khác biệt giữa Chrome và Firefox.
- Khác biệt giữa category pages và search results.

Chỉ xác nhận listing là quảng cáo khi có bằng chứng rõ ràng từ giao diện hoặc dữ liệu trang được phép sử dụng.

Không suy luận quảng cáo chỉ dựa trên vị trí listing.

Thiết kế extractor theo nhiều strategy, có version và regression tests.

Nếu không thể xác định chắc chắn, đánh dấu unknown thay vì ghi nhận nhầm là quảng cáo.

## 6. Category Management

Xây dựng hệ thống quản lý danh mục quét.

Danh mục ưu tiên:

### Clothing

- T-shirts.
- Sweatshirts.
- Hoodies.
- Tank Tops.
- Men's Clothing.
- Women's Clothing.
- Kids' Clothing.

### Home & Living

- Mugs.
- Blankets.
- Pillows.
- Ornaments.
- Drinkware.
- Home Decor.

### Accessories

- Tote Bags.
- Hats.
- Phone Cases.

### Art & Collectibles

- Posters.
- Canvas Prints.
- Wall Art.

### Paper & Party Supplies

- Stickers.
- Greeting Cards.

Mỗi scan target cần hỗ trợ:

- ID.
- Name.
- Parent category.
- Category URL.
- Taxonomy ID nếu xác định được.
- Enabled.
- Priority.
- Sort strategies.
- Maximum pages.
- Scan frequency.
- Last scanned.
- Next scheduled scan.
- Discovery rate.
- Unique ads collected.

Cho phép thêm, sửa, xóa, bật/tắt và import/export danh mục.

Không hardcode URL chưa được kiểm chứng.

## 7. Sort Strategies

Hỗ trợ các chế độ:

- Relevancy.
- Most Recent.
- Top Customer Reviews.
- Lowest Price.
- Highest Price.

Mặc định:

- Relevancy: 70%.
- Most Recent: 30%.
- Các chế độ khác tắt.

Nghiên cứu tham số URL thực tế tương ứng với từng sort mode.

Thực hiện benchmark để xác định:

- Sort mode có ảnh hưởng đến advertised listings hay không.
- Tỷ lệ trùng lặp giữa các sort modes.
- Số unique ads phát hiện trên mỗi trang.
- Tuổi listing trung vị.
- Số shop độc lập.

Nếu các sort modes trả về phần lớn quảng cáo giống nhau, đề xuất loại bỏ lượt quét không hiệu quả.

## 8. Scan Engine

Thiết kế scan engine dựa trên persistent task queue.

Hỗ trợ:

- Manual scan.
- Scheduled scan.
- Continuous scan.
- Multiple rounds per day.
- Pause.
- Resume.
- Stop.
- Retry có giới hạn.
- Checkpoint.
- Recovery sau khi browser restart.

Mỗi scan task gồm:

- Task ID.
- Run ID.
- Category ID.
- Target URL.
- Sort mode.
- Page number.
- Status.
- Attempt count.
- Created timestamp.
- Started timestamp.
- Completed timestamp.
- Error information.

Task lifecycle:

pending → running → completed / failed / paused / skipped.

Không giữ toàn bộ queue trong memory.

Sử dụng IndexedDB để persist task queue và trạng thái.

Khi extension hoặc browser restart, phải khôi phục được các task chưa hoàn thành.

## 9. Multiple Scan Rounds

Cho phép chạy nhiều lượt thu thập trên cùng danh mục trong ngày.

Ví dụ:

- Round 1: Relevancy.
- Round 2: Most Recent.
- Round 3: Relevancy.
- Round 4: Discovery targets.

Mỗi round có run ID độc lập.

Hỗ trợ cấu hình:

- Số lượt mỗi ngày.
- Khoảng thời gian giữa các lượt.
- Danh mục được phép chạy.
- Số trang tối đa.
- Daily unique ads target.
- Daily page budget.
- Allowed operating hours.

Tách hai nhóm scan:

### Discovery Scan

Mục tiêu tìm listing chưa từng được phát hiện.

Có thể thay đổi category, sort mode và page depth dựa trên hiệu quả thu thập.

### Tracking Scan

Mục tiêu duy trì tập quan sát nhất quán để phân tích lịch sử quảng cáo.

Giữ ổn định category, sort mode, market và page depth.

Không để cơ chế tối ưu Discovery làm sai lệch dữ liệu Tracking.

## 10. Daily Collection Targets

Hỗ trợ các preset:

- 1.000 ads/day.
- 5.000 ads/day.
- 10.000 ads/day.
- 20.000 ads/day.
- 40.000 ads/day.
- Custom.

Phân biệt rõ:

- Raw Ads: tổng số lần phát hiện quảng cáo.
- Daily Unique Ads: số listing ID không trùng trong ngày.
- New Listings: listing chưa từng xuất hiện trong hệ thống.
- Existing Listings: listing đã được biết.
- Duplicate Ads: số lần quan sát trùng.

Với giả định 16 ads/trang:

- 1.000 raw ads cần khoảng 63 trang.
- 10.000 raw ads cần khoảng 625 trang.
- 40.000 raw ads cần khoảng 2.500 trang.

Số trang thực tế để đạt unique target phụ thuộc tỷ lệ trùng lặp.

Không coi 40.000 unique ads/day là throughput đã được xác nhận.

Dừng khi đạt target hoặc page budget, giới hạn thời gian hay giới hạn truy cập được phép.

## 11. Adaptive Discovery

Thống kê hiệu quả từng scan target:

- Raw ads.
- Unique ads.
- New listings.
- Duplicate rate.
- New discovery rate.
- Unique ads per page.
- New listings per page.
- Scan duration.
- Error rate.

Ưu tiên target có khả năng phát hiện listing mới tốt.

Cho phép giảm ưu tiên hoặc tạm dừng target có hiệu quả thấp.

Không tự thay đổi cấu hình của fixed tracking targets.

Thiết kế thuật toán đơn giản, có thể giải thích và cấu hình được. Chưa cần sử dụng machine learning trong V1.

## 12. Data Collection Schema

Mỗi ad observation cần lưu tối thiểu:

```json
{
  "schema_version": 1,
  "listing_id": "123456789",
  "listing_url": "https://www.etsy.com/listing/123456789/example",
  "source_type": "category",
  "category_id": "clothing",
  "category_name": "Clothing",
  "source_url": "",
  "sort_mode": "relevancy",
  "page_number": 1,
  "position": 4,
  "ad_position": 2,
  "is_ad": true,
  "ad_detection_evidence": "visible_ad_label",
  "observed_at": "",
  "market": "US",
  "run_id": "",
  "task_id": "",
  "collector_id": "",
  "extractor_version": ""
}
```

Có thể lưu thêm shop ID, title hoặc price nếu đã xuất hiện trên listing card và cần thiết.

Không bắt buộc lấy dữ liệu bổ sung bằng cách truy cập listing detail page.

Sử dụng UTC cho timestamp. Cho phép cấu hình reporting timezone, mặc định Asia/Ho_Chi_Minh.

## 13. Deduplication

Phân biệt ba cấp độ:

### Listing Deduplication

Một listing ID chỉ có một master record.

### Daily Deduplication

Một listing ID chỉ được tính một lần vào Daily Unique Ads.

### Observation History

Giữ lại các lần phát hiện quảng cáo khác nhau theo:

- Category.
- Sort mode.
- Page.
- Run.
- Timestamp.

Không xóa observation chỉ vì listing ID đã tồn tại.

Sử dụng idempotency key để tránh ghi trùng do retry hoặc đồng bộ lại.

## 14. Local Storage

Sử dụng IndexedDB cho:

- Scan targets.
- Scan tasks.
- Scan runs.
- Ad observations.
- Daily unique listings.
- Sync queue.
- Error logs.
- Collector settings.

Yêu cầu:

- Batch insert.
- Indexed queries.
- Transactional updates.
- Schema migrations.
- Configurable retention.
- Storage usage monitoring.
- Recovery sau crash.
- Không xóa dữ liệu chưa đồng bộ thành công.

Không lưu hàng chục nghìn listing trong chrome.storage.local hoặc browser.storage.local.

## 15. CSV / JSON Export

Hỗ trợ xuất:

- Daily unique listing IDs.
- Ad observations.
- Scan runs.
- Category statistics.
- Error logs.

Ví dụ:

```text
etsy_ads_2026-12-14_listings.csv
etsy_ads_2026-12-14_observations.csv
etsy_ads_2026-12-14_runs.csv
etsy_ads_2026-12-14_manifest.json
```

Hỗ trợ ZIP export.

Cho phép export thủ công và tự động theo lịch khi browser đang hoạt động.

Nghiên cứu Downloads API trên Chrome và Firefox.

Không giả định extension có thể ghi vào đường dẫn tuyệt đối tùy ý trên Linux hoặc Windows.

Nếu cần ghi trực tiếp vào thư mục dự án, nghiên cứu Native Messaging Host như một module tùy chọn.

Native host phải có permission giới hạn, path validation và tài liệu cài đặt riêng cho Linux/Windows.

## 16. Backend Integration

Extension chỉ làm nhiệm vụ thu thập quảng cáo.

Backend Merch Research chịu trách nhiệm:

- Nhận observations.
- Validate payload.
- Deduplicate.
- Upsert listing IDs.
- Tạo Bulk API refresh jobs.
- Lưu listing snapshots.
- Tính toán growth metrics.

Nghiên cứu API hiện tại trước khi thiết kế endpoint mới.

Endpoint đề xuất:

```http
POST /api/collectors/etsy/ads/observations/batch
POST /api/collectors/etsy/ads/runs
POST /api/collectors/heartbeat
```

Hỗ trợ:

- Collector authentication.
- Batch upload.
- Idempotency.
- Retry.
- Acknowledgement.
- Offline queue.
- Sync checkpoint.
- Request size limit.
- API versioning.

Không hardcode API token.

Không lưu Etsy API secret trong extension.

## 17. Etsy Bulk API v3 Integration

Kiểm tra khả năng tái sử dụng Bulk API Worker hiện tại.

Nghiên cứu và kiểm chứng endpoint:

```http
GET /v3/application/listings/batch
```

Giới hạn dự kiến 100 listing IDs/request, cần xác minh tài liệu và API thực tế.

Mục tiêu cập nhật:

- Views, nếu API thực sự cung cấp.
- num_favorers.
- Listing state.
- Shop ID.
- Title.
- Price.
- Taxonomy ID.
- Creation timestamp.
- Tags.
- Images cho listing mới.

Kiểm thử bằng API key được cấp phép của dự án.

Không giả định trường Views luôn có dữ liệu.

Không thay missing values bằng 0.

Nếu API không cung cấp Views cho listing đối thủ, báo cáo blocker và đề xuất nguồn dữ liệu hợp lệ hoặc chế độ Favorites-only.

Tận dụng snapshot đã tồn tại trong ngày từ Shop Tracking và Listing Signal.

Không gọi API trùng cho cùng listing nếu dữ liệu vẫn còn fresh.

## 18. Extension UI/UX

Thiết kế UI hiện đại, tối giản, chuyên nghiệp.

Ưu tiên:

- Font size hierarchy rõ ràng.
- Border nhẹ.
- Ít shadow.
- Border radius nhỏ.
- Mật độ thông tin phù hợp với công cụ vận hành.
- Light/Dark mode.

### Popup

Hiển thị:

- Collector status.
- Start/Pause/Resume/Stop.
- Daily target progress.
- Unique ads today.
- New listings.
- Pages scanned.
- Current category.
- Current round.
- Pending sync.
- Last error.

Popup chỉ dùng để theo dõi nhanh và điều khiển.

### Full Dashboard

Tạo extension page riêng gồm:

1. Overview.
2. Scan Targets.
3. Scan Queue.
4. Collected Ads.
5. Scan History.
6. Sync & Export.
7. Logs.
8. Settings.

### Overview

Hiển thị:

- Daily unique ads.
- Raw observations.
- New listings.
- Duplicate rate.
- Pages scanned.
- Ads per page.
- Scan throughput.
- Sync status.
- Daily target progress.
- Category performance.
- Biểu đồ thu thập theo giờ.

### Scan Targets

Dạng table:

- Category.
- Sort mode.
- Pages.
- Priority.
- Status.
- Last scan.
- Unique ads.
- Discovery rate.
- Actions.

### Collected Ads

Dạng table:

- Listing ID.
- Category.
- First seen.
- Last seen.
- Observed count.
- Sort modes.
- Sync status.
- Listing URL.

Hỗ trợ filter, pagination và export.

### Settings

Chia thành các nhóm:

- General.
- Collection Targets.
- Scan Strategies.
- Scheduling.
- Browser.
- Storage.
- Backend Integration.
- Export.
- Safety & Limits.
- Advanced.

## 19. Reliability và Resource Management

Thiết kế extension để hoạt động lâu dài.

Yêu cầu:

- Không để memory tăng liên tục.
- Giải phóng tab và listener khi task kết thúc.
- Không tạo tab vô hạn.
- Giới hạn số task đồng thời.
- Có page timeout.
- Có watchdog cho task bị treo.
- Persist state trước khi chuyển task.
- Xử lý browser restart.
- Xử lý service worker suspend.
- Xử lý mất mạng.
- Xử lý backend unavailable.
- Xử lý trang render không hoàn chỉnh.
- Phát hiện duplicate task.

Không dùng setInterval trong background làm cơ chế scheduling duy nhất.

Sử dụng alarms và persistent scheduler phù hợp từng browser.

## 20. Compliance và Safety

Kiểm tra điều khoản Etsy và quyền thu thập dữ liệu trước khi chạy thử nghiệm trực tiếp hoặc mở rộng quy mô.

Yêu cầu:

- Chỉ thu thập dữ liệu trong phạm vi được phép.
- Không vượt giới hạn truy cập.
- Không bypass CAPTCHA.
- Không bypass authentication.
- Không sử dụng fingerprint spoofing hoặc cơ chế né chặn.
- Không tự động click quảng cáo.
- Không tạo tương tác mua hàng giả.
- Không thu thập thông tin cá nhân không cần thiết.
- Dừng hoặc pause khi phát hiện access restriction, CAPTCHA, HTTP 429 hoặc 403.
- Ghi nhận nguyên nhân dừng và thông báo cho người vận hành.
- Không tự động tiếp tục khi quyền truy cập chưa được xác nhận.

Nếu chưa có quyền chạy live collection, sử dụng HTML fixtures, mock pages và dữ liệu được cấp phép để phát triển và kiểm thử.

## 21. Testing

### Unit Tests

Kiểm thử:

- Ads detector.
- Listing ID extractor.
- URL parser.
- Category parser.
- Sort mode parser.
- Deduplication.
- Daily statistics.
- Queue.
- Scheduler.
- CSV export.
- Payload validation.

### Regression Tests

Sử dụng HTML fixtures cho:

- Search results.
- Category pages.
- Ads cards.
- Organic cards.
- Missing labels.
- Duplicate listings.
- Dynamic content.
- Empty results.
- Error pages.

Đặc biệt kiểm tra false positive: organic listing bị nhận diện nhầm thành ads.

### Integration Tests

Kiểm thử:

- Content script → background.
- Background → IndexedDB.
- Scheduler → queue.
- Queue → collector.
- Collector → export.
- Collector → backend.
- Retry và idempotency.
- Browser restart recovery.

### Cross-browser Tests

Test matrix:

| OS | Browser |
|---|---|
| Ubuntu | Chrome |
| Ubuntu | Chromium |
| Ubuntu | Firefox |
| Ubuntu | Firefox ESR |
| Windows 11 | Chrome |
| Windows 11 | Firefox |

Ưu tiên chạy test thực tế trên Linux.

Không giả định Playwright có thể load extension Firefox theo cùng cách với Chromium. Nghiên cứu web-ext, Firefox debugging tools hoặc phương án test phù hợp.

Nếu môi trường không có Windows, cung cấp test scripts và hướng dẫn kiểm thử Windows, ghi rõ chưa verified.

## 22. Benchmark

Thực hiện benchmark trên mock fixtures trước, sau đó trên nguồn được phép.

Đo:

- Average page processing time.
- P50/P95 latency.
- Ads detected per page.
- Unique ads per page.
- Discovery rate.
- Duplicate rate.
- Extractor accuracy.
- Memory usage.
- CPU usage.
- IndexedDB growth.
- Sync throughput.
- Recovery success rate.

Thực hiện soak test:

- 1 giờ.
- 6 giờ.
- 24 giờ.

Không tuyên bố hỗ trợ 40.000 unique ads/day nếu chưa có benchmark chứng minh.

Phân tích bottleneck và đề xuất throughput thực tế.

## 23. Build và Packaging

Cung cấp các commands tương đương:

```bash
pnpm install

pnpm dev:chrome
pnpm dev:firefox

pnpm build:chrome
pnpm build:firefox

pnpm zip:chrome
pnpm zip:firefox

pnpm test
pnpm lint
pnpm typecheck
```

Build outputs:

```text
dist/
  chrome/
  firefox/
  packages/
```

Cung cấp:

- Chrome unpacked extension.
- Firefox development build.
- ZIP packages.
- Installation documentation.
- Linux setup guide.
- Windows setup guide.
- Firefox signing/distribution guide.

Phân biệt Firefox temporary installation và extension đã được ký để sử dụng lâu dài.

## 24. Implementation Phases

### Phase 0 – Research

- Audit repository.
- Browser compatibility research.
- Etsy page structure research.
- Compliance review.
- Bulk API feasibility.
- Architecture proposal.
- Technical decisions.

### Phase 1 – Extension Foundation

- Cross-browser project.
- Browser adapters.
- Storage.
- Settings.
- Popup.
- Dashboard skeleton.

### Phase 2 – Ads Collector

- Category management.
- Ads detector.
- Listing ID extractor.
- Pagination.
- Sort strategies.
- Regression tests.

### Phase 3 – Scan Engine

- Persistent queue.
- Scheduler.
- Multiple rounds.
- Checkpoint.
- Pause/resume.
- Recovery.
- Daily targets.

### Phase 4 – Data Pipeline

- Deduplication.
- Daily statistics.
- CSV/JSON export.
- Backend sync.
- Offline queue.

### Phase 5 – Merch Research Integration

- Reuse existing Etsy listing database.
- Bulk API integration.
- Daily snapshots.
- Refresh queue.
- Avoid duplicate API requests.

### Phase 6 – UI/UX

- Overview.
- Category performance.
- Queue management.
- Ads history.
- Logs.
- Settings.

### Phase 7 – Testing & Optimization

- Cross-browser tests.
- Linux soak test.
- Resource optimization.
- Benchmark.
- Windows compatibility verification.
- Documentation.

## 25. Acceptance Criteria

Extension được xem là hoàn thành V1 khi:

- Build thành công cho Chrome và Firefox.
- Cài đặt và chạy được trên Linux.
- Có phương án hỗ trợ Windows.
- Nhận diện chính xác Ads và Organic Listings trên fixtures.
- Thu thập listing IDs từ nhiều danh mục.
- Hỗ trợ Relevancy và Most Recent.
- Chạy nhiều round.
- Có daily unique ads target.
- Deduplicate chính xác.
- Giữ được observation history.
- Resume được sau browser restart.
- Export CSV/JSON thành công.
- Đồng bộ backend không mất dữ liệu.
- Không gọi Etsy API trực tiếp từ extension.
- Bulk API feasibility được xác minh hoặc có báo cáo blocker.
- Có test suite và benchmark.
- Có tài liệu vận hành.
- Không còn lỗi nghiêm trọng đã biết.

## 26. Execution Instructions

Không chỉ đưa ra kế hoạch hoặc code mẫu.

Hãy:

1. Audit repository hiện tại.
2. Tạo branch riêng.
3. Viết PLAN.md.
4. Viết TASKS.md với checklist.
5. Viết ARCHITECTURE.md.
6. Triển khai lần lượt theo phase.
7. Chạy test sau mỗi phase.
8. Kiểm tra UI thực tế bằng browser.
9. Tự review logic, data integrity và reliability.
10. Sửa các lỗi phát hiện.
11. Commit theo từng nhóm tính năng.
12. Build extension cho Chrome và Firefox.
13. Viết hướng dẫn cài đặt và vận hành.
14. Tạo báo cáo cuối cùng.

Không tự merge vào main khi chưa hoàn thành kiểm thử.

Báo cáo cuối cùng phải phân biệt rõ:

- Implemented.
- Tested.
- Verified.
- Not verified.
- Known limitations.
- Blockers.
- Benchmark results.
- Recommended next steps.

Ưu tiên một hệ thống đơn giản, ổn định, có thể bảo trì và mở rộng. Không over-engineering.

Hãy bắt đầu bằng việc nghiên cứu repository, kiểm chứng tính khả thi và đưa ra technical decisions trước khi triển khai.
