# Native messaging host — đóng gói & cài đặt

Backend TTS cho extension Chrome MV3 **Read Aloud Lite** (repo `reader-extension`; thư mục gốc chứa `manifest.json`). Quyết định kiến trúc: **phương án B — native messaging host**; nút nổi "🔊 Đọc" giữ nguyên, engine là **stack VieNeu cục bộ của người dùng**, không phải Piper WASM. Tài liệu này là thiết kế + hướng dẫn cài. Bản triển khai thực tế ở `host/` — xem **§0 “Đã triển khai”** và **§12 “Trạng thái xác minh”** cho các chỗ đã đo và các chỗ còn phải kiểm bằng E2E Edge. Máy chưa có gì: đi [`setup.md`](setup.md) §0–§4 trước (tải mã nguồn, Python/venv, model, `voices.json`).

## 0. Đã triển khai (implemented as)

Tài liệu này là **nguồn sự thật duy nhất** về protocol; phần dưới mô tả thiết kế, còn đây là những chỗ bản triển khai thực tế nói rõ hơn (đã chạy và đo trên máy này):

| Hạng mục | Đã làm |
|---|---|
| Code host | `host/` (không phải `install/readaloud-lite/host/`): `host.py`, `tts_engine.py`, `_smoke.py`, `install.ps1`, `uninstall.ps1`, `manifest.template.json`, `requirements.txt`, `README.md`. **`launcher.cmd` không nằm trong repo** — `install.ps1` sinh ra nó ở `%LOCALAPPDATA%\ReadAloudLite\host\` (đã `gitignore`) |
| Bootstrap 1 lệnh | `scripts/bootstrap.ps1`: máy trắng chạy một lệnh (không admin) → tự cài Python 3.11 64-bit per-user (winget, fallback python.org installer silent), tạo venv `%LOCALAPPDATA%\ReadAloudLite\venv` + `pip install -r host\requirements.txt`, tải model bằng `snapshot_download` (`pnnbao-ump/VieNeu-TTS-v3-Turbo` chỉ `allow_patterns=['onnx_update/*']` + `OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX`), sinh `voices.json` từ `vieneu` nếu thiếu (không ghi đè), chạy `host\install.ps1` + `_smoke.py`; `-Mode auto|install|update`, `-WhatIf`, `-Offline`, `-SkipModel`, `-NoKill`, `-Verbose` |
| Cắt câu | Chỉ cắt tại dấu câu thật (`.!?…`, `,;:—–`) và xuống dòng, giữ nguyên dấu câu; **không** cắt theo số ký tự (câu dài không dấu vẫn tổng hợp liền mạch). Tách mệnh đề tại `,;:—–` (mỗi mệnh đề một model call + 150 ms) là **chủ ý**. `tts_engine.infer_max_chars()` (`max(2048, len*20+512)`) đủ rộng để VieNeu không tự chia chunk sau normalize (số/ngày/từ viết tắt) và chèn `.`/silence ở chỗ không có dấu câu |
| Chặn kích thước | mỗi `audio_b64` **< 800 000 ký tự**; câu nào vượt thì cắt **PCM** thành các frame liên tiếp (không tổng hợp lại từng nửa) |
| Snapshot model | resolve bằng **glob** (`snapshots\*\onnx_update`, codec `snapshots\*`), truyền tường minh `onnx_dir`, `codec_dir`, `backbone_repo`; `HF_HOME` trỏ về thư mục model + `HF_HUB_OFFLINE=1` **do host tự set** (`_prepare_env`), launcher chỉ set lại cho chắc |
| Khởi động | `prewarm_imports()` chạy trên **main thread** trước khi spawn thread nào (numpy/soundfile/huggingface_hub): nạp native module lần đầu trong worker từng bị treo trong `LoadLibrary` trên máy này |
| Threading | main thread chỉ đọc frame + trả lời `ping`/`status`/`stop`; **một** worker sở hữu model và ghi frame audio |
| Guard nạp model | **120 s** → host ghi log và `os._exit(1)` để trình duyệt spawn tiến trình mới (không để treo im lặng) |
| Timeout | 120 s/câu (`TIMEOUT`); `BUSY` **không** được dùng (single slot, `speak` mới thay `speak` cũ) |
| `audio_path` | **không triển khai** (chỉ có `audio_b64`) |
| Giọng | 25 preset đọc từ `voices.json` (`utf-8-sig`), đối chiếu với preset của package, mặc định `Adam bựa`, mọi entry `offline: true` |
| Cache | LRU 64 câu / 128 MB, khoá `(voice_id, text)` — **không** có speed trong khoá |
| Preload | bật/tắt trong popup (`preload`), mặc định bật: host + model được warm ngay khi trình duyệt khởi động |
| Đo được | `ping` 128 ms (gồm 0,08 s prewarm), `list_voices` 4 ms, `warm` 0 ms, nạp model 1,78–1,92 s (OS cache nóng) / 6,2 s lần đầu, frame đầu 0,38 s khi ấm, 0,4–0,9 s/câu, `stop` 0,0 ms, EOF 64 ms |

## 1. Kiến trúc

```
[trang web] content.js ──sendMessage{target:"background",type:"tts/speak"}──┐
                                                                           ▼
                  background.js (service worker) · chủ sở hữu settings (chrome.storage.sync)
                  · ensure offscreen document · gắn snapshot settings · relay event về UI
                                                                           ▼
                  offscreen.html/.js · AudioContext + SpeechPlayer (hàng đợi gapless)
                  → nhận frame {seq,audio_b64} từ background (MSG.NATIVE_FRAME) → decode WAV 48 kHz → AudioBuffer → fallback speechSynthesis
                                                                           │
                  background.js (service worker) → chrome.runtime.connectNative("com.readaloudlite.host")
                       stdio: 4-byte LE length + UTF-8 JSON               ▼
                  launcher.cmd (install.ps1 sinh ra) → python.exe host.py · cắt câu · WAV 16-bit mono 48 kHz · log ra file ▼
                  vieneu 3.8.5 + onnxruntime 1.32.0 (venv của người dùng — installer tự dò)
                  model: -ModelDir / READALOUD_MODEL / HF_HOME / %LOCALAPPDATA%\ReadAloudLite\models (~581 MB)
                  voices %APPDATA%\CVSS\voices\voices.json (mặc định "Adam bựa")
