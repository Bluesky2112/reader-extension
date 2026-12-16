# TEXT2SPEAK-18 — Cache audio trên đĩa + pre-synthesize câu kế tiếp + nút xóa cache

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P2
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: host/tts_engine.py, host/host.py, host/README.md, docs/native-host.md, background.js, offscreen.js, popup.html, popup.js, lib/constants.js, README.md

## Description

Tăng tốc đọc lại và giảm khoảng trống giữa câu: cache PCM/audio trên đĩa theo hash, pre-synthesize câu kế tiếp, nút/command xóa cache.

## Requirements

Tăng tốc đọc lại và giảm khoảng trống giữa câu: cache PCM/audio trên đĩa theo hash, pre-synthesize câu kế tiếp, nút/command xóa cache.

## Yêu cầu
- Host cache đĩa: lưu PCM/WAV theo key hash(voice + text + settings ảnh hưởng audio) dưới `%LOCALAPPDATA%\ReadAloudLite\cache\` (tên file hash, không chứa text); giới hạn dung lượng (vd 256/512MB hoặc env) + LRU eviction; atomic write; hit sau khi restart host; lỗi cache non-fatal (synth bình thường); không log text/secret.
- Pre-synthesize câu kế tiếp trong một request nhiều câu: bắt đầu synth câu kế trước khi câu hiện tại phát xong (worker/pipeline/lookahead), không tăng first-frame latency câu đầu, giảm gap giữa câu; stop/cancel dừng prefetch sạch.
- UI/command: nút/command 'Xóa cache audio' (popup hoặc options) + hiển thị dung lượng cache nếu dễ; xóa an toàn; tests cache key/hit/miss/eviction/clear + prefetch/stop logic; full npm test xanh; docs native-host/README.

## Technical notes

Python stdlib + existing numpy/soundfile in venv; avoid storing raw text in cache filenames/logs; protocol may add clear_cache message; update README/native-host.

## Acceptance

- [ ] Cache đĩa hit sau restart host, tên file hash không chứa text, size cap + LRU eviction + atomic, lỗi non-fatal; tests.
- [ ] Pre-synthesize câu kế tiếp không làm chậm first frame, giảm gap, dừng đúng khi stop/cancel; test/đo logic rõ.
- [ ] Xóa cache qua UI/command hoặc documented, an toàn; tests; full npm test xanh; docs.
