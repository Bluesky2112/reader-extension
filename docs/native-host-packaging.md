# Native messaging host — đóng gói & cài đặt

Backend TTS cho extension Chrome MV3 **Read Aloud Lite** (`projects/reader-extension`). Quyết định kiến trúc: **phương án B — native messaging host**; nút nổi "🔊 Đọc" giữ nguyên, engine là **stack VieNeu cục bộ của người dùng**, không phải Piper WASM. Tài liệu này là thiết kế + hướng dẫn cài. Mọi chỗ ghi **`cần xác minh khi implement`** là chưa chạy thử trên máy này — không được coi là sự thật.

## 1. Kiến trúc

```
[trang web] content.js ──sendMessage{target:"background",type:"tts/speak"}──┐
                                                                           ▼
                  background.js (service worker) · chủ sở hữu settings (chrome.storage.sync)
                  · ensure offscreen document · gắn snapshot settings · relay event về UI
                                                                           ▼
                  offscreen.html/.js · AudioContext + SpeechPlayer (hàng đợi gapless)
                  · giữ port native · decode WAV 48 kHz → AudioBuffer · fallback speechSynthesis
                                                                           │
                       chrome.runtime.connectNative("com.readaloudlite.host")
                       stdio: 4-byte LE length + UTF-8 JSON               ▼
                  launcher.cmd → python.exe host.py · cắt câu · WAV 16-bit mono 48 kHz · log ra file ▼
                  vieneu 3.8.5 + onnxruntime 1.32.0 (.venvs\tts)
                  model F:\source\reup\client\models\vieneu (~581 MB)
                  voices %APPDATA%\CVSS\voices\voices.json (mặc định "Adam bựa")
```

| Trạng thái | Chủ sở hữu duy nhất | Ghi chú |
|---|---|---|
| `isEnabled`, `engine`, `voiceId`, `rate` | `background.js` (`chrome.storage.sync`) | offscreen không có `chrome.storage` |
| Port native, AudioContext, hàng đợi phát | `offscreen.js` | port sống theo offscreen document |
| Tiến trình host, model, danh sách giọng, cache câu | `host.py` | host không biết tab, không đọc storage |
| Nút Đọc/Dừng, toast, watchdog 35 s | `content.js` | không tổng hợp, không giữ model |
| UI chọn giọng/tốc độ | `popup.js` | chỉ ghi settings qua background |

## 2. Điều kiện tiên quyết

| Hạng mục | Giá trị trên máy này |
|---|---|
| OS | Windows 10/11 64-bit (không WSL/ARM32) |
| Trình duyệt | Chromium **116+**; máy này **chỉ có Edge**: `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` — **Chrome chưa cài** (§5.5) |
| Python | `F:\source\reup\client\.venvs\tts\Scripts\python.exe` — **3.11.18** (64-bit), dùng venv có sẵn |
| Thư viện | `vieneu 3.8.5`, `onnxruntime 1.32.0`, `soundfile 0.14.0`, `librosa 0.11.0` |
| Model | `F:\source\reup\client\models\vieneu` — **~581 MB** trên đĩa (~600 MB nominal: tokenizer ~88 + backbone ~415 + denoiser ~42 + heads ~52) |
| Giọng | `%APPDATA%\CVSS\voices\voices.json` — **25 giọng**, schema 2, `model: vieneu-v3-turbo`, mặc định `Adam bựa`, 48 kHz, speed 1.0 |
| Dung lượng | **~650 MB** cho `%LOCALAPPDATA%\ReadAloudLite` + model; venv sẵn có ~612 MB (không copy vào gói) |
| Quyền | ghi `HKCU` — **không cần admin** |

```powershell
$env:PYTHONUTF8 = "1"
$Py = "F:\source\reup\client\.venvs\tts\Scripts\python.exe"
& $Py -c @"
import importlib.metadata as m, json
for p in ('vieneu','onnxruntime','soundfile','librosa'): print(p, m.version(p))
d = json.load(open(r'$env:APPDATA\CVSS\voices\voices.json', encoding='utf-8'))
print('voices:', len(d['voices']), '| first:', d['voices'][0], '| schema:', d['schema'])
"@
```

