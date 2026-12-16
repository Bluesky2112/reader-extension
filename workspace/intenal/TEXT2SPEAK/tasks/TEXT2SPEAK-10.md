# TEXT2SPEAK-10 — [TEXT2SPEAK-9] vẫn lỗi ngắt quảng chưa fix dc:

- Stage: done
- Role: coder
- Lane: impl
- Priority: P1
- Type: bug
- Branch: feat/text2speak-10-text2speak-9-v-n-l-i-ng-t-qu-ng-ch-a-fix
- Requirement rev: 1
- Spec: .scratch/text2speak-10/spec.md
- Ticket: n/a
- Touch: host/tts_engine.py, host/README.md, docs/native-host.md, docs/native-host-packaging.md, README.md

## Description

Bug: đọc text không có dấu câu ở giữa vẫn bị ngắt quãng (ví dụ khách báo trong requirements). Review xác minh nguyên nhân chính: (1) máy đang chạy native host cũ 13/12 chưa cài lại bản TEXT2SPEAK-9; (2) VieNeu tự chia chunk sau normalize khi max_chars nhỏ, chèn dấu '.' + silence giữa số/ngày/abbrev; bản repo 4x+64 còn sát trần (202/212) nên cần hardening + tests + docs upgrade.

## Requirements

vẫn lỗi ngắt quảng chưa fix dc:
"Ở Apple tầm 6 năm, 2023 ổng nghỉ. Về lập công ty mới làm Sky, AI nổi trên màn hình Mac, nhìn hiểu đang mở gì rồi tự bấm tự làm qua các app. Huy động được 6,5 triệu đô.
Tháng 10/2025 OpenAI mua luôn công ty, cả đội qua OpenAI. Sky sau đó thành Computer Use trong Codex."
ví dụ khi đọc đoạn text này( đoạn ... là mình mô tả nó đọc bị dừng nghỉ)
-  "2023 ổng nghỉ" lại đọc là "2 nghìn không trăm hai mươi ... 3 ông nghỉ" có khoảng nghĩ lúc đó mặc dù ko có dấu câu để ngừng hay ngắt câu.
- " AI nổi trên màn hình Mac" => AI nổi....trên màn hình Mac
- "Huy động được 6,5 triệu đô." => "Huy động được ... 6,5 triệu đô."
- "Tháng 10/2025 OpenAI mua luôn công ty, cả đội qua OpenAI." => "Tháng...mười hai nghìn không trăm hai mươi ... lăm OpenAI mua luôn công ty, cả đội qua...OpenAI."

---
Nguồn: góp ý trên task TEXT2SPEAK-9 (đã done)
Ghi lúc: 2026-12-16T11:57:55.949Z
Khóa góp ý: src=TEXT2SPEAK-9 sha=8d3ed76a9a182c3e
---

---
## Bổ sung 2026-12-16 (orchestrator review TEXT2SPEAK-9 + kiểm tra máy)

### Nguyên nhân gốc đã xác minh (vì sao bản TEXT2SPEAK-9 vẫn nghe ngắt quãng)
1. **Máy đang chạy native host cũ chưa cài lại:** `%LOCALAPPDATA%\ReadAloudLite\host\tts_engine.py` (bản 13/12, có `_soft_split`, `MAX_SENTENCE=90`, `tts.infer(max_chars=max(1, len(text)))`) — native manifest trỏ `%LOCALAPPDATA%\ReadAloudLite\host\launcher.cmd` nên code repo `projects/reader-extension/host/tts_engine.py` (bản 16/12, commit `b5599cb`, `max_chars=len(text)*4+64`) không được dùng. Đã cài lại host bằng `install.ps1` + kill host cũ + chạy `_smoke.py` OK trong lần fix này.
2. **VieNeu library tự chia nhỏ sau normalize khi `max_chars` quá nhỏ:** `vieneu_utils.phonemize_text.normalize_to_chunks_v3_with_gaps(text, max_chars)` normalize số/từ viết tắt rồi cắt normalized sentence thành nhiều chunk, chèn dấu `.` + gap silence 0.5s giữa các mảnh. Với host cũ (`max_chars=len(segment)`): `2023 ổng nghỉ.` (len 14 → normalized 42) thành `hai nghìn. không trăm hai. mươi ba. ổng nghỉ.`; `AI nổi trên màn hình Mac,` (25→34) thành `... nổi. trên màn hình mac.`; `Huy động được 6,5 triệu đô.` (27→36) thành `huy động được. sáu phẩy năm triệu đô.`; `Tháng 10/2025 OpenAI mua luôn công ty,` (38→83) thành `tháng. mười năm hai nghìn không trăm hai mươi. lăm open a i mua luôn công ty.`; `cả đội qua OpenAI.` (18→29) thành `cả đội qua open. a i.` — khớp 100% các chỗ người dùng nghe bị ngắt.
3. **Code TEXT2SPEAK-9 trong repo đã tránh được các ví dụ trên** (max_chars = len*4+64 → 1 chunk), nhưng công thức `4x+64` vẫn là heuristic: chuỗi số/ngày/abbrev dày có thể vượt sau normalize. Đo thử: `Tháng 10/2025 11/2026 12/2027 01/2028` len 37 → normalized 202 vs max_chars 212 (suýt vượt); `2023 2024 2025 2026` len 19 → normalized 134 vs 140; thêm 1-2 mốc ngày là vượt → library lại chèn `.`/pause.

