# TEXT2SPEAK-12 — Context menu + phím tắt toàn cục + đọc từ clipboard

- Stage: build
- Role: coder
- Lane: impl
- Priority: P1
- Type: feature
- Branch: feat/text2speak-12-context-menu-ph-m-t-t-to-n-c-c-c-t-clipb
- Requirement rev: 1
- Spec: .scratch/text2speak-12/spec.md
- Ticket: n/a
- Touch: manifest.json, background.js, content.js, offscreen.js, lib/constants.js, popup.html, popup.js, README.md

## Description

Thêm lối tắt đọc nhanh: context menu chuột phải, keyboard commands và đọc nội dung clipboard.

## Requirements

Thêm lối tắt đọc nhanh: context menu chuột phải, keyboard commands và đọc nội dung clipboard.

## Yêu cầu
- manifest thêm permission contextMenus (và quyền clipboard nếu thực sự cần, ghi rõ) + commands mặc định: Alt+Shift+R đọc selection, Alt+Shift+P pause/resume, Alt+Shift+S stop (người dùng đổi được trong chrome://extensions/shortcuts).
- Context menu 4 mục: 'Đọc đoạn đang chọn', 'Đọc từ clipboard', 'Tạm dừng/Tiếp tục', 'Dừng đọc'; trạng thái enable/disable theo ngữ cảnh (có selection / đang đọc); xử lý lỗi & toast khi clipboard rỗng/bị chặn.
- Background/offscreen/content wiring đọc text từ context menu/command/clipboard dùng chung pipeline SPEAK hiện có; không phá floating button/selection flow.
- Popup/README liệt kê shortcut & cách đổi; tests mock chrome APIs cho contextMenus/commands/clipboard + assert manifest permissions/commands; full npm test xanh.

## Technical notes

manifest permissions/commands; background.js chrome.contextMenus.onClicked + chrome.commands.onCommand; content.js handle command/read selection; clipboard permission/API theo MV3 (ghi rõ cách làm).

## Acceptance

- [ ] Context menu đủ 4 mục hoạt động đúng (selection/clipboard/pause-resume/stop), enable/disable hợp lý, lỗi toast rõ.
- [ ] Commands Alt+Shift+R/P/S đăng ký và xử lý; đọc selection và clipboard hoạt động; docs shortcut + cách custom.
- [ ] Tests mock chrome cho contextMenus/commands/clipboard + manifest assertions; full npm test xanh.
- [x] README/popup hiển thị shortcut; không hồi quy tính năng cũ.