```

| Trạng thái | Chủ sở hữu duy nhất | Ghi chú |
|---|---|---|
| `isEnabled`, `engine`, `voiceId`, `rate` | `background.js` (`chrome.storage.sync`) | offscreen không có `chrome.storage` |
| Port native | `background.js` | sống cùng service worker và giữ SW + host sống (Chrome 105+); offscreen có thể bị đóng sau ~30 s rồi được tạo lại |
| AudioContext, hàng đợi phát, fallback OS | `offscreen.js` | nhận `MSG.NATIVE_FRAME` từ background, không gọi `connectNative` |
| Tiến trình host, model, danh sách giọng, cache câu | `host.py` | host không biết tab, không đọc storage |
| Nút Đọc/Dừng, toast, watchdog 35 s | `content.js` | không tổng hợp, không giữ model |
| UI chọn giọng/tốc độ | `popup.js` | chỉ ghi settings qua background |

## 2. Điều kiện tiên quyết

| Hạng mục | Giá trị / cách installer dò (không hardcode) |
|---|---|
| OS | Windows 10/11 64-bit (không WSL/ARM32) |
| Trình duyệt | Chromium **116+**; máy dev **chỉ có Edge**: `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` — **Chrome chưa cài** (§5.5) |
| Python | `-PythonPath` → `$env:READALOUD_PY` → `%LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe` → `python`/`python3` trên PATH; cần **3.11 64-bit** với gói của venv TTS (PATH chỉ là phương án cuối; chỉ nhận `python.exe` thật — alias Microsoft Store 0 byte và shim `.cmd`/`.bat` bị bỏ qua) |
| Thư viện | `vieneu 3.8.5`, `onnxruntime 1.32.0`, `soundfile 0.14.0`, `librosa 0.11.0` (installer chỉ cảnh báo nếu thiếu) |
| Model | `-ModelDir` → `$env:READALOUD_MODEL` → `$env:HF_HOME` → `%LOCALAPPDATA%\ReadAloudLite\models` — **~581 MB** trên đĩa (~600 MB nominal: tokenizer ~88 + backbone ~415 + denoiser ~42 + heads ~52) |
| Giọng | `-VoicesFile` → `$env:READALOUD_VOICES` → `%APPDATA%\CVSS\voices\voices.json` — **25 giọng**, schema 2, `model: vieneu-v3-turbo`, mặc định `Adam bựa`, 48 kHz, speed 1.0 |
| Dung lượng | **~650 MB** cho `%LOCALAPPDATA%\ReadAloudLite` + model; venv sẵn có ~612 MB (không copy vào gói) |
| Quyền | ghi `HKCU` — **không cần admin** |

```powershell
$env:PYTHONUTF8 = "1"
# installer tự dò; nếu muốn ép một venv cụ thể:
$Py = if ($env:READALOUD_PY) { $env:READALOUD_PY } else { (Get-Command python -CommandType Application).Source }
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
# host/_smoke.py — chạy: python _smoke.py  (đã triển khai, không còn là mẫu)
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tts_engine import DEFAULT_VOICE, TtsEngine, split_sentences