### Hardening cần làm
- Trong `host/tts_engine.py`, thay `max_chars = max(1, len(text) * 4 + 64)` bằng giá trị đủ rộng để không bao giờ tự tách chunk sau normalize (ví dụ `max(2048, len(text) * 20 + 512)` hoặc hằng lớn); `max_chars` chỉ dùng cho chunking nội bộ của VieNeu trong khi host đã tự tách segment theo dấu câu, nên nới rộng không gộp thành câu quá dài.
- Quyết định rõ & tài liệu hóa hành vi dấu phẩy: hiện host tách mệnh đề tại `, ; : — –` + `PAUSE_COMMA=150ms` (mỗi mệnh đề 1 model call). Giữ nguyên (ghi rõ đây là chủ ý, không phải lỗi ngắt câu không dấu) hoặc giữ comma trong cùng câu khi độ dài cho phép; không để xảy ra pause phi logic ở chỗ không có dấu câu.
- Tests: khóa hành vi với các chuỗi số/ngày/abbrev dày (các ví dụ ở trên) để chắc chắn mỗi host segment → 1 chunk nội bộ (không có gaps/dấu `.` chèn giữa); test phân loại pause cho `, ; . ! ? … newline`; full `npm test` xanh.
- Docs/upgrade: nêu rõ trong `docs/native-host.md` / `docs/native-host-packaging.md` / `host/README.md` / `README.md`: sau khi cập nhật code `host/` phải chạy lại `host/install.ps1` (copy vào `%LOCALAPPDATA%\ReadAloudLite\host`), kill host python cũ đang giữ module trong RAM (hoặc reload extension) rồi reload tab — vì merge repo không tự cập nhật host đã cài; ghi chú thêm normalize `10/2025` của VieNeu đọc thành "mười năm hai nghìn..." (nếu muốn fix cách đọc ngày tháng, xử lý trong text trước khi gửi model hoặc tài liệu hóa giới hạn).

## Technical notes

Files: host/tts_engine.py (chunking/max_chars; optional pause policy), docs/native-host.md, docs/native-host-packaging.md, host/README.md, README.md, tests/ (tester lane).
Evidence: installed host `%LOCALAPPDATA%\ReadAloudLite\host\tts_engine.py` was old SHA ED26B3C8 (13/12, _soft_split + MAX_SENTENCE=90 + max_chars=len(text)); repo SHA DCD1A211 (16/12, b5599cb); manifest path %LOCALAPPDATA%\ReadAloudLite\host\launcher.cmd.
Simulation (venv python + vieneu_utils): old max_chars=len(segment) -> normalize_to_chunks_v3_with_gaps splits: 2023 ổng nghỉ. => 4 chunks with inserted dots; AI nổi trên màn hình Mac => split after nổi; Huy động được 6,5 triệu đô. => split after được; Tháng 10/2025 OpenAI mua luôn công ty => split after Tháng/mươi; cả đội qua OpenAI => split after qua. New max_chars=len*4+64 => 1 chunk for all those, but Tháng 10/2025 11/2026 12/2027 01/2028 normalized 202 vs max 212 (risk), 2023 2024 2025 2026 normalized 134 vs max 140.
Note: host deploy happened on this machine during review: install.ps1 run (installed SHA now matches repo DCD1A211), old host python pids killed and reconnected; _smoke.py exit 0 (voices 25, cold load 1.80s, first frame 0.38s).

## Acceptance

- [x] host/tts_engine.py: thay max_chars heuristic 4x+64 bằng giá trị đủ rộng để VieNeu không tự tách chunk/chèn dấu '.'/silence bên trong segment sau normalize (vd max(2048, len(text)*20+512) hoặc hằng lớn, có comment); giữ split_sentences chỉ ở dấu câu thật/newline, không soft-split theo ký tự.
- [x] Kiểm chứng các ví dụ TEXT2SPEAK-10 + chuỗi số/ngày dày ("2023 ổng nghỉ.", "AI nổi trên màn hình Mac,", "Huy động được 6,5 triệu đô.", "Tháng 10/2025 OpenAI mua luôn công ty,", "cả đội qua OpenAI.", "2023 2024 2025 2026", "Tháng 10/2025 11/2026 12/2027 01/2028 02/2029 03/2030"): mỗi segment -> 1 chunk nội bộ, không gaps, không dấu '.' chèn giữa; có test/kiểm chứng tự động hoặc script pin hành vi này.
- [x] Quyết định & test hành vi dấu phẩy: hoặc giữ tách mệnh đề tại , ; : — – + PAUSE_COMMA 150ms (ghi rõ tài liệu đây là chủ ý) hoặc gộp clause trong 1 model call khi đủ ngắn; có test pause mapping cho , ; . ! ? … newline; không còn pause phi logic ở chỗ không có dấu câu.
- [x] Docs (docs/native-host.md, docs/native-host-packaging.md, host/README.md, README.md) ghi rõ quy trình upgrade host: sau khi update code host phải chạy lại host/install.ps1 + kill host python cũ đang giữ RAM/reload extension + reload tab; nêu giới hạn normalize ngày tháng (vd 10/2025) của VieNeu nếu chưa xử lý.
- [x] Full test suite repo reader-extension (npm test) xanh, không hồi quy; docs/code không chứa secrets; thay đổi chỉ trong touch allowlist + tests lane.
