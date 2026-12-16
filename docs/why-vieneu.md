# Vì sao chọn native host VieNeu v3 Turbo (thay cho Piper WASM)

Tài liệu này trả lời câu hỏi "lý do vì sao" của yêu cầu TEXT2SPEAK-1: vì sao
extension đọc to lại đổi sang **native messaging host + VieNeu v3 Turbo** thay vì
giữ engine Piper WASM, dùng cloud TTS, hay mở một HTTP server nội bộ. Mọi con số
dưới đây là **đo thật** trên máy này (Windows, Edge, CPU 4 luồng ONNX), không phải
ước lượng.

## 1. Vấn đề của Piper

| | Piper (`vi_VN-vais1000-medium`) | VieNeu v3 Turbo |
|---|---|---|
| Số giọng Việt | **1** | **25** (`Adam bựa`, `Hải Đăng`, `Trúc Ly`, …) |
| Sample rate | 22,05 kHz | **48 kHz** |
| Dung lượng | 63 MB model + ~30 MB WASM runtime (đóng gói trong repo) | 581 MB trên đĩa, **không** đóng gói |
| Chất lượng | giọng tổng hợp, ngắt nghỉ theo dấu câu phải tự chèn | giọng neural thật, model tự xử lý ngữ điệu |
| Nơi chạy | WASM trong offscreen document (tải model vào OPFS) | tiến trình Python riêng, đúng stack người dùng đã có |

Người dùng đã có sẵn stack VieNeu (vieneu 3.8.5 + onnxruntime 1.32.0, model
trong một HF-cache cục bộ (`-ModelDir` / `READALOUD_MODEL` / `HF_HOME`), 25 giọng trong
`%APPDATA%\CVSS\voices\voices.json`). Yêu cầu là **đúng 25 giọng đó**, mặc định
`Adam bựa`, offline. Piper không đáp ứng được về số giọng và chất lượng, và việc
nhồi thêm model vào extension chỉ làm nặng bản cài.

## 2. Vì sao là native messaging host, không phải 3 hướng còn lại

| Phương án | Vì sao không chọn |
|---|---|
| a) HTTP bridge tới app CVSS đang chạy | Phụ thuộc app phải mở; thêm cổng mạng, CORS, vòng đời server; người dùng phải bật app trước khi đọc |
| b) **native messaging host** ✅ | Không cần app, không cần mạng, không cổng nào mở; Chrome spawn host khi mở port và host thoát khi port đóng; text chỉ đi trong pipe stdio |
| c) Bỏ extension, chỉ còn desktop/CLI | Mất đúng cái người dùng cần: nút "🔊 Đọc" ngay trên trang web |
| d) Cloud TTS | Cần API key, cần mạng, mất phí theo ký tự, và **văn bản rời khỏi máy** |

Ràng buộc kỹ thuật quyết định: **MV3 không chạy được Python/onnxruntime 1.32** —
content script, service worker và offscreen document đều không có quyền đó. Muốn
dùng đúng model 581 MB của người dùng thì bắt buộc phải có một tiến trình ngoài
trình duyệt; native messaging là cách duy nhất mà **không** mở cổng mạng và
**không** phụ thuộc một app khác.

## 3. "Bấm là đọc ngay" — chiến lược độ trễ

Độ trễ được trả giá **một lần**, không phải mỗi lần bấm:

1. **Preload lúc trình duyệt khởi động** (`background.js` → `onStartup`, bật/tắt
   trong popup): host được spawn và nạp model ngay khi mở trình duyệt, trước khi
   người dùng bôi đen.
2. **Model chỉ nạp một lần cho mỗi tiến trình host.** `warm` trả lời **0 ms** và
   việc nạp chạy trong worker thread, nên `ping`/`status`/`stop` vẫn trả lời
   trong lúc nạp.
3. **Stream theo câu.** Host cắt câu tại dấu câu/xuống dòng (không cắt theo số
   ký tự), tổng hợp câu 1 và gửi frame ngay; 4 câu còn lại được tổng hợp trong
   lúc đang phát câu 1 (đo được 0,4–0,9 s/câu). Người dùng không phải chờ cả đoạn.
4. **Frame đầu phát ngay** khi tới, không đợi đủ bài; `SpeechPlayer` xếp hàng
   gapless phía sau.
5. **Cache LRU** (64 câu / 128 MB, khoá `(voice, text)`): đọc lại cùng đoạn chỉ
   tốn ~5 ms.
6. **Fallback giọng hệ điều hành** khi host chưa cài / lỗi / chết: có tiếng ngay,
   không bao giờ treo UI; watchdog 35 s ở content script.

Số đo thật (script smoke chạy host qua stdio, cùng lệnh gọi mà extension dùng):