engine = TtsEngine()                 # READALOUD_MODEL / READALOUD_VOICES (hoặc env)
engine.load()                        # 1,8–6,2 s trên máy này
sentence, pause = split_sentences("Xin chào, đây là bài kiểm tra giọng đọc.")[0]
wav = next(iter(engine.sentence_frames(sentence, pause, DEFAULT_VOICE)))
open(os.path.join(os.environ["TEMP"], "t2s_smoke.wav"), "wb").write(wav)
```

Kỳ vọng `%TEMP%\t2s_smoke.wav` nghe được ở `48000 Hz` (PCM 16-bit mono). Chữ ký đã xác minh trên máy này: `from vieneu import Vieneu` là **factory** `Vieneu(mode="v3turbo", **kwargs)` trả về object có `.sample_rate`, `.list_preset_voices()`, `.infer(text, voice=…, max_chars=…, apply_watermark=…)`; `speed` **không** phải tham số của `infer` (tốc độ do extension áp bằng `playbackRate`).

## 3. Hợp đồng host (stdio protocol)

**Framing.** Mỗi message = **4 byte độ dài little-endian uint32** + **payload UTF-8 JSON**, đúng một message mỗi frame; không newline, không ký tự phân cách. `length == 0` khi đọc = **EOF** ⇒ host `sys.exit(0)` ngay (Chrome đã đóng port). Giới hạn cứng **host → trình duyệt ≤ 1 MB/frame** (tính trên JSON đã encode) ⇒ base64 của 48 kHz/16-bit mono chỉ chứa **~7,5 s** audio, nên câu dài được cắt **PCM** thành nhiều frame liên tiếp và chặn cứng theo kích thước (**mỗi `audio_b64` < 800 000 ký tự**). Chiều ngược lại ta tự đặt trần mềm **256 KB/frame** (Chrome cho tới 4 GB). Host **chỉ ghi frame vào `sys.stdout.buffer`**; log ra file (§4).

```json
{ "type": "ping",        "request_id": "b1" }
{ "type": "list_voices", "request_id": "b2" }
{ "type": "status",      "request_id": "b3" }
{ "type": "speak",       "request_id": "b4", "text": "Xin chào. Câu thứ hai?", "voice_id": "Adam bựa", "speed": 1.0, "sample_rate_hint": 48000 }
{ "type": "stop",        "request_id": "b5" }
```

```json
{ "ok": true, "request_id": "b1", "type": "pong", "protocol": 1, "host_version": "1.1.0", "host_build": "2026-12-16", "python": "3.11.18" }
{ "ok": true, "request_id": "b2", "model": "vieneu-v3-turbo", "sample_rate": 48000, "speed": 1.0,
  "voices": [ { "id": "Adam bựa", "label": "Adam bựa", "default": true }, { "id": "Hải Đăng", "label": "Hải Đăng" } ] }
{ "ok": true, "request_id": "b3", "model_loaded": true, "model_loading": false, "voice_id": "Adam bựa",
  "queue_depth": 0, "sample_rate": 48000, "in_flight": "b4", "host_version": "1.1.0", "host_build": "2026-12-16", "model": "vieneu-v3-turbo" }
{ "ok": true, "request_id": "b4", "seq": 0, "final": false, "sample_rate": 48000, "duration_ms": 1840, "audio_b64": "UklGR..." }
{ "ok": true, "request_id": "b4", "seq": 1, "final": true,  "sample_rate": 48000, "duration_ms": 2210, "audio_b64": "UklGR..." }
{ "ok": true, "request_id": "b4", "done": true }
{ "ok": false, "request_id": "b4", "error": { "code": "CANCELLED", "message": "Đã dừng theo yêu cầu" } }
```

Mọi response có dạng `{ok, request_id, ...}`; audio trả bằng `audio_b64` **hoặc** `audio_path`; `error` chỉ khi `ok:false`, dạng `{code, message}` (`message` tiếng Việt hiển thị được, `code` để lập trình). Mã lỗi: `BAD_FRAME`, `BAD_REQUEST`, `TOO_LONG`, `MODEL_MISSING`, `VOICES_MISSING`, `LICENSE_REFUSED`, `SYNTH_FAILED`, `TIMEOUT`, `CANCELLED`, `UNKNOWN_TYPE`. (`BUSY` có trong bản thiết kế nhưng **không** dùng: chỉ có một slot và `speak` mới thay `speak` cũ.)

- **Chunking:** extension gửi cả khối (≤ 20.000 ký tự, `content.js`); **host cắt câu** theo đúng quy tắc `lib/text.js` (`/(?<=[.!?…])\s+/` rồi `/(?<=[,;:—–])\s+/`) và xuống dòng — **không cắt theo số ký tự**, nên câu dài không dấu câu được tổng hợp trong một lần gọi model. Nếu WAV của một câu vượt 800 000 ký tự base64 thì PCM được chia thành nhiều frame liên tiếp (cùng một lần tổng hợp), không tổng hợp lại. `seq` tăng dần, frame cuối `final:true`, sau đó frame `done`.
- **Single in-flight:** đúng **một** slot tổng hợp. `speak` mới khi đang bận ⇒ huỷ câu đang chạy (như `stop`) rồi phục vụ request mới. Không hàng đợi, không song song.
- **Cancel:** `stop` trả `{ok:true}` trong **< 300 ms** (không chờ engine); request đang chạy kết thúc bằng `{ok:false, code:"CANCELLED"}`. Extension gọi ngay `SpeechPlayer.stop()`.
- **Timeout (đã triển khai):** host chặn **120 s/câu** → `TIMEOUT`, và có **guard 120 s cho lần nạp model** (ghi log rồi `os._exit(1)` để trình duyệt spawn tiến trình sạch). Phía extension: watchdog **35 s** ở `content.js`, được `alive` (5 s/lần) re-arm nên không bắn nhầm trong lúc chờ nạp model.
- **Host crash/restart:** port phát `onDisconnect`; đọc `chrome.runtime.lastError.message` (`"Specified native messaging host not found."`, `"Access to the specified native messaging host is forbidden."`, hoặc rỗng = host chết). Reconnect backoff 250→500→1000→2000→4000 ms (5 lần, ~7,75 s), mỗi lần `ping`. Quá 5 lần ⇒ `nativeUnavailable` cho cả phiên tab, phát `{type:"engine", engine:"system", reason:"native-unavailable"}` và chuyển giọng hệ điều hành. `speak` đang dở phải trả lỗi, không treo.
- **Host orphan:** EOF trên stdin là tín hiệu chính; thêm watchdog 2 s kiểm tra `os.getppid()` đổi ⇒ thoát, tránh tiến trình mồ côi giữ ~600 MB RAM.

**`audio_path` không được triển khai.** Offscreen là extension page, **không `fetch()` được `file:///...`**, và ta không mở thêm HTTP server nội bộ; host chỉ trả `audio_b64`.

