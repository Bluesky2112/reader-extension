# Read Aloud Lite — native host (VieNeu v3 Turbo)

Python side of the extension: a **native messaging host** that speaks the Chrome
stdio protocol on one side and drives the user's own local VieNeu stack on the
other. Nothing here is imported by the extension; `install.ps1` copies this
folder to `%LOCALAPPDATA%\ReadAloudLite\host`, **generates** `launcher.cmd` from
the paths it detected, and registers the native manifest.

**Blank machine / first install:** see [`../docs/setup.md`](../docs/setup.md) for
where to download Python 3.11, the TTS packages, the Hugging Face model and how to
create `voices.json` (plus every config flag).

| File | Purpose |
|---|---|
| `host.py` | stdio loop: 4-byte LE length + UTF-8 JSON, threaded router, log, watchdog |
| `tts_engine.py` | lazy VieNeu load, 25-voice catalogue, sentence split, PCM → WAV, RAM LRU + disk PCM cache (`%LOCALAPPDATA%\ReadAloudLite\cache`) |
| `_smoke.py` | standalone synthesis (no protocol) → `%TEMP%\t2s_smoke.wav` |
| `launcher.cmd` | **not in the repo** (`.gitignore`): `install.ps1` generates it at install time with the detected python, model, voices, UTF-8 and offline env |
| `manifest.template.json` | native host manifest sample; `install.ps1` writes the real manifest inline (no template read) |
| `install.ps1` / `uninstall.ps1` | idempotent install / reversible removal (`HKCU`, no admin) |
| `requirements.txt` | packages the user's TTS venv must already have |

## Requirements

On a blank Windows machine, `scripts\bootstrap.ps1` (from the repo root) installs
everything below in one idempotent, per-user command (no admin): Python 3.11
64-bit via winget or the official python.org installer, the default venv +
`pip install -r host\requirements.txt`, the VieNeu/MOSS model snapshots, and
`voices.json` (from `vieneu`) if missing — then runs `host\install.ps1` and
`host\_smoke.py`. `install.ps1` itself still only detects and copies (low-level):
it never downloads a model or installs Python. Nothing is hardcoded: `install.ps1`
detects each path on the machine it runs on. Pass `-PythonPath`, `-ModelDir`,
`-VoicesFile` (or set `READALOUD_PY`, `READALOUD_MODEL`, `READALOUD_VOICES`) to
override.

