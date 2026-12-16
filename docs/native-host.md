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
  PCM: phẩy/mệnh đề 150 ms, kết câu 420 ms, hết đoạn 600 ms. Mỗi khung audio giữ
  dưới **800 000 ký tự base64** (Chrome giới hạn 1 MB/khung); câu quá dài được
  chia PCM thành nhiều khung liên tiếp (không tổng hợp lại).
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
  2 MB → `host.log.1`.
- Không có mạng: host đặt `HF_HOME` về thư mục model, `HF_HUB_OFFLINE=1`,
  `TRANSFORMERS_OFFLINE=1` và chỉ đọc model/voices trên đĩa.
- Host thoát khi trình duyệt đóng stdin (EOF, đo được ~64 ms); watchdog `getppid()`
  dọn tiến trình mồ côi.
- Model + 25 giọng là bản sao cục bộ của người dùng: không đóng gói, không upload.
- RAM: host giữ model trong tiến trình riêng (**~600–900 MB** khi ấm). Tắt
  "Nạp sẵn VieNeu khi mở trình duyệt" trong popup nếu cần trả RAM; lần đọc đầu sau
  đó sẽ chậm thêm vài giây.
