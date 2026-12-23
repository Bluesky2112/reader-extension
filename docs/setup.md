# Bắt đầu: từ máy trống đến câu đầu tiên được đọc

Hướng dẫn này đưa một người **chưa cài gì trên máy** đi từ con số 0 đến **nghe được một câu
tiếng Việt** bằng **Read Aloud Lite** (extension MV3) + **native host VieNeu v3 Turbo** (Python,
chạy cục bộ). Mọi thứ cần tải, tải ở đâu và cấu hình thế nào đều được ghi rõ ở từng bước.

Tổng thời gian ~10 phút (chưa kể thời gian tải model ~581 MB), cần mạng **chỉ** ở bước cài
Python packages và tải model. Không cần quyền admin. Không cần Visual Studio, không cần
`npm install`, không có bước build.

> **Nền tảng:** extension chạy trên Chromium MV3. Bộ cài native host là **PowerShell trên
> Windows** (ghi `HKCU` + sinh `launcher.cmd`). Repo **không** có installer cho macOS/Linux:
> [`native-host-packaging.md`](native-host-packaging.md) mô tả manifest + protocol để người dùng
> tự đăng ký host bằng tay, nhưng **không** chứa bước cài hay registry nào ngoài Windows.

## Quick start — một lệnh cho máy mới (khuyến nghị)

