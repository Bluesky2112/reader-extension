#requires -Version 5.1
<#
.SYNOPSIS
  Install the Read Aloud Lite native messaging host (VieNeu v3 Turbo).

.DESCRIPTION
  Portable on purpose: this script contains no machine-specific path. Everything
  is either auto-detected from the machine it runs on, passed as a parameter, or
  taken from an environment variable, then baked into a launcher.cmd that is
  GENERATED here (the repo does not ship a launcher.cmd - see .gitignore).

  Detection order:
    Python : -PythonPath -> $env:READALOUD_PY
             -> %LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe
             -> python / python3 on PATH (a dedicated venv always wins; only a
             real python.exe is accepted, never a .cmd/.bat shim or the 0-byte
             Microsoft Store alias). None found = hard error with venv + pip
             instructions.
    Model  : -ModelDir -> $env:READALOUD_MODEL -> $env:HF_HOME
             -> %LOCALAPPDATA%\ReadAloudLite\models
             (missing = warning only: the host answers MODEL_MISSING)
    Voices : -VoicesFile -> $env:READALOUD_VOICES
             -> %APPDATA%\CVSS\voices\voices.json
             (missing = warning only: the host answers VOICES_MISSING)

  A PATH interpreter that lacks the TTS packages (vieneu, onnxruntime, librosa,
  soundfile) only produces a loud warning - the installer never silently
  pretends such an interpreter is the TTS venv.

  Copies host/ into <InstallDir>\host, writes the native host manifest with the
  absolute launcher path and the code-signing-style extension ID, and registers
  HKCU\...\NativeMessagingHosts keys for Chrome, Edge, Chromium and Brave.
  Idempotent: run it again to upgrade in place.

  Nothing here needs admin rights, downloads a model, or touches the network.

.PARAMETER PythonPath
  python.exe from the venv that has vieneu/onnxruntime/soundfile/librosa.
  Omit to auto-detect (README / docs/native-host-packaging.md §3).

.PARAMETER ModelDir
  Local Hugging Face cache folder used as HF_HOME (contains the VieNeu model).
  Omit to auto-detect.

.PARAMETER VoicesFile
  The user's voices.json (25 voices, default "Adam bua"). Omit to use
  %APPDATA%\CVSS\voices\voices.json.

.PARAMETER InstallDir
  Where the host is installed. Default: %LOCALAPPDATA%\ReadAloudLite.
  Useful for a portable/side-by-side install; pass the same -InstallDir to
  uninstall.ps1 (which needs -Force when the folder is outside %LOCALAPPDATA%).

.EXAMPLE
  .\host\install.ps1
  Auto-detect Python/model/voices on this machine.

.EXAMPLE
  .\host\install.ps1 -PythonPath 'C:\venvs\tts\Scripts\python.exe' -ModelDir 'D:\hf\vieneu'

.EXAMPLE
  .\host\install.ps1 -WhatIf
  Print what would be copied/written/registered without touching the machine.

.NOTES
  -Verbose prints every candidate path that was rejected and why.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$PythonPath,
  [string]$ModelDir,
  [string]$VoicesFile,
  [string]$InstallDir
)

$ErrorActionPreference = 'Stop'

$HostName = 'com.readaloudlite.host'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $here
$manifestPath = Join-Path $repoRoot 'manifest.json'
$requirementsFile = Join-Path $here 'requirements.txt'

if (-not (Test-Path $manifestPath)) {
  throw "Không tìm thấy manifest.json của extension: $manifestPath"
}

# ---------------------------------------------------------------------------
# 0. Path helpers (PowerShell 5.1 / .NET Framework safe)
# ---------------------------------------------------------------------------
function Resolve-FullPath {
  <# Expand %VARS% and make a path absolute against $Base; no trailing slash. #>
  param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$Base
  )
  $expanded = [Environment]::ExpandEnvironmentVariables($Path.Trim())
  if (-not [IO.Path]::IsPathRooted($expanded)) {
    $expanded = Join-Path $Base $expanded
  }
  $full = [IO.Path]::GetFullPath($expanded)
  if ($full.Length -gt 3) {
    $full = $full.TrimEnd([char]'\', [char]'/')
  }
  return $full
}

