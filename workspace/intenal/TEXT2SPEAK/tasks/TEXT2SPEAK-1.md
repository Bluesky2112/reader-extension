# TEXT2SPEAK-1 — improve giọng đọc

- Stage: done
- Role: coder
- Lane: impl
- Priority: P0
- Type: feature
- Branch: n/a
- Requirement rev: 6
- Spec: .scratch/text2speak-1/spec.md
- Ticket: n/a

## Description

project này khi dc bôi đen chữ trên trình duyệt và bấm nút đọc thì sẽ đọc nội dung của đoạn text đó theo các giọng đọc khác nhau

## Requirements

đổi thư viện để đọc hay hơn mà vẫn ko ảnh hưởng performace, bấm đọc là đọc ngay ko cần chờ lâu, refactor lại, nếu nhược điểm dùng tech notes ko phù hợp thì hãy đặt question cho tôi biết. lý do vì sao
## Bug report 2026-12-10 (user, real browser)
- Đã add extension (load unpacked) vào Chrome/Edge nhưng **không hoạt động** trong trình duyệt thật.
- Bôi đen text trên trang **không hiện nút Đọc** để bấm.
- Kỳ vọng: sau khi cài, bôi đen là thấy nút đọc; bấm là đọc ngay (giọng Piper đã tải hoặc OS voice), không cần chờ.
- Yêu cầu: tự tái hiện bằng E2E thật (load unpacked vào Chromium), không chỉ unit test Node; tìm nguyên nhân vì sao content script không inject/nút không hiện, sửa và ghi rõ cách kiểm chứng cho user.

## Bug report 2 — giọng đọc (user, real browser) 2026-12-10
- Sau khi restart browser, nút "Đọc" đã hiện và đọc được.
- Nhưng **không chọn được nhiều giọng đọc** như "Adam bựa", "Hải Đăng", ...
- Yêu cầu: popup/options phải có danh sách giọng chọn được (ưu tiên tiếng Việt + giọng OS sẵn có), ghi rõ giọng nào offline (Piper/OS) và giọng nào cần mạng.
- Nếu các giọng user nêu không khả dụng offline, hãy `ask` giải thích + đề xuất phương án (thêm model Piper tiếng Việt, dùng giọng OS/Edge, hay cloud TTS) thay vì tự đoán.
- Ràng buộc cũ vẫn giữ: bấm là đọc ngay, không ảnh hưởng performance.
## Đổi engine sang VieNeu v3 Turbo (user chốt 2026-12-10)
- Engine đúng: VieNeu (TtsConfig.engine = vieneu, provider vieneu:v3-turbo:onnx); thư viện vieneu 3.8.5 + onnxruntime 1.32.0, soundfile, librosa; runtime Python riêng `.venvs/tts`.
- Model thực tế trên máy này: `F:\source\reup\client\models\vieneu` (MOSS audio-tokenizer ONNX ~88MB + VieNeu backbone ~415MB + denoiser 42MB + heads 52MB; tổng >600MB).
- Giọng: 25 giọng trong `%APPDATA%\CVSS\voices\voices.json` (Adam bựa mặc định, Hải Đăng, Trúc Ly, Mai Anh, Thiện Minh, ...), sample rate 48 kHz, speed 1.0.
- Piper hiện chỉ có 1 giọng Việt → KHÔNG đáp ứng; ưu tiên đúng bộ 25 giọng VieNeu. Không tự ý quay lại Piper làm engine chính; nếu bất khả thi phải `ask` kèm phương án.
- Ràng buộc MV3: extension KHÔNG chạy được Python/`.venvs/tts`/onnxruntime 1.32 Python. Các hướng khả thi (phải chọn và ghi rõ trong spec):
  a) Local bridge HTTP tới app CVSS/reup đang chạy (FastAPI sẵn có: GET /api/voices, POST /api/voices/preview → 202 rồi poll /api/jobs/{id}); extension gọi 127.0.0.1, cần host_permissions + xử lý CORS/origin và fallback giọng OS khi bridge tắt.
  b) Native messaging host (Python) do extension gọi — cần cài native-host manifest; ổn định hơn nhưng phải đóng gói.
  c) Chuyển hẳn sang app desktop/CLI dùng VieNeu (không còn là Chrome extension).