## 4. Bố cục implementation của host

```
host/{ host.py, tts_engine.py, _smoke.py, requirements.txt,
       install.ps1, uninstall.ps1, manifest.template.json, README.md }
# launcher.cmd KHÔNG có trong repo: install.ps1 sinh ra (xem .gitignore)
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

- `tts_engine.py`: `load()` lười và khoá bằng `threading.Lock`; `split_sentences(text) -> [(sentence, tail_pause_ms)]` (chỉ cắt theo dấu câu/xuống dòng, không cắt theo số ký tự; phẩy 150 ms, `.!?…` 420 ms, xuống dòng 600 ms); `sentence_frames()` trả WAV 16-bit mono 48 kHz (silence cuối câu đã ghép vào PCM, giới hạn 800 000 ký tự base64/khung, câu dài chia PCM thành nhiều frame); **cache LRU** PCM theo `(voice_id, text)` tối đa 64 câu / 128 MB; đọc `voices.json` với `encoding="utf-8-sig"`; **không** `subprocess`, **không** `os.system`.
- `launcher.cmd` — entry point Chrome gọi, **do `install.ps1` sinh ra** tại `%LOCALAPPDATA%\ReadAloudLite\host\launcher.cmd`. Repo **không** commit file này (`host/launcher.cmd` nằm trong `.gitignore`) vì nó chứa đường dẫn tuyệt đối của đúng máy đã cài; mẫu (giá trị trong `<...>` do installer dò được):

```bat
@echo off
rem Read Aloud Lite - native messaging host launcher.
rem GENERATED by host/install.ps1 from the paths detected on THIS machine.
rem Generated on every install: do not commit it, do not hand-edit it -
rem re-run install.ps1 (with -PythonPath / -ModelDir / -VoicesFile) instead.
setlocal
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONNOUSERSITE=1"
set "READALOUD_PY=<python.exe đã dò>"
set "READALOUD_MODEL=<thư mục HF-cache đã dò>"
set "READALOUD_VOICES=<voices.json đã dò>"
"%READALOUD_PY%" -u "%~dp0host.py"
```

Muốn đổi đường dẫn: chạy lại `install.ps1 -PythonPath ... -ModelDir ... -VoicesFile ...` (hoặc đặt `$env:READALOUD_PY` / `READALOUD_MODEL` / `READALOUD_VOICES` rồi cài lại) — **đừng** sửa tay `launcher.cmd`, lần cài sau sẽ ghi đè.

**Không bao giờ** `>` hay `2>&1` trong launcher — stdout là kênh protocol, log do `host.py` tự ghi. Launcher đã set sẵn `HF_HUB_OFFLINE=1`, `HF_HUB_DISABLE_SYMLINKS_WARNING=1`, `HF_HUB_DISABLE_TELEMETRY=1`, `TRANSFORMERS_OFFLINE=1` (host set lại trong `_prepare_env` nên chạy tay cũng giống). Dùng `python.exe -u`, **không** dùng `pythonw.exe` (nó có thể để `sys.stdout is None`); Chrome spawn host không console nên `launcher.cmd` không nhấp nháy cửa sổ. `.cmd` làm `path` **chưa** được xác minh trên Edge/Chrome thật (⏳ E2E); nếu bị từ chối thì dự phòng: trỏ thẳng `python.exe` với `host.py` ở `argv`.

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
  "path": "C:\\Users\\<ten-ban>\\AppData\\Local\\ReadAloudLite\\host\\launcher.cmd",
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

Reason offscreen giữ `AUDIO_PLAYBACK` (không cần `WORKERS`). `manifest.json` đã thêm `nativeMessaging`, bỏ `wasm-unsafe-eval`/COEP/COOP (không còn WASM). `tests/extension.test.js` đã được cập nhật cùng engine: permissions **đúng bằng** `[storage, offscreen, nativeMessaging]`, CSP chỉ `'self'`, không còn `wasm-unsafe-eval`/COEP/COOP.

Port native sống trong **background.js (service worker)**, KHÔNG phải offscreen document: Chromium chỉ cấp `chrome.runtime` messaging subset cho offscreen, `connectNative` là `undefined` ở đó (đã tái hiện trong E2E). Offscreen nhận frame qua `MSG.NATIVE_FRAME`, gửi `MSG.NATIVE_SPEAK/STOP/VOICES/STATUS`; background giữ một port duy nhất cho cả phiên.

```js
const HOST_NAME = 'com.readaloudlite.host';
let port = chrome.runtime.connectNative(HOST_NAME); // background.js (service worker), không phải offscreen
port.onMessage.addListener(routeFromHost);
port.onDisconnect.addListener(() => {
  const err = chrome.runtime.lastError?.message || '';
  port = null;
  if (/not found|forbidden/i.test(err)) return disableNative(err);   // §3 crash/restart
  scheduleReconnect();
});
port.postMessage({ type: 'ping', request_id: crypto.randomUUID() });
```

Một port duy nhất trong **background.js** cho cả phiên. Với preload bật (mặc định) port native giữ service worker + host sống và model nằm trong RAM; offscreen document có thể bị Chrome đóng sau ~30 s không phát audio nhưng lần đọc sau chỉ tạo lại document và dùng lại host ấm (không nạp model). Với preload tắt, background chủ động đóng offscreen và ngắt port → host thoát theo EOF và lần đọc sau nạp lại model từ đĩa. **Đã xác minh E2E thật (headless Edge 159, 2026-12-13, `npm run test:e2e` PASS):** service worker load → content script inject (isolated world) → bôi đen → nút "Đọc" → host sinh **4 frame** WAV thật (`first_frame=0,37 s`, đọc thứ hai 0,27 s) → UI về idle, không toast lỗi; popup liệt kê **25 giọng**, mặc định **Adam bựa**, chọn "Trúc Ly" được lưu và lần đọc sau dùng đúng giọng. Plan B (port trong service worker) là thiết kế **được dùng**, không phải phương án dự phòng.

| Tình huống | Hành vi |
|---|---|
| `not found` (host chưa cài) | toast "Chưa cài bộ đọc VieNeu" + đọc bằng giọng hệ điều hành ngay, không hỏi lại trong phiên |
| `forbidden` | sai `allowed_origins`/ID → toast hướng dẫn chạy lại `install.ps1` |
| host chết giữa câu | giữ chunk đã phát, bỏ câu dở, reconnect 5 lần, vẫn lỗi → fallback OS voice |
| `MODEL_MISSING`/`VOICES_MISSING` | toast nêu **đúng đường dẫn** thiếu; không tự tải |
| `LICENSE_REFUSED` | toast "Model yêu cầu cấp phép phi thương mại" — **không** có nút bypass |
| host không gửi `alive`/frame trong 35 s | content watchdog huỷ request + toast; host tự `TIMEOUT` **120 s/câu** |

Popup: gọi `tts/voices` → host `list_voices` để render **25 `<option>`** (nhãn kèm `· offline`), mặc định `Adam bựa`; nút "Tải giọng"/progress 63 MB đã bị xoá cùng engine Piper. `voiceOrDefault()` chấp nhận **mọi** id không rỗng (chỉ rỗng mới rơi về `Adam bựa`), vì danh sách giọng do host quyết định; `PIPER_VOICES` không còn tồn tại. Popup còn có checkbox **"Nạp sẵn VieNeu khi mở trình duyệt"** (`preload`, mặc định bật, kèm ghi chú RAM 600–900 MB). Luồng đọc giữ nguyên: `mouseup` → nút "🔊 Đọc" → `tts/speak` → watchdog 35 s; `Esc`/Dừng → `tts/stop` → host `stop` + `SpeechPlayer.stop()`. Đổi giọng giữa lúc đọc = `stop` cũ + `speak` mới.

## 7. Bố cục đóng gói

```
reader-extension/                  # thư mục gốc repo: extension (load unpacked) hoặc .crx đã ký
  manifest.json, background.js, content.js, popup.*, offscreen.*
  lib/                               # constants.js, native.js, text.js, playback.js
  host/                              # host.py, tts_engine.py, _smoke.py,
                                     # requirements.txt, README.md
  host/install.ps1                   # dò Python/model/voices → copy host → SINH launcher.cmd
                                     # → ghi manifest → set registry
  host/uninstall.ps1                 # xoá registry + thư mục cài (mặc định %LOCALAPPDATA%\ReadAloudLite)
  host/manifest.template.json        # mẫu manifest native (install.ps1 ghi manifest trực tiếp)
