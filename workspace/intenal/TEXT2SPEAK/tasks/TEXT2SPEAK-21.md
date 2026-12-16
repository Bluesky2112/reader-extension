# TEXT2SPEAK-21 — Accessibility: đọc từ câu được click / từ con trỏ + cỡ chữ & theme popup

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P2
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: content.js, lib/article.js, popup.html, popup.js, options.html, options.js, lib/constants.js, lib/settings.js, README.md

## Description

Nâng trải nghiệm đọc: click vào câu/đoạn để đọc tiếp từ đó, đọc từ vị trí con trỏ, và cỡ chữ/theme popup dễ đọc hơn.

## Requirements

Nâng trải nghiệm đọc: click vào câu/đoạn để đọc tiếp từ đó, đọc từ vị trí con trỏ, và cỡ chữ/theme popup dễ đọc hơn.

## Yêu cầu
- Content: 'Đọc từ đây' — khi đang đọc trang/bài (chế độ đọc của TEXT2SPEAK-15) click vào câu/đoạn để đọc tiếp từ vị trí đó, cập nhật highlight; không cản click thường khi không ở chế độ đọc.
- 'Đọc từ con trỏ': lấy vị trí caret/selection start trong trang (fallback selection/đầu đoạn chứa caret) và đọc tiếp từ đó; expose qua context menu/popup/action; dừng vị trí cũ sạch, cập nhật highlight.
- Popup/options: cỡ chữ popup (12–20px), theme light/dark/auto (theo prefers-color-scheme), tương phản đủ; lưu settings, áp dụng ngay cho popup (và options nếu có); tests settings/theme + content helper; full npm test xanh; README.

## Technical notes

Depends on TEXT2SPEAK-15 reading state/positions; prefers DOM Range + CSS Highlights; popup.html styles currently inline—theme via CSS variables/classes or body data-theme; preserve accessibility labels.

## Acceptance

- [ ] Click câu/đoạn trong chế độ đọc đọc tiếp từ đó + highlight đúng; không cản click thường ngoài chế độ; test helper.
- [ ] 'Đọc từ con trỏ' hoạt động (caret/selection fallback) đọc tiếp từ vị trí; action rõ; test.
- [ ] Cỡ chữ/theme popup lưu + áp dụng ngay (light/dark/auto); options dùng chung; tests; full npm test xanh; README.
