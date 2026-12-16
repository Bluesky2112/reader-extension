# TEXT2SPEAK-19 — Xuất audio WAV cho đoạn đang chọn / trang (tải file)

- Stage: intake
- Role: coder
- Lane: impl
- Priority: P2
- Type: feature
- Branch: n/a
- Requirement rev: 1
- Spec: n/a
- Ticket: n/a
- Touch: offscreen.js, background.js, content.js, manifest.json, lib/constants.js, lib/wav.js, popup.html, popup.js, README.md

## Description

Cho phép tải audio WAV 48kHz/16-bit/mono của đoạn đang chọn hoặc nội dung trang qua native host.

## Requirements

Cho phép tải audio WAV 48kHz/16-bit/mono của đoạn đang chọn hoặc nội dung trang qua native host.

## Yêu cầu
- Thêm 'Tải audio (.wav)' (context menu và/hoặc popup): dùng native host VieNeu synth toàn bộ text thành WAV 48kHz 16-bit mono; ghép các frame/segment đúng thứ tự, liên tục, giữ pause; download qua chrome.downloads API hoặc blob anchor với tên an toàn (vd read-aloud-<timestamp>.wav).
- Nếu host unavailable/engine system: báo lỗi rõ (OS voice không xuất file); không làm hỏng playback đang chạy (chốt: cho phép chạy nền hoặc dừng có thông báo); giới hạn MAX_TEXT/kích thước để tránh treo.
- WAV helper (lib/wav.js hoặc tương đương): ghép PCM đúng (bỏ header frame, nối mẫu, tạo header WAV), không lệch byte/mẫu; tests helper + mock download + lỗi.
- Full npm test xanh; docs README/popup cập nhật; không lộ nội dung text vào log.

## Technical notes

Frames are separate WAVs from host; concatenating decoded PCM or requesting non-streaming host response are options—choose simple robust route; needs downloads permission or blob anchor; update manifest accordingly.

## Acceptance

- [ ] Xuất WAV cho selection (và trang nếu hỗ trợ) đúng 48kHz/16-bit/mono, ghép segment đúng thứ tự, mở nghe được; filename an toàn.
- [ ] Không phá playback hiện tại (hoặc dừng rõ), lỗi rõ khi host thiếu/system engine; giới hạn text/kích thước.
- [ ] Tests WAV helper + download mock; full npm test xanh; README cập nhật.
