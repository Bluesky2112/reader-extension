# TEXT2SPEAK-16 — Làm sạch văn bản trước khi đọc (markdown/emoji/URL/viết tắt VN)

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P2
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: lib/clean-text.js, lib/text.js, offscreen.js, lib/constants.js, popup.html, popup.js, README.md

## Description

Thêm bước làm sạch văn bản trước khi đọc: bỏ markdown/emoji/URL/email và mở rộng viết tắt tiếng Việt phổ biến nhưng giữ nguyên dấu câu/newline/số.

## Requirements

Thêm bước làm sạch văn bản trước khi đọc: bỏ markdown/emoji/URL/email và mở rộng viết tắt tiếng Việt phổ biến nhưng giữ nguyên dấu câu/newline/số.

## Yêu cầu
- lib/clean-text.js pure helper: bỏ markdown (`**`, `__`, `*`, `_` nhấn mạnh, heading `#`, quote `>`, bullet `-/*/•`, code fence), emoji/ký tự trang trí, URL/email (mặc định bỏ qua; option); giữ `. , ; : ? ! …` và newline để pause; collapse whitespace an toàn; giữ số thập phân `6,5`/`3.14` và `%`; idempotent (clean 2 lần = 1 lần).
- Mở rộng viết tắt VN an toàn (chốt danh sách nhỏ: `TP.HCM` → 'thành phố Hồ Chí Minh', `VD` → 'ví dụ', `v.v.` → 'vân vân', ... — không đổi từ thường); option bật/tắt trong popup/settings (chốt default an toàn, không phá câu bình thường).
- Áp dụng trước dictionary/normalize trong pipeline chung cho cả native và OS fallback; không đụng nội dung copy gốc của trang; giới hạn an toàn.
- Tests pure cho markdown/emoji/URL/email/abbrev/số/punctuation/newline + idempotent + integration speak payload; full npm test xanh; README cập nhật.

## Technical notes

Implement pure module lib/clean-text.js; order in pipeline: cleanText → speech-rules/dictionary/normalize → chunk/speak.

## Acceptance

- [ ] cleanText xử lý markdown/emoji/URL/email/abbrev/số, giữ dấu câu/newline, idempotent; test cases rõ.
- [ ] Option bật/tắt lưu settings; áp dụng cho cả 2 engine trước normalize/speak; không phá `6,5 triệu đô.`/`2023 ổng nghỉ.`.
- [ ] Full npm test xanh + tests mới; README cập nhật.
