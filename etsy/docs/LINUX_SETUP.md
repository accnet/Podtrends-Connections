# Linux Operational & Setup Guide (Primary Environment)

Tài liệu này hướng dẫn build, cài đặt và vận hành dài hạn **Etsy Ads Collector** trên máy Linux chuyên dụng (**Ubuntu Desktop 22.04/24.04**, **Debian 12 Desktop**, hoặc các bản phân phối tương đương).

---

## 1. Yêu cầu Hệ thống

- **OS**: Ubuntu Desktop 22.04+ / Debian 12+ (khuyến nghị môi trường graphical session X11 hoặc Wayland đang hoạt động).
- **Node.js**: `v20+` hoặc `v22 LTS`.
- **Package Manager**: `pnpm 9+` hoặc `pnpm 10+`.
- **Browsers được hỗ trợ**:
  - Google Chrome Stable / Chromium
  - Mozilla Firefox / **Firefox ESR** (khuyến nghị Firefox ESR cho máy trạm Linux chạy 24/7 nhờ tính ổn định cao và hỗ trợ Enterprise Policy cài đặt extension nội bộ).

> **Lưu ý quan trọng**: Browser extension chỉ chạy khi tiến trình trình duyệt đang mở và hệ điều hành không rơi vào trạng thái `sleep` / `suspend`. Extension **không thể** tự chạy nền nếu trình duyệt đã đóng hoàn toàn.

---

## 2. Build & Đóng gói trên Linux

```bash
pnpm install

# Kiểm tra kiểu dữ liệu, lint và chạy toàn bộ test suite
pnpm typecheck
pnpm lint
pnpm test

# Build bản unpacked và gói ZIP cho cả Chrome và Firefox
pnpm build:chrome
pnpm build:firefox
pnpm zip:chrome
pnpm zip:firefox
```

Kết quả đầu ra:
- `dist/chrome/` — Thư mục unpacked Manifest V3 cho Chrome / Chromium.
- `dist/firefox/` — Thư mục unpacked cho Firefox / Firefox ESR.
- `dist/packages/etsy-ads-collector-chrome-v1.0.0.zip`
- `dist/packages/etsy-ads-collector-firefox-v1.0.0.zip`

---

## 3. Cài đặt Extension trên Trình duyệt Linux

### 3.1 Chrome / Chromium
1. Khởi chạy Chrome/Chromium với một profile riêng biệt để không ảnh hưởng phiên làm việc cá nhân:
   ```bash
   chromium-browser --user-data-dir="$HOME/.config/etsy-collector-chromium" &
   ```
2. Mở `chrome://extensions`.
3. Bật **Developer mode** ở góc phải trên cùng.
4. Nhấn **Load unpacked** và chọn thư mục `<repo>/dist/chrome`.

### 3.2 Firefox / Firefox ESR
- **Phát triển / Kiểm thử ngắn hạn**: Mở `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on...** → chọn `<repo>/dist/firefox/manifest.json` (lưu ý: bản tạm thời sẽ tự gỡ khi đóng Firefox).
- **Vận hành dài hạn 24/7**: Sử dụng gói `.xpi` đã ký kênh `unlisted` hoặc dùng **Firefox ESR** kèm `policies.json` theo hướng dẫn chi tiết tại [FIREFOX_SIGNING.md](FIREFOX_SIGNING.md).

---

## 4. Vận hành Dài hạn 24/7 trên Máy Linux Chuyên dụng

### 4.1 Tắt chế độ Sleep / Suspend trên máy thu thập
```bash
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type 'nothing' || true
```

### 4.2 Phương án A: Desktop Autostart (Đơn giản, khuyến nghị cho Ubuntu/Debian Desktop)
Tạo file `~/.config/autostart/etsy-collector.desktop`:

```ini
[Desktop Entry]
Type=Application
Name=Etsy Ads Collector Browser
Comment=Dedicated Chromium instance for Merch Research Etsy Ads Collector
Exec=/usr/bin/chromium --user-data-dir=%h/.config/etsy-collector-chromium --no-first-run --restore-last-session
Terminal=false
X-GNOME-Autostart-enabled=true
```
(Cấu hình Ubuntu/Debian tự động đăng nhập user vận hành vào Desktop Session khi máy bật điện).

### 4.3 Phương án B: `systemd --user` Service gắn với Graphical Session (Tự khởi động lại khi crash)
Tạo file `~/.config/systemd/user/etsy-collector-browser.service`:

```ini
[Unit]
Description=Etsy Ads Collector Dedicated Chromium Profile
After=graphical-session.target
PartOf=graphical-session.target