```

Zip phát hành `readaloud-lite-<version>.zip` chứa nguyên cây trên. **Không** đóng gói model, `voices.json`, venv, `tests/`, `.scratch/`, và **không** đóng gói `host/launcher.cmd` (file đó sinh ra lúc cài, đã `gitignore`). **Máy mới / cập nhật code `host/` (merge/pull repo KHÔNG tự cập nhật host đã cài):** native manifest trỏ `%LOCALAPPDATA%\ReadAloudLite\host\launcher.cmd`, nên dùng **một lệnh** idempotent, không admin: `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1` (từ thư mục gốc repo). `-Mode auto` (mặc định) chọn `install` khi chưa có `launcher.cmd` (tự cài Python 3.11 64-bit per-user qua winget/fallback python.org, tạo venv + packages, tải 2 snapshot model đúng `allow_patterns=['onnx_update/*']` cho backbone, sinh `voices.json` từ `vieneu` nếu thiếu — không ghi đè file đã có, chạy `host\install.ps1` + `_smoke.py`) và chọn `update` khi đã có `launcher.cmd`. Luồng update đọc `PythonPath`/`ModelDir`/`VoicesFile` từ `launcher.cmd` hiện có, **kiểm tra và sửa** đường dẫn sai/thiếu (Python không import được packages, model dir không tồn tại → dùng tham số/auto-detect) rồi gọi `scripts\update-host.ps1`: chạy `host\install.ps1` (copy host + sinh lại launcher), dừng **đúng** tiến trình python host có command line `ReadAloudLite\host\host.py` (không kill python lạ), rồi chạy `host\_smoke.py` bản đã cài. Hỗ trợ `-WhatIf` (xem trước, không tải/cài/ghi gì), `-Offline` (chỉ kiểm tra model, fail rõ nếu thiếu), `-SkipModel`, `-NoKill`, `-InstallDir`, `-PythonPath`, `-ModelDir`, `-VoicesFile`, `-Verbose`. `scripts\update-host.ps1` và `host\install.ps1` vẫn là low-level path tương thích CLI cũ (`-PythonPath`/`-ModelDir`/`-VoicesFile`/`-InstallDir`/`-NoKill`/`-WhatIf`). Sau đó **Reload** extension trong `edge://extensions`/`chrome://extensions` và **Reload tab** đang đọc. Khởi động lại trình duyệt/reboot **không** cần chạy script (trình duyệt tự spawn `launcher.cmd` đã cài; host thoát theo EOF); chỉ chạy lại khi code `host/` đổi hoặc popup cảnh báo **Host cũ — cần cập nhật**. Kiểm tra khớp: popup hiển thị `host_version`/`host_build` + trạng thái model, hoặc `(Get-FileHash "$env:LOCALAPPDATA\ReadAloudLite\host\tts_engine.py").Hash` so với `host\tts_engine.py` trong repo. **Đường dẫn registry không đổi** giữa các bản nên không cần gỡ trước. Host trả `protocol: 1` kèm `host_version`/`host_build` (additive) trong `pong` và `status`; extension từ chối `protocol` khác ⇒ "cài lại host", còn host thiếu version hoặc cũ hơn `MIN_HOST_VERSION` trong `lib/constants.js` chỉ bị cảnh báo (popup + toast một lần khi đọc, không chặn đọc).

