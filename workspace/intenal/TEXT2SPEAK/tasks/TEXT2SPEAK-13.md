# TEXT2SPEAK-13 — Từ điển phát âm + chuẩn hóa ngày/giờ/số/ký hiệu tiếng Việt trước khi đọc

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P1
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: offscreen.js, lib/text.js, lib/speech-rules.js, lib/constants.js, popup.html, popup.js, README.md, docs/native-host.md

## Description

Sửa chất lượng đọc đầu vào: từ điển phát âm tùy chỉnh (tên riêng/viết tắt) + chuẩn hóa tiếng Việt (ngày tháng, giờ, %, số thập phân) trước khi gửi engine, cho cả native và OS fallback.

## Requirements

Sửa chất lượng đọc đầu vào: từ điển phát âm tùy chỉnh (tên riêng/viết tắt) + chuẩn hóa tiếng Việt (ngày tháng, giờ, %, số thập phân) trước khi gửi engine, cho cả native và OS fallback.

## Yêu cầu
- Từ điển phát âm tùy chỉnh: rule find→replace (literal mặc định, ưu tiên whole-word/case-insensitive — chốt; hỗ trợ regex mode có kiểm soát), lưu chrome.storage (local/sync chốt, chú ý quota), UI popup thêm/sửa/xóa/reset (textarea/JSON hoặc list), thứ tự áp dụng: từ điển trước rồi built-in; chống rule rỗng/vòng lặp/quá dài.
- Built-in chuẩn hóa tiếng Việt (toggle mặc định bật, tắt được): `10/2025` → 'tháng mười năm hai nghìn không trăm hai mươi lăm'; `10/12/2025` → 'ngày mười tháng mười hai năm hai nghìn không trăm hai mươi lăm'; `14:30` → 'mười bốn giờ ba mươi'; `%` → 'phần trăm'; giữ `6,5` là số thập phân ('sáu phẩy năm'), không phá URL/email/markdown.
- Áp dụng tại điểm chung trước khi gửi speak cho cả native VieNeu và OS fallback (offscreen/speech pipeline); log không chứa text/từ điển; giới hạn an toàn; không gọi model/network.
- Tests pure cho normalize + dictionary apply/validate + integration offscreen/speak payload; full npm test xanh; README/docs cập nhật cách dùng.

## Technical notes

Prefer new lib/speech-rules.js pure functions; called in offscreen before chunking/native message; built-in rules only safe transforms; dictionary stored via chrome.storage; tests in tests/.

## Acceptance

- [ ] Dictionary CRUD + lưu storage + áp dụng trước built-in; validate/lỗi rõ; UI popup dùng được.
- [ ] Built-in normalize ngày/tháng/năm, giờ, %, số thập phân; kiểm chứng các ví dụ `10/2025`, `10/12/2025`, `14:30`, `6,5 triệu đô`, `2023 ổng nghỉ.`; toggle bật/tắt.
- [ ] Cả 2 engine nhận text đã xử lý; tests pure + integration; full npm test xanh.
- [ ] README/popup cập nhật; không lộ text/từ điển ra log.