function Test-PythonExe {
  <# True for a real python.exe. Rejects:
       - the Microsoft Store "app execution alias" (%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe),
         a 0-byte stub that opens the Store instead of running Python;
       - shims found on PATH such as python.cmd / python.bat (not interpreters,
         and "%READALOUD_PY%" would start a shell instead of Python). #>
  param([Parameter(Mandatory)][string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  if ([IO.Path]::GetExtension($Path) -ne '.exe') { return $false }
  try {
    return (Get-Item -LiteralPath $Path -Force).Length -gt 0
  } catch {
    return $false
  }
}

function Resolve-PythonPath {
  param(
    [string]$Explicit,
    [string]$Base,
    [string]$DefaultVenv,
    [string]$RequirementsFile
  )

  if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
    $candidate = Resolve-FullPath -Path $Explicit -Base $Base
    if (Test-PythonExe -Path $candidate) {
      return [pscustomobject]@{ Path = $candidate; Source = '-PythonPath' }
    }
    $command = Get-Command $Explicit -CommandType Application -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($command -and (Test-PythonExe -Path $command.Source)) {
      return [pscustomobject]@{ Path = $command.Source; Source = '-PythonPath (PATH)' }
    }
    throw "Không thấy python.exe dùng được từ -PythonPath: $candidate (cần file .exe thật: không nhận shim .cmd/.bat hay alias Microsoft Store 0 byte)."
  }

  # Order matters (reviewer F2): a dedicated venv always outranks PATH python,
  # which on most machines is a system interpreter without vieneu. PATH is the
  # last resort, and the package probe below warns loudly when it lacks them.
  $candidates = New-Object System.Collections.Generic.List[object]
  if (-not [string]::IsNullOrWhiteSpace($env:READALOUD_PY)) {
    $candidates.Add([pscustomobject]@{ Value = $env:READALOUD_PY; Source = '$env:READALOUD_PY' })
  }
  $candidates.Add([pscustomobject]@{ Value = $DefaultVenv; Source = 'venv mặc định của Read Aloud Lite' })
  foreach ($name in @('python', 'python3')) {
    $command = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($command -and $command.Source) {
      $candidates.Add([pscustomobject]@{ Value = $command.Source; Source = "Get-Command $name (PATH)" })
    }
  }

  $tried = New-Object System.Collections.Generic.List[string]
  foreach ($candidate in $candidates) {
    $path = Resolve-FullPath -Path $candidate.Value -Base $Base
    if (Test-PythonExe -Path $path) {
      return [pscustomobject]@{ Path = $path; Source = $candidate.Source }
    }
    if (Test-Path -LiteralPath $path) {
      $tried.Add("$($candidate.Source) -> $path (không phải python.exe thật: shim .cmd/.bat hoặc alias Microsoft Store 0 byte)")
    } else {
      $tried.Add("$($candidate.Source) -> $path")
    }
  }

  $venvDir = Split-Path -Parent (Split-Path -Parent $DefaultVenv)
  $detail = ($tried | ForEach-Object { "  - $_" }) -join "`r`n"
  throw @"
Không tìm thấy python.exe dùng được. Đã thử:
$detail

Cách sửa (chọn một):
  1) Tạo venv riêng cho Read Aloud Lite rồi cài phụ thuộc:
       uv venv "$venvDir"
       & "$DefaultVenv" -m pip install -r "$RequirementsFile"
  2) Trỏ tới venv có sẵn (đã cài vieneu) bằng tham số:
       .\host\install.ps1 -PythonPath "C:\duong\dan\venv\Scripts\python.exe"
  3) Hoặc đặt biến môi trường rồi chạy lại:
       `$env:READALOUD_PY = "C:\duong\dan\venv\Scripts\python.exe"

Cần Python 3.11 64-bit với các gói trong host/requirements.txt (vieneu,
onnxruntime, soundfile, librosa). Installer không tự tải gì và không cần admin.
"@
}

function Resolve-ModelDir {
  param(
    [string]$Explicit,
    [string]$Base,
    [string]$DefaultDir
  )
  if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
    $value = $Explicit; $source = '-ModelDir'
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_MODEL)) {
    $value = $env:READALOUD_MODEL; $source = '$env:READALOUD_MODEL'
  } elseif (-not [string]::IsNullOrWhiteSpace($env:HF_HOME)) {
    $value = $env:HF_HOME; $source = '$env:HF_HOME'
  } else {
    $value = $DefaultDir; $source = 'mặc định (%LOCALAPPDATA%\ReadAloudLite\models)'
  }
  $path = Resolve-FullPath -Path $value -Base $Base
  return [pscustomobject]@{
    Path   = $path
    Source = $source
    Exists = Test-Path -LiteralPath $path -PathType Container
  }
}

function Resolve-VoicesFile {
  param(
    [string]$Explicit,
    [string]$Base,
    [string]$DefaultFile
  )
  if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
    $value = $Explicit; $source = '-VoicesFile'
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_VOICES)) {
    $value = $env:READALOUD_VOICES; $source = '$env:READALOUD_VOICES'
  } else {
    $value = $DefaultFile; $source = 'mặc định (%APPDATA%\CVSS\voices\voices.json)'
  }
  if ([string]::IsNullOrWhiteSpace($value)) {
    throw 'Không có voices.json mặc định ($env:APPDATA rỗng). Truyền -VoicesFile hoặc đặt $env:READALOUD_VOICES.'
  }
  $path = Resolve-FullPath -Path $value -Base $Base
  return [pscustomobject]@{
    Path   = $path
    Source = $source
    Exists = Test-Path -LiteralPath $path -PathType Leaf
  }
}

function Get-MissingPythonPackages {
  <# Non-fatal probe: the TTS packages must be importable by THIS interpreter.
     A PATH python that is not the user's TTS venv is the usual portability
     trap, so warn early instead of failing at first speak. Layout-based on
     purpose: no subprocess, so the installer stays fast and side-effect free.
     Returns the names of the packages that are not visible next to python.exe. #>
  param([Parameter(Mandatory)][string]$PythonExe)
  $root = Split-Path -Parent $PythonExe
  if ((Split-Path -Leaf $root) -eq 'Scripts') { $root = Split-Path -Parent $root }
  $sitePackages = Join-Path $root 'Lib\site-packages'
  $missing = New-Object System.Collections.Generic.List[string]
  foreach ($package in @('vieneu', 'onnxruntime', 'librosa')) {
    if (-not (Test-Path -LiteralPath (Join-Path $sitePackages $package))) {
      $missing.Add($package)
    }
  }
  # python-soundfile installs a single module (soundfile.py), not a package.
  if (-not (Test-Path -LiteralPath (Join-Path $sitePackages 'soundfile.py')) -and
      -not (Test-Path -LiteralPath (Join-Path $sitePackages 'soundfile'))) {
    $missing.Add('soundfile')
  }
  return $missing
}

# ---------------------------------------------------------------------------
# 1. Resolve the install target and the three runtime paths
# ---------------------------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw 'Không thấy $env:LOCALAPPDATA. Truyền -InstallDir hoặc đặt biến môi trường LOCALAPPDATA.'
  }
  $InstallDir = Join-Path $env:LOCALAPPDATA 'ReadAloudLite'
}
$InstallDir = Resolve-FullPath -Path $InstallDir -Base $repoRoot
$hostDir = Join-Path $InstallDir 'host'
$nativeDir = Join-Path $InstallDir 'native'
$defaultVenv = Join-Path $InstallDir 'venv\Scripts\python.exe'
$defaultModel = Join-Path $InstallDir 'models'
$defaultVoices = ''
if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
  $defaultVoices = Join-Path $env:APPDATA 'CVSS\voices\voices.json'
}

$python = Resolve-PythonPath -Explicit $PythonPath -Base $repoRoot `
  -DefaultVenv $defaultVenv -RequirementsFile $requirementsFile