| Chỉ số | Đo được |
|---|---|
| `ping` (gồm 0,08 s prewarm import) | 128 ms |
| `list_voices` (25 giọng) | 4 ms |
| `warm` trả lời | **0 ms** (nạp trong worker) |
| Nạp model lạnh (OS cache nóng) | 1,78–1,92 s |
| Nạp model lần đầu trên máy (đo bởi orchestrator) | **6,2 s** |
| Frame audio đầu tiên khi host đã ấm | **0,38 s** |
| Frame audio đầu tiên khi cú bấm phải trả giá nạp model | 1,4–3,0 s |
| Mỗi câu tiếp theo (60–90 ký tự) | 0,4–0,9 s |
| Câu đã có trong cache | ~5 ms |
| `stop` trả lời / request đang chạy kết thúc `CANCELLED` | 0,0 ms |
| Thoát khi trình duyệt đóng stdin (EOF) | 64 ms |

## 4. Ngắt nghỉ theo dấu câu

Model VieNeu nhận dấu câu, nhưng khoảng lặng giữa các câu **không đủ** và không
ổn định. Vì vậy host cắt câu **giữ nguyên dấu** rồi chèn khoảng lặng thật vào PCM
của khung cuối câu:

| Dấu kết thúc | Khoảng lặng chèn thêm |
|---|---|
| `,` `;` `:` `—` `–` | 150 ms |
| `.` `!` `?` `…` | 420 ms |
| xuống dòng (hết đoạn) | 600 ms |

Đo trên PCM giải mã từ frame thật (cửa sổ RMS 10 ms):
- ranh giới sau dấu phẩy nằm trong một **run im lặng 410–500 ms** (150 ms chèn +
  ~200–350 ms đuôi tự nhiên của model);
- ranh giới sau dấu chấm nằm trong **run im lặng 760–800 ms** (420 ms chèn +
  ~270 ms đuôi của model).

Nếu không chèn, hai câu dính vào nhau và nghe như đọc một hơi — đúng lỗi người
dùng báo ban đầu.

## 5. Cái giá phải trả (và cách giảm)

| Chi phí | Số thật | Giảm bằng |
|---|---|---|
| RAM khi host ấm | **600–900 MB** (tiến trình Python + model + ONNX session) | tắt "Nạp sẵn VieNeu" trong popup: model chỉ nạp ở lần đọc đầu, Chrome đóng host khi rảnh (~30 s), RAM trả lại |
| Đĩa | ~650 MB (model 581 MB + venv ~612 MB nếu tự tạo) | không đóng gói vào repo/extension; dùng lại bản có sẵn của người dùng |
| Cài đặt | chạy `host/install.ps1` một lần (không cần admin) | — |
| CPU | ~0,4–0,9 s/câu trên 4 thread ONNX | cắt câu ngắn + stream, cache câu lặp lại |
| Đổi tốc độ đọc | `playbackRate` làm **pitch cao hơn** khi đọc nhanh | tốc độ 1.0 mặc định; ghi rõ trong popup/docs |

Đổi lại: chất lượng 25 giọng thật, 48 kHz, 100 % offline, không phụ thuộc app nào.

## 6. Riêng tư & an toàn

- **Văn bản không rời máy.** Không HTTP, không telemetry, không API key. Text chỉ
  đi trong pipe stdio giữa Chrome và host; host chỉ đọc model/voices trên đĩa và
  ghi log `%LOCALAPPDATA%\ReadAloudLite\host.log` (chỉ `request_id`, độ dài,
  giọng, thời gian, mã lỗi — **không** ghi nội dung).
- **Không shell.** Không `subprocess`, không `os.system`; text chỉ là tham số
  Python trong JSON.
- **Trần kích thước**: 20 000 ký tự ở `content.js` (cắt và báo cho user), 20 000 ký tự/`speak`
  (`TOO_LONG`) ở host; mỗi frame < 800 000 ký tự base64 để không vượt giới hạn
  1 MB của Chrome (câu dài chia PCM thành nhiều frame, không cắt giữa câu).
- **Cấp phép**: model có cổng `ALLOW_NONCOMMERCIAL`; host chỉ dùng, không vô hiệu
  hoá (đặt `ALLOW_NONCOMMERCIAL=0` ⇒ `LICENSE_REFUSED`, không có nút bypass).
- **Registry ở `HKCU`**: cài/gỡ không cần admin, không ảnh hưởng user khác.

## 7. Vì sao vẫn là extension (và giữ nút "🔊 Đọc")

Nút nổi khi bôi đen là yêu cầu gốc và là điểm khác biệt so với "mở app rồi đọc".
Extension chỉ làm phần nó làm tốt: bắt selection, vẽ nút, giữ settings, phát audio
và hiển thị lỗi. Mọi thứ nặng (model, ONNX, chia câu, PCM) nằm trong host — nên
trang web không bao giờ bị chậm vì đọc sách, và đóng tab là hết.

## 8. Hệ quả cho người dùng

- Cài một lần: `host/install.ps1` (copy host + ghi registry). Gỡ:
  `host/uninstall.ps1`.
- Muốn tiết kiệm RAM: tắt "Nạp sẵn VieNeu khi mở trình duyệt".
- Không cài host vẫn dùng được: extension tự đọc bằng giọng hệ điều hành và nói rõ
  lý do trong toast.
- Xem thêm: [`native-host.md`](native-host.md) (cài nhanh),
  [`native-host-packaging.md`](native-host-packaging.md) (protocol chi tiết),
  [`../host/README.md`](../host/README.md) (code host + xử lý sự cố).