Phải in `vieneu 3.8.5`, `onnxruntime 1.32.0`, `voices: 25 | first: Adam bựa`. **Bẫy encoding đã gặp thật trên máy này:** thiếu `PYTHONUTF8=1` thì in tên giọng ném `UnicodeEncodeError: 'charmap' codec can't encode character '\u1ef1'` (chữ "ự").

### 2.2 Tổng hợp thử một câu

```powershell
& $Py -c "from vieneu import Vieneu, factory; import inspect; print(inspect.signature(factory)); print([n for n in dir(Vieneu) if not n.startswith('_')])"
```

```python
# host/_smoke.py — chạy: python _smoke.py   (mẫu; cần xác minh khi implement)
import os, soundfile as sf
from vieneu import Vieneu
tts = Vieneu(model_dir=os.environ["READALOUD_MODEL"], voices_file=os.environ["READALOUD_VOICES"])
audio, sr = tts.synthesize("Xin chào, đây là bài kiểm tra giọng đọc.", voice="Adam bựa", speed=1.0)
sf.write("smoke.wav", audio, sr, subtype="PCM_16"); print("OK", sr, "Hz", len(audio) / sr, "s")
```

Kỳ vọng `smoke.wav` nghe được ở `48000 Hz`. Package `vieneu` chỉ export `Vieneu`, `factory` (không có `__version__`) — **chốt chữ ký bằng `inspect.signature` ở trên, không đoán tiếp**.

## 3. Hợp đồng host (stdio protocol)

**Framing.** Mỗi message = **4 byte độ dài little-endian uint32** + **payload UTF-8 JSON**, đúng một message mỗi frame; không newline, không ký tự phân cách. `length == 0` khi đọc = **EOF** ⇒ host `sys.exit(0)` ngay (Chrome đã đóng port). Giới hạn cứng **host → trình duyệt ≤ 1 MB/frame** (tính trên JSON đã encode) ⇒ base64 của 48 kHz/16-bit mono chỉ chứa **~7,5 s** audio, nên cắt câu ở **120 ký tự**. Chiều ngược lại ta tự đặt trần mềm **256 KB/frame** (Chrome cho tới 4 GB). Host **chỉ ghi frame vào `sys.stdout.buffer`**; log ra file (§4).

```json
{ "type": "ping",        "request_id": "b1" }
{ "type": "list_voices", "request_id": "b2" }
{ "type": "status",      "request_id": "b3" }
{ "type": "speak",       "request_id": "b4", "text": "Xin chào. Câu thứ hai?", "voice_id": "Adam bựa", "speed": 1.0, "sample_rate_hint": 48000 }
{ "type": "stop",        "request_id": "b5" }
```

```json
{ "ok": true, "request_id": "b1", "type": "pong", "protocol": 1, "host_version": "1.0.0", "python": "3.11.18" }
{ "ok": true, "request_id": "b2", "model": "vieneu-v3-turbo", "sample_rate": 48000, "speed": 1.0,
  "voices": [ { "id": "Adam bựa", "label": "Adam bựa", "default": true }, { "id": "Hải Đăng", "label": "Hải Đăng" } ] }
{ "ok": true, "request_id": "b3", "model_loaded": true, "model_loading": false, "voice_id": "Adam bựa",
  "queue_depth": 0, "sample_rate": 48000, "in_flight": "b4" }
{ "ok": true, "request_id": "b4", "seq": 0, "final": false, "sample_rate": 48000, "duration_ms": 1840, "audio_b64": "UklGR..." }
{ "ok": true, "request_id": "b4", "seq": 1, "final": true,  "sample_rate": 48000, "duration_ms": 2210, "audio_b64": "UklGR..." }
{ "ok": true, "request_id": "b4", "done": true }
{ "ok": false, "request_id": "b4", "error": { "code": "CANCELLED", "message": "Đã dừng theo yêu cầu" } }
```

