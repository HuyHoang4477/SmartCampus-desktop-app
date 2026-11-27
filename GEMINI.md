# GEMINI.md — Chỉ thị cho Antigravity (`desktop-app/`)

1. **Đọc trước khi hành động:** Luôn đọc toàn bộ `./AGENTS.md` đầu tiên trong mọi phiên làm việc để nắm kiến trúc, ràng buộc kỹ thuật và lộ trình triển khai.
2. **Lập kế hoạch trước khi code:** Bắt buộc đối chiếu yêu cầu với `./AGENTS.md` và trình bày kế hoạch (Implementation Plan) để người dùng duyệt trước khi khởi tạo dự án, cài đặt gói hay viết code.
3. **Tuân thủ ranh giới cô lập:** Mọi thao tác đọc-ghi chỉ được thực hiện bên trong `desktop-app/`, tuyệt đối tuân thủ các quy tắc bảo vệ thư mục gốc và các phân hệ lân cận đã quy định trong `./AGENTS.md`.
4. **Nguồn sự thật duy nhất:** Không suy đoán API, port hay luồng xác thực ngoài thông số thực tế đã ghi nhận tại `./AGENTS.md`.
