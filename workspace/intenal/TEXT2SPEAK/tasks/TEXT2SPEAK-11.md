# TEXT2SPEAK-11 — Playback: Pause/Resume + đổi tốc độ/giọng khi đang đọc + nút nổi gọn

- Stage: done
- Role: coder
- Lane: impl
- Priority: P1
- Type: feature
- Branch: feat/text2speak-11-playback-pause-resume-i-t-c-gi-ng-khi-an
- Requirement rev: 1
- Spec: .scratch/text2speak-11/spec.md
- Ticket: n/a
- Touch: content.js, background.js, offscreen.js, lib/playback.js, lib/constants.js, popup.html, popup.js, README.md

## Description

Bổ sung điều khiển phát cho extension: Tạm dừng/Tiếp tục, đổi tốc độ & giọng khi đang đọc, nút nổi trạng thái Đọc/Tạm dừng/Tiếp tục/Dừng cho cả engine native VieNeu và OS fallback.

## Requirements

Bổ sung điều khiển phát cho extension: Tạm dừng/Tiếp tục, đổi tốc độ & giọng khi đang đọc, nút nổi trạng thái Đọc/Tạm dừng/Tiếp tục/Dừng cho cả engine native VieNeu và OS fallback.

## Yêu cầu
- Pause/Resume hoạt động cho cả native (VieNeu audio frames, suspend/resume AudioContext/player queue) và OS fallback (speechSynthesis.pause/resume); resume tiếp đúng vị trí đã dừng (không đọc lại từ đầu); Stop dọn player/queue/frame sạch.
- Nút nổi/controls hiển thị trạng thái đúng: Đọc → Tạm dừng ↔ Tiếp tục → Dừng; giữ ESC stop; không phá selection/scroll trang; popup rate slider và trạng thái đồng bộ.
- Đổi tốc độ (rate) và giọng (voice) khi đang đọc: chốt hành vi rõ ràng (native: áp dụng cho câu/frame kế tiếp hoặc reschedule queue nếu khả thi; system: utterance kế tiếp hoặc dừng & đọc lại từ đầu câu hiện tại), không crash.
- Không hồi quy stop/ESC/preload/stream/offscreen hiện có; tests mới cho state machine pause/resume/stop/rate/voice cả 2 engine; full npm test xanh; README cập nhật hành vi.

## Technical notes

Owned: content.js foreground button/state, background.js/offscreen.js playback messages, lib/playback.js SpeechPlayer queue, lib/constants.js MSG, popup rate/voice controls.

## Acceptance

- [x] Pause/Resume hoạt động native + system, resume đúng vị trí (không replay từ đầu), Stop sạch; có test state machine.
- [x] Floating control hiển thị/chuyển trạng thái Đọc/Tạm dừng/Tiếp tục/Dừng; ESC dừng; popup rate slider sync.
- [x] Đổi rate/voice khi đang đọc có hiệu lực theo hành vi đã chốt (ghi docs), không crash; tests native+system.
- [x] Full npm test xanh, không hồi quy; README cập nhật.
