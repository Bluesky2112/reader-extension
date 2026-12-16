# Native host (VieNeu v3 Turbo) — cài nhanh

Extension MV3 **Read Aloud Lite** giữ nút nổi "🔊 Đọc" khi bôi đen, nhưng giọng đọc
là **VieNeu v3 Turbo** chạy trong một native messaging host Python trên máy. Đặc tả
đầy đủ (protocol, registry, fallback, bảo mật): [`native-host-packaging.md`](native-host-packaging.md).
Vì sao chọn kiến trúc này, kèm số đo: [`why-vieneu.md`](why-vieneu.md).
Code host + hướng dẫn chi tiết: [`../host/README.md`](../host/README.md).
**Máy mới chưa cài gì** (tải Python/model/voices ở đâu, cấu hình thế nào):
[`setup.md`](setup.md).

## Kiến trúc trong 30 giây

```
content.js  →  background.js  →  offscreen.js (AudioContext + hàng đợi)
                    │                     ▲
                    └── chrome.runtime.connectNative('com.readaloudlite.host')
                    │                     │  MSG.NATIVE_FRAME (audio_b64)
                    └─────────────────────┘
                                              │ 4-byte LE + UTF-8 JSON
                                    host/host.py  →  host/tts_engine.py
                                              │
                          vieneu 3.8.5 + venv cục bộ (48 kHz, 25 giọng)
```

- Port native sống trong **service worker** (`background.js`) và giữ SW + host sống; offscreen document nhận frame
  qua runtime message, giữ AudioContext/hàng đợi, có thể bị Chrome đóng sau ~30 s và được tạo lại ở lần đọc sau
  (host/model vẫn ấm). Host là tiến trình riêng.
- Model nạp **một lần** cho mỗi phiên host: preload ngay khi trình duyệt khởi động
  (bật/tắt trong popup), hoặc warm khi người dùng bôi đen văn bản. Host import sẵn
  `numpy`/`soundfile` trên **main thread** lúc khởi động (~0,1 s) để tránh việc nạp
  native module lần đầu bên trong worker thread.
- Host tự cắt câu tại dấu câu/xuống dòng (không cắt theo số ký tự, nên câu dài
  không dấu vẫn đọc liền mạch), giữ nguyên dấu câu và chèn khoảng lặng thật vào
  PCM: mặc định phẩy/mệnh đề 150 ms, kết câu 420 ms, hết đoạn 600 ms. Mỗi khung audio giữ
  dưới **800 000 ký tự base64** (Chrome giới hạn 1 MB/khung); câu quá dài được
  chia PCM thành nhiều khung liên tiếp (không tổng hợp lại).
- **Tùy chọn pause + đọc mượt (`options` trong frame `speak`)**: extension gửi
  `commaPauseMs` (0–400, mặc định 150), `sentencePauseMs` (200–800, mặc định 420),
  `newlinePauseMs` (200–1000, mặc định 600) và `smoothComma` (bool, mặc định `false`).
  Host validate/clamp (`tts_engine.parse_options`); thiếu field hoặc field sai kiểu
  ⇒ giữ mặc định (tương thích ngược với extension cũ). `smoothComma: true` gộp các
  mệnh đề ngắn ngăn bởi `, ; : — –` vào **cùng một lần gọi model** khi tổng độ dài
  ≤ **160 ký tự** (giữ nguyên dấu câu thật để model ngữ điệu), không gộp qua
  `. ! ? …` hay xuống dòng. Popup có 3 slider + checkbox **Đọc mượt**; đổi có hiệu
  lực từ lần đọc kế tiếp. Giọng hệ điều hành (OS fallback) **không** hỗ trợ pause
  tùy chỉnh/đọc mượt (API `speechSynthesis` không có điều khiển khoảng lặng).
