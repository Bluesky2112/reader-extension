# TEXT2SPEAK-14 — Cấu hình pause dấu câu + chế độ đọc mượt (gộp mệnh đề ngắn)

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P1
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: host/tts_engine.py, host/host.py, offscreen.js, background.js, lib/constants.js, popup.html, popup.js, docs/native-host.md, README.md

## Description

Cho người dùng chỉnh độ dài pause dấu phẩy/câu/xuống dòng và bật chế độ 'mượt' gộp mệnh đề ngắn vào cùng một lần gọi model VieNeu.

## Requirements

Cho người dùng chỉnh độ dài pause dấu phẩy/câu/xuống dòng và bật chế độ 'mượt' gộp mệnh đề ngắn vào cùng một lần gọi model VieNeu.

## Yêu cầu
- Host/protocol SPEAK nhận options (backward compatible — thiếu field thì giữ default hiện tại): commaPauseMs (0–400, default 150), sentencePauseMs (200–800, default 420), newlinePauseMs (200–1000, default 600), smoothComma (bool, default false); validate/clamp; host.py/tts_engine.py áp dụng đúng.
- smoothComma: gộp các mệnh đề ngắn ngăn bởi `, ; : — –` vào cùng 1 lần gọi model nếu tổng độ dài ≤ ngưỡng (chốt vd 160 chars) để giữ ngữ điệu liền mạch; giữ nguyên dấu câu thật; không gộp qua `. ! ? …` hay newline; test với câu ví dụ ngày/số và câu nhiều mệnh đề.
- Popup UI: sliders cho 3 pause + checkbox 'Đọc mượt', lưu settings, offscreen gửi options trong NATIVE_SPEAK; ghi chú OS fallback (không hỗ trợ pause tùy chỉnh — áp dụng nếu khả thi); mặc định tương thích hành vi cũ.
- Tests: Python pure logic cho split/smooth/pause mapping + JS protocol/settings (nếu khả thi trong npm test; nếu cần script kiểm chứng ghi rõ), full npm test xanh; docs/native-host.md + README.

## Technical notes

host/tts_engine.py split_sentences/frames + host.py _handle_speak; offscreen speaks message carries settings; prevent conflicts with TEXT2SPEAK-13 normalization order (clean→normalize→chunk).

## Acceptance

- [ ] Protocol tương thích ngược; host áp dụng pause comma/sentence/newline đúng ms; defaults giữ nguyên.
- [ ] smoothComma gộp mệnh đề ngắn cùng model call đúng ngưỡng, không gộp qua stop/newline; test ví dụ số/ngày.
- [ ] Popup lưu/đọc settings; offscreen gửi options; docs/README ghi rõ hành vi.
- [ ] Tests JS+Python/kiểm chứng xanh; full npm test xanh.