Mọi response có dạng `{ok, request_id, ...}`; audio trả bằng `audio_b64` **hoặc** `audio_path`; `error` chỉ khi `ok:false`, dạng `{code, message}` (`message` tiếng Việt hiển thị được, `code` để lập trình). Mã lỗi: `BAD_FRAME`, `BAD_REQUEST`, `TOO_LONG`, `MODEL_MISSING`, `VOICES_MISSING`, `LICENSE_REFUSED`, `SYNTH_FAILED`, `TIMEOUT`, `CANCELLED`, `BUSY`, `UNKNOWN_TYPE`.

- **Chunking:** extension gửi cả khối (≤ 50.000 ký tự, `content.js`); **host cắt câu** theo đúng quy tắc `lib/text.js` (`/(?<=[.!?…])\s+/` rồi `/(?<=[,;:—–])\s+/`), cắt mềm thêm ở 120 ký tự. Mỗi câu một frame, `seq` tăng dần, câu cuối `final:true`, sau đó frame `done`.
- **Single in-flight:** đúng **một** slot tổng hợp. `speak` mới khi đang bận ⇒ huỷ câu đang chạy (như `stop`) rồi phục vụ request mới. Không hàng đợi, không song song.
- **Cancel:** `stop` trả `{ok:true}` trong **< 150 ms** (không chờ engine); request đang chạy kết thúc bằng `{ok:false, code:"CANCELLED"}`. Extension gọi ngay `SpeechPlayer.stop()`.
- **Timeout:** frame đầu **60 s** (lần nạp model đầu), frame sau **15 s**, tổng một `speak` **120 s**; host tự trần **120 s/câu** → `TIMEOUT`. `cần xác minh khi implement`: đo thời gian nạp lạnh/ấm.
- **Host crash/restart:** port phát `onDisconnect`; đọc `chrome.runtime.lastError.message` (`"Specified native messaging host not found."`, `"Access to the specified native messaging host is forbidden."`, hoặc rỗng = host chết). Reconnect backoff 250→500→1000→2000→4000 ms (5 lần, ~7,75 s), mỗi lần `ping`. Quá 5 lần ⇒ `nativeUnavailable` cho cả phiên tab, phát `{type:"engine", engine:"system", reason:"native-unavailable"}` và chuyển giọng hệ điều hành. `speak` đang dở phải trả lỗi, không treo.
- **Host orphan:** EOF trên stdin là tín hiệu chính; thêm watchdog 5 s kiểm tra `os.getppid()` đổi ⇒ thoát, tránh tiến trình mồ côi giữ ~600 MB RAM.

**`audio_path`** có trong hợp đồng nhưng **tắt mặc định** (`ALLOW_AUDIO_PATH=0`): offscreen là extension page, **không `fetch()` được `file:///...`**, và ta không mở thêm HTTP server nội bộ. Muốn dùng phải thêm kênh riêng — `cần xác minh khi implement`.

## 4. Bố cục implementation của host

```
install/readaloud-lite/host/{ host.py, tts_engine.py, launcher.cmd, requirements.txt, README.md }
```

```python
# host.py — không import nặng ở top level: model load phải lười (tts_engine.py)
import json, msvcrt, os, struct, sys, time
LOG = os.path.join(os.environ["LOCALAPPDATA"], "ReadAloudLite", "host.log"); PROTOCOL = 1
def log(msg):
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as fh: fh.write(f"{time.strftime('%FT%T')} {msg}\n")
    except OSError: pass

def read_frame(s):
    head = s.read(4)
    if len(head) < 4: return None                       # EOF -> thoát
    (n,) = struct.unpack("<I", head)
    if n == 0 or n > 256 * 1024: raise ValueError(f"bad frame length {n}")
    return json.loads(s.read(n).decode("utf-8"))

def write_frame(s, payload):
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(data) > 900_000: raise ValueError("frame too large")   # chừa biên 1 MB của Chrome
    s.write(struct.pack("<I", len(data))); s.write(data); s.flush()

def main():
    msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)      # bắt buộc trên Windows
    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    inp, out = sys.stdin.buffer, sys.stdout.buffer
    log(f"host start pid={os.getpid()} protocol={PROTOCOL}")
    while True:
        try: msg = read_frame(inp)
        except ValueError as e:
            write_frame(out, {"ok": False, "request_id": None, "error": {"code": "BAD_FRAME", "message": str(e)}})
            return 1
        if msg is None: log("stdin EOF -> exit"); return 0
        handle(msg, out)                                  # router: ping/list_voices/status/speak/stop
```