| Item | Detection order | Notes |
|---|---|---|
| Python | `-PythonPath` → `READALOUD_PY` → `%LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe` → `python`/`python3` on PATH | 3.11, 64-bit; download from <https://www.python.org/downloads/windows/> (Windows installer 64-bit). PATH is the last resort (a dedicated venv wins); only a real `python.exe` is accepted — the 0-byte Microsoft Store alias and `.cmd`/`.bat` shims are skipped. Missing = **hard error** with `uv venv` + `pip install -r host\requirements.txt` instructions |
| Packages | `vieneu 3.8.5`, `onnxruntime 1.32.0`, `soundfile 0.14.0`, `librosa 0.11.0` | installed from PyPI with `pip install -r host\requirements.txt` into the TTS venv. Installer warns loudly (never fails) when `site-packages` next to the detected python lacks them — a PATH interpreter gets an explicit "this is not the TTS venv" hint |
| Model | `-ModelDir` → `READALOUD_MODEL` → `HF_HOME` → `%LOCALAPPDATA%\ReadAloudLite\models` | downloaded from Hugging Face (`pnnbao-ump/VieNeu-TTS-v3-Turbo` + `OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX`, see `docs/setup.md` step 3); HF-cache layout, `hub\` inside, ~581 MB (only the backbone `onnx_update/*` subset ~475 MB + codec ~91 MB — the full backbone repo is ~10 GB and not used). Missing = warning (`MODEL_MISSING`) |
| Voices | `-VoicesFile` → `READALOUD_VOICES` → `%APPDATA%\CVSS\voices\voices.json` | schema 2, 25 names, default `Adam bựa`; create from the installed `vieneu` presets or copy from another machine (`docs/setup.md` step 4). Missing = warning (`VOICES_MISSING`) |
| Rights | — | write access to `HKCU` — **no admin required** |

The model, `voices.json` and the venv are **never** copied into the repo or the
extension: the host reads them from disk on every start.

## Environment

`install.ps1` writes these into the generated `launcher.cmd`; `tts_engine.py`
sets the same defaults itself, so running `python host.py` by hand behaves
identically.

| Variable | Meaning | Default |
|---|---|---|
| `READALOUD_PY` | interpreter that owns the TTS venv | detected: `-PythonPath` / `READALOUD_PY` / `%LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe` / PATH python |
| `READALOUD_MODEL` | folder containing `hub\models--pnnbao-ump--*` | detected: `-ModelDir` / `READALOUD_MODEL` / `HF_HOME` / `%LOCALAPPDATA%\ReadAloudLite\models` |
| `READALOUD_VOICES` | `voices.json` catalogue | `%APPDATA%\CVSS\voices\voices.json` |
| `HF_HOME` | set to `READALOUD_MODEL` when that folder has `hub\` | derived |
| `HF_HUB_OFFLINE` / `TRANSFORMERS_OFFLINE` | no network, ever | `1` |
| `ALLOW_NONCOMMERCIAL` | set to `0`/`false` to refuse the model licence | unset |
| `READALOUD_CACHE_MB` | disk PCM cache cap in MB; `0` disables the disk cache (clear still works); invalid/blank/negative falls back to 256 | `256` |

Model directories are resolved **by glob**, never hardcoded SHAs:

```
<model>\hub\models--pnnbao-ump--VieNeu-TTS-v3-Turbo\snapshots\*\onnx_update
<model>\hub\models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX\snapshots\*
```

`tts_engine.py` passes the resolved `onnx_dir`, `codec_dir` and `backbone_repo`
(=`…\snapshots\<sha>`) into `Vieneu(mode="v3turbo", backend="onnx", threads=4)`
and calls
`infer(text, voice=<id>, max_chars=infer_max_chars(text), max_new_frames=…, apply_watermark=False)`.
`infer_max_chars(text)` is deliberately wide (`max(2048, len(text)*20+512)`):
VieNeu normalises numbers/dates/abbreviations before packing its own chunks, so
a short segment can expand several times; a tight budget made the library split
the segment again and insert `.` + silence where the host had seen no
punctuation.

## Install / uninstall

One-command bootstrap for a new machine (installs Python 3.11 + venv + packages,
downloads the model, creates `voices.json` if missing, installs the host and
smoke-tests it; idempotent, no admin, no machine-specific path):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -WhatIf   # preview only
```

`install.ps1` is the low-level step (detect/copy/generate launcher/registry); it
does not download Python, packages or the model. Run it from the repository root
(the folder with `manifest.json`):

```powershell
powershell -ExecutionPolicy Bypass -File .\host\install.ps1              # auto-detect, no admin
powershell -ExecutionPolicy Bypass -File .\host\install.ps1 -WhatIf      # print only, change nothing
powershell -ExecutionPolicy Bypass -File .\host\uninstall.ps1            # removes keys + %LOCALAPPDATA%\ReadAloudLite
```

> `uninstall.ps1` deletes the whole `%LOCALAPPDATA%\ReadAloudLite` folder, which
> by default also contains `venv\` and `models\`. Keep those outside that folder
> (and pass `-PythonPath` / `-ModelDir`) if you want to preserve them across an
> uninstall — move a model if you like, but do **not** move a venv; create a new
> venv at the new location. `%APPDATA%\CVSS\voices\voices.json` is not touched.

On a machine whose paths differ, pass them instead of editing generated files:

```powershell
.\host\install.ps1 -PythonPath 'C:\venvs\tts\Scripts\python.exe' -ModelDir 'D:\hf\vieneu'
```

`install.ps1` derives the extension ID from the `key` in `manifest.json`
(SHA-256 of the DER key, first 16 bytes → a–p), copies the host, **generates
`launcher.cmd`** from the resolved paths (the repo ships no launcher: it is
`.gitignore`d), writes
`%LOCALAPPDATA%\ReadAloudLite\native\com.readaloudlite.host.json` (no BOM) and
sets `(Default)` of `HKCU\Software\{Google\Chrome|Microsoft\Edge|Chromium|BraveSoftware\Brave-Browser}\NativeMessagingHosts\com.readaloudlite.host`
to that JSON path. Re-running it upgrades in place and regenerates the launcher.
`-InstallDir` (default `%LOCALAPPDATA%\ReadAloudLite`) installs side by side;
pass the same one to `uninstall.ps1`. For safety, `uninstall.ps1` only deletes an
explicit `-InstallDir` whose leaf is named `ReadAloudLite` **and** that lives
under `%LOCALAPPDATA%`; anything else (e.g. a portable install on another drive)
is refused unless `-Force` is given. Add `-Verbose` to `install.ps1` to print
every rejected candidate path and why; `-WhatIf` previews without changing anything.

## Cập nhật / nâng cấp host đã cài

Merge/pull code trong repo **không** tự cập nhật bản host đang cài trong
`%LOCALAPPDATA%\ReadAloudLite\host` — native manifest trỏ vào bản đã copy ở đó,
và tiến trình python đang chạy còn giữ module `tts_engine.py` cũ trong RAM. Sau
khi cập nhật code `host/`, chạy **một lệnh** từ thư mục gốc repo (idempotent,
không cần admin, không in secrets):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1            # auto -> update khi đã cài
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -Mode update -WhatIf   # xem trước
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -Mode update -NoKill   # không dừng host cũ
```

`bootstrap.ps1` đọc `PythonPath`/`ModelDir`/`VoicesFile` từ `launcher.cmd` hiện có, **kiểm tra
và sửa** giá trị hỏng (Python không import được packages hoặc model/voices không tồn tại → dùng
tham số/auto-detect khác) rồi gọi `scripts\update-host.ps1`. Script low-level đó vẫn dùng trực
tiếp được (CLI tương thích cũ):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1 -WhatIf   # xem trước
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1 -NoKill   # không dừng host cũ
```

Script đọc `PythonPath`/`ModelDir`/`VoicesFile` từ `host\launcher.cmd` hiện có (tham số
`-PythonPath`/`-ModelDir`/`-VoicesFile` hoặc biến môi trường `READALOUD_*` khi chưa có
launcher), chạy `host\install.ps1` (copy host + sinh lại `launcher.cmd`), dừng **đúng**
tiến trình python host của ReadAloudLite (lọc command line chứa
`ReadAloudLite\host\host.py`, không đụng python lạ), rồi chạy `host\_smoke.py` bản đã cài
bằng đúng interpreter/env của launcher. Sau đó **Reload** extension và **Reload tab** đang
đọc rồi bôi đen đọc lại.

Khởi động lại trình duyệt/reboot **không** cần chạy script: trình duyệt tự spawn
`launcher.cmd` đã cài (host tự thoát khi port đóng/EOF). Chỉ chạy `bootstrap.ps1` hoặc
`update-host.ps1` khi code `host/` trong repo thay đổi (hoặc popup báo **Host cũ — cần cập
nhật**). Kiểm tra phiên bản: popup hiển thị `host_version`/`host_build` + trạng thái model,
hoặc so `(Get-FileHash "$env:LOCALAPPDATA\ReadAloudLite\host\tts_engine.py").Hash` với
`host\tts_engine.py` trong repo.

## Protocol

Framing: **4-byte little-endian uint32 length + UTF-8 JSON**, one message per
frame; `length == 0` on stdin is EOF and the host exits. Chrome caps
host → browser frames at 1 MB, so every `audio_b64` is kept **< 800 000
characters** (a sentence whose WAV would exceed that is sliced into consecutive
frames at sample boundaries — never re-synthesised in halves).

Requests:

```json
{ "type": "ping",        "request_id": "a1" }
{ "type": "list_voices", "request_id": "a2" }
{ "type": "status",      "request_id": "a3" }
{ "type": "warm",        "request_id": "a4" }
{ "type": "speak",       "request_id": "a5", "text": "…", "voice_id": "Adam bựa", "speed": 1.0 }
{ "type": "stop",        "request_id": "a6" }
{ "type": "cache_stats", "request_id": "a7" }
{ "type": "clear_cache", "request_id": "a8" }
```

Responses:

```json
{ "ok": true, "request_id": "a1", "type": "pong", "protocol": 1, "host_version": "1.1.0",
  "host_build": "2026-12-16", "python": "3.11.18", "model": "vieneu-v3-turbo" }

{ "ok": true, "request_id": "a2", "model": "vieneu-v3-turbo", "sample_rate": 48000,
  "default_voice": "Adam bựa",
  "voices": [ { "id": "Adam bựa", "label": "Adam bựa", "default": true, "offline": true }, … ] }

{ "ok": true, "request_id": "a3", "model_loaded": true, "model_loading": false,
  "voice_id": "Adam bựa", "queue_depth": 0, "in_flight": "a5", "sample_rate": 48000,
  "host_version": "1.1.0", "host_build": "2026-12-16", "model": "vieneu-v3-turbo" }

{ "ok": true, "request_id": "a4", "model_loading": true }        // or model_loaded: true
{ "ok": true, "request_id": "a6", "stopped": true }

{ "ok": true, "request_id": "a7", "cache_bytes": 1048576, "cache_files": 12,
  "cache_max_bytes": 268435456, "cache_enabled": true }
{ "ok": true, "request_id": "a8", "cleared_bytes": 1048576, "cleared_files": 12 }

{ "ok": true, "request_id": "a5", "seq": 0, "final": false, "sample_rate": 48000,
  "duration_ms": 1110, "audio_b64": "UklGR…" }                   // PCM 16-bit mono WAV, 48 kHz
{ "ok": true, "request_id": "a5", "seq": 1, "final": true,  … }
{ "ok": true, "request_id": "a5", "done": true }

{ "ok": false, "request_id": "a5", "error": { "code": "CANCELLED", "message": "Đã dừng theo yêu cầu." } }
```

- **Exactly one** audio frame per sentence (or per size-guard half); `final` is
  `true` only on the last one, immediately followed by `{done:true}`. There is
  no `gap_after_ms`: the pause is already baked into the PCM of the frame that
  ends the sentence.
- **Error codes**: `BAD_FRAME`, `BAD_REQUEST`, `TOO_LONG` (>20 000 chars),
  `MODEL_MISSING`, `VOICES_MISSING`, `LICENSE_REFUSED`, `SYNTH_FAILED`,
  `TIMEOUT`, `CANCELLED`, `UNKNOWN_TYPE`. `message` is displayable Vietnamese.
- **Single in-flight slot.** A new `speak` cancels the running one (its request
  ends silently, no frames); `stop` cancels it with `CANCELLED`. Nothing is
  queued.
- **Threads.** The main thread only reads frames and answers `ping`/`status`/
  `stop`/`cache_stats`/`clear_cache`, so `stop` replies in ~0.0 ms while audio is
  being synthesised. One worker thread owns the model and writes the frames; for
  the duration of one multi-sentence `speak` a daemon producer thread synthesises
  the next sentence (see *Next-sentence pre-synthesis* below). A watchdog exits
  the process if `os.getppid()` changes (orphan guard).
- **Cache protocol (additive, TEXT2SPEAK-18).** `cache_stats` returns the disk
  cache totals/cap/enabled flag; `clear_cache` removes only cache-owned files and
  returns the removed count/bytes. Both are answered on the main thread, never
  touch the model or the active read, and are non-fatal: an unexpected failure
  replies `ok:true` with zeroed values (`cache_enabled:false` for stats) and
  logs only the error type — no new error code is introduced.
- **Timeouts.** 120 s per sentence (`TIMEOUT`), 120 s for the whole model load
  (the host logs and exits so the browser spawns a clean process).
- **Safety.** `import numpy/soundfile` happens on the main thread before any
  worker starts (`prewarm_imports`): a first-time native import inside a worker
  thread wedged inside `LoadLibrary` on this machine. No `subprocess`, no
  `os.system`, no shell, no network; the log stores metadata only — never text.

## Sentence splitting and pauses

`split_sentences(text)` mirrors the extension's old boundaries — after
`.!?…`, after `,;:—–`, and at newlines — but **keeps the punctuation** so the
model can use it for intonation. It never splits at a character count: a long
sentence without punctuation is synthesised in one call so the prosody stays
continuous (the old 90-character soft split made the voice stop/restart
mid-sentence). Splitting a **clause** after `, ; : — –` into its own model call
+ 150 ms tail silence is intentional: that is a real punctuation pause, not the
old no-punctuation interruption bug. Inside a segment, `infer_max_chars()` is
set wide enough that VieNeu's post-normalisation chunker never adds another
`.`/silence. Each sentence is padded with real silence:

| Boundary | Inserted silence |
|---|---|
| `,` `;` `:` `—` `–` | 150 ms |
| `.` `!` `?` `…` | 420 ms |
| newline (paragraph) | 600 ms |

On top of that the model adds its own 150–350 ms tail, so a comma measures as a
~400–500 ms silent run and a full stop as ~760–800 ms in the decoded WAV.

**Known VieNeu limitation — date normalization:** sea-g2p/VieNeu expands
`10/2025` as "mười năm hai nghìn không trăm hai mươi lăm" (reads the month as a
count before the year), so the date can sound wrong even though the timing is
clean. Fixing the wording means rewriting the text (e.g. "tháng 10 năm 2025")
before it reaches the host; the host deliberately does not modify the text.

Synthesised sentences are cached in RAM (LRU, 64 entries / 128 MB, key
`(voice_id, text)`), so re-reading the same passage answers in ~5 ms. Playback
rate is **not** part of the key: the extension applies speed with
`AudioBufferSourceNode.playbackRate`.

## Disk PCM cache (TEXT2SPEAK-18)

Synthesised **raw PCM per sentence** is also persisted so a hit survives a host
restart (and a browser restart):

- **Location:** `%LOCALAPPDATA%\ReadAloudLite\cache\`.
- **File names:** `<sha256-hex>.pcm` — 64 lowercase hex characters plus `.pcm`;
  the name is the hash and **never** contains the sentence text or voice id.
- **Format:** raw little-endian float32 PCM, 48 kHz mono (no WAV header). WAV
  framing and the punctuation tail pause are added later per request.
- **Key:** `sha256` of `version + model + sample rate + voice + sentence text`
  (`CACHE_FORMAT_VERSION`, `DEFAULT_MODEL`, `SAMPLE_RATE`, `voice_id`, `text`,
  joined by NUL). Pause options are not part of the key (pauses are appended
  after the cached PCM in `_pcm_with_pause`) and neither is playback rate (the
  browser applies it).
- **Cap & eviction:** default **256 MB**, overridable with `READALOUD_CACHE_MB`
  (MB; `0` disables the disk cache — no reads/writes, while `clear_cache` still
  empties the directory; blank/invalid/non-finite/negative falls back to 256).
  Each `get()` touches the file mtime; a write that pushes the total over the
  cap evicts the oldest cache-owned `.pcm` files by `st_mtime_ns` (never the
  file just written).
- **Atomic & safe:** writes go to `<hash>.<pid>.tmp` in the cache directory,
  are fsynced best-effort and moved into place with `os.replace`.
- **Non-fatal:** every OS error is swallowed (read miss / skipped write /
  skipped eviction); cache hits are logged with only `voice`, char count and
  audio seconds, failures with only the error type name. No sentence text or
  cache contents ever reach `host.log`.
- **Ceiling check:** a sentence whose PCM exceeds the whole cap is simply not
  written. `cache_stats` and `clear_cache` expose the cache to the popup.
- **Safe clear:** `clear_cache` deletes **only** regular files in the cache
  directory whose names are cache-owned (`<hash>.pcm` or `<hash>.<pid>.tmp`); it
  never recurses, never follows symlinks and never touches subdirectories,
  unrelated files, models, voices or settings.

## Next-sentence pre-synthesis (lookahead prefetch)

Within **one** multi-sentence `speak` request, `host.py`
(`SentencePrefetcher`) runs a daemon producer thread that synthesises sentences
in order while the worker thread sends their frames:

- As soon as the last frame of sentence *k* has been queued, the producer starts
  synthesising sentence *k+1* — in parallel with the worker sending sentence
  *k*'s frame(s) and the browser playing them.
- The queue is bounded (`PREFETCH_MAX_FRAMES = 4`); back-pressure just pauses the
  producer, never reorders frames.
- Sentence 0 is produced immediately with no pre-work, so first-frame latency is
  unchanged. Frames are still emitted only for the active, non-cancelled job and
  `final:true` is still only on the last frame of the last sentence.
- `stop`/cancel discards queued stale frames, stops the producer promptly and
  joins it before the job closes; a new `speak` supersedes the old job as before.
- The 120 s per-sentence watchdog still covers each blocking synthesis step; the
  producer is the only thread touching the watchdog during a job and it is
  joined before the next job can start.

## Verify by hand

```powershell
# 1. Synthesis only (no protocol): same interpreter the launcher uses
#    (the venv that satisfies host\requirements.txt)
$env:PYTHONUTF8 = "1"
$py = (Select-String "$env:LOCALAPPDATA\ReadAloudLite\host\launcher.cmd" -Pattern 'set "READALOUD_PY=(.+)"').Matches[0].Groups[1].Value
& $py host\_smoke.py
# → %TEMP%\t2s_smoke.wav (48 kHz, 16-bit mono)

# 2. Full host, driven by the browser
#    (install first, then read a sentence in Edge; watch the log)
Get-Content "$env:LOCALAPPDATA\ReadAloudLite\host.log" -Tail 20

# 3. Registry
reg query "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.readaloudlite.host" /ve
```

Measured on this machine (Adam bựa, 48 kHz): `ping` 128 ms including the 0.08 s
prewarm, `list_voices` 4 ms, `warm` ack 0 ms, model load 1.8–1.9 s (warm OS
cache) / 6.2 s cold, first audio frame 0.38 s after a warm `speak` and
1.4–3.0 s when the `speak` itself pays for the load, ~0.4–0.9 s per sentence
afterwards, `stop` ack 0.0 ms, EOF exit 64 ms.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| "Specified native messaging host not found" | key missing / `(Default)` points to `launcher.cmd` / manifest has a BOM | re-run `install.ps1`; the value must be the `.json` path |
| "Access … is forbidden" | `allowed_origins` ≠ real extension ID | re-run `install.ps1` after changing `key` in `manifest.json` |
| `MODEL_MISSING` | `READALOUD_MODEL` wrong or the drive is not mounted | `Test-Path`; the log prints the absolute paths used |
| `VOICES_MISSING` | wrong `%APPDATA%`, file not UTF-8, schema ≠ 2 | check `READALOUD_VOICES` |
| `LICENSE_REFUSED` | `ALLOW_NONCOMMERCIAL=0` explicitly | unset it if you are licensed to use the model |
| Host exits immediately | stdin EOF (browser closed the port) or a bad `READALOUD_PY` | read `host.log`; run `_smoke.py` with the same interpreter |
| Weird characters in a console | the protocol is binary, not line-based | ignore it; use a driver script |
| No sound but `ok:true` | AudioContext blocked / offscreen document closed early | click again (user gesture) |
| ~600–900 MB RAM held | the host keeps the model warm by design | turn off "Nạp sẵn VieNeu" in the popup |