- **Cache audio trên đĩa (TEXT2SPEAK-18)**: host lưu PCM thô (float32 LE, 48 kHz, mono)
  theo từng câu tại `%LOCALAPPDATA%\ReadAloudLite\cache\`; tên tệp là hash
  `<sha256>.pcm` (không chứa văn bản/giọng), key = sha256(version + model + sample rate +
  voice + text câu). Mặc định tối đa **256 MB**, đổi bằng `READALOUD_CACHE_MB` (`0` tắt
  cache; giá trị sai ⇒ 256); LRU theo mtime, ghi atomic `.tmp` + `os.replace`, mọi lỗi
  cache đều **không fatal** và log chỉ metadata (không log văn bản). Cache sống qua lần
  khởi động lại host; xóa an toàn bằng message protocol `clear_cache` (chỉ xóa tệp cache
  đúng mẫu, không đụng model/giọng/cài đặt), xem dung lượng bằng `cache_stats`.
- **Pre-synthesize câu kế tiếp (lookahead)**: trong một yêu cầu `speak` nhiều câu, một
  producer thread tổng hợp câu *k+1* ngay khi frame cuối của câu *k* được xếp hàng — song
  song với lúc gửi/phát câu *k*; hàng đợi có giới hạn (`PREFETCH_MAX_FRAMES = 4`), độ trễ
  frame đầu không đổi, `stop`/hủy dừng producer và bỏ frame cũ.
- Popup có card **Cache audio (VieNeu)** hiển thị dung lượng/số tệp cache hiện tại và nút
  **Xóa cache audio** (chỉ xóa tệp cache của host, không đụng model/giọng/cài đặt).
- Guard phía host: **120 s cho lần nạp model** (tự thoát để trình duyệt spawn tiến
  trình mới) và **120 s/câu** khi tổng hợp (`TIMEOUT`).
- Không có host / host lỗi ⇒ extension đọc bằng giọng hệ điều hành và báo lý do
  (không treo UI).

## Cài đặt

```powershell
# 1. Kiểm tra runtime (một lần) — interpreter mà installer sẽ dò:
#    -PythonPath / $env:READALOUD_PY / venv mặc định / python trên PATH
#    (venv riêng luôn được ưu tiên trước PATH)
$env:PYTHONUTF8 = "1"
$py = if ($env:READALOUD_PY) { $env:READALOUD_PY } else { "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\python.exe" }
& $py -c `
  "import importlib.metadata as m; print(m.version('vieneu'))"

# Nếu host được cài với -PythonPath (không đặt $env:READALOUD_PY), thay $py bằng đường dẫn đó
# hoặc đọc từ launcher đã sinh:
#   $py = (Select-String "$env:LOCALAPPDATA\ReadAloudLite\host\launcher.cmd" -Pattern 'set "READALOUD_PY=(.+)"').Matches[0].Groups[1].Value

# 2. Cài host: copy vào %LOCALAPPDATA%, ghi manifest + registry HKCU
#    (chạy tại thư mục gốc repo, nơi có manifest.json)
powershell -ExecutionPolicy Bypass -File .\host\install.ps1

# 3. Load unpacked (hoặc Reload) thư mục extension trong edge://extensions
#    hoặc chrome://extensions. ID extension suy ra từ `key` trong manifest.json
#    (install.ps1 in ra ID này; đổi thư mục không làm hỏng allowed_origins).
```

`install.ps1` nhận `-PythonPath`, `-ModelDir`, `-VoicesFile` nếu máy khác đường dẫn
mặc định (và `-WhatIf` để xem trước, `-Verbose` để in đường dẫn ứng viên bị loại). Không cần
quyền admin; chỉ ghi `HKCU` và `%LOCALAPPDATA%\ReadAloudLite`. Script copy `host.py`,
`tts_engine.py`, `_smoke.py`, `requirements.txt`, `README.md` rồi tự sinh `launcher.cmd` kèm biến
offline (`HF_HUB_OFFLINE=1`, …).

