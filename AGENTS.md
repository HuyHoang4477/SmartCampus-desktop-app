# AGENTS.md — SmartCampus Desktop App (`desktop-app/`)

## 1. Vai trò & Tech Stack
- **Vai trò:** Bàn điều hành Desktop độc lập cho **SmartCampus BMS (3D Digital Twin)** dành cho `admin` và `lecturer` (bản đồ 3D phòng học, điều khiển 7 chế độ FSM, duyệt khuyến nghị AI HITL/Autopilot, duyệt thẻ RFID hành lang, hỏi đáp RAG AI Assistant, xuất CSV Audit Logs).
- **Tech Stack:** **Electron 35 + TypeScript** (Node.js built-in HTTP/WS Loopback Reverse Proxy, Windows DPAPI / Keychain qua `electron.safeStorage`, `electron-builder`).
- **Tái sử dụng Chỉ-đọc Frontend gốc (`../frontend`):** Biên dịch trực tiếp giao diện web hiện có (`React 19.0`, `TypeScript 5.7`, `Vite 8.0.5`, `Three.js 0.186`, `Tailwind CSS 4`, `lucide-react`) mà **tuyệt đối không sửa hay sinh thêm file trong `../frontend`**.
- **Phương án tích hợp sạch nhất (`vite.frontend.config.ts`):**
  - **Dev:** Chạy Vite với `root: "../frontend"`, nạp dependencies từ `desktop-app/node_modules`, mở dev server `:5173` kèm proxy `/api` & `/ws` về `SMARTCAMPUS_API_URL`.
  - **Build:** `npm run build:renderer` xuất bundle tĩnh vào `desktop-app/dist-renderer/` (`../frontend/` giữ nguyên trạng 100% không sinh `node_modules` hay `dist`).
  - **Production Routing:** Nhúng **Local Loopback Reverse Proxy** (`127.0.0.1:<port>`, dùng `node:http` + `node:net` mô phỏng `../frontend/nginx.conf`) phục vụ `dist-renderer/` và định tuyến `/api/*`, `/ws/campus` về Backend.

## 2. Các điểm bắt buộc xử lý khi chuyển từ Web sang Desktop

| Hạng mục | Hiện trạng thực tế ở hệ thống gốc | Giải pháp xử lý trong `desktop-app/` |
| :--- | :--- | :--- |
| **API Base URL & WebSocket** | `../frontend/src/services/api.ts` gọi đường dẫn tương đối `fetch("/api/...")`; `websocket.ts` ghép `${window.location.host}/ws/campus?token=...`. | `BrowserWindow` nạp từ Loopback Reverse Proxy `http://127.0.0.1:<port>`, tự động chuyển tiếp `/api/*` -> `SMARTCAMPUS_API_URL` (`:8001`) và upgrade `/ws/*` -> `SMARTCAMPUS_WS_URL` (`:8001`). |
| **CORS** | `../AI + Backend/app/main.py` bật `CORSMiddleware(allow_origins=["*"])`; xác thực qua header `Authorization: Bearer <token>` (không dùng cookie). | Đi qua Loopback Reverse Proxy đồng nhất cùng một origin `127.0.0.1:<port>` (zero-CORS), an toàn ngay cả khi Backend thu hẹp `allow_origins` trên production. |
| **Auth / Token (Không dùng OAuth)** | Hệ thống **không dùng OAuth redirect/callback** mà dùng **JWT HS256** (`POST /api/auth/login` form hoặc `/api/auth/login/json`, TTL `480` phút). Web lưu `localStorage` (`smartcampus_jwt_token`) và có `ensureAdminAuth()` tự login `admin`/`admin123456`. | Mã hóa phiên JWT xuống `userData/secure-session.bin` qua `electron.safeStorage` (DPAPI/Keychain), xóa sạch storage khi logout; ở `APP_ENV=production`, chặn `POST /api/auth/rootadmin` ở proxy và vô hiệu auto-login mặc định qua `preload.ts`. |
| **Biến môi trường (Env)** | Web phụ thuộc proxy tĩnh `:8001` (Vite dev) hoặc `http://smartcampus-ai:8000` (Docker Nginx `:3001`/`:3000`). Edge Gateway chạy ở `:8000`. | Đọc cấu hình runtime từ `.env` và `userData/desktop-config.json` (`SMARTCAMPUS_API_URL`, `SMARTCAMPUS_WS_URL`, `APP_ENV`), cho phép đổi nóng địa chỉ Server từ System Tray mà không cần build lại. |
| **Xuất báo cáo CSV** | `downloadAuditCsv()` trong `api.ts` tạo `Blob` từ `/api/audit-logs/export` và click thẻ `<a download>`. | Bắt sự kiện `session.defaultSession.on("will-download")` mở hộp thoại lưu file native (`dialog.showSaveDialog`) cho báo cáo `.csv`. |