$model = Resolve-ModelDir -Explicit $ModelDir -Base $repoRoot -DefaultDir $defaultModel
$voices = Resolve-VoicesFile -Explicit $VoicesFile -Base $repoRoot -DefaultFile $defaultVoices

Write-Host ''
Write-Host "Read Aloud Lite - cài native host ($HostName)"
Write-Host "  Python : $($python.Path)   [$($python.Source)]"
Write-Host "  Model  : $($model.Path)   [$($model.Source)]"
Write-Host "  Voices : $($voices.Path)   [$($voices.Source)]"
Write-Host "  Đích   : $InstallDir"
if ($WhatIfPreference) { Write-Host '  -WhatIf: chỉ in ra, không thay đổi máy này.' }

# ---------------------------------------------------------------------------
# 2. Preflight: model / voices are warnings (never download, never hard-fail)
# ---------------------------------------------------------------------------
$missingPackages = @(Get-MissingPythonPackages -PythonExe $python.Path)
if ($missingPackages.Count -gt 0) {
  $venvDir = Join-Path $InstallDir 'venv'
  $remedy = "chạy lại với -PythonPath (hoặc đặt `$env:READALOUD_PY) trỏ tới venv đã cài -r host/requirements.txt"
  if ($python.Source -like 'Get-Command*') {
    $remedy = "interpreter này chỉ có trên PATH nên KHÔNG phải venv TTS — tạo venv riêng (uv venv `"$venvDir`" ; & `"$defaultVenv`" -m pip install -r `"$requirementsFile`") hoặc trỏ -PythonPath tới venv đã có"
  }
  Write-Warning "Python này không thấy gói $($missingPackages -join ', ') ($($python.Path), nguồn: $($python.Source)). Host sẽ lỗi ở lần đọc đầu: $remedy."
}
if (-not $model.Exists) {
  Write-Warning "Không thấy thư mục model: $($model.Path) (nguồn: $($model.Source)). Host sẽ trả MODEL_MISSING cho tới khi bạn trỏ -ModelDir / READALOUD_MODEL (hoặc HF_HOME) tới thư mục HF-cache có hub\models--*."
}
if (-not $voices.Exists) {
  Write-Warning "Không thấy voices.json: $($voices.Path) (nguồn: $($voices.Source)). Host sẽ trả VOICES_MISSING cho tới khi file tồn tại (schema 2)."
}