Trên Windows 10/11 64-bit, sau khi tải mã nguồn (bước 1) và đứng ở thư mục gốc repo (nơi có
`manifest.json`), chạy **một lệnh** (không cần admin, mọi thứ per-user trong
`%LOCALAPPDATA%`, `%APPDATA%`, `HKCU`):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1
```

`scripts\bootstrap.ps1` tự làm toàn bộ phần cài đặt (idempotent — chạy lại bỏ qua phần đã có):

1. Dò Python: `-PythonPath` → `$env:READALOUD_PY` →
   `%LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe`; chưa có thì tự cài **Python 3.11
   64-bit** per-user bằng winget (`Python.Python.3.11 --scope user`) hoặc fallback installer
   python.org 64-bit chạy silent per-user. Chỉ nhận `python.exe` thật (bỏ qua alias Microsoft
   Store 0 byte và shim `.cmd`/`.bat`) và kiểm tra import được `vieneu`/`onnxruntime`/`soundfile`/`librosa`.
2. Tạo venv `%LOCALAPPDATA%\ReadAloudLite\venv` nếu chưa có rồi `pip install -r host\requirements.txt`
   (bỏ qua nếu packages đã import được).
3. Tải model VieNeu: `pnnbao-ump/VieNeu-TTS-v3-Turbo` chỉ `onnx_update/*` (~475 MB, **không**
   tải cả repo ~10 GB) + `OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX` vào
   `%LOCALAPPDATA%\ReadAloudLite\models` (hoặc `-ModelDir`/`READALOUD_MODEL`/`HF_HOME`); đủ 2
   nhánh thì bỏ qua hoàn toàn, không gọi mạng.
4. Sinh `voices.json` (25 giọng từ package `vieneu`, schema 2, UTF-8 không BOM) tại
   `%APPDATA%\CVSS\voices\voices.json` nếu chưa có; **không bao giờ ghi đè** file đã có.
5. Chạy `host\install.ps1` với đường dẫn đã resolve rồi chạy `host\_smoke.py` bản đã cài; smoke
   lỗi (exit != 0) là fail rõ ràng.

Sau khi xong: **Reload** extension trong `edge://extensions` / `chrome://extensions` và
**Reload tab** đang đọc (lần đầu mới cần **Load unpacked** thư mục repo). Các bước 0–5 bên dưới
là hướng dẫn thủ công chi tiết (low-level) để hiểu từng thành phần hoặc cài đặt/offline tuỳ chỉnh.

**Cờ thường dùng:**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -WhatIf        # xem trước, không tải/cài/ghi gì
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -Offline       # chỉ kiểm tra model đã đủ, fail rõ nếu thiếu
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -SkipModel     # bỏ bước tải model
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -Mode update    # cập nhật host theo code repo
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -NoKill -Verbose
```

Tham số đường dẫn: `-InstallDir`, `-PythonPath`, `-ModelDir`, `-VoicesFile`. `-Mode auto` (mặc
định) tự chọn `install` khi chưa có `%LOCALAPPDATA%\ReadAloudLite\host\launcher.cmd`, `update`
khi đã cài. **Khi nào update:** mỗi khi code `host/**` thay đổi sau merge/pull, chạy lại chính
lệnh trên (hoặc `-Mode update`) rồi **Reload** extension + **Reload tab**. Update đọc cấu hình
từ `launcher.cmd` hiện có và tự sửa đường dẫn sai/thiếu (Python không có packages, model dir
không tồn tại) bằng tham số hoặc auto-detect. Khởi động lại trình duyệt/reboot **không** cần
chạy script. `scripts\update-host.ps1` vẫn là low-level path tương thích CLI cũ.

## 0. Máy trống cần tải những gì?

| Cần gì | Dùng để làm gì | Tải ở đâu | Bắt buộc? |
|---|---|---|---|
| Windows 10/11 64-bit | Hệ điều hành có PowerShell 5.1+ | Có sẵn trên máy | Bắt buộc |
| Edge hoặc Chrome (Chromium ≥ 116) | Chạy extension | Edge: <https://www.microsoft.com/edge/download> · Chrome: <https://www.google.com/chrome/> (Edge có sẵn trên Windows) | Bắt buộc |
| Mã nguồn extension | Chứa extension + `host\install.ps1` | Git: <https://github.com/Bluesky2112/reader-extension> · ZIP: <https://github.com/Bluesky2112/reader-extension/archive/refs/heads/main.zip> | Bắt buộc |
| Git for Windows | `git clone` + cập nhật repo | <https://git-scm.com/downloads/win> | Khuyến nghị (có thể tải ZIP thay thế) |
| Python 3.11 64-bit | Chạy native host | <https://www.python.org/downloads/windows/> → bản 3.11.x **Windows installer (64-bit)** hoặc để `scripts\bootstrap.ps1` tự cài per-user (winget / installer python.org silent) | Bắt buộc (bootstrap tự lo) |
| Packages TTS | VieNeu + ONNX Runtime + soundfile + librosa | PyPI, cài bằng `pip install -r .\host\requirements.txt` (bước 2) hoặc `scripts\bootstrap.ps1` tự cài | Bắt buộc (bootstrap tự lo) |
| Model VieNeu v3 Turbo + MOSS codec | Tổng hợp giọng 48 kHz | Hugging Face (2 repo, ~581 MB — bước 3; chỉ tải `onnx_update/*` của backbone, **không** tải cả repo ~10 GB) hoặc `scripts\bootstrap.ps1` tự tải | Bắt buộc (bootstrap tự lo) |
| `voices.json` (25 giọng) | Danh sách giọng popup dùng | Tạo từ package `vieneu` đã cài (bước 4) hoặc copy từ máy khác; `scripts\bootstrap.ps1` tự sinh nếu thiếu (không ghi đè file đã có) | Bắt buộc (bootstrap tự lo) |
| Node.js ≥ 22 | **Chỉ** để chạy test / E2E | <https://nodejs.org/en/download/> (LTS ≥ 22) | Chỉ khi phát triển/test |

Ghi chú:

- Không cần cài package nào bằng `npm install`: `package.json` không có dependencies; extension
  là ES module nạp trực tiếp, không build.
- Dung lượng đĩa cần khoảng **~1,2 GB** (model ~581 MB + venv ~612 MB + bản copy host nhỏ).
- Model, `voices.json` và venv **không bao giờ** được copy vào repo hay vào extension: host đọc
  chúng từ đĩa mỗi lần khởi động.
- Không dùng `pip`/`python` của Windows Store: nếu gõ `python` mở Microsoft Store thì hãy cài
  Python từ python.org ở bước 2 và dùng đường dẫn venv đầy đủ.

## 1. Tải mã nguồn extension

Chọn một trong hai cách (cả hai đều ra thư mục gốc repo chứa `manifest.json`):

**Cách A — dùng Git (khuyến nghị, dễ cập nhật):**

```powershell
git clone https://github.com/Bluesky2112/reader-extension.git
cd reader-extension
```

**Cách B — tải ZIP (không cần Git):**

1. Tải <https://github.com/Bluesky2112/reader-extension/archive/refs/heads/main.zip>.
2. Chuột phải → **Extract All…** (ví dụ giải nén ra `C:\reader-extension`).
3. Mở PowerShell tại thư mục vừa giải nén (thư mục có `manifest.json`).

Kiểm tra đang đứng đúng thư mục gốc repo:

```powershell
Test-Path .\manifest.json   # phải in True
```

> Từ đây mọi lệnh chạy tại **thư mục gốc repo** (nơi có `manifest.json`). Giữ thư mục này trên
> đĩa: extension được **Load unpacked** trực tiếp từ đây, không copy đi đâu khác.
>
> **Chỗ đặt repo:** có thể để ở ổ khác (ví dụ `C:\Tools\reader-extension` hoặc
> `D:\reader-extension`). Tránh `C:\Program Files*` (cần quyền admin để sửa/ghi) và tránh thư mục
> đồng bộ OneDrive/đám mây (hay khoá file, đồng bộ chậm khi Load unpacked/Reload).

## 2. Cài Python 3.11, tạo venv và cài packages (thủ công / low-level)

> `scripts\bootstrap.ps1` (Quick start) tự làm bước 2–3; giữ mục này để làm thủ công, offline
> hoặc khi muốn dùng sẵn venv/model riêng.

### 2.1. Cài Python 3.11 (64-bit)

1. Mở <https://www.python.org/downloads/windows/>, chọn bản **Python 3.11.x** →
   **Windows installer (64-bit)**, tải và chạy.
2. Trong màn hình cài đặt, tick **Add python.exe to PATH** (khuyến nghị) rồi **Install Now**.
3. Mở PowerShell mới và kiểm tra:

```powershell
py -3.11 --version   # phải in Python 3.11.x (nếu không có lệnh `py`, dùng "python --version")
```

### 2.2. Tạo venv tại đúng đường dẫn mặc định

Installer native host tự dò venv mặc định tại
`%LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe`, nên tạo đúng chỗ này thì không phải
truyền cờ gì:

```powershell
py -3.11 -m venv "$env:LOCALAPPDATA\ReadAloudLite\venv"
$py = "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\python.exe"
& $py -m pip install --upgrade pip
& $py -m pip install -r .\host\requirements.txt
```

(Nếu dùng `python` thay vì `py`: `python -m venv ...` với đúng Python 3.11 vừa cài.)

Các gói được cài từ PyPI theo [`host/requirements.txt`](../host/requirements.txt):

- `vieneu>=3.8.5`
- `onnxruntime>=1.32.0`
- `soundfile>=0.14.0`
- `librosa>=0.11.0`

(`huggingface_hub` được `vieneu` kéo theo và dùng để tải model ở bước 3.)

Bạn đã có sẵn venv TTS ở chỗ khác? Bỏ qua bước tạo venv và truyền đường dẫn khi cài host:
`-PythonPath "D:\venvs\tts\Scripts\python.exe"` (hoặc đặt `$env:READALOUD_PY`).

**Tùy chọn dùng `uv`** (nếu bạn thích cài `uv` từ <https://docs.astral.sh/uv/>):

```powershell
uv venv "$env:LOCALAPPDATA\ReadAloudLite\venv" --python 3.11
uv pip install --python "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\python.exe" -r .\host\requirements.txt
```

### 2.3. Kiểm tra runtime trước khi cài host

```powershell
$env:PYTHONUTF8 = "1"
$py = "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\python.exe"
& $py -c "import importlib.metadata as m; print(m.version('vieneu'))"
```

Kết quả phải in ra `3.8.5` hoặc mới hơn (lỗi `No module named vieneu` nghĩa là bạn đang dùng
nhầm Python, không phải venv vừa tạo).

## 3. Tải model VieNeu v3 Turbo (Hugging Face) (thủ công / low-level)

> `scripts\bootstrap.ps1` (Quick start) tự tải đúng 2 repo dưới đây với `allow_patterns` và bỏ
> qua nếu đã đủ; giữ mục này để chạy tay hoặc kiểm tra layout.

Model nằm trên Hugging Face, gồm 2 repo công khai:

| Repo | Vai trò | Link |
|---|---|---|
| `pnnbao-ump/VieNeu-TTS-v3-Turbo` | Backbone ONNX (`onnx_update\`) + config | <https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Turbo> |
| `OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX` | Codec âm thanh (ONNX + `.data`) | <https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX> |

Tổng dung lượng cần tải ~581 MB (backbone subset ~475 MB + codec ~91 MB). Tải model vào đúng
thư mục mặc định mà host dò (`%LOCALAPPDATA%\ReadAloudLite\models`) bằng interpreter ở bước 2:

```powershell
$env:HF_HOME = "$env:LOCALAPPDATA\ReadAloudLite\models"
New-Item -ItemType Directory -Force $env:HF_HOME | Out-Null
$py = "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\python.exe"

# 1) Backbone: chỉ tải nhánh ONNX fp32 48 kHz cho 25 giọng preset (~475 MB)
& $py -c "from huggingface_hub import snapshot_download; snapshot_download('pnnbao-ump/VieNeu-TTS-v3-Turbo', allow_patterns=['onnx_update/*'])"

# 2) Codec âm thanh (~91 MB)
& $py -c "from huggingface_hub import snapshot_download; snapshot_download('OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX')"
```

> **Đừng tải cả repo `pnnbao-ump/VieNeu-TTS-v3-Turbo`.** Toàn bộ repo nặng ~10 GB (cloning giọng,
> PyTorch, int8, `speaker_encoder.onnx`/`denoiser.onnx`…), trong khi extension chỉ dùng nhánh ONNX
> fp32 48 kHz cho 25 giọng preset nằm trong `onnx_update/` (~475 MB). Vì vậy lệnh trên lọc bằng
> `allow_patterns=['onnx_update/*']`; thiếu filter đó, `snapshot_download` sẽ kéo cả ~10 GB. Phần
> `speaker_encoder`/`denoiser` chỉ phục vụ clone giọng, không cần cho các giọng preset. Cách trên
> chỉ dùng Python API của `huggingface_hub` (đã được `vieneu` kéo theo trong venv) — **không cần**
> `hf.exe` hay lệnh `hf`.

Lệnh trên tạo đúng layout **Hugging Face cache** mà host yêu cầu:

```
%LOCALAPPDATA%\ReadAloudLite\models\
  hub\
    models--pnnbao-ump--VieNeu-TTS-v3-Turbo\
      snapshots\<sha>\onnx_update\...
    models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX\
      snapshots\<sha>\...
```

Kiểm tra đủ 2 nhánh:

```powershell
Test-Path "$env:LOCALAPPDATA\ReadAloudLite\models\hub\models--pnnbao-ump--VieNeu-TTS-v3-Turbo\snapshots\*\onnx_update"
Test-Path "$env:LOCALAPPDATA\ReadAloudLite\models\hub\models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX\snapshots\*"
# → True, True
```

Ghi chú:

- Host **không tự tải** model: sau bước này host bật `HF_HUB_OFFLINE=1`,
  `TRANSFORMERS_OFFLINE=1` và chỉ đọc `hub\models--*\snapshots\*` trên đĩa. Thiếu model ⇒ lỗi
  `MODEL_MISSING`.
- Nếu mạng công ty / giới hạn tần suất khiến Hugging Face yêu cầu đăng nhập: tạo **read token** ở
  <https://huggingface.co/settings/tokens>, đặt `$env:HF_TOKEN = "hf_..."` trong PowerShell rồi
  chạy lại lệnh `snapshot_download` (có thể chạy lại để tải tiếp phần còn thiếu). Không ghi token
  vào repo, docs hay thông báo lỗi.
- Muốn để model ở ổ/thư mục khác (ví dụ `D:\models\vieneu`): tải với
  `$env:HF_HOME = "D:\models\vieneu"` (vẫn giữ layout `hub\...` bên trong) và cài host với
  `-ModelDir "D:\models\vieneu"` (hoặc đặt `$env:READALOUD_MODEL`). Nếu bạn đã có biến
  `HF_HOME` toàn cục trỏ chỗ khác, installer sẽ dùng biến đó trừ khi bạn truyền `-ModelDir`.
- Không cần tải thủ công từng file; nếu tải tay từ trang repo thì phải giữ đúng cấu trúc
  `hub\models--<org>--<repo>\snapshots\<sha>\...` như trên.

## 4. Tạo `voices.json` (25 giọng) (thủ công / low-level)

> `scripts\bootstrap.ps1` (Quick start) tự sinh file này nếu chưa có và không bao giờ ghi đè
> file đã tồn tại; giữ mục này để tạo tay hoặc hiểu định dạng.

Host đọc danh sách giọng từ `%APPDATA%\CVSS\voices\voices.json` (UTF-8, có hoặc không có BOM).
File này **không có trong repo** (giống model, nó là dữ liệu cục bộ của người dùng). Định dạng
schema 2: mảng `voices` gồm tên các giọng khớp với preset của gói `vieneu` đã cài; mặc định là
`Adam bựa`. Host chỉ đọc mảng `voices` (phần tử dạng chuỗi hoặc `{ "id": "..." }`; cũng nhận mảng
chuỗi hoặc object ở cấp cao nhất) và bỏ qua `schema`/`model`.

- **Đã có file** (copy từ máy khác hoặc từ app CVSS): copy vào
  `%APPDATA%\CVSS\voices\voices.json` (giữ mã hoá UTF-8). Nếu để chỗ khác, dùng
  `-VoicesFile "D:\voices\voices.json"` hoặc `$env:READALOUD_VOICES`.
- **Máy trống chưa có file**: chọn một trong hai cách dưới đây. Cả hai đều ghi file UTF-8
  **không BOM** (host đọc `utf-8-sig`, chấp nhận cả có/không BOM) và cho ra đúng danh sách
  mà host dùng.

**Cách A — dán trực tiếp (khuyến nghị, không cần gọi Python):** khối lệnh sau tạo thư mục và ghi
file UTF-8 **không BOM**:

```powershell
New-Item -ItemType Directory -Force "$env:APPDATA\CVSS\voices" | Out-Null
$voicesJson = @'
{
  "schema": 2,
  "model": "vieneu-v3-turbo",
  "voices": [
    "Adam bựa",
    "Trúc Ly",
    "Thiện Minh",
    "Mai Anh",
    "Hải Đăng",
    "Thùy Dung",
    "Thiền Tâm Đức",
    "Ngọc Huyền",
    "Quang Sơn",
    "Ngọc Trân",
    "Minh Đức",
    "Phạm Tuyên",
    "Thái Sơn",
    "Xuân Vĩnh",
    "Thanh Bình",
    "Ngọc Linh",
    "Đoan Trang",
    "Thục Đoan",
    "Minh Triết",
    "Mỹ Duyên",
    "Quỳnh Anh",
    "Đức Trí",
    "Kim Thanh",
    "Adam",
    "Quốc Tuấn"
  ]
}
'@
$voicesPath = "$env:APPDATA\CVSS\voices\voices.json"
[IO.File]::WriteAllText($voicesPath, $voicesJson, (New-Object Text.UTF8Encoding($false)))
Write-Host "Đã ghi $voicesPath"
```

Danh sách trên đúng **25 tên preset** của `vieneu` 3.8.5 (mặc định của extension là `Adam bựa`).

**Cách B — sinh tự động từ package** (khi nâng cấp `vieneu` hoặc muốn chắc chắn khớp bộ giọng
đã cài ở bước 2):

```powershell
New-Item -ItemType Directory -Force "$env:APPDATA\CVSS\voices" | Out-Null
$py = "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\python.exe"
@'
import json, pathlib, os, vieneu
src = pathlib.Path(vieneu.__file__).parent / "assets" / "voices_v3_turbo.json"
names = list(json.loads(src.read_text(encoding="utf-8"))["presets"].keys())
out = pathlib.Path(os.environ["APPDATA"]) / "CVSS" / "voices" / "voices.json"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps({"schema": 2, "model": "vieneu-v3-turbo", "voices": names}, ensure_ascii=False, indent=2), encoding="utf-8")
print("voices:", len(names))
'@ | & $py -
```

Kết quả mong đợi ở Cách B: `voices: 25`. File có dạng:

```json
{
  "schema": 2,
  "model": "vieneu-v3-turbo",
  "voices": [
    "Adam bựa",
    "Trúc Ly",
    "Thiện Minh",
    "Mai Anh",
    "Hải Đăng",
    "..."
  ]
}
```

Kiểm tra:

```powershell
Test-Path "$env:APPDATA\CVSS\voices\voices.json"   # → True
```

Ghi chú: host đối chiếu danh sách này với preset thật của package `vieneu` (file
`assets\voices_v3_turbo.json`); tên nào không có trong package sẽ bị lọc bỏ, và nếu không còn
giọng nào khớp host trả `VOICES_MISSING`. Vì vậy nếu nâng cấp `vieneu` và tên preset thay đổi,
chạy lại đoạn tạo file trên.

## 5. Cài native host (low-level; máy mới dùng Quick start ở trên)

> Máy mới chỉ cần `scripts\bootstrap.ps1` ở Quick start — nó tự làm bước 2–5. Phần dưới là
> đường low-level để cài thủ công hoặc khi bạn đã chuẩn bị sẵn Python/venv/model/voices.

Đứng ở thư mục gốc repo (nơi có `manifest.json`):

```powershell
powershell -ExecutionPolicy Bypass -File .\host\install.ps1
```

Muốn xem trước script sẽ dùng đường dẫn nào mà không thay đổi máy: thêm `-WhatIf`. Thêm
`-Verbose` (ví dụ `-WhatIf -Verbose`) để in mọi đường dẫn ứng viên bị loại và lý do — hữu ích khi
installer dò nhầm một `python` trên PATH thay vì venv TTS.

Script làm đúng 5 việc:

1. **Suy extension ID từ `key`** trong `manifest.json` (SHA-256 của khoá DER, lấy 16 byte đầu
   → ký tự `a`–`p`) và in ra `Extension ID (từ manifest.json key): <id>`.
2. **Preflight**: thiếu `python.exe` thì `throw`; thiếu package/model/`voices.json` chỉ cảnh báo
   (`Write-Warning`, sau này host trả lỗi tương ứng). **Không tải gì về, không cần mạng.**
3. **Copy host** `host.py`, `tts_engine.py`, `_smoke.py`, `requirements.txt` (kèm `README.md`)
   vào `%LOCALAPPDATA%\ReadAloudLite\host`, rồi tự sinh `launcher.cmd` với đường dẫn tuyệt đối
   của venv/model/voices và biến offline (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`,
   `PYTHONUTF8=1`, …).
4. **Ghi manifest native** `%LOCALAPPDATA%\ReadAloudLite\native\com.readaloudlite.host.json`
   (UTF-8 **không BOM**), `path` trỏ tới `launcher.cmd`.
5. **Đăng ký `HKCU`** cho Chrome, Edge, Chromium và Brave: giá trị `(Default)` của
   `HKCU\Software\{Google\Chrome|Microsoft\Edge|Chromium|BraveSoftware\Brave-Browser}\NativeMessagingHosts\com.readaloudlite.host`
   = đường dẫn file `.json` ở bước 4.

Đầu ra phải cho thấy đúng 3 đường dẫn vừa chuẩn bị cùng thư mục đích (ví dụ trên máy mới; các
cảnh báo `Write-Warning` nếu có sẽ nằm giữa khối đường dẫn và dòng `Extension ID`):

```
Read Aloud Lite - cài native host (com.readaloudlite.host)
  Python : C:\Users\<ban>\AppData\Local\ReadAloudLite\venv\Scripts\python.exe   [venv mặc định của Read Aloud Lite]
  Model  : C:\Users\<ban>\AppData\Local\ReadAloudLite\models   [mặc định (%LOCALAPPDATA%\ReadAloudLite\models)]
  Voices : C:\Users\<ban>\AppData\Roaming\CVSS\voices\voices.json   [mặc định (%APPDATA%\CVSS\voices\voices.json)]
  Đích   : C:\Users\<ban>\AppData\Local\ReadAloudLite
  Extension ID (từ manifest.json key): <id>
```

Script không có đường dẫn mặc định hardcode: nó tự dò Python (`-PythonPath` → `READALOUD_PY` →
`%LOCALAPPDATA%\ReadAloudLite\venv` → `python` trên PATH), model (`-ModelDir` → `READALOUD_MODEL`
→ `HF_HOME` → `%LOCALAPPDATA%\ReadAloudLite\models`) và voices (`-VoicesFile` →
`READALOUD_VOICES` → `%APPDATA%\CVSS\voices\voices.json`). Máy nào đặt chỗ khác thì truyền cờ
tương ứng:

```powershell
powershell -ExecutionPolicy Bypass -File .\host\install.ps1 `
  -PythonPath "D:\venvs\tts\Scripts\python.exe" `
  -ModelDir   "D:\models\vieneu" `
  -VoicesFile "D:\voices\voices.json"
```

**Idempotent:** chạy lại là nâng cấp tại chỗ (không cần gỡ trước). Không cần admin, không mạng.
Script cũng tự `Unblock-File` cho `launcher.cmd` để tránh SmartScreen chặn file `.cmd` mới sinh.

## 6. Load extension vào trình duyệt

1. Mở `edge://extensions` (hoặc `chrome://extensions`).
2. Bật **Developer mode**.
3. **Load unpacked** → chọn đúng thư mục gốc repo (thư mục có `manifest.json`, ví dụ
   `C:\reader-extension`).
4. Sau mỗi lần sửa code: bấm **Reload** trên thẻ extension.

Đối chiếu ID: ID hiện trên thẻ extension phải **trùng** dòng `Extension ID (từ manifest.json key)`
mà `install.ps1` in ra. Đổi `key` trong `manifest.json` ⇒ phải chạy lại `install.ps1`, nếu không
`allowed_origins` sẽ lệch.

> **Bẫy MV3 — "bôi đen không thấy nút" ở lần đầu:** content script chỉ tự chèn vào tab **mở mới**.
> Tab đang mở trước khi Load unpacked/Reload **chưa có** content script → mở tab mới, hoặc **F5**
> tab đó. `npm.cmd run test:e2e` luôn dùng tab mới vì lý do này.

## 7. Kiểm tra lần đầu

1. Bấm icon extension để mở popup: phải thấy **25 giọng**, mặc định **`Adam bựa`**, và dòng
   trạng thái **`VieNeu (native)`**. Nếu chỉ thấy "Hệ điều hành (dự phòng)" thì native host chưa
   kết nối được (xem mục 10).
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
- Log tự xoay vòng: khi `host.log` vượt **2 MB**, host đổi tên file cũ thành `host.log.1` rồi ghi
  file mới (chỉ giữ một bản sao lưu `.1`); không cần cấu hình gì thêm.

Nếu muốn kiểm tra phần tổng hợp mà không cần trình duyệt (dùng bản host đã cài, chạy sau bước 5
để có sẵn `launcher.cmd`):

```powershell
$env:PYTHONUTF8 = "1"
$py = "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\python.exe"
& $py "$env:LOCALAPPDATA\ReadAloudLite\host\_smoke.py"
# → voices / model root / cold load / first frame, rồi %TEMP%\t2s_smoke.wav (48 kHz, 16-bit mono)
```

## 8. Cấu hình

### 8.1. Cấu hình khi cài host (đường dẫn, biến môi trường)

`install.ps1` dò đường dẫn theo thứ tự sau; cái đầu tiên tìm thấy được dùng:

| Thành phần | Mặc định trên máy trống | Ghi đè (ưu tiên từ trái sang phải) |
|---|---|---|
| Python (venv TTS) | `%LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe` | `-PythonPath` → `$env:READALOUD_PY` → venv mặc định → `python`/`python3` trên PATH |
| Model (HF cache) | `%LOCALAPPDATA%\ReadAloudLite\models` | `-ModelDir` → `$env:READALOUD_MODEL` → `$env:HF_HOME` → mặc định |
| `voices.json` | `%APPDATA%\CVSS\voices\voices.json` | `-VoicesFile` → `$env:READALOUD_VOICES` → mặc định |
| Thư mục cài host | `%LOCALAPPDATA%\ReadAloudLite` | `-InstallDir` (truyền đúng giá trị đó cho `uninstall.ps1`; thư mục lá phải tên đúng `ReadAloudLite` và nằm dưới `%LOCALAPPDATA%`, nếu không `uninstall.ps1` từ chối trừ khi thêm `-Force`, ví dụ bản portable ở ổ khác) |

- **Muốn đổi cấu hình sau khi đã cài:** chạy lại `install.ps1` với cờ mới. **Không** sửa tay
  `%LOCALAPPDATA%\ReadAloudLite\host\launcher.cmd` hay
  `%LOCALAPPDATA%\ReadAloudLite\native\com.readaloudlite.host.json` — chúng được sinh lại mỗi
  lần cài.
- `install.ps1` ghi các biến sau vào `launcher.cmd` (và `tts_engine.py` cũng đặt mặc định tương
  tự khi chạy tay `python host.py`): `READALOUD_PY`, `READALOUD_MODEL`, `READALOUD_VOICES`,
  `PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8`, `PYTHONNOUSERSITE=1`, `HF_HUB_OFFLINE=1`,
  `HF_HUB_DISABLE_SYMLINKS_WARNING=1`, `HF_HUB_DISABLE_TELEMETRY=1`, `TRANSFORMERS_OFFLINE=1`.
- Biến môi trường nâng cao: `ALLOW_NONCOMMERCIAL=0` (hoặc `false`/`no`/`off`) làm host từ chối
  dùng model và trả `LICENSE_REFUSED`; mặc định biến này không được đặt.
- Đổi thư mục repo (hoặc cập nhật code) **không** làm đổi extension ID vì ID suy từ `key` trong
  `manifest.json`; chỉ cần **Reload** extension trong trang quản lý extension. Nếu đổi
  `manifest.json` (đổi `key`), chạy lại `install.ps1` để cập nhật `allowed_origins`.

### 8.2. Cấu hình trong popup extension

Mở icon extension để thấy các tuỳ chọn (lưu trong `chrome.storage.sync` của trình duyệt):

| Tuỳ chọn | Mặc định | Ý nghĩa |
|---|---|---|
| Bật extension | bật | Bật/tắt nút **🔊 Đọc** khi bôi đen |
| Cách đọc | Tự động (`auto`) | `auto`: dùng VieNeu khi host sẵn sàng, giọng hệ điều hành khi chưa; `native`: luôn dùng VieNeu; `system`: chỉ dùng giọng hệ điều hành, không đụng host |
| Giọng VieNeu | `Adam bựa` | Chọn trong 25 giọng do host trả về (`list_voices`); ghi nhớ lựa chọn |
| Nạp sẵn VieNeu khi mở trình duyệt | bật | Warm host + model khi trình duyệt khởi động; tốn ~600–900 MB RAM khi ấm, tắt nếu cần giải phóng RAM |
| Giọng hệ điều hành (dự phòng) | để trống (tự chọn) | Giọng dùng khi host chưa cài / lỗi / `auto` đang warm |
| Tốc độ đọc | `1.0x` | Trong khoảng `0.5x`–`2.0x` |

### 8.3. File và thư mục quan trọng

| Đường dẫn | Nội dung |
|---|---|
| `%LOCALAPPDATA%\ReadAloudLite\host\` | Bản copy `host.py`, `tts_engine.py`, `_smoke.py`, `requirements.txt`, `README.md` + `launcher.cmd` (sinh ra lúc cài) |
| `%LOCALAPPDATA%\ReadAloudLite\native\com.readaloudlite.host.json` | Manifest native messaging (UTF-8 không BOM, `path` trỏ `launcher.cmd`) |
| `%LOCALAPPDATA%\ReadAloudLite\host.log` | Log metadata của host (không chứa nội dung văn bản); tự xoay vòng ở 2 MB → `host.log.1` |
| `%LOCALAPPDATA%\ReadAloudLite\venv\` | Venv Python 3.11 chứa packages TTS (theo mặc định) |
| `%LOCALAPPDATA%\ReadAloudLite\models\` | HF cache chứa 2 model (theo mặc định) |
| `%APPDATA%\CVSS\voices\voices.json` | Danh sách 25 giọng (schema 2) |
| `HKCU\Software\{Google\Chrome\|Microsoft\Edge\|Chromium\|BraveSoftware\Brave-Browser}\NativeMessagingHosts\com.readaloudlite.host` | `(Default)` = đường dẫn file manifest native |
| Thư mục repo extension | Mã nguồn extension (Load unpacked trực tiếp, không copy) |

## 9. Phát triển / chạy test

Không có bước build: extension nạp trực tiếp từ repo, các module là ES modules gốc. Không cần
`npm install`. Chỉ cần cài **Node.js ≥ 22** từ <https://nodejs.org/en/download/> (chọn bản LTS
≥ 22, kiểm tra bằng `node --version`).

```powershell
npm.cmd test          # unit + tích hợp host thật: node --test "tests/**/*.test.js"
npm.cmd run test:e2e  # E2E Edge thật: load unpacked → bôi đen → Đọc → host.log speak done
```

> **Execution policy trên Windows:** PowerShell có thể chặn `npm.ps1`. Dùng `npm.cmd` như trên,
> hoặc gọi thẳng Node: `node --test "tests/**/*.test.js"`.

`test:e2e` (`tests/e2e/edge-native.mjs`) cần **Edge + native host đã cài** (đã làm bước 5–6).
Đặt biến môi trường trong PowerShell **trước khi** chạy lệnh:

| Biến | Cách đặt (PowerShell) | Tác dụng |
|---|---|---|
| `EDGE_BIN` | `$env:EDGE_BIN = "D:\Apps\msedge.exe"` | Đổi đường dẫn Edge (mặc định `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`) |
| `E2E_HEADED` | `$env:E2E_HEADED = "1"` | Ép chạy có cửa sổ (hoặc dùng cờ `--headed`) để xem demo |
| `HOST_LOG` | `$env:HOST_LOG = "D:\logs\host.log"` | Đổi file log đọc về (mặc định `%LOCALAPPDATA%\ReadAloudLite\host.log`) |

Script **SKIP kèm lý do** (exit code 0) khi Edge hoặc runtime native thật sự vắng mặt, ví dụ
`SKIP: Edge not found at … (set EDGE_BIN to override)` hoặc
`SKIP: native host runtime absent - registry key … not found (run host\install.ps1)`. Chỉ lỗi
thật mới exit code 1. `test:e2e` **không** nằm trong `npm test`.

## 10. Xử lý sự cố

| Hiện tượng | Nguyên nhân | Cách sửa |
|---|---|---|
| `bootstrap.ps1` báo không cài được Python 3.11 | Không có winget và không tải được installer từ python.org (mất mạng/proxy) | Cài Python 3.11 64-bit thủ công từ <https://www.python.org/downloads/windows/> rồi chạy lại `bootstrap.ps1` (tự làm tiếp venv + packages + model); hoặc truyền `-PythonPath` tới một Python 3.11 64-bit/venv sẵn có |
| `bootstrap.ps1` báo model incomplete khi có `-Offline` | Thiếu một trong 2 nhánh `hub\models--*\snapshots\*` | Chạy lại không có `-Offline` khi có mạng, hoặc trỏ `-ModelDir`/`READALOUD_MODEL` tới cache đã tải đủ |
| `install.ps1` báo "Không tìm thấy python.exe dùng được" | Chưa cài Python 3.11, chưa tạo venv, hoặc PATH chỉ có alias Microsoft Store 0 byte | Làm bước 2 (cài Python 3.11 64-bit từ python.org → tạo venv tại `%LOCALAPPDATA%\ReadAloudLite\venv`), rồi chạy lại; hoặc truyền `-PythonPath` tới `venv\Scripts\python.exe` |
| Cảnh báo "Python này không thấy gói vieneu, onnxruntime, …" | Installer bắt được `python` hệ thống trên PATH, không phải venv TTS | Cài packages vào đúng venv (`& $py -m pip install -r .\host\requirements.txt`) rồi chạy lại, hoặc `-PythonPath` tới venv đã cài |
| `pip install` lỗi mạng / không tải được package | Máy chưa có mạng hoặc proxy chặn PyPI | Kiểm tra mạng/proxy, chạy lại `pip install -r .\host\requirements.txt`; cần mạng ở bước này |
| `pip install` lỗi build wheel | Sai kiến trúc/phiên bản Python (32-bit hoặc quá mới, thiếu wheel dựng sẵn) | Dùng Python 3.11 **64-bit**; nâng pip rồi cài lại: `& $py -m pip install --upgrade pip` → `& $py -m pip install -r .\host\requirements.txt` |
| Không thấy `hf.exe` (khi muốn dùng lệnh `hf`) | Chưa cài `requirements.txt` vào đúng venv | Chạy lại bước 2 rồi kiểm tra `Test-Path "$env:LOCALAPPDATA\ReadAloudLite\venv\Scripts\hf.exe"`. Cách tải bằng Python `snapshot_download` ở bước 3 không cần `hf.exe` |
| Lỗi khi `snapshot_download` (timeout, 401/403, thiếu file) | Mạng chậm/gián đoạn hoặc Hugging Face yêu cầu token | Chạy lại lệnh (tự tải tiếp); nếu cần đăng nhập, tạo read token ở <https://huggingface.co/settings/tokens> và đặt `$env:HF_TOKEN`; kiểm tra không vô tình tải cả repo ~10 GB (xem bước 3) |
| `MODEL_MISSING` / "Không thấy thư mục model VieNeu" | Chưa tải model, tải sai layout hoặc sai `HF_HOME`/`-ModelDir` | Chạy lại bước 3; kiểm tra 2 lệnh `Test-Path` ở bước 3 phải ra `True`; xem log để biết đường dẫn tuyệt đối host đang dùng |
| `VOICES_MISSING` / "Không thấy danh sách giọng" | Chưa có `%APPDATA%\CVSS\voices\voices.json`, sai `%APPDATA%`, file không đọc được (JSON lỗi hoặc thiếu mảng `voices`) | Tạo file bằng Cách A (hoặc Cách B) ở bước 4; `Test-Path "$env:APPDATA\CVSS\voices\voices.json"` phải `True`; hoặc đặt `READALOUD_VOICES` / `-VoicesFile` |
| `VOICES_MISSING` / "Không giọng nào trong voices.json khớp…" | Tên giọng trong file không khớp preset của package `vieneu` đang cài | Chạy lại Cách A/Cách B ở bước 4 (Cách B lấy tên từ `assets\voices_v3_turbo.json` của package) |
| "Specified native messaging host not found" | Chưa cài host, hoặc `(Default)` trỏ sai, hoặc manifest có BOM | Chạy lại `install.ps1`; giá trị phải là đường dẫn file `.json`, không phải `launcher.cmd` |
| "Access … is forbidden" | `allowed_origins` ≠ ID extension thật | Chạy lại `install.ps1` sau khi đổi `key`; so ID in ra với ID trong `edge://extensions` |
| `LICENSE_REFUSED` | `ALLOW_NONCOMMERCIAL=0` được set tường minh | Bỏ biến đó nếu bạn có quyền dùng model |
| Có `ok:true` nhưng im lặng | AudioContext bị chặn / offscreen document đóng sớm | Bấm **🔊 Đọc** lại (cần user gesture) |
| Host thoát ngay | stdin EOF (trình duyệt đóng port) hoặc `READALOUD_PY` sai | Đọc `host.log`; chạy `_smoke.py` với đúng interpreter đó |
| Bôi đen không thấy nút | Tab cũ chưa có content script (MV3) | Mở tab mới hoặc F5 tab hiện tại |
| Load unpacked báo "Manifest file is missing or unreadable" | Chọn sai thư mục (không phải thư mục gốc repo) | Chọn lại thư mục có `manifest.json` (thư mục sau khi clone/giải nén) |
| Popup chỉ báo "Hệ điều hành (dự phòng)" | Native host chưa cài / registry chưa có / host lỗi | Làm lại bước 5; xem mục 7 và `host.log` |
| Tốn ~600–900 MB RAM khi ấm | Host giữ model trong tiến trình riêng (theo thiết kế) | Tắt **"Nạp sẵn VieNeu khi mở trình duyệt"** trong popup; lần đọc đầu sau đó chậm vài giây |

