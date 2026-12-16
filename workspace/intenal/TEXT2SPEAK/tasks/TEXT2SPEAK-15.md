# TEXT2SPEAK-15 — Đọc cả trang/bài viết + highlight câu đang đọc + auto-scroll + nhớ vị trí theo URL

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P1
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: content.js, lib/article.js, lib/text.js, background.js, offscreen.js, popup.html, popup.js, lib/constants.js, README.md

## Description

Thêm chế độ đọc toàn trang/bài viết: trích nội dung chính, highlight câu đang đọc, tự cuộn theo và lưu vị trí đọc theo URL.

## Requirements

Thêm chế độ đọc toàn trang/bài viết: trích nội dung chính, highlight câu đang đọc, tự cuộn theo và lưu vị trí đọc theo URL.

## Yêu cầu
- Popup thêm 'Đọc trang này': trích nội dung chính (bỏ nav/aside/footer/script/style/quảng cáo; heuristic article/main/content, fallback body; giới hạn an toàn); nếu rỗng báo lỗi/hướng dẫn bôi đen; dùng chung pipeline speak/pause/resume/stop hiện có.
- Highlight câu/đoạn đang đọc trên trang (ưu tiên CSS Custom Highlight API, fallback không phá DOM/layout; nếu cần host/offscreen báo tiến độ câu/đoạn), auto-scroll nhẹ câu hiện tại vào view; dọn highlight khi stop/ended; không highlight khi đọc selection thường.
- Lưu vị trí đọc theo URL trong chrome.storage.local (index/offset/anchor ngắn): khi quay lại trang cùng URL popup hiện 'Tiếp tục đọc từ đoạn đã dừng'; có nút 'Đọc từ đầu'/clear khi đọc hết; không lưu toàn bộ nội dung trang.
- Tests: helper trích nội dung (DOM/fixture hoặc pure heuristic test), highlight/scroll logic an toàn + fallback, storage/position helper; full npm test xanh; README/docs cập nhật.

## Technical notes

Keep article extract heuristic in lib/article.js pure where possible for tests; content.js needs reading state + highlight; offscreen/background progress events for current sentence must remain light and redacted (no page text in logs).

## Acceptance

- [ ] Popup 'Đọc trang này' đọc nội dung chính (bỏ nav/footer/script), fallback/lỗi rõ; tích hợp pause/resume/stop.
- [ ] Highlight câu/đoạn đang đọc + auto-scroll hoạt động/fallback; dọn sạch khi stop/ended; không phá DOM/layout.
- [ ] Lưu/khôi phục vị trí theo URL + 'Tiếp tục đọc'/'Đọc từ đầu'; xử lý URL đổi/nội dung rỗng; test storage/position.
- [ ] Full npm test xanh; docs README cập nhật; không hồi quy selection mode.