# ---------------------------------------------------------------------------
# 3. Derive the stable extension ID from manifest.json "key"
# ---------------------------------------------------------------------------
$extensionManifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
if (-not $extensionManifest.key) {
  throw 'manifest.json thiếu "key" - ID extension sẽ đổi theo đường dẫn thư mục.'
}
$der = [Convert]::FromBase64String($extensionManifest.key)
$sha = [Security.Cryptography.SHA256]::Create().ComputeHash($der)
$extensionId = -join ($sha[0..15] | ForEach-Object { [char](97 + ($_ -shr 4)) + [char](97 + ($_ -band 15)) })
Write-Host "Extension ID (từ manifest.json key): $extensionId"

# ---------------------------------------------------------------------------
# 4. Copy host files (the launcher is generated below, never copied)
# ---------------------------------------------------------------------------
if ($PSCmdlet.ShouldProcess($hostDir, 'Tạo thư mục và copy host package')) {
  New-Item -ItemType Directory -Force -Path $hostDir, $nativeDir | Out-Null

  foreach ($file in @('host.py', 'tts_engine.py', 'requirements.txt', '_smoke.py')) {
    $source = Join-Path $here $file
    if (-not (Test-Path $source)) { throw "Thiếu file host: $source" }
    Copy-Item $source (Join-Path $hostDir $file) -Force
  }
  if (Test-Path (Join-Path $here 'README.md')) {
    Copy-Item (Join-Path $here 'README.md') (Join-Path $hostDir 'README.md') -Force
  }
  Write-Host "Đã copy host -> $hostDir"
}