[Service]
Type=simple
Environment=DISPLAY=:0
ExecStart=/usr/bin/chromium \
  --user-data-dir=%h/.config/etsy-collector-chromium \
  --load-extension=%h/etsy-ads-collector/dist/chrome \
  --no-first-run \
  --disable-background-timer-throttling \
  --disable-renderer-backgrounding
Restart=on-failure
RestartSec=15

[Install]
WantedBy=graphical-session.target
```

Kích hoạt service:
```bash
systemctl --user daemon-reload
systemctl --user enable --now etsy-collector-browser.service
systemctl --user status etsy-collector-browser.service
```
Khi trình duyệt tự khởi động lại sau sự cố, module `ScanEngine.initializeAndRecover()` của extension sẽ tự động đọc checkpoint trong IndexedDB, khôi phục các task đang chạy dở (`running` → `pending`) và tiếp tục phiên quét mà không mất dữ liệu.

### 4.4 Đánh giá vận hành trên Linux Server không có màn hình (Xvfb / Virtual Display)
- Chrome MV3 và Firefox **yêu cầu graphical display server** để tải đầy đủ WebExtensions UI và content script theo hành vi chuẩn.
- Nếu vận hành trên VPS/Server không gắn màn hình vật lý:
  - **Khuyến nghị**: Cài đặt lightweight desktop (`xfce4` + `xrdp` hoặc `tigervnc-standalone-server`) để có phiên X11 bền vững và cho phép người vận hành kết nối từ xa kiểm tra Dashboard hoặc xác nhận khi hệ thống tạm dừng an toàn (`PAUSED_SAFETY`).
  - **Thay thế nhẹ**: Chạy qua `xvfb-run -a --server-args="-screen 0 1440x900x24" chromium ...`. Tuy nhiên `Xvfb` thuần không có giao diện tương tác trực tiếp khi người vận hành cần mở Dashboard kiểm tra thủ công, do đó VNC/XRDP session thực tế được ưu tiên hơn cho vận hành sản xuất.

---

## 5. Cài đặt Native Messaging Host Tùy chọn (Ghi file trực tiếp vào thư mục dự án)

Mặc định extension xuất CSV/JSON/ZIP an toàn qua **Browser Downloads API**. Nếu bạn muốn tự động ghi trực tiếp vào thư mục cố định (`~/merch-research-exports/etsy-ads/<YYYY-MM-DD>/`):

1. Cấp quyền thực thi cho host script:
   ```bash
   chmod +x tools/native-host/etsy_collector_host.py
   ```
2. Tạo manifest cho Chrome tại `~/.config/google-chrome/NativeMessagingHosts/com.merchresearch.etsy_collector.json` (hoặc `~/.config/chromium/NativeMessagingHosts/...`):
   ```json
   {
     "name": "com.merchresearch.etsy_collector",
     "description": "Sandboxed export writer for Etsy Ads Collector",
     "path": "/ABSOLUTE/PATH/TO/tools/native-host/etsy_collector_host.py",
     "type": "stdio",
     "allowed_origins": [
       "chrome-extension://<YOUR_INSTALLED_CHROME_EXTENSION_ID>/"
     ]
   }
   ```
3. Với Firefox, đặt file tại `~/.mozilla/native-messaging-hosts/com.merchresearch.etsy_collector.json` và thay `allowed_origins` bằng:
   ```json
   "allowed_extensions": ["etsy-ads-collector@merch-research.internal"]
   ```
