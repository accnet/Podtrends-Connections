# Windows 10 / 11 Setup & Operational Guide (Secondary Environment)

Tài liệu này hướng dẫn build, cài đặt và vận hành **Etsy Ads Collector** trên **Windows 10** và **Windows 11** với Google Chrome và Mozilla Firefox.

---

## 1. Chuẩn bị Môi trường Build trên Windows

Bạn có thể build dự án theo một trong hai cách:

### Cách 1: Build trực tiếp trên Windows PowerShell
1. Cài đặt **Node.js 22 LTS** (`winget install OpenJS.NodeJS.LTS`).
2. Bật `pnpm` qua Corepack:
   ```powershell
   corepack enable
   corepack prepare pnpm@latest --activate
   ```
3. Chạy cài đặt và build tại thư mục dự án:
   ```powershell
   pnpm install
   pnpm test
   pnpm build:chrome
   pnpm build:firefox
   pnpm zip:chrome
   pnpm zip:firefox
   ```

### Cách 2: Build qua WSL2 (nếu máy dùng môi trường Linux con trên Windows)
```powershell
wsl -e bash -lc "cd /mnt/c/Users/<user>/Desktop/etsy && pnpm install && pnpm build && pnpm zip"
```
Các gói build sẽ xuất hiện ngay tại `dist\chrome`, `dist\firefox` và `dist\packages` để trình duyệt trên Windows sử dụng trực tiếp.

---

## 2. Cài đặt Extension trên Windows 10 / 11

### 2.1 Google Chrome (Windows)
1. Mở Chrome và truy cập `chrome://extensions`.
2. Bật công tắc **Developer mode** ở góc trên bên phải.
3. Nhấn **Load unpacked** và trỏ tới thư mục `dist\chrome`.
4. Ghim biểu tượng **Etsy Ads Collector** lên thanh công cụ để mở nhanh Popup và Dashboard.

### 2.2 Mozilla Firefox (Windows)
- **Chế độ phát triển**: Mở `about:debugging#/runtime/this-firefox` → nhấn **Load Temporary Add-on...** → chọn file `dist\firefox\manifest.json`.
- **Chế độ vận hành lâu dài**: Cài đặt file `.xpi` đã ký thông qua AMO Unlisted theo hướng dẫn tại [FIREFOX_SIGNING.md](FIREFOX_SIGNING.md).

---

## 3. Cấu hình Vận hành Lâu dài trên Windows

1. **Ngăn Windows tự Sleep**:
   - Mở **Settings → System → Power & battery → Screen and sleep**.
   - Đặt *When plugged in, put my device to sleep after* = **Never** (chỉ tắt màn hình, không sleep hệ thống).
2. **Khởi động Profile trình duyệt riêng khi đăng nhập Windows**:
   - Nhấn `Win + R`, gõ `shell:startup` để mở thư mục Startup.
   - Tạo Shortcut trỏ tới:
     ```text
     "C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="C:\MerchResearch\ChromeCollectorProfile" --restore-last-session
     ```

---

## 4. Cài đặt Native Messaging Host Tùy chọn trên Windows

Nếu cần dùng Native Messaging Host (`tools\native-host\etsy_collector_host.py`, yêu cầu cài Python 3.10+):

1. Tạo file `tools\native-host\run_host_win.bat`:
   ```bat
   @echo off
   python "%~dp0etsy_collector_host.py"
   ```
2. Tạo file `tools\native-host\com.merchresearch.etsy_collector.win.json` trỏ `"path"` tới đường dẫn tuyệt đối của `run_host_win.bat` (dùng `\\`).
3. Đăng ký Registry Key cho user hiện tại (không cần quyền Admin):
   ```powershell
   New-Item -Path "HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.merchresearch.etsy_collector" -Force |
     Set-ItemProperty -Name "(Default)" -Value "C:\path\to\com.merchresearch.etsy_collector.win.json"

   New-Item -Path "HKCU:\Software\Mozilla\NativeMessagingHosts\com.merchresearch.etsy_collector" -Force |
     Set-ItemProperty -Name "(Default)" -Value "C:\path\to\com.merchresearch.etsy_collector.firefox.win.json"
   ```

---

## 5. Kịch bản Kiểm thử Thủ công trên Windows (Verification Checklist)

Khi kiểm thử bản build trên Windows 10/11 (Chrome & Firefox), thực hiện tuần tự:
1. Tải extension từ `dist\chrome` (Chrome) và `dist\firefox` (Firefox).
2. Mở **Popup** → nhấn **Dashboard** → xác nhận 8 tabs hiển thị đầy đủ và chuyển đổi mượt giữa Light / Dark mode.
3. Vào tab **Settings → 10. Advanced** → bật **Enable Safe HTML Fixture Simulation Mode** → lưu cấu hình.
4. Nhấn **Start Round** trên thanh Header → quan sát tiến trình quét thực tế trên tab **Overview**, **Scan Queue** và **Collected Ads**.
5. Vào tab **Sync & Export** → nhấn **Download Full ZIP Bundle** → xác nhận file `etsy_ads_<YYYY-MM-DD>_bundle.zip` tải xuống thư mục `Downloads` của Windows với đủ 5 file CSV và `manifest.json`.