# ---------------------------------------------------------------------------
# 5. Generate launcher.cmd from the resolved paths
#    stdout is the protocol channel: the launcher must never redirect it, and
#    the host sets the same variables itself (tts_engine._prepare_env) so a
#    manual `python host.py` behaves identically.
#    Comments stay ASCII: cmd.exe uses the OEM code page, not UTF-8.
# ---------------------------------------------------------------------------
$launcher = @(
  '@echo off',
  'rem Read Aloud Lite - native messaging host launcher.',
  'rem GENERATED by host/install.ps1 from the paths detected on THIS machine.',
  'rem Generated on every install: do not commit it, do not hand-edit it -',
  'rem re-run install.ps1 (with -PythonPath / -ModelDir / -VoicesFile) instead.',
  'rem',
  'rem stdout IS the protocol channel: never redirect it, never add logging flags.',
  'rem Host logs go to %LOCALAPPDATA%\ReadAloudLite\host.log (host.py writes them).',
  'setlocal',
  'set "PYTHONUTF8=1"',
  'set "PYTHONIOENCODING=utf-8"',
  'set "PYTHONNOUSERSITE=1"',
  'set "HF_HUB_OFFLINE=1"',
  'set "HF_HUB_DISABLE_SYMLINKS_WARNING=1"',
  'set "HF_HUB_DISABLE_TELEMETRY=1"',
  'set "TRANSFORMERS_OFFLINE=1"',
  "set `"READALOUD_PY=$($python.Path)`"",
  "set `"READALOUD_MODEL=$($model.Path)`"",
  "set `"READALOUD_VOICES=$($voices.Path)`"",
  '"%READALOUD_PY%" -u "%~dp0host.py"',
  ''
) -join "`r`n"
$launcherPath = Join-Path $hostDir 'launcher.cmd'
if ($PSCmdlet.ShouldProcess($launcherPath, 'Ghi launcher.cmd (sinh từ đường dẫn đã dò)')) {
  [IO.File]::WriteAllText($launcherPath, $launcher, (New-Object Text.UTF8Encoding($false)))
  Write-Host "Đã ghi launcher: $launcherPath"
}

# ---------------------------------------------------------------------------
# 6. Write the native host manifest (no BOM, no trailing slash in path)
# ---------------------------------------------------------------------------
$nativeManifest = Join-Path $nativeDir "$HostName.json"
$body = [ordered]@{
  name            = $HostName
  description     = 'Read Aloud Lite - TTS host (VieNeu v3 Turbo, chay cuc bo)'
  path            = $launcherPath
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$extensionId/")
} | ConvertTo-Json -Depth 4
if ($PSCmdlet.ShouldProcess($nativeManifest, 'Ghi native host manifest (không BOM)')) {
  [IO.File]::WriteAllText($nativeManifest, $body, (New-Object Text.UTF8Encoding($false)))
  Write-Host "Đã ghi manifest host: $nativeManifest"
}

# ---------------------------------------------------------------------------
# 7. Register HKCU keys (Chrome + Edge required; Chromium/Brave are harmless)
# ---------------------------------------------------------------------------
$browserRoots = @(
  @{ Name = 'Chrome';   Path = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts' },
  @{ Name = 'Edge';     Path = 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts' },
  @{ Name = 'Chromium'; Path = 'HKCU:\Software\Chromium\NativeMessagingHosts' },
  @{ Name = 'Brave';    Path = 'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts' }
)
foreach ($browser in $browserRoots) {
  $key = Join-Path $browser.Path $HostName
  if ($PSCmdlet.ShouldProcess($key, "Đăng ký native host cho $($browser.Name)")) {
    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name '(Default)' -Value $nativeManifest
    Write-Host "Đã đăng ký: $($browser.Path)\$HostName"
  }
}

# Mark-of-the-Web can make SmartScreen block a fresh .cmd.
if ($PSCmdlet.ShouldProcess($launcherPath, 'Unblock-File (SmartScreen)')) {
  try { Unblock-File -Path $launcherPath -ErrorAction SilentlyContinue } catch { }
}

Write-Host ''
if ($WhatIfPreference) {
  Write-Host 'Xong (-WhatIf): không có gì được ghi. Bỏ -WhatIf để cài thật.'
} else {
  Write-Host 'Xong. Bước tiếp theo:'
  Write-Host "  1) Load unpacked (hoặc Reload) thư mục extension: $repoRoot"
  Write-Host "  2) Popup phải hiện 25 giọng, mặc định 'Adam bựa'."
  Write-Host "  3) Bôi đen văn bản -> '🔊 Đọc'. Lần đầu nạp model (~vài giây)."
}
Write-Host ''
Write-Host "Kiểm tra registry: reg query `"HKCU\Software\Microsoft\Edge\NativeMessagingHosts\$HostName`" /ve"