**Giới hạn normalize của VieNeu:** `10/2025` được sea-g2p/VieNeu đọc thành "mười năm hai nghìn không trăm hai mươi lăm" (và thời lượng vẫn sạch nhờ `infer_max_chars`), nên nghe sai ngày tháng dù không còn ngắt quãng phi logic. Muốn đọc đúng, viết "tháng 10 năm 2025" trong văn bản trước khi gửi host; host **không** tự sửa text.

## 8. Cài đặt (happy path)

`install.ps1` **portable**: script không chứa đường dẫn máy dev nào; mọi đường dẫn được dò lúc cài (hoặc truyền qua tham số / biến môi trường) rồi **sinh** `launcher.cmd` từ kết quả. Chạy từ thư mục gốc repo extension (nơi có `manifest.json`). Trình tự cài từ máy trống (tải Python 3.11, packages, model Hugging Face, tạo `voices.json`): [`setup.md`](setup.md); một lệnh duy nhất là `scripts\bootstrap.ps1` (xem §0 và §8). `install.ps1`/`update-host.ps1` là low-level (không tự tải Python/packages/model/voices).

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\host\install.ps1           # tự dò rồi cài
powershell -NoProfile -ExecutionPolicy Bypass -File .\host\install.ps1 -WhatIf   # chỉ in ra, không ghi gì
```

| Thứ tự dò | Python | Model | Voices |
|---|---|---|---|
| 1 | `-PythonPath` | `-ModelDir` | `-VoicesFile` |
| 2 | `$env:READALOUD_PY` | `$env:READALOUD_MODEL` | `$env:READALOUD_VOICES` |
| 3 | `%LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe` | `$env:HF_HOME` | — |
| 4 | `python` / `python3` trên PATH | `%LOCALAPPDATA%\ReadAloudLite\models` | `%APPDATA%\CVSS\voices\voices.json` |
| Không thấy | **lỗi cứng** + hướng dẫn `uv venv` / `pip install -r host\requirements.txt` (nhắc cả `-PythonPath`) | **cảnh báo** (host trả `MODEL_MISSING`) | **cảnh báo** (host trả `VOICES_MISSING`) |

- **Venv riêng luôn thắng PATH:** PATH `python` thường là interpreter hệ thống không có `vieneu`, nên venv mặc định `%LOCALAPPDATA%\ReadAloudLite\venv` được dò **trước** PATH; PATH chỉ là phương án cuối.
- Chỉ nhận `python.exe` thật: alias 0 byte của Microsoft Store (`%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe`, nó mở Store) và shim `python.cmd`/`.bat` trên PATH đều bị bỏ qua.
- Installer kiểm tra `site-packages` cạnh `python.exe` có `vieneu`, `onnxruntime`, `librosa`, `soundfile` (không chạy subprocess). Thiếu gói thì **cảnh báo to** kèm cách sửa — interpreter lấy từ PATH còn được nhắc tạo venv riêng; installer không bao giờ lặng lẽ coi một python hệ thống là venv TTS.
- Đích cài mặc định `%LOCALAPPDATA%\ReadAloudLite`; `-InstallDir` cho phép cài song song/portable (truyền cùng `-InstallDir` cho `uninstall.ps1`). `uninstall.ps1` chỉ xoá `-InstallDir` khi leaf là `ReadAloudLite` **và** nằm dưới `%LOCALAPPDATA%`; ngoài ra (bản portable ổ khác) phải thêm `-Force`.
- Repo **không** chứa `launcher.cmd` (`host/launcher.cmd` đã `gitignore`); installer là nguồn duy nhất sinh ra nó.

install.ps1 làm: dò 3 đường dẫn → copy `host.py`/`tts_engine.py`/`requirements.txt`/`_smoke.py`/`README.md` → **sinh `launcher.cmd`** → ghi `native\com.readaloudlite.host.json` (không BOM) → set 4 khoá `HKCU` (§5) → `Unblock-File`. Idempotent: chạy lại để nâng cấp. Khi nâng cấp code `host/` đã cài, cách một lệnh là `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1` (hoặc `-Mode update`): nó kiểm tra/sửa đường dẫn trong `launcher.cmd`, rồi gọi `scripts\update-host.ps1` (low-level: đọc lại cấu hình từ `launcher.cmd`, chạy `install.ps1`, dừng đúng host python cũ và chạy `_smoke.py`).

1. Kiểm tra phụ thuộc (§2) → phải ra `vieneu 3.8.5` và `voices: 25`. Nếu sai: chạy lại `install.ps1 -PythonPath ... -ModelDir ... -VoicesFile ...`; **đừng** sửa tay `launcher.cmd` (lần cài sau sẽ ghi đè).
2. Chạy tay host một lần (bắt lỗi sớm, không qua Chrome) — lấy python từ launcher vừa sinh:
   ```powershell
   $env:PYTHONUTF8 = "1"
   $py = (Select-String "$env:LOCALAPPDATA\ReadAloudLite\host\launcher.cmd" -Pattern 'set "READALOUD_PY=(.+)"').Matches[0].Groups[1].Value
   & $py "$env:LOCALAPPDATA\ReadAloudLite\host\host.py"
   ```
   gõ `{"type":"ping","request_id":"t1"}` + Enter (Ctrl+Z Enter để EOF). Kỳ vọng một khung `pong` — ký tự lạ trong console là bình thường vì protocol là binary.
3. `edge://extensions` hoặc `chrome://extensions` → Developer mode → **Load unpacked** → thư mục gốc repo extension (nơi có `manifest.json`; hoặc **Reload**). Manifest + registry đã do `install.ps1` ghi; §5 chỉ để khôi phục thủ công.
4. Popup: **25 giọng**, mặc định `Adam bựa`, không còn nút "Tải giọng".
5. Bôi đen một câu → **🔊 Đọc**. Đo thật: nạp model **1,78–1,92 s** khi OS cache còn nóng, **6,2 s** ở lần đầu trên máy; khung audio đầu tiên **0,38 s** khi host đã ấm và 1,4–3,0 s nếu chính cú bấm phải trả giá nạp model; mỗi câu sau đó 0,4–0,9 s (60–90 ký tự); câu đã cache ~5 ms.
6. **Preload bật (mặc định):** port native trong **background.js** giữ service worker + host sống và model nằm trong RAM (~600–900 MB) — đây là thứ làm cú bấm đầu tiên nhanh. Offscreen document (AudioContext) có thể bị Chrome đóng sau ~30 s không phát audio; lần bấm sau tạo lại document (vài ms) và dùng lại host/model đã ấm, không nạp lại. **Preload tắt:** background chủ động đóng offscreen và ngắt port ⇒ host thoát theo EOF (đo 64 ms) và RAM được trả lại; lần đọc kế nạp lại từ đĩa (không mạng).