- `tts_engine.py`: `load()` lười ở `speak` đầu; `split_sentences()` (bản Python của `lib/text.js`, trần 120 ký tự); `synthesize(sentence, voice_id, speed) -> (wav_bytes, sr, ms)`; **cache LRU** theo `(voice_id, speed, text)` tối đa 64 câu / 128 MB; đọc `voices.json` với `encoding="utf-8-sig"`; **không** `subprocess`, **không** `os.system`.
- `launcher.cmd` — entry point Chrome gọi:

```bat
@echo off
setlocal
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONNOUSERSITE=1"
set "READALOUD_PY=F:\source\reup\client\.venvs\tts\Scripts\python.exe"
set "READALOUD_MODEL=F:\source\reup\client\models\vieneu"
set "READALOUD_VOICES=%APPDATA%\CVSS\voices\voices.json"
"%READALOUD_PY%" -u "%~dp0host.py"
```

**Không bao giờ** `>` hay `2>&1` trong launcher — stdout là kênh protocol, log do `host.py` tự ghi. `-u` để không buffer. `pythonw.exe` có thể để `sys.stdout is None` (`cần xác minh khi implement`); Chrome spawn host không console nên `launcher.cmd` không nhấp nháy cửa sổ. Nếu bản trình duyệt nào từ chối `.cmd` làm `path`, dự phòng: trỏ thẳng `python.exe` với `host.py` ở `argv` (`cần xác minh khi implement`).

## 5. Manifest native host + registry

**ID extension cố định là bắt buộc.** Extension load unpacked không có `key` lấy ID theo *đường dẫn tuyệt đối* ⇒ đổi thư mục là hỏng registry. Thêm `"key": "<public key base64>"` vào `manifest.json` rồi tính ID:

```powershell
$key = (Get-Content .\manifest.json -Raw | ConvertFrom-Json).key
$hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Convert]::FromBase64String($key))
$id = -join ($hash[0..15] | ForEach-Object { [char](97 + ($_ -shr 4)) + [char](97 + ($_ -band 15)) })
"extension id = $id"   # 32 ký tự a-p, dùng cho allowed_origins
```

Cùng `key` ⇒ cùng ID trong Chrome và Edge ⇒ một `allowed_origins` cho cả hai.

```json
{
  "name": "com.readaloudlite.host",
  "description": "Read Aloud Lite - TTS host (vieneu, chay cuc bo)",
  "path": "C:\\Users\\Admin\\AppData\\Local\\ReadAloudLite\\host\\launcher.cmd",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://abcdefghijklmnopabcdefghijklmnop/"]
}
```

Tên host chỉ chữ thường/số/`_`/`.`, không bắt đầu-kết thúc bằng `.`, **trùng** tên khoá registry và tham số `connectNative`. `path` tuyệt đối, không dấu nháy, không `\` cuối. `allowed_origins` không hỗ trợ wildcard, mỗi origin kết thúc bằng `/`.

| Trình duyệt | Khoá (giá trị `(Default)` = đường dẫn file JSON, **không** phải `launcher.cmd`) |
|---|---|
| Chrome | `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.readaloudlite.host` |
| Edge | `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.readaloudlite.host` |
| Chromium | `HKCU\Software\Chromium\NativeMessagingHosts\com.readaloudlite.host` |
| Brave | `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.readaloudlite.host` |

```powershell
$name = "com.readaloudlite.host"
$manifest = "$env:LOCALAPPDATA\ReadAloudLite\native\$name.json"
@(@{Exe="C:\Program Files\Google\Chrome\Application\chrome.exe"; Root="HKCU:\Software\Google\Chrome\NativeMessagingHosts"},
  @{Exe="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"; Root="HKCU:\Software\Microsoft\Edge\NativeMessagingHosts"}) |
