# Bắt đầu: từ máy trống đến câu đầu tiên được đọc

Hướng dẫn này đưa người dùng mới đi từ **chưa cài gì** đến **nghe được một câu tiếng Việt**
bằng **Read Aloud Lite** (extension MV3) + **native host VieNeu v3 Turbo** (Python, chạy cục bộ).

Chỉ cần 2 bước cài (native host + load unpacked) và 1 bước kiểm tra. Tổng thời gian ~5 phút
chưa kể lần nạp model đầu tiên (1,8–1,9 s khi OS cache còn nóng, 6,2 s khi nguội).

> **Nền tảng:** extension chạy trên Chromium MV3. Bộ cài native host là **PowerShell trên
> Windows** (ghi `HKCU` + sinh `launcher.cmd`). Repo **không** có installer cho macOS/Linux:
> [`native-host-packaging.md`](native-host-packaging.md) mô tả manifest + protocol để người dùng
> tự đăng ký host bằng tay, nhưng **không** chứa bước cài hay registry nào ngoài Windows.

## 1. Yêu cầu trước khi cài

| Hạng mục | Cần gì | Ghi chú |
|---|---|---|
| Trình duyệt | Chrome hoặc Edge (Chromium), MV3 | `manifest.json` đặt `minimum_chrome_version: 116` |
| Hệ điều hành | Windows + PowerShell 5.1+ | `host/install.ps1` có `#requires -Version 5.1` |
| Node.js | `>= 22` (`package.json` → `engines`) | Chỉ cần để **chạy test**, không cần để dùng extension |
| Python | venv 3.11 **đã có sẵn stack TTS** — mặc định `%READALOUD_PY% (venv TTS; auto-detect: -PythonPath → READALOUD_PY → %LOCALAPPDATA%\ReadAloudLite\venv → PATH python)` (3.11.18, 64-bit) | Repo **không** cài package này giúp bạn |
| Packages | `vieneu>=3.8.5`, `onnxruntime>=1.32.0`, `soundfile>=0.14.0`, `librosa>=0.11.0` | Xem `host/requirements.txt` |
| Model | `%READALOUD_MODEL% (HF cache; auto-detect: -ModelDir → READALOUD_MODEL → HF_HOME → %LOCALAPPDATA%\ReadAloudLite\models)` (layout HF cache, ~581 MB, có thư mục `hub\`) | Đọc trực tiếp trên đĩa, không copy vào repo |
| Voices | `%APPDATA%\CVSS\voices\voices.json` (schema 2, 25 tên, mặc định `Adam bựa`) | |
| Định danh | `key` trong `manifest.json` | Sinh ra extension ID ổn định cho `allowed_origins` |
| Quyền | Ghi được `HKCU` | **Không cần admin** |

`install.ps1` không có đường dẫn mặc định hardcode: nó tự dò Python (`-PythonPath` → `READALOUD_PY` → `%LOCALAPPDATA%\ReadAloudLite\venv` → `python` trên PATH), model (`-ModelDir` → `READALOUD_MODEL` → `HF_HOME` → `%LOCALAPPDATA%\ReadAloudLite\models`) và voices (`-VoicesFile` → `READALOUD_VOICES` → `%APPDATA%\CVSS\voices\voices.json`). Máy nào đặt chỗ khác thì truyền cờ tương ứng:

```powershell
powershell -ExecutionPolicy Bypass -File .\host\install.ps1 `
  -PythonPath "D:\venvs\tts\Scripts\python.exe" `
  -ModelDir   "D:\models\vieneu" `
  -VoicesFile "D:\voices\voices.json"
```

Kiểm tra nhanh runtime trước khi cài (một lần):

```powershell
$env:PYTHONUTF8 = "1"
& "%READALOUD_PY% (venv TTS; auto-detect: -PythonPath → READALOUD_PY → %LOCALAPPDATA%\ReadAloudLite\venv → PATH python)" -c `
  "import importlib.metadata as m; print(m.version('vieneu'))"
```

Model, `voices.json` và venv **không bao giờ** được copy vào repo hay vào extension: host đọc
chúng từ đĩa mỗi lần khởi động.

## 2. Cài native host

Từ thư mục repo extension:

```powershell
cd projects\reader-extension
powershell -ExecutionPolicy Bypass -File .\host\install.ps1
```

Script làm đúng 5 việc:

1. **Suy extension ID từ `key`** trong `manifest.json` (SHA-256 của khoá DER, lấy 16 byte đầu
   → ký tự `a`–`p`) và in ra `Extension ID (từ manifest.json key): <id>`.
2. **Preflight**: thiếu `python.exe` thì `throw`; thiếu model hoặc `voices.json` chỉ
   `Write-Warning` (sau này host sẽ trả `MODEL_MISSING` / `VOICES_MISSING`). Không tải gì về.
3. **Copy host** `host.py`, `tts_engine.py`, `_smoke.py`, `requirements.txt` (kèm `README.md`)
   vào `%LOCALAPPDATA%\ReadAloudLite\host`, rồi tự sinh `launcher.cmd` với đường dẫn tuyệt đối
   của venv và biến offline (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `PYTHONUTF8=1`, …).
4. **Ghi manifest native** `%LOCALAPPDATA%\ReadAloudLite\native\com.readaloudlite.host.json`
   (UTF-8 **không BOM**), `path` trỏ tới `launcher.cmd`.
5. **Đăng ký `HKCU`** cho Chrome, Edge, Chromium và Brave: giá trị `(Default)` của
   `HKCU\Software\{Google\Chrome|Microsoft\Edge|Chromium|BraveSoftware\Brave-Browser}\NativeMessagingHosts\com.readaloudlite.host`
   = đường dẫn file `.json` ở bước 4.

**Idempotent:** chạy lại là nâng cấp tại chỗ (không cần gỡ trước). Không cần admin, không mạng.

## 3. Load extension

1. Mở `edge://extensions` (hoặc `chrome://extensions`).
2. Bật **Developer mode**.
3. **Load unpacked** → chọn đúng thư mục repo extension (thư mục có `manifest.json`, ví dụ
   `F:\source\task-management\projects\reader-extension`).
4. Sau mỗi lần sửa code: bấm **Reload** trên thẻ extension.

Đối chiếu ID: ID hiện trên thẻ extension phải **trùng** dòng `Extension ID (từ manifest.json key)`
mà `install.ps1` in ra. Đổi `key` trong `manifest.json` ⇒ phải chạy lại `install.ps1`, nếu không
`allowed_origins` sẽ lệch.

> **Bẫy MV3 — "bôi đen không thấy nút" ở lần đầu:** content script chỉ tự chèn vào tab **mở mới**.
> Tab đang mở trước khi Load unpacked/Reload **chưa có** content script → mở tab mới, hoặc **F5**
> tab đó. `npm.cmd run test:e2e` luôn dùng tab mới vì lý do này.

## 4. Kiểm tra lần đầu

1. Bấm icon extension để mở popup: phải thấy **25 giọng**, mặc định **`Adam bựa`**, và dòng
   trạng thái **`VieNeu (native)`**. Nếu chỉ thấy "Hệ điều hành (dự phòng)" thì native host chưa
   kết nối được (xem mục 6).
2. Bôi đen một đoạn văn bản trên trang bất kỳ → nút **🔊 Đọc** hiện ra → bấm.
3. Nhấn **Esc** (hoặc **⏹ Dừng đọc**) để tắt tiếng ngay.

Kiểm tra registry và log:

```powershell
reg query "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.readaloudlite.host" /ve
Get-Content "$env:LOCALAPPDATA\ReadAloudLite\host.log" -Tail 20
```

Mỗi dòng trong `host.log` có dạng `<timestamp ISO-8601> <message>` — host ghi bằng
`time.strftime("%Y-%m-%dT%H:%M:%S")`. Các dòng cần thấy (số đo thay đổi theo máy):

```
2026-12-13T20:43:52 prewarm imports ok in 0.08s
2026-12-13T20:43:52 host start pid=12345 protocol=1 version=1.0.0
2026-12-13T20:43:54 model load ok in 1.80s sr=48000
2026-12-13T20:43:56 speak done request_id=a5 frames=3 took=2.41s first_frame=0.38s
```

- `sr=48000` xác nhận PCM 16-bit mono 48 kHz.
- Log **không** chứa nội dung văn bản — chỉ `request_id`, độ dài, giọng, thời gian, mã lỗi.

Nếu muốn kiểm tra phần tổng hợp mà không cần trình duyệt:

```powershell
$env:PYTHONUTF8 = "1"
& "%READALOUD_PY% (venv TTS; auto-detect: -PythonPath → READALOUD_PY → %LOCALAPPDATA%\ReadAloudLite\venv → PATH python)" host\_smoke.py
# → %TEMP%\t2s_smoke.wav (48 kHz, 16-bit mono)
```

## 5. Phát triển / chạy test

Không có bước build: extension nạp trực tiếp từ repo, các module là ES modules gốc.

```powershell
npm.cmd test          # unit + tích hợp host thật: node --test "tests/**/*.test.js"
npm.cmd run test:e2e  # E2E Edge thật: load unpacked → bôi đen → Đọc → host.log speak done
```

> **Execution policy trên Windows:** PowerShell có thể chặn `npm.ps1`. Dùng `npm.cmd` như trên,
> hoặc gọi thẳng Node: `node --test "tests/**/*.test.js"`.

`test:e2e` (`tests/e2e/edge-native.mjs`) cần **Edge + native host đã cài**. Đặt biến môi trường
trong PowerShell **trước khi** chạy lệnh:

| Biến | Cách đặt (PowerShell) | Tác dụng |
|---|---|---|
| `EDGE_BIN` | `$env:EDGE_BIN = "D:\Apps\msedge.exe"` | Đổi đường dẫn Edge (mặc định `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`) |
| `E2E_HEADED` | `$env:E2E_HEADED = "1"` | Ép chạy có cửa sổ (hoặc dùng cờ `--headed`) để xem demo |
| `HOST_LOG` | `$env:HOST_LOG = "D:\logs\host.log"` | Đổi file log đọc về (mặc định `%LOCALAPPDATA%\ReadAloudLite\host.log`) |

Script **SKIP kèm lý do** (exit code 0) khi Edge hoặc runtime native thật sự vắng mặt, ví dụ
`SKIP: Edge not found at … (set EDGE_BIN to override)` hoặc
`SKIP: native host runtime absent - registry key … not found (run host\install.ps1)`. Chỉ lỗi
thật mới exit code 1. `test:e2e` **không** nằm trong `npm test`.

## 6. Xử lý sự cố

| Hiện tượng | Nguyên nhân | Cách sửa |
|---|---|---|
| "Specified native messaging host not found" | Chưa cài host, hoặc `(Default)` trỏ sai, hoặc manifest có BOM | Chạy lại `install.ps1`; giá trị phải là đường dẫn file `.json`, không phải `launcher.cmd` |
| "Access … is forbidden" | `allowed_origins` ≠ ID extension thật | Chạy lại `install.ps1` sau khi đổi `key`; so ID in ra với ID trong `edge://extensions` |
| `MODEL_MISSING` | `READALOUD_MODEL` sai hoặc ổ đĩa chưa mount | `Test-Path` đường dẫn; log in ra đường dẫn tuyệt đối đang dùng |
| `VOICES_MISSING` | Sai `%APPDATA%`, file không phải UTF-8, hoặc schema ≠ 2 | Kiểm tra `READALOUD_VOICES` |
| `LICENSE_REFUSED` | `ALLOW_NONCOMMERCIAL=0` được set tường minh | Bỏ biến đó nếu bạn có quyền dùng model |
| Có `ok:true` nhưng im lặng | AudioContext bị chặn / offscreen document đóng sớm | Bấm **🔊 Đọc** lại (cần user gesture) |
| Host thoát ngay | stdin EOF (trình duyệt đóng port) hoặc `READALOUD_PY` sai | Đọc `host.log`; chạy `_smoke.py` với đúng interpreter đó |
| Bôi đen không thấy nút | Tab cũ chưa có content script (MV3) | Mở tab mới hoặc F5 tab hiện tại |
| Tốn ~600–900 MB RAM khi ấm | Host giữ model trong tiến trình riêng (theo thiết kế) | Tắt **"Nạp sẵn VieNeu khi mở trình duyệt"** trong popup; lần đọc đầu sau đó chậm vài giây |

Không có host / host lỗi thì extension **không treo UI**: nó đọc bằng giọng hệ điều hành và
toast nêu lý do.

## 7. Gỡ cài đặt

```powershell
powershell -ExecutionPolicy Bypass -File .\host\uninstall.ps1
```

Script xoá 4 khoá `HKCU\...\NativeMessagingHosts\com.readaloudlite.host` (Chrome, Edge,
Chromium, Brave) và xoá `%LOCALAPPDATA%\ReadAloudLite` (bản copy host, native manifest, log).
Khoá/thư mục không tồn tại thì bỏ qua, không báo lỗi.

Extension vẫn nằm trong trình duyệt cho tới khi bạn tự **Remove** nó ở `chrome://extensions` /
`edge://extensions`; sau khi gỡ host, extension vẫn đọc được bằng giọng hệ điều hành.

## 8. Đọc thêm

- [`../README.md`](../README.md) — tính năng, kiến trúc, số đo, giấy phép.
- [`native-host.md`](native-host.md) — cài host nhanh + kiến trúc trong 30 giây.
- [`native-host-packaging.md`](native-host-packaging.md) — đặc tả đầy đủ: protocol, registry, fallback, bảo mật, §9 xử lý sự cố.
- [`why-vieneu.md`](why-vieneu.md) — vì sao chọn native host + VieNeu thay cho Piper WASM (kèm số đo).
- [`../host/README.md`](../host/README.md) — code host, biến môi trường, protocol, timeout, troubleshooting chi tiết.