## 9. Xử lý sự cố

| # | Triệu chứng | Nguyên nhân | Cách xử lý |
|---|---|---|---|
| 1 | `Specified native messaging host not found.` | thiếu khoá `HKCU`, sai tên, hoặc chỉ cài cho Chrome khi đang dùng Edge | chạy lại snippet §5 đúng trình duyệt; `reg query` |
| 2 | `Access ... is forbidden.` | `allowed_origins` không khớp ID thật | tính lại ID từ `key` (§5) rồi ghi lại manifest host |
| 3 | Chrome im lặng bỏ qua host | manifest có BOM / comment / dấu phẩy cuối | ghi lại bằng `UTF8Encoding($false)`; `ConvertFrom-Json` để validate |
| 4 | Not found dù khoá đã có | `(Default)` trỏ `launcher.cmd` thay vì JSON, hoặc còn `\` cuối | trỏ đúng file `.json`, không nháy, không `\` cuối |
| 5 | `MODEL_MISSING` | `READALOUD_MODEL` / `-ModelDir` sai, hoặc ổ chứa model chưa mount | `Test-Path`; `host.log` ghi đường dẫn đã dùng; chạy lại `install.ps1 -ModelDir ...` |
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
| 18 | Bôi đen **không thấy nút Đọc** ngay sau Load unpacked/Reload | MV3 chỉ tự chạy content script ở tab mới; tab mở trước đó chưa được inject | mở tab mới hoặc F5 tab đang dùng; kiểm chứng bằng `npm.cmd run test:e2e` (dùng tab mới) |
| 19 | `install.ps1` báo "Không tìm thấy python.exe dùng được" | máy mới: chưa có python trên PATH và chưa có venv mặc định | làm theo hướng dẫn in ra: `uv venv "%LOCALAPPDATA%\ReadAloudLite\venv"` + `pip install -r host\requirements.txt`, hoặc `-PythonPath "C:\...\venv\Scripts\python.exe"` |
| 20 | Cài xong nhưng host `ImportError: vieneu` / không ra tiếng | installer dò nhầm `python` trên PATH (không có gói TTS) — xem cảnh báo lúc cài | chạy lại `install.ps1 -PythonPath "C:\...\venv\Scripts\python.exe"` |

## 10. Bảo mật & quyền riêng tư

- **Văn bản không rời máy.** Không HTTP, không telemetry, không API key; host chỉ đọc đĩa cục bộ và ghi `%LOCALAPPDATA%`.
- **Không nối text vào shell**: text chỉ đi trong JSON, truyền như tham số Python; cấm `os.system`, `subprocess(shell=True)`, cấm dựng đường dẫn file từ text người dùng.
- **Trần kích thước**: `content.js` cắt 20.000 ký tự; host thêm trần **20.000 ký tự/`speak`** (`TOO_LONG`) và **< 800 000 ký tự base64/khung** để trang độc hại không đẩy payload khổng lồ vào RAM; câu dài (không cắt theo số ký tự) được chia PCM thành nhiều frame liên tiếp.
- **Log không chứa nội dung**: chỉ `request_id`, `len(text)`, `voice_id`, thời gian, mã lỗi; không ghi nội dung văn bản hay token/secret.
- **Model + giọng là bản sao cục bộ của người dùng**: **không** đóng gói lại, không upload, không chia sẻ. Model có cổng `ALLOW_NONCOMMERCIAL` — host chỉ dùng, không vô hiệu hoá.
- Bề mặt: chạy quyền user, không mở cổng mạng, registry ở `HKCU` nên không ảnh hưởng user khác.

## 11. Checklist E2E thủ công

- [ ] `npm.cmd run test:e2e` PASS (script tự load unpacked Edge, bôi đen, bấm Đọc, kiểm `host.log` có `speak done ... frames>0`, UI về idle, popup 25 giọng).
- [ ] Load unpacked thư mục gốc repo extension (nơi có `manifest.json`); `edge://extensions` không báo lỗi.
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
- [ ] **Preload tắt**: sau khi đọc xong ~30 s (offscreen bị đóng), `Get-Process python` không còn tiến trình host (EOF hoạt động). **Preload bật**: host vẫn sống để giữ model ấm — đúng thiết kế, không phải rò rỉ.
- [ ] **Portable:** không còn đường dẫn máy dev trong file phát hành (`docs/`, `host/`, `README.md`) — chỉ còn trong `tests/` (tester sở hữu); `install.ps1 -WhatIf` trên máy lạ (hoặc với `$env:LOCALAPPDATA` tạm) không ghi gì, chỉ cảnh báo model/voices.
- [ ] Xoá `%LOCALAPPDATA%\ReadAloudLite\host\launcher.cmd` rồi chạy lại `install.ps1` → launcher được sinh lại và host vẫn đọc được (installer là nguồn duy nhất).