ForEach-Object {
  if (-not (Test-Path $_.Exe)) { "skip (không có): $($_.Exe)"; return }
  New-Item -Path "$($_.Root)\$name" -Force | Out-Null
  Set-ItemProperty -Path "$($_.Root)\$name" -Name "(Default)" -Value $manifest; "installed: $($_.Root)\$name"
}
```

Gỡ: `Remove-Item "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$name" -Recurse -Force` (lặp cho từng khoá) rồi `Remove-Item "$env:LOCALAPPDATA\ReadAloudLite" -Recurse -Force`. Kiểm tra: `reg query "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.readaloudlite.host" /ve`.

**Tìm trình duyệt trên máy này** — đã chạy, kết quả: chỉ có `msedge.exe` ở `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`; không có `App Paths\chrome.exe`, không có `Google\Chrome\Application\chrome.exe`. **E2E phải chạy trên Edge trước**; cài Chrome là điều kiện cần nếu muốn test Chrome.

```powershell
@("HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
  "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe",
  "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe") | ForEach-Object {
  if (Test-Path $_) { "$_ -> " + (Get-ItemProperty $_)."(default)" } else { "$_ -> (không có)" } }
```

**"Specified native messaging host not found"** — nguyên nhân theo thứ tự hay gặp: (1) khoá ở `HKLM` thay vì `HKCU`; (2) `(Default)` sai chính tả / trỏ `.cmd` / còn `\` cuối; (3) `name` trong JSON khác tên khoá; (4) JSON không parse được (BOM, comment, dấu phẩy cuối) — Chrome bỏ qua im lặng; (5) tên có chữ hoa hoặc bắt đầu bằng `nativeMessaging`; (6) cài cho Chrome nhưng máy chỉ có Edge.

## 6. Phía extension

```json
{ "permissions": ["storage", "offscreen", "nativeMessaging"], "minimum_chrome_version": "116" }
```

Reason offscreen giữ `AUDIO_PLAYBACK` (không cần `WORKERS`). ⚠️ Test hiện tại `tests/extension.test.js` khẳng định permissions **đúng bằng** `[offscreen, storage]` ⇒ sẽ fail khi thêm quyền; tester phải cập nhật test trong cùng task.

Dùng `connectNative`, **không** `sendNativeMessage` (cái sau mở tiến trình mới mỗi message ⇒ nạp lại 581 MB mỗi lần):

```js
const HOST_NAME = 'com.readaloudlite.host';
let port = chrome.runtime.connectNative(HOST_NAME);
port.onMessage.addListener(routeFromHost);
port.onDisconnect.addListener(() => {
  const err = chrome.runtime.lastError?.message || '';
  port = null;
  if (/not found|forbidden/i.test(err)) return disableNative(err);   // §3 crash/restart
  scheduleReconnect();
});
port.postMessage({ type: 'ping', request_id: crypto.randomUUID() });
```

Một port duy nhất cho cả phiên; khi Chrome đóng offscreen document (~30 s sau hết audio) host thoát theo EOF, lần sau mở lại port và nạp lại model từ đĩa. `cần xác minh khi implement`: `chrome.runtime.connectNative` có khả dụng trong **offscreen document** hay không — nếu không, **Plan B**: service worker giữ port và chuyển tiếp frame base64 sang offscreen (offscreen chỉ còn AudioContext + `SpeechPlayer`); phía host không đổi.

| Tình huống | Hành vi |
|---|---|
| `not found` (host chưa cài) | toast "Chưa cài bộ đọc VieNeu" + đọc bằng giọng hệ điều hành ngay, không hỏi lại trong phiên |
| `forbidden` | sai `allowed_origins`/ID → toast hướng dẫn chạy lại `install.ps1` |
| host chết giữa câu | giữ chunk đã phát, bỏ câu dở, reconnect 5 lần, vẫn lỗi → fallback OS voice |
| `MODEL_MISSING`/`VOICES_MISSING` | toast nêu **đúng đường dẫn** thiếu; không tự tải |
| `LICENSE_REFUSED` | toast "Model yêu cầu cấp phép phi thương mại" — **không** có nút bypass |
| frame đầu > 60 s | huỷ request + `stop`, toast timeout |

Popup: khi engine = native, gọi `list_voices` để render **25 `<option>`** (mặc định `Adam bựa`), **ẩn** nút "Tải giọng"/progress 63 MB. `voiceOrDefault()` và `DEFAULTS.voiceId` phải chấp nhận id **không có trong `PIPER_VOICES`** cho nhánh native, nếu không mọi lựa chọn bị ghi đè về giọng Piper. Luồng đọc giữ nguyên: `mouseup` → nút "🔊 Đọc" → `tts/speak` → watchdog 35 s; `Esc`/Dừng → `tts/stop` → host `stop` + `SpeechPlayer.stop()`. Đổi giọng giữa lúc đọc = `stop` cũ + `speak` mới.

## 7. Bố cục đóng gói

```
install/readaloud-lite/
  extension/        # chính là projects/reader-extension (load unpacked) hoặc .crx đã ký
  host/             # host.py, tts_engine.py, launcher.cmd, requirements.txt, README.md
  install.ps1       # kiểm tra venv → copy host → ghi manifest → set registry
  uninstall.ps1     # xoá registry + %LOCALAPPDATA%\ReadAloudLite
  README.md