## 3. Cấu trúc thư mục quy ước (`desktop-app/`)
```text
desktop-app/
├── AGENTS.md                   # Tài liệu kiến trúc & quy tắc bắt buộc cho AI Agent
├── GEMINI.md                   # Chỉ thị khởi động cho Antigravity
├── .env.example                # Mẫu cấu hình SMARTCAMPUS_API_URL, SMARTCAMPUS_WS_URL, APP_ENV
├── package.json                # Scripts dev, build, test, smoke, pack
├── tsconfig.json               # Cấu hình TypeScript cho tiến trình Electron
├── vite.frontend.config.ts     # Biên dịch chỉ-đọc ../frontend ra ./dist-renderer
├── electron-builder.yml        # Cấu hình đóng gói bộ cài Windows/macOS/Linux
├── scripts/generate-icon.mjs   # Sinh icon.png & icon.ico chuẩn cho Desktop
├── src/                        # main.ts, preload.ts, config.ts, proxy.ts, security.ts, downloads.ts, tray.ts, smoke-runner.ts
└── tests/                      # Kiểm thử tự động proxy và security guard
```

## 4. Ranh giới cứng & Quy tắc DO / DON'T
- **Ranh giới bất khả xâm phạm:** Chỉ được tạo/sửa/xóa file bên trong `desktop-app/`. **TUYỆT ĐỐI CẤM** chỉnh sửa, thêm hoặc xóa bất kỳ file nào ở thư mục gốc repo, `../frontend/`, `../AI + Backend/`, `../edge/` hoặc `../firmware/`.
- **DO:** Bật `contextIsolation: true`, `nodeIntegration: false` trên mọi `BrowserWindow`; đảm bảo WebGL2 mượt cho `Three.js`; duy trì kết nối `/ws/campus` và kiểm tra `/api/system/health`.
- **DON'T:** **Không** copy mã nguồn `../frontend/src` vào `desktop-app/`; **không** sinh `node_modules` hay `dist` vào `../frontend/`; **không** hardcode cứng `localhost:8001` và **không** cho phép auto-login `admin`/`admin123456` khi `APP_ENV=production`.

## 5. Lộ trình khởi tạo theo Phase
| Phase | Mục tiêu | Đầu ra nghiệm thu chính |
| :--- | :--- | :--- |
| **Phase 1 — Scaffold & Bridge** | Khung Electron + TypeScript & cầu nối build chỉ-đọc `../frontend`. | `npm run typecheck`, `npm run build:renderer` (`dist-renderer/`) và `npm run build:main` thành công, không chạm `../frontend`. |
| **Phase 2 — Proxy & Realtime** | Hoàn thiện Loopback Reverse Proxy `/api/*` và `/ws/campus`. | Vượt qua test tự động SPA static, REST forwarding, WebSocket hai chiều `< 10ms` và đổi nóng upstream URL. |
| **Phase 3 — Security & Native UX** | Tích hợp `safeStorage` Vault, Production Guard, CSV Export & Tray. | Mã hóa JWT DPAPI, chặn `/api/auth/rootadmin` ở prod, hộp thoại lưu CSV, System Tray & thông báo OS khi có `EMERGENCY`/`send_alert`. |
| **Phase 4 — Packaging & QA** | Đóng gói thực thi và kiểm thử E2E smoke. | Pass toàn bộ unit/smoke tests và đóng gói bản chạy Windows trong `release/win-unpacked/` qua `electron-builder`. |