Không có host / host lỗi thì extension **không treo UI**: nó đọc bằng giọng hệ điều hành và
toast nêu lý do.

## 11. Gỡ cài đặt

```powershell
powershell -ExecutionPolicy Bypass -File .\host\uninstall.ps1
```

Script xoá 4 khoá `HKCU\...\NativeMessagingHosts\com.readaloudlite.host` (Chrome, Edge,
Chromium, Brave) và xoá toàn bộ thư mục `%LOCALAPPDATA%\ReadAloudLite` (bản copy host, native
manifest, log, **và cả `venv\`, `models\` nếu bạn để chúng trong thư mục này theo mặc định**).
Khoá/thư mục không tồn tại thì bỏ qua, không báo lỗi.

> **Cảnh báo mất model/venv:** nếu bạn muốn giữ model (~581 MB) và venv (~612 MB) để cài lại sau
> mà không phải tải/cài lại, hãy đặt chúng **ngoài** `%LOCALAPPDATA%\ReadAloudLite` (ví dụ
> `D:\ai\venv`, `D:\ai\models`) rồi cài host với `-PythonPath "D:\ai\venv\Scripts\python.exe"
> -ModelDir "D:\ai\models"`. Khi đó `uninstall.ps1` chỉ xoá thư mục cài host và không đụng tới
> model/venv. Ngược lại, nếu để ở đường dẫn mặc định thì lần cài sau cần làm lại bước 2–3.
> Model là dữ liệu nên có thể chuyển đi trước khi gỡ; **đừng di chuyển venv** — tạo lại venv mới
> ở vị trí mới. `uninstall.ps1` **không** xoá repo extension và **không** xoá
> `%APPDATA%\CVSS\voices\voices.json`.

`uninstall.ps1` cũng nhận `-WhatIf` để xem trước sẽ xoá gì, và `-InstallDir` (truyền đúng giá
trị đã dùng khi cài). Vì lý do an toàn, `-InstallDir` chỉ được xoá khi thư mục lá tên đúng
**`ReadAloudLite`** **và** nằm dưới `%LOCALAPPDATA%`; nếu không (ví dụ bản portable ở ổ khác)
script sẽ từ chối — khi đó thêm `-Force` nếu chắc chắn đó là thư mục cài Read Aloud Lite.

Extension vẫn nằm trong trình duyệt cho tới khi bạn tự **Remove** nó ở `chrome://extensions` /
`edge://extensions`; sau khi gỡ host, extension vẫn đọc được bằng giọng hệ điều hành.

## 12. Đọc thêm

- [`../README.md`](../README.md) — tính năng, kiến trúc, số đo, giấy phép.
- [`native-host.md`](native-host.md) — cài host nhanh + kiến trúc trong 30 giây.
- [`native-host-packaging.md`](native-host-packaging.md) — đặc tả đầy đủ: protocol, registry, fallback, bảo mật, §9 xử lý sự cố.
- [`why-vieneu.md`](why-vieneu.md) — vì sao chọn native host + VieNeu thay cho Piper WASM (kèm số đo).
- [`../host/README.md`](../host/README.md) — code host, biến môi trường, protocol, timeout, troubleshooting chi tiết.