```

Zip phát hành `readaloud-lite-<version>.zip` chứa nguyên cây trên. **Không** đóng gói model, `voices.json`, venv, `tests/`, `.scratch/`. Nâng cấp: chạy lại `install.ps1` (copy đè `%LOCALAPPDATA%\ReadAloudLite\host`) → **Reload** card extension → mở lại tab. **Đường dẫn registry không đổi** giữa các bản nên không cần gỡ trước. Host cũ giữ RAM tới khi port đóng; nếu còn: `Get-Process python | ? { $_.Path -like '*\.venvs\tts\*' } | Stop-Process`. Host trả `protocol: 1`; extension từ chối `protocol` khác ⇒ "cài lại host".

## 8. Cài đặt (happy path)

1. ```powershell
   $dst = "$env:LOCALAPPDATA\ReadAloudLite\host"; $nat = "$env:LOCALAPPDATA\ReadAloudLite\native"
   New-Item -ItemType Directory -Force -Path $dst, $nat | Out-Null; Copy-Item ".\host\*" $dst -Force
   ```
2. Chạy kiểm tra §2 → phải ra `vieneu 3.8.5` và `voices: 25`; sửa `READALOUD_PY` / `READALOUD_MODEL` / `READALOUD_VOICES` trong `launcher.cmd` nếu máy khác.
3. Chạy tay host một lần (bắt lỗi sớm, không qua Chrome): `$env:PYTHONUTF8="1"` rồi `& "F:\source\reup\client\.venvs\tts\Scripts\python.exe" "$env:LOCALAPPDATA\ReadAloudLite\host\host.py"`, gõ `{"type":"ping","request_id":"t1"}` + Enter (Ctrl+Z Enter để EOF). Kỳ vọng một khung `pong` — ký tự lạ trong console là bình thường vì protocol là binary.
4. Lấy `$id` bằng §5, ghi manifest **không BOM**:
   ```powershell
   $json = @{ name = $name; description = "Read Aloud Lite - TTS host (vieneu, chay cuc bo)"
     path = "$env:LOCALAPPDATA\ReadAloudLite\host\launcher.cmd"; type = "stdio"
     allowed_origins = @("chrome-extension://$id/") } | ConvertTo-Json -Depth 4
   [IO.File]::WriteAllText("$env:LOCALAPPDATA\ReadAloudLite\native\$name.json", $json, (New-Object Text.UTF8Encoding($false)))
   ```
5. Set registry bằng snippet §5 (chỉ trình duyệt thực có trên máy).
6. `edge://extensions` hoặc `chrome://extensions` → Developer mode → **Load unpacked** → `install\readaloud-lite\extension` (hoặc **Reload**).
7. Popup: **25 giọng**, mặc định `Adam bựa`, không còn nút "Tải giọng".
8. Bôi đen một câu → **🔊 Đọc**. Lần đầu host nạp model ~581 MB: ngân sách mục tiêu ≤ 8 s tới âm đầu tiên (`cần xác minh khi implement`). Các câu sau: mục tiêu 0,6–1,2 s cho câu 60–90 ký tự.
9. Sau ~30 s im lặng Chrome đóng offscreen, host thoát theo EOF; lần đọc kế nạp lại model từ đĩa (không mạng) — đo lại thời gian "ấm" này.

