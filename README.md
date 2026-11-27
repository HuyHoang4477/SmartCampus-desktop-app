# 🖥️ SmartCampus BMS — Desktop Application (`desktop-app/`)

Ứng dụng Desktop điều hành trung tâm **SmartCampus BMS (3D Digital Twin & AI Operations)** đóng gói trên nền **Electron 35 + TypeScript**, tái sử dụng chỉ-đọc 100% giao diện từ `../frontend` (`React 19`, `Three.js`, `Tailwind CSS 4`) mà không chỉnh sửa hay sinh thêm file trong thư mục gốc.

## ✨ Kiến trúc Nổi bật
- **Local Loopback Reverse Proxy (`127.0.0.1:<port>`):** Định tuyến tự động mọi request tương đối `fetch("/api/*")` và WebSocket `/ws/campus?token=...` về Central Backend (`:8001`), triệt tiêu hoàn toàn lỗi CORS và cho phép đổi nóng địa chỉ Server lúc runtime.
- **Bảo mật Phiên JWT (`safeStorage` DPAPI):** Đồng bộ và mã hóa token xuống `userData/secure-session.bin`; xóa sạch phiên khi đăng xuất.
- **Production Auth Guard:** Khi `APP_ENV=production`, tự động chặn `POST /api/auth/rootadmin` và vô hiệu cơ chế auto-login demo `admin`/`admin123456`, buộc người vận hành đăng nhập thật.
- **Trải nghiệm Native OS:** Hộp thoại lưu báo cáo CSV Kiểm toán, System Tray điều khiển nhanh, kiểm tra `/api/system/health` và thông báo khẩn cấp OS Notification khi có `EMERGENCY` / `SUSPECTED` / `system_alert`.

## 🚀 Lệnh Chạy & Đóng gói

```powershell
cd desktop-app

# 1. Cài đặt dependencies
npm install

# 2. Chạy chế độ phát triển (Vite :5173 + Electron Hot Reload)
npm run dev

# 3. Kiểm tra kiểu tĩnh & chạy toàn bộ Unit + E2E Smoke Tests
npm run lint
npm test

# 4. Build và khởi chạy ứng dụng Desktop từ Loopback Proxy
npm start

# 5. Đóng gói bản chạy thực thi Windows vào release/win-unpacked/
npm run pack
```

## ⚙️ Cấu hình Biến môi trường (`.env`)
Sao chép `.env.example` thành `.env` nếu cần tùy chỉnh mặc định:
- `SMARTCAMPUS_API_URL=http://localhost:8001`
- `SMARTCAMPUS_WS_URL=ws://localhost:8001`
- `APP_ENV=development` *(đổi thành `production` khi triển khai thực tế)*