Gỡ hoàn toàn (lưu ý: `uninstall.ps1` xoá cả `%LOCALAPPDATA%\ReadAloudLite`, kể cả `venv\` và
`models\` nếu để mặc định — xem cảnh báo ở [`setup.md`](setup.md) bước 11):

```powershell
powershell -ExecutionPolicy Bypass -File .\host\uninstall.ps1
```

### Cập nhật host đã cài (sau khi merge/pull code `host/`)

Merge/pull code trong repo **không** tự cập nhật bản đã cài ở
`%LOCALAPPDATA%\ReadAloudLite\host` (native manifest trỏ vào bản copy đó) và tiến trình
python đang chạy vẫn giữ `tts_engine.py` cũ trong RAM. Chạy **một lệnh** từ thư mục gốc
repo (không cần admin, idempotent):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1 -WhatIf   # xem trước, không đổi gì
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1 -NoKill   # không dừng host cũ
```

`scripts\update-host.ps1` làm 3 bước:

1. Đọc `PythonPath` / `ModelDir` / `VoicesFile` từ `host\launcher.cmd` hiện có (tham số
   `-PythonPath`/`-ModelDir`/`-VoicesFile` thắng; nếu chưa có launcher thì dùng biến môi
   trường) rồi chạy `host\install.ps1` để copy host mới + sinh lại `launcher.cmd`.
2. Dừng **đúng** tiến trình python host của ReadAloudLite (lọc command line chứa
   `ReadAloudLite\host\host.py`); không đụng python lạ. Có thể bỏ qua bằng `-NoKill` rồi
   **Reload** extension để port đóng và host tự thoát (EOF).
3. Chạy `host\_smoke.py` (bản đã cài) bằng đúng interpreter/env của launcher và báo kết quả.

Sau đó **Reload** extension trong `edge://extensions` / `chrome://extensions`, rồi
**Reload tab** đang đọc và đọc lại. Khởi động lại trình duyệt/reboot **không** cần chạy
script: trình duyệt tự spawn `launcher.cmd` đã cài. Chỉ chạy `update-host.ps1` khi code
`host/` trong repo thay đổi (hoặc popup báo **Host cũ — cần cập nhật**).

Kiểm tra khớp phiên bản: `(Get-FileHash "$env:LOCALAPPDATA\ReadAloudLite\host\tts_engine.py").Hash`
so với `host\tts_engine.py` trong repo, hoặc xem popup (hiển thị `host_version`/`host_build`
và trạng thái model). Host cũ không báo version hoặc version < `MIN_HOST_VERSION` (trong
`lib/constants.js`) sẽ làm popup hiện cảnh báo và toast một lần khi đọc; việc đọc vẫn tiếp tục.

Thủ công tương đương (nếu không dùng được script): chạy lại
`powershell -ExecutionPolicy Bypass -File .\host\install.ps1`, dừng python host cũ bằng
`Get-CimInstance Win32_Process` lọc `CommandLine -like '*ReadAloudLite\host\host.py*'` rồi
`Stop-Process`, chạy `_smoke.py`, và Reload extension + tab.

## Kiểm tra nhanh

```powershell
reg query "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.readaloudlite.host" /ve
Get-Content "$env:LOCALAPPDATA\ReadAloudLite\host.log" -Tail 20
npm.cmd run test:e2e   # Edge load unpacked + bôi đen + Đọc + host.log speak done
```

Log phải có `prewarm imports ok`, `host start`, `model load ok … sr=48000` và
`speak done request_id=… frames=…`. Popup phải hiện **25 giọng** (mặc định
`Adam bựa`) và chỉ báo `VieNeu (native)` khi host trả lời `ping`. Nếu chỉ thấy
"Hệ điều hành (dự phòng)", xem mục xử lý sự cố trong
[`native-host-packaging.md`](native-host-packaging.md) §9 và `host/README.md`.

## Ghi chú vận hành

- Host ghi log tại `%LOCALAPPDATA%\ReadAloudLite\host.log`; **không** ghi nội dung
  văn bản, chỉ `request_id`, độ dài, giọng, thời gian và mã lỗi. Log tự xoay vòng ở
  2 MB → `host.log.1`. Host còn ghi cache PCM đã tổng hợp tại
  `%LOCALAPPDATA%\ReadAloudLite\cache\` với tên tệp là hash (không chứa văn bản); xóa
  bằng nút **Xóa cache audio** trong popup hoặc `uninstall.ps1` (xoá cả thư mục
  `ReadAloudLite`).
- Không có mạng: host đặt `HF_HOME` về thư mục model, `HF_HUB_OFFLINE=1`,
  `TRANSFORMERS_OFFLINE=1` và chỉ đọc model/voices trên đĩa.
- Host thoát khi trình duyệt đóng stdin (EOF, đo được ~64 ms); watchdog `getppid()`
  dọn tiến trình mồ côi.
- Model + 25 giọng là bản sao cục bộ của người dùng: không đóng gói, không upload.
- RAM: host giữ model trong tiến trình riêng (**~600–900 MB** khi ấm). Tắt
  "Nạp sẵn VieNeu khi mở trình duyệt" trong popup nếu cần trả RAM; lần đọc đầu sau
  đó sẽ chậm thêm vài giây.
- Ngắt nghỉ: mặc định host chủ ý tách mệnh đề tại `, ; : — –` (+150 ms) vì đó là pause ở
  dấu câu thật, nhưng người dùng chỉnh được 3 mức pause và bật **Đọc mượt** trong popup
  (xem mục `options` ở trên; host clamp lại và log `comma_ms`/`sentence_ms`/`newline_ms`/
  `smooth`). Khi bật `smoothComma`, các mệnh đề ngắn được gộp chung một lần gọi model
  (giữ dấu câu, ngưỡng 160 ký tự) để giữ ngữ điệu liền mạch; không gộp qua `. ! ? …` hay
  xuống dòng. Trong mỗi đoạn, `tts_engine.infer_max_chars()` đủ rộng để normalize
  số/ngày/từ viết tắt của VieNeu không làm thư viện tự chia chunk và chèn `.`/silence ở
  chỗ không có dấu câu. **Giới hạn VieNeu:** `10/2025` bị normalize đọc thành "mười năm
  hai nghìn không trăm hai mươi lăm"; muốn đọc đúng ngày tháng, viết "tháng 10 năm 2025"
  trong text trước khi gửi host (host không sửa text).
- **Chuẩn hóa trước khi gửi host**: extension (`offscreen.js` → `lib/speech-rules.js`) đã áp
  dụng từ điển phát âm tùy chỉnh rồi chuẩn hóa built-in (`10/2025` → "tháng mười năm hai nghìn
  không trăm hai mươi lăm", `10/12/2025` → "ngày mười tháng mười hai năm ...", `14:30` → "mười
  bốn giờ ba mươi", `%` → "phần trăm", `6,5` → "sáu phẩy năm") cho cả native host lẫn giọng hệ
  điều hành; host vẫn không tự sửa text. Popup có toggle bật/tắt (mặc định bật) và textarea JSON
  từ điển (`chrome.storage.sync`, tối đa 100 rule / 6000 byte). Không log text hay từ điển.