## 9. Xử lý sự cố

| # | Triệu chứng | Nguyên nhân | Cách xử lý |
|---|---|---|---|
| 1 | `Specified native messaging host not found.` | thiếu khoá `HKCU`, sai tên, hoặc chỉ cài cho Chrome khi đang dùng Edge | chạy lại snippet §5 đúng trình duyệt; `reg query` |
| 2 | `Access ... is forbidden.` | `allowed_origins` không khớp ID thật | tính lại ID từ `key` (§5) rồi ghi lại manifest host |
| 3 | Chrome im lặng bỏ qua host | manifest có BOM / comment / dấu phẩy cuối | ghi lại bằng `UTF8Encoding($false)`; `ConvertFrom-Json` để validate |
| 4 | Not found dù khoá đã có | `(Default)` trỏ `launcher.cmd` thay vì JSON, hoặc còn `\` cuối | trỏ đúng file `.json`, không nháy, không `\` cuối |
| 5 | `MODEL_MISSING` | `READALOUD_MODEL` sai, ổ `F:` chưa mount | `Test-Path`; `host.log` ghi đường dẫn đã dùng |
| 6 | `VOICES_MISSING` / list rỗng | `%APPDATA%` của user khác, file hỏng | `Test-Path "$env:APPDATA\CVSS\voices\voices.json"`; phải UTF-8, `schema: 2` |
| 7 | Tên giọng méo / `UnicodeEncodeError` | thiếu `PYTHONUTF8=1`, đọc file bằng locale | launcher đã set; đọc bằng `encoding="utf-8-sig"` |
| 8 | `LICENSE_REFUSED` | cổng `ALLOW_NONCOMMERCIAL` chưa được chấp nhận | dùng bản model người dùng đã cấp phép; **không** bypass |
| 9 | Host thoát ngay | EOF do Chrome đóng port; `python.exe` sai đường dẫn; lỗi cú pháp | xem `host.log`; chạy tay bước §8.3 để thấy traceback |
| 10 | `ok:true` nhưng không có tiếng | AudioContext bị chặn autoplay / offscreen đóng sớm | click lại (user gesture); giữ keep-alive như `offscreen.js` |
| 11 | Tiếng rè / chipmunk / sai tốc độ | bơm Int16 như float, hoặc hardcode sample rate ≠ 48000 | `decodeAudioData(wav)` hoặc chia 32768; **luôn** dùng `sample_rate` host trả |
| 12 | Không ngắt nghỉ ở `,` `.` `?` | gửi cả đoạn trong một câu, hoặc model không nhận dấu | cắt theo dấu câu trước khi synthesize; log chỉ ghi độ dài, không ghi nội dung |
| 13 | SmartScreen/antivirus chặn `launcher.cmd` | Mark-of-the-Web trên file mới tải | `Unblock-File`; loại trừ `%LOCALAPPDATA%\ReadAloudLite` |
| 14 | `%1 is not a valid Win32 application` | `path` trỏ `.py`, hoặc Python 32-bit | `path` phải `.cmd`/`.exe`; kiểm tra `python -c "import struct;print(struct.calcsize('P')*8)"` → `64` |
| 15 | `BAD_FRAME` ngay sau ping | stdout bị redirect ra file/log; text mode dịch `\n`→`\r\n` | bỏ mọi `>`/`2>&1`; `msvcrt.setmode(O_BINARY)` |
| 16 | Chạy trên Edge OK, Chrome lỗi | ID khác vì thiếu `key`, hoặc khoá Chrome chưa tạo | thêm `key`; tạo cả hai khoá registry |
| 17 | Đọc xong vẫn giữ ~600 MB RAM | port chưa đóng, offscreen còn sống | bình thường; hoặc `Stop-Process` python của venv |

## 10. Bảo mật & quyền riêng tư

- **Văn bản không rời máy.** Không HTTP, không telemetry, không API key; host chỉ đọc đĩa cục bộ và ghi `%LOCALAPPDATA%`.
- **Không nối text vào shell**: text chỉ đi trong JSON, truyền như tham số Python; cấm `os.system`, `subprocess(shell=True)`, cấm dựng đường dẫn file từ text người dùng.
- **Trần kích thước**: `content.js` cắt 50.000 ký tự; host thêm trần **20.000 ký tự/`speak`** (`TOO_LONG`) và **120 ký tự/câu** để trang độc hại không đẩy payload khổng lồ vào RAM.
- **Log không chứa nội dung**: chỉ `request_id`, `len(text)`, `voice_id`, thời gian, mã lỗi; mọi log/notification đi qua `redact()`, không ghi token/secret.
- **Model + giọng là bản sao cục bộ của người dùng**: **không** đóng gói lại, không upload, không chia sẻ. Model có cổng `ALLOW_NONCOMMERCIAL` — host chỉ dùng, không vô hiệu hoá.
- Bề mặt: chạy quyền user, không mở cổng mạng, registry ở `HKCU` nên không ảnh hưởng user khác.

## 11. Checklist E2E thủ công

- [ ] Load unpacked `install\readaloud-lite\extension`; `edge://extensions` không báo lỗi.
- [ ] Popup hiện **25 giọng**, mặc định `Adam bựa`, không có nút "Tải giọng".
- [ ] `host.log` có dòng `host start`; `ping` trả `protocol: 1`.
- [ ] Bôi đen đoạn văn → nút "🔊 Đọc" hiện đúng chỗ con trỏ.
- [ ] Nghe **Adam bựa** và **Hải Đăng** — hai giọng khác nhau rõ rệt.
- [ ] Ngắt nghỉ đúng ở `,` `.` `?` `!` (không đọc liền một hơi).
- [ ] "⏹ Dừng đọc" và `Esc` tắt tiếng < 300 ms.
- [ ] Đổi giọng **giữa lúc đang đọc** → audio cũ dừng, giọng mới đọc tiếp câu kế.
- [ ] Bài > 2.000 ký tự: liên tục, không rơi/lặp câu, RAM ổn định.
- [ ] Đọc lại cùng câu → nhanh hơn rõ rệt (cache theo câu).
- [ ] Kill host giữa lúc đọc → toast lỗi + fallback OS voice, UI không treo, watchdog không bắn nhầm.
- [ ] Chạy `uninstall.ps1` rồi đọc lại → toast "Chưa cài bộ đọc VieNeu", vẫn có tiếng bằng giọng OS.
- [ ] Reload extension khi host đang chạy → host cũ thoát, port mới chạy, không có python mồ côi.
- [ ] Sau ~35 s im lặng: `Get-Process python` không còn tiến trình host (EOF hoạt động).

## 12. Cần xác minh khi implement

1. Chữ ký thật của `Vieneu`/`factory` (package chỉ export `Vieneu`, `factory`) và tên cờ `ALLOW_NONCOMMERCIAL`.
2. `chrome.runtime.connectNative` có khả dụng trong **offscreen document** MV3 (nếu không → Plan B §6).
3. Chrome/Edge trên Windows có nhận `launcher.cmd` làm `path` hay bắt buộc `.exe`.
4. `pythonw.exe` có giữ `sys.stdout` hợp lệ khi spawn không console.
5. Thời gian nạp model **lạnh**/**ấm**, độ trễ mỗi câu (để chốt timeout §3), và giới hạn 1 MB host→browser trên bản trình duyệt thực tế (đo bằng frame ~900 KB).