## 12. Trạng thái xác minh

| # | Hạng mục | Trạng thái |
|---|---|---|
| 1 | Chữ ký `Vieneu(...)` / `infer(...)` | ✅ đã xác minh: `Vieneu(mode=..., backend="onnx", onnx_dir=..., codec_dir=..., backbone_repo=..., threads=...)`; `infer(text, voice=..., max_chars=..., apply_watermark=False)`; `.sample_rate == 48000` |
| 2 | Cờ `ALLOW_NONCOMMERCIAL` | ⚠️ package `vieneu` **không** có cờ này; host tự cài cổng: đặt `ALLOW_NONCOMMERCIAL=0/false` ⇒ `LICENSE_REFUSED`, không bypass |
| 3 | `chrome.runtime.connectNative` trong **offscreen document** | ✗ **không khả dụng** (undefined) — Plan B đã dùng: port nằm trong **background.js**, offscreen relay qua `MSG.NATIVE_FRAME`; E2E PASS chứng minh luồng đầy đủ |
| 4 | `.cmd` làm `path` của native host | ✅ đã xác minh E2E thật: Edge spawn `launcher.cmd` → `python.exe` → `host.log` có `host start`/`speak done` |
| 5 | `pythonw.exe` giữ `sys.stdout` | ➖ không dùng: launcher gọi `python.exe -u`, Chrome spawn không console nên không có cửa sổ |
| 6 | Thời gian nạp model lạnh/ấm, độ trễ mỗi câu | ✅ đã đo: 1,78–1,92 s (cache nóng) / 6,2 s (lần đầu), 0,38 s frame đầu khi ấm, 0,4–0,9 s/câu |
| 7 | Giới hạn 1 MB host→browser | ✅ an toàn theo thiết kế: mỗi khung < 800 000 ký tự base64 (frame lớn nhất đo được ~340 000) |
| 8 | Nạp native module lần đầu trong worker | ✅ đã gặp lỗi treo thật trong `LoadLibrary` (numpy); sửa bằng `prewarm_imports()` trên main thread |