- Nếu chọn a/b: bấm đọc phải còn "gần như tức thì" (prefetch câu đầu, model load 1 lần), không treo UI.

## Ngắt nghỉ theo dấu câu (bug)
- Hiện đọc không dừng ở dấu câu. Yêu cầu: giữ dấu khi chia đoạn và chèn khoảng lặng (phẩy ~120–180ms; chấm/hỏi/cảm thán ~350–500ms; xuống dòng ~600ms), hoặc truyền nguyên dấu câu cho model VieNeu; kiểm chứng bằng audio thật, không chỉ unit test.
## Chốt hướng triển khai: Native messaging host (option B) — 2026-12-10
- User chọn **B**: GIỮ nút nổi khi bôi đen (không bỏ extension); extension giao tiếp với **native messaging host** (Python) qua stdio (4-byte little-endian length + UTF-8 JSON), host chạy vieneu trong `.venvs/tts`. KHÔNG phụ thuộc app CVSS đang mở.
- Host dùng model `F:\source\reup\client\models\vieneu` và 25 giọng trong `%APPDATA%\CVSS\voices\voices.json` (mặc định "Adam bựa"), sample rate 48 kHz, speed 1.0.
- Cần: host manifest + đăng ký registry `HKCU\Software\Google\Chrome\NativeMessagingHosts\<name>` và `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\<name>`; extension ID ổn định (đặt `key` trong manifest khi cần); permissions `nativeMessaging` + offscreen; fallback giọng OS nếu host lỗi/không cài.
- Protocol/đóng gói: theo `docs/native-host-packaging.md` (planner viết). Nếu file chưa có, tự tạo theo cùng nội dung rồi implement.
- Giữ ràng buộc cũ: bấm là đọc ngay (prefetch câu đầu, model load 1 lần), nghỉ đúng dấu câu, không quay lại Piper làm engine chính.
## Ghi chú từ guide đóng gói (native-host-packaging.md)
- Máy này **không có Chrome**, chỉ có Edge (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`) → E2E "load unpacked" chạy trên Edge trước; vẫn đăng ký registry cho cả Chrome + Edge.
- `tests/extension.test.js` hiện assert permissions **đúng bằng** `["offscreen","storage"]`; khi thêm `nativeMessaging` phải cập nhật test này trong cùng task (nếu không gate sẽ đỏ).
- Transport audio: host→extension qua base64 (giới hạn ~1MB/frame của Chrome) → chia câu ~120 ký tự; offscreen không fetch được `file://`.
- Model/voices/venv **không** đóng gói vào zip; host chỉ đọc từ đĩa; tôn trọng `ALLOW_NONCOMMERCIAL` (không bypass).

## Technical notes

dùng
Engine mặc định	vieneu (TtsConfig.engine), provider id vieneu:v3-turbo:onnx
Thư viện	vieneu 3.8.5 + onnxruntime 1.32.0, soundfile 0.14, librosa 0.11 — runtime riêng .venvs/tts
Model	VieNeu v3 Turbo trong client/models/vieneu (MOSS audio-tokenizer ONNX: moss_audio_tokenizer_encode/decode, meta codec_browser_onnx_meta.json)
Giọng mặc định	Adam bựa (voice_id), 25 giọng có sẵn trong %APPDATA%\CVSS\voices\voices.json (Trúc Ly, Mai Anh, Thiện Minh…)
Tốc độ	speed = 1.0, sample rate 48 kHz

## Acceptance

- [x] đổi thư viện để đọc hay hơn mà vẫn ko ảnh hưởng performace, bấm đọc là đọc ngay ko cần chờ lâu, refactor lại, nếu nhược điểm dùng tech notes ko phù hợp thì hãy đặt question cho tôi biết.
- [x] lý do vì sao
