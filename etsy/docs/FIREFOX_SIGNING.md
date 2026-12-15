# Firefox Signing & Long-Term Distribution Guide

Firefox áp dụng chính sách bắt buộc chữ ký số (Add-on Signing) khác biệt đáng kể so với Chrome `Load unpacked`. Tài liệu này phân biệt rõ các chế độ cài đặt để tránh gián đoạn khi vận hành thu thập dữ liệu nhiều ngày liên tục.

---

## 1. So sánh 3 Phương thức Cài đặt trên Firefox

| Phương thức | Trình duyệt áp dụng | Giữ lại sau khi đóng Firefox? | Mục đích phù hợp |
|---|---|---|---|
| **1. Temporary Installation** (`about:debugging`) | Mọi bản Firefox | **Không** (tự xóa khi thoát browser) | Phát triển, debug nhanh, chạy test ngắn hạn |
| **2. Unpacked / Unsigned qua Config hoặc Policy** | **Firefox ESR**, Firefox Developer Edition, Nightly | **Có** | Máy Linux vận hành nội bộ cài Firefox ESR |
| **3. AMO Self-Distribution Signed `.xpi` (`unlisted`)** | Mọi bản Firefox (bao gồm Firefox Release chuẩn trên Linux & Windows) | **Có (Khuyến nghị cao nhất)** | Vận hành sản xuất dài hạn, không công khai code lên chợ AMO |

---

## 2. Cấu hình Định danh Extension (Gecko ID)

Trong `wxt.config.ts`, bản build Firefox đã được gắn sẵn định danh cố định:

```json
"browser_specific_settings": {
  "gecko": {
    "id": "etsy-ads-collector@merch-research.internal",
    "strict_min_version": "115.0"
  }
}
```
Định danh cố định này đảm bảo dữ liệu **IndexedDB** của extension được giữ nguyên vẹn qua các lần cập nhật phiên bản hoặc khởi động lại trình duyệt.

---

## 3. Quy trình Ký Bản Phân phối Nội bộ (`unlisted` `.xpi`)

Chế độ `unlisted` của Mozilla cho phép Mozilla ký tự động file `.xpi` để bạn tự cài trên máy nội bộ mà **không** hiển thị công khai trên trang addons.mozilla.org.

1. Đăng nhập tài khoản developer tại `https://addons.mozilla.org/developers/` → tạo **API Key (`JWT issuer`)** và **API Secret (`JWT secret`)**.
2. Build bản Firefox sạch:
   ```bash
   pnpm build:firefox
   ```
3. Ký gói bằng công cụ chính thức `web-ext`:
   ```bash
   npx web-ext sign \
     --source-dir=dist/firefox \
     --artifacts-dir=dist/packages \
     --channel=unlisted \
     --api-key="$AMO_JWT_ISSUER" \
     --api-secret="$AMO_JWT_SECRET"
   ```
4. File `.xpi` đã ký sẽ được xuất ra thư mục `dist/packages/`.
5. Trên Firefox (Linux hoặc Windows), mở `about:addons` → biểu tượng bánh răng ⚙️ → **Install Add-on From File...** → chọn file `.xpi` vừa tạo.

---

## 4. Phương án Thay thế cho Firefox ESR trên Ubuntu / Debian

Nếu sử dụng **Firefox ESR** (`sudo apt install firefox-esr`) trên máy trạm Linux nội bộ và muốn cài gói nội bộ qua Enterprise Policy:

1. Mở `about:config` trên Firefox ESR → đặt `xpinstall.signatures.required` = `false`.
2. Đóng gói `dist/packages/etsy-ads-collector-firefox-v1.0.0.zip` (hoặc đổi đuôi thành `.xpi`) và cài qua `about:addons` → **Install Add-on From File...**.

> **Lưu ý**: Cờ `xpinstall.signatures.required = false` bị Mozilla vô hiệu hóa trên bản Firefox Release tiêu chuẩn; nó chỉ có hiệu lực trên **Firefox ESR**, **Firefox Developer Edition** và **Firefox Nightly**.
