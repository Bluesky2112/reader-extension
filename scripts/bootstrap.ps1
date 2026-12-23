#requires -Version 5.1
<#
.SYNOPSIS
  One-command bootstrap / update for the Read Aloud Lite native host on a
  fresh Windows machine.

.DESCRIPTION
  Run this from the repository root (the folder with manifest.json). It needs
  no admin rights: everything is per-user (%LOCALAPPDATA%, %APPDATA%, HKCU).
  No machine-specific path is hardcoded anywhere in this script.

  -Mode auto (default):
    * host\launcher.cmd missing under -InstallDir  -> full install from a
      blank machine (Python 3.11 64-bit, venv, TTS packages, VieNeu model,
      voices.json, host\install.ps1 + host\_smoke.py).
    * host\launcher.cmd already installed           -> update flow (repair
      bad/missing paths recorded in launcher.cmd, then scripts\update-host.ps1).

  -Mode install:
    1. Python 3.11 64-bit: prefers -PythonPath / $env:READALOUD_PY, then the
       default venv %LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe.
       Only a real python.exe is accepted (never a .cmd/.bat shim and never
       the 0-byte Microsoft Store app execution alias); the interpreter must
       import vieneu/onnxruntime/soundfile/librosa. If no Python 3.11 exists
       it installs it per-user with winget
       (`winget install -e --id Python.Python.3.11 --scope user ...`), with a
       silent per-user python.org 64-bit installer as fallback. If neither
       works (no winget / no network) it prints clear instructions and exits
       non-zero.
    2. Creates %LOCALAPPDATA%\ReadAloudLite\venv when missing and runs
       `pip install -r host\requirements.txt`, skipping pip when the packages
       already import.
    3. Downloads the VieNeu model cache into -ModelDir / $env:READALOUD_MODEL
       / $env:HF_HOME / %LOCALAPPDATA%\ReadAloudLite\models through
       huggingface_hub.snapshot_download: only onnx_update/* of
       pnnbao-ump/VieNeu-TTS-v3-Turbo (about 475 MB, NOT the whole ~10 GB
       repo) plus OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX. When both
       snapshot branches are already present the step is skipped and no
       network call is made. -Offline only verifies and fails clearly when a
       branch is missing; -SkipModel skips the model step entirely.
    4. Writes voices.json (25 voices from the vieneu package asset
       assets\voices_v3_turbo.json, schema 2, UTF-8 without BOM, default voice
       "Adam b" + U+1EF1 + "a" as first preset) when -VoicesFile / $env:READALOUD_VOICES /
       %APPDATA%\CVSS\voices\voices.json is missing. An existing voices.json
       is NEVER overwritten.
    5. Runs host\install.ps1 with the resolved -PythonPath / -ModelDir /
       -VoicesFile / -InstallDir, then runs the installed host\_smoke.py with
       the launcher's interpreter and env. Smoke exit != 0 fails loudly.

  -Mode update:
    Reads READALOUD_PY / READALOUD_MODEL / READALOUD_VOICES from the existing
    launcher.cmd like scripts\update-host.ps1, but validates each value: a
    python path that cannot import the TTS packages or a model/voices path
    that no longer exists is repaired from -PythonPath/-ModelDir/-VoicesFile,
    the environment, or auto-detection before delegating to
    scripts\update-host.ps1 (which copies host, regenerates launcher.cmd,
    stops only the ReadAloudLite host python process and runs _smoke.py).

  -WhatIf previews every action without downloading, installing or writing
  anything. -Verbose prints rejected candidates and why. -NoKill is forwarded
  to the update flow.

  Re-running the command is idempotent: present components are skipped.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -WhatIf

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -Mode update -NoKill

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -Offline -SkipModel
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [ValidateSet('auto', 'install', 'update')]
  [string]$Mode = 'auto',
  [string]$InstallDir,
  [string]$PythonPath,
  [string]$ModelDir,
  [string]$VoicesFile,
  [switch]$Offline,
  [switch]$SkipModel,
  [switch]$NoKill
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $here
$installScript = Join-Path $repoRoot 'host\install.ps1'
$updateScript = Join-Path $repoRoot 'scripts\update-host.ps1'
$requirementsFile = Join-Path $repoRoot 'host\requirements.txt'
$manifestPath = Join-Path $repoRoot 'manifest.json'

$BackboneRepo = 'pnnbao-ump/VieNeu-TTS-v3-Turbo'
$CodecRepo = 'OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX'
$BackbonePattern = 'hub\models--pnnbao-ump--VieNeu-TTS-v3-Turbo\snapshots\*\onnx_update'
$CodecPattern = 'hub\models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX\snapshots\*'

if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
  throw "Missing manifest.json under $repoRoot - run this script from the extension repo root."
}
if (-not (Test-Path -LiteralPath $installScript -PathType Leaf)) {
  throw "Missing host\install.ps1 under $repoRoot - run this script from the extension repo root."
}
if (-not (Test-Path -LiteralPath $requirementsFile -PathType Leaf)) {
  throw "Missing host\requirements.txt under $repoRoot - run this script from the extension repo root."
}

# ---------------------------------------------------------------------------
# 0. Path + interpreter helpers (PowerShell 5.1 / .NET Framework safe)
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
  <# True only for a real, non-empty python.exe. Rejects:
       - shims such as python.cmd / python.bat (not interpreters; "%READALOUD_PY%"
         would start a shell instead of Python);
       - the Microsoft Store "app execution alias" (0-byte stub opening the Store). #>
  param([Parameter(Mandatory)][string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  if ([IO.Path]::GetExtension($Path) -ne '.exe') { return $false }
  try {
    return (Get-Item -LiteralPath $Path -Force).Length -gt 0
  } catch {
    return $false
  }
}

function Assert-PythonPath {
  <# Validate a resolved interpreter value and return ONE scalar python.exe
     path (or $null when the value is $null). Rejects arrays/collections (e.g.
     leaked winget output) and non-usable paths with a clear error so an array
     is never passed to `& $exe`. -AllowMissing skips the on-disk check only
     for -WhatIf previews of a not-yet-created venv. #>
  param(
    [AllowNull()][object]$Value,
    [Parameter(Mandatory)][string]$Label,
    [switch]$AllowMissing
  )
  if ($null -eq $Value) { return $null }
  if ($Value -isnot [string]) {
    $count = ''
    if ($Value -is [System.Collections.ICollection]) { $count = " ($($Value.Count) items)" }
    throw "$Label resolved to $($Value.GetType().Name)$count instead of a single python.exe path; refusing to use it as an interpreter."
  }
  $path = $Value.Trim()
  if ([string]::IsNullOrWhiteSpace($path)) {
    throw "$Label resolved to an empty python path; expected a single python.exe path."
  }
  if (-not $AllowMissing -and -not (Test-PythonExe -Path $path)) {
    throw "$Label does not point at a usable python.exe: $path (must be a real non-empty .exe, not a .cmd/.bat shim or the 0-byte Microsoft Store alias)."
  }
  return $path
}

function Invoke-PythonCode {
  <# Run python.exe with -c code; returns @{ ExitCode; Output } without letting
     native stderr abort the script under $ErrorActionPreference = 'Stop'. #>
  param(
    [Parameter(Mandatory)][string]$PythonExe,
    [Parameter(Mandatory)][string]$Code
  )
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $PythonExe -c $Code 2>$null
    $code = $LASTEXITCODE
    return [pscustomobject]@{ ExitCode = $code; Output = @($output) }
  } catch {
    return [pscustomobject]@{ ExitCode = 1; Output = @() }
  } finally {
    $ErrorActionPreference = $previous
  }
}

function Test-PythonPackages {
  <# The interpreter must import every TTS package listed in host/requirements.txt. #>
  param([Parameter(Mandatory)][string]$PythonExe)
  if (-not (Test-PythonExe -Path $PythonExe)) { return $false }
  $result = Invoke-PythonCode -PythonExe $PythonExe -Code 'import vieneu, onnxruntime, soundfile, librosa'
  return ($result.ExitCode -eq 0)
}

function Test-Python31164 {
  <# Real python.exe that reports CPython 3.11 64-bit. #>
  param([Parameter(Mandatory)][string]$PythonExe)
  if (-not (Test-PythonExe -Path $PythonExe)) { return $false }
  $code = "import sys, struct; print('%d%02d%d' % (sys.version_info[0], sys.version_info[1], struct.calcsize('P') * 8))"
  $result = Invoke-PythonCode -PythonExe $PythonExe -Code $code
  if ($result.ExitCode -ne 0) { return $false }
  $first = [string]($result.Output | Select-Object -First 1)
  return ($first.Trim() -eq '31164')
}

function Test-ModelBranch {
  param(
    [Parameter(Mandatory)][string]$ModelDirPath,
    [Parameter(Mandatory)][string]$Pattern
  )
  if (-not (Test-Path -LiteralPath $ModelDirPath -PathType Container)) { return $false }
  $full = Join-Path $ModelDirPath $Pattern
  $hits = @(Get-ChildItem -Path $full -Directory -ErrorAction SilentlyContinue)
  return ($hits.Count -gt 0)
}

function Get-MissingModelParts {
  param([Parameter(Mandatory)][string]$ModelDirPath)
  $missing = @()
  if (-not (Test-ModelBranch -ModelDirPath $ModelDirPath -Pattern $BackbonePattern)) {
    $missing += [pscustomobject]@{ Name = 'backbone ONNX (onnx_update)'; Repo = $BackboneRepo; Pattern = $BackbonePattern }
  }
  if (-not (Test-ModelBranch -ModelDirPath $ModelDirPath -Pattern $CodecPattern)) {
    $missing += [pscustomobject]@{ Name = 'MOSS audio tokenizer (codec)'; Repo = $CodecRepo; Pattern = $CodecPattern }
  }
  return $missing
}

function Test-ModelComplete {
  param([Parameter(Mandatory)][string]$ModelDirPath)
  return (@(Get-MissingModelParts -ModelDirPath $ModelDirPath).Count -eq 0)
}

function Read-LauncherValues {
  <# Read the `set "NAME=VALUE"` READALOUD_* pairs from launcher.cmd. #>
  param([Parameter(Mandatory)][string]$LauncherPath)
  $values = @{}
  if (-not (Test-Path -LiteralPath $LauncherPath -PathType Leaf)) { return $values }
  foreach ($line in (Get-Content -LiteralPath $LauncherPath -Encoding UTF8)) {
    $text = $line.Trim()
    if (-not $text.ToLowerInvariant().StartsWith('set ')) { continue }
    $body = $text.Substring(4).Trim()
    if ($body.StartsWith('"')) { $body = $body.Substring(1) }
    if ($body.EndsWith('"')) { $body = $body.Substring(0, $body.Length - 1) }
    $eq = $body.IndexOf('=')
    if ($eq -lt 0) { continue }
    $name = $body.Substring(0, $eq).Trim().ToUpperInvariant()
    if (-not $name.StartsWith('READALOUD_')) { continue }
    $values[$name] = [Environment]::ExpandEnvironmentVariables($body.Substring($eq + 1).Trim())
  }
  return $values
}

function Get-LauncherEnv {
  param([hashtable]$Values, [Parameter(Mandatory)][string]$Name)
  if ($Values.ContainsKey($Name) -and -not [string]::IsNullOrWhiteSpace($Values[$Name])) {
    return $Values[$Name]
  }
  return ''
}

# ---------------------------------------------------------------------------
# 1. Resolve the install target and mode
# ---------------------------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw 'LOCALAPPDATA is not set. Pass -InstallDir or define %LOCALAPPDATA%.'
  }
  $InstallDir = Join-Path $env:LOCALAPPDATA 'ReadAloudLite'
}
$InstallDir = Resolve-FullPath -Path $InstallDir -Base $repoRoot
$hostDir = Join-Path $InstallDir 'host'
$launcherPath = Join-Path $hostDir 'launcher.cmd'
$venvDir = Join-Path $InstallDir 'venv'
$venvPython = Join-Path $venvDir 'Scripts\python.exe'
$defaultModelDir = Join-Path $InstallDir 'models'
$defaultVoicesFile = ''
if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
  $defaultVoicesFile = Join-Path $env:APPDATA 'CVSS\voices\voices.json'
}

if ($Mode -eq 'auto') {
  if (Test-Path -LiteralPath $launcherPath -PathType Leaf) {
    $resolvedMode = 'update'
  } else {
    $resolvedMode = 'install'
  }
} else {
  $resolvedMode = $Mode
}

Write-Host ''
Write-Host 'Read Aloud Lite - one-command bootstrap'
Write-Host "  Repo        : $repoRoot"
Write-Host "  Mode        : $Mode -> $resolvedMode"
Write-Host "  Install dir : $InstallDir"
if ($WhatIfPreference) { Write-Host '  -WhatIf: preview only - nothing will be downloaded, installed or written.' }
if ($NoKill) { Write-Host '  -NoKill: running host processes will not be stopped (update flow).' }

# ---------------------------------------------------------------------------
# Shared steps: model cache, voices.json, smoke test
# ---------------------------------------------------------------------------

function Ensure-Model {
  param(
    [Parameter(Mandatory)][string]$ModelDirPath,
    [string]$PythonExe
  )
  if ($SkipModel) {
    Write-Host "  Model: skipped (-SkipModel); using $ModelDirPath"
    return
  }
  $missing = @(Get-MissingModelParts -ModelDirPath $ModelDirPath)
  if ($missing.Count -eq 0) {
    Write-Host "  Model: both snapshot branches already present in $ModelDirPath - skipped (no network)."
    return
  }
  $names = ($missing | ForEach-Object { $_.Name }) -join ', '
  if ($Offline) {
    Write-Host "  Model: incomplete at $ModelDirPath (missing: $names) and -Offline was given."
    Write-Host '  Re-run without -Offline (with network) to download the missing snapshot(s), or pass'
    Write-Host '  -ModelDir / set READALOUD_MODEL to an existing Hugging Face cache (hub\models--*\snapshots\*).'
    exit 1
  }
  if ($WhatIfPreference) {
    foreach ($part in $missing) {
      Write-Host "  Would download $($part.Repo) into $ModelDirPath (snapshot_download; hub\models--*\snapshots\* layout)."
    }
    return
  }
  if ([string]::IsNullOrWhiteSpace($PythonExe) -or -not (Test-PythonExe -Path $PythonExe)) {
    Write-Host '  Model: cannot download without a usable python.exe interpreter.'
    exit 1
  }
  New-Item -ItemType Directory -Force -Path $ModelDirPath | Out-Null
  $prevHF = $env:HF_HOME
  $prevTelemetry = $env:HF_HUB_DISABLE_TELEMETRY
  $prevSymlinks = $env:HF_HUB_DISABLE_SYMLINKS_WARNING
  $env:HF_HOME = $ModelDirPath
  $env:HF_HUB_DISABLE_TELEMETRY = '1'
  $env:HF_HUB_DISABLE_SYMLINKS_WARNING = '1'
  try {
    $backboneNeeded = @($missing | Where-Object { $_.Repo -eq $BackboneRepo }).Count -gt 0
    $codecNeeded = @($missing | Where-Object { $_.Repo -eq $CodecRepo }).Count -gt 0
    if ($backboneNeeded) {
      Write-Host "  Downloading $BackboneRepo (onnx_update/* only, ~475 MB)..."
      $previous = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $PythonExe -c "from huggingface_hub import snapshot_download; snapshot_download('pnnbao-ump/VieNeu-TTS-v3-Turbo', allow_patterns=['onnx_update/*'])" 2>&1 | Out-Host
        $backboneExit = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $previous
      }
      if ($backboneExit -ne 0) {
        Write-Host "  Download failed for $BackboneRepo (exit $backboneExit). Check network / HF_TOKEN and re-run."
        exit 1
      }
    }
    if ($codecNeeded) {
      Write-Host "  Downloading $CodecRepo (~91 MB)..."
      $previous = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $PythonExe -c "from huggingface_hub import snapshot_download; snapshot_download('OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX')" 2>&1 | Out-Host
        $codecExit = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $previous
      }
      if ($codecExit -ne 0) {
        Write-Host "  Download failed for $CodecRepo (exit $codecExit). Check network / HF_TOKEN and re-run."
        exit 1
      }
    }
  } finally {
    $env:HF_HOME = $prevHF
    $env:HF_HUB_DISABLE_TELEMETRY = $prevTelemetry
    $env:HF_HUB_DISABLE_SYMLINKS_WARNING = $prevSymlinks
  }
  $stillMissing = @(Get-MissingModelParts -ModelDirPath $ModelDirPath)
  if ($stillMissing.Count -gt 0) {
    Write-Host "  Model: download finished but expected snapshot layout is still missing: $(($stillMissing | ForEach-Object { $_.Name }) -join ', ')."
    Write-Host '  Expected: hub\models--pnnbao-ump--VieNeu-TTS-v3-Turbo\snapshots\*\onnx_update and hub\models--OpenMOSS-Team--MOSS-Audio-Tokenizer-Nano-ONNX\snapshots\*.'
    exit 1
  }
  Write-Host "  Model: downloaded into $ModelDirPath"
}

function Ensure-Voices {
  param(
    [Parameter(Mandatory)][string]$VoicesFilePath,
    [string]$PythonExe = ''
  )
  if (Test-Path -LiteralPath $VoicesFilePath -PathType Leaf) {
    Write-Host "  Voices: already exists at $VoicesFilePath - kept as-is (never overwritten)."
    return
  }
  if ($WhatIfPreference) {
    Write-Host "  Would generate 25 voices from package vieneu (assets\voices_v3_turbo.json, schema 2, UTF-8 without BOM): $VoicesFilePath"
    return
  }
  if ([string]::IsNullOrWhiteSpace($PythonExe) -or -not (Test-PythonExe -Path $PythonExe)) {
    Write-Host '  Voices: cannot generate voices.json without a usable python.exe interpreter.'
    exit 1
  }
  $generateVoices = @'
import json
import pathlib
import sys
import vieneu

out = pathlib.Path(sys.argv[1])
if out.exists():
    print("voices.json already exists - keeping it")
    sys.exit(0)
src = pathlib.Path(vieneu.__file__).parent / "assets" / "voices_v3_turbo.json"
names = list(json.loads(src.read_text(encoding="utf-8"))["presets"].keys())
if len(names) != 25:
    raise SystemExit(f"expected 25 Vieneu v3 Turbo voices, got {len(names)}")
out.parent.mkdir(parents=True, exist_ok=True)
payload = {"schema": 2, "model": "vieneu-v3-turbo", "voices": names}
out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
print("voices:", len(names))
'@
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $generateVoices | & $PythonExe - $VoicesFilePath 2>&1 | Out-Host
    $voicesExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  if ($voicesExit -ne 0 -or -not (Test-Path -LiteralPath $VoicesFilePath -PathType Leaf)) {
    Write-Host "  Voices: could not generate $VoicesFilePath from package vieneu (exit $voicesExit)."
    exit 1
  }
  Write-Host "  Voices: generated $VoicesFilePath (25 voices from vieneu, schema 2, UTF-8 without BOM)."
}

function Invoke-HostSmoke {
  param(
    [Parameter(Mandatory)][string]$InstalledHostDir,
    [Parameter(Mandatory)][string]$InstalledLauncherPath,
    [string]$PythonExe = ''
  )
  if ($WhatIfPreference) {
    $previewPython = if (-not [string]::IsNullOrWhiteSpace($PythonExe)) { $PythonExe } else { $venvPython }
    Write-Host "  Would run smoke test: `"$previewPython`" -u `"$InstalledHostDir\_smoke.py`" with the launcher interpreter/env."
    return
  }
  $installed = Read-LauncherValues -LauncherPath $InstalledLauncherPath
  $smokePython = Assert-PythonPath -Value (Get-LauncherEnv -Values $installed -Name 'READALOUD_PY') -Label "READALOUD_PY in $InstalledLauncherPath"
  if (-not $smokePython) {
    throw "Cannot run _smoke.py: READALOUD_PY was not found in $InstalledLauncherPath. Re-run host\install.ps1 -PythonPath <venv\Scripts\python.exe>."
  }
  $smokeScript = Join-Path $InstalledHostDir '_smoke.py'
  if (-not (Test-Path -LiteralPath $smokeScript -PathType Leaf)) {
    throw "Missing smoke script: $smokeScript"
  }
  $env:PYTHONUTF8 = '1'
  $env:PYTHONIOENCODING = 'utf-8'
  $env:PYTHONNOUSERSITE = '1'
  $installedModel = Get-LauncherEnv -Values $installed -Name 'READALOUD_MODEL'
  if ($installedModel) { $env:READALOUD_MODEL = $installedModel }
  $installedVoices = Get-LauncherEnv -Values $installed -Name 'READALOUD_VOICES'
  if ($installedVoices) { $env:READALOUD_VOICES = $installedVoices }
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location $InstalledHostDir
  try {
    & $smokePython -u $smokeScript 2>&1 | Out-Host
    $smokeExit = $LASTEXITCODE
  } finally {
    Pop-Location
    $ErrorActionPreference = $previous
  }
  if ($smokeExit -ne 0) {
    throw "Smoke test failed (exit $smokeExit). Check host.log and docs/native-host-packaging.md."
  }
  Write-Host '  Smoke test OK (host\_smoke.py exited 0).'
}

function Write-NextSteps {
  Write-Host ''
  if ($WhatIfPreference) {
    Write-Host 'Done (-WhatIf): nothing was downloaded, installed, copied or written.'
    return
  }
  Write-Host 'Done. Re-running this command is idempotent (already-installed pieces are skipped).'
  Write-Host 'Next steps:'
  Write-Host '  1) Reload the extension in edge://extensions or chrome://extensions (Load unpacked once if new).'
  Write-Host '  2) Reload the reading tab.'
  Write-Host "  3) Select a sentence and click the Read button - the popup should show 25 voices (default Adam b$([char]0x1EF1)a)."
  Write-Host 'Only run bootstrap again when host/ code changes after a merge/pull (or popup warns the host is outdated).'
  Write-Host 'A normal browser restart/reboot does NOT need this script: the browser spawns the installed host itself.'
  Write-Host ''
}

# ---------------------------------------------------------------------------
# Python 3.11 discovery / per-user installation (install flow)
# ---------------------------------------------------------------------------

function Find-BasePython311 {
  $candidates = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'))
  }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
    $candidates.Add((Join-Path $env:ProgramFiles 'Python311\python.exe'))
  }
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $pyLauncher = Get-Command 'py.exe' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pyLauncher -and $pyLauncher.Source) {
      try {
        $out = & $pyLauncher.Source -3.11 -c 'import sys; print(sys.executable)' 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
          $candidates.Add(([string]($out | Select-Object -First 1)).Trim())
        }
      } catch { }
    }
    foreach ($name in @('python.exe', 'python3.exe')) {
      $command = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($command -and $command.Source) { $candidates.Add($command.Source) }
    }
  } finally {
    $ErrorActionPreference = $previous
  }
  foreach ($candidate in $candidates) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
    if (Test-Python31164 -PythonExe $candidate) { return [string]$candidate }
    Write-Verbose "Rejected Python 3.11 candidate: $candidate"
  }
  return $null
}

function Install-Python311 {
  <# Per-user install, no admin: winget first, then the official python.org
     64-bit installer silent per-user. Returns ONLY the single discovered
     python.exe path (scalar string) or $null; installer output is routed to
     the host and never enters the success stream. #>
  $winget = Get-Command winget -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($winget) {
    Write-Host '  Installing Python 3.11 64-bit per-user with winget...'
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & winget install -e --id Python.Python.3.11 --scope user --accept-package-agreements --accept-source-agreements 2>&1 | Out-Host
      $wingetExit = $LASTEXITCODE
    } catch {
      $wingetExit = 1
    } finally {
      $ErrorActionPreference = $previous
    }
    if ($wingetExit -ne 0) { Write-Warning "winget install exited $wingetExit; trying the python.org installer fallback." }
    $found = Assert-PythonPath -Value (Find-BasePython311) -Label 'Find-BasePython311'
    if ($found) { return [string]$found }
  } else {
    Write-Host '  winget not found; using the official python.org installer fallback.'
  }

  $installerUrl = 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe'
  $tempDir = if ($env:TEMP) { $env:TEMP } else { [IO.Path]::GetTempPath() }
  $installerPath = Join-Path $tempDir 'python-3.11.9-amd64.exe'
  Write-Host "  Downloading official Python 3.11.9 64-bit installer: $installerUrl"
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $installerUrl -OutFile $installerPath -UseBasicParsing | Out-Null
    $installerArgs = @('/quiet', 'InstallAllUsers=0', 'PrependPath=0', 'Include_test=0', 'Include_launcher=0')
    $proc = Start-Process -FilePath $installerPath -ArgumentList $installerArgs -Wait -PassThru
    if ($proc.ExitCode -ne 0) { Write-Warning "Python installer exited $($proc.ExitCode)." }
  } catch {
    Write-Warning "Could not download/run the python.org installer: $($_.Exception.Message)"
  } finally {
    $ErrorActionPreference = $previous
  }
  return (Assert-PythonPath -Value (Find-BasePython311) -Label 'Find-BasePython311')
}

# ---------------------------------------------------------------------------
# 2. Install flow
# ---------------------------------------------------------------------------

function Invoke-InstallFlow {
  Write-Host ''
  Write-Host '[1/5] Resolve Python 3.11 64-bit + TTS packages'

  $finalPython = $null
  $pythonSource = ''
  $basePython = $null

  # Priority 1: explicit -PythonPath. It must be a real python.exe.
  if (-not [string]::IsNullOrWhiteSpace($PythonPath)) {
    $explicitFull = Resolve-FullPath -Path $PythonPath -Base $repoRoot
    if (-not (Test-PythonExe -Path $explicitFull)) {
      throw "Not a usable python.exe at -PythonPath: $explicitFull (must be a real .exe, not a .cmd/.bat shim or the 0-byte Microsoft Store alias)."
    }
    if ($WhatIfPreference) {
      $finalPython = $explicitFull; $pythonSource = '-PythonPath'
    } elseif (Test-PythonPackages -PythonExe $explicitFull) {
      $finalPython = $explicitFull; $pythonSource = '-PythonPath'
    } elseif (Test-Python31164 -PythonExe $explicitFull) {
      $basePython = $explicitFull
    } else {
      throw "Python at -PythonPath does not import vieneu/onnxruntime/soundfile/librosa and is not a Python 3.11 64-bit interpreter: $explicitFull"
    }
  }

  # Priority 2: $env:READALOUD_PY.
  if (-not $finalPython -and -not $basePython -and -not [string]::IsNullOrWhiteSpace($env:READALOUD_PY)) {
    $envFull = Resolve-FullPath -Path $env:READALOUD_PY -Base $repoRoot
    if (Test-PythonExe -Path $envFull) {
      if ($WhatIfPreference) {
        $finalPython = $envFull; $pythonSource = '$env:READALOUD_PY'
      } elseif (Test-PythonPackages -PythonExe $envFull) {
        $finalPython = $envFull; $pythonSource = '$env:READALOUD_PY'
      } elseif (Test-Python31164 -PythonExe $envFull) {
        $basePython = $envFull
      } else {
        Write-Warning "READALOUD_PY ($envFull) is not a usable TTS interpreter; ignoring it."
      }
    } else {
      Write-Warning "READALOUD_PY ($envFull) is not a real python.exe (shim or Store alias); ignoring it."
    }
  }

  # Priority 3: default venv %LOCALAPPDATA%\ReadAloudLite\venv\Scripts\python.exe.
  if (-not $finalPython -and (Test-PythonExe -Path $venvPython)) {
    $finalPython = $venvPython
    $pythonSource = 'default venv'
  }

  # Priority 4: find a Python 3.11 64-bit base (or install it per-user) then
  # create the default venv.
  if (-not $finalPython) {
    if (-not $basePython) {
      $basePython = Assert-PythonPath -Value (Find-BasePython311) -Label 'Find-BasePython311'
    }
    if (-not $basePython) {
      if ($Offline) {
        Write-Host '  No Python 3.11 64-bit found and -Offline was given: cannot download/install Python.'
        Write-Host '  Install Python 3.11 (64-bit) from https://www.python.org/downloads/windows/ or configure winget, then re-run.'
        exit 1
      }
      if ($WhatIfPreference) {
        Write-Host '  Would install Python 3.11 64-bit per-user if missing (winget install -e --id Python.Python.3.11 --scope user; fallback: official python.org 64-bit installer, silent per-user).'
      } else {
        $basePython = Assert-PythonPath -Value (Install-Python311) -Label 'Install-Python311'
        if (-not $basePython) {
          Write-Host ''
          Write-Host 'Could not install Python 3.11 automatically (winget unavailable/failed and the python.org download failed - no network?).'
          Write-Host 'Manual fix (no admin needed):'
          Write-Host '  1) Install Python 3.11 (64-bit) from https://www.python.org/downloads/windows/ (tick "Add python.exe to PATH").'
          Write-Host '  2) Re-run this script from the repo root; it will create the venv and continue.'
          Write-Host '  Alternative: pass -PythonPath <path\to\python.exe> pointing at an existing Python 3.11 64-bit or TTS venv.'
          exit 1
        }
      }
    }
    if ($WhatIfPreference) {
      $from = if ($basePython) { $basePython } else { '(Python 3.11 to be installed)' }
      Write-Host "  Would create venv: $venvDir (from $from)"
      $finalPython = $venvPython
      $pythonSource = 'default venv'
    } else {
      $basePython = Assert-PythonPath -Value $basePython -Label 'Base Python 3.11 for venv'
      Write-Host "  Creating venv: $venvDir (from $basePython)"
      New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
      $previous = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $basePython -m venv $venvDir
        $venvExit = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $previous
      }
      if ($venvExit -ne 0 -or -not (Test-PythonExe -Path $venvPython)) {
        Write-Host "  Could not create the venv at $venvDir (exit $venvExit)."
        exit 1
      }
      $finalPython = $venvPython
      $pythonSource = 'default venv'
    }
  }

  $finalPython = Assert-PythonPath -Value $finalPython -Label 'Resolved Python interpreter' -AllowMissing:$WhatIfPreference
  Write-Host "  Python : $finalPython [$pythonSource]"

  # Packages: skip when already importable; otherwise pip install -r host\requirements.txt.
  if ($WhatIfPreference) {
    Write-Host "  Would verify imports in $finalPython (vieneu, onnxruntime, soundfile, librosa); if missing, run: pip install -r $requirementsFile"
  } else {
    if (Test-PythonPackages -PythonExe $finalPython) {
      Write-Host '  Packages: already importable (vieneu, onnxruntime, soundfile, librosa) - skipping pip.'
    } else {
      if ($Offline) {
        Write-Host "  Packages are not importable by $finalPython and -Offline was given: cannot pip install."
        Write-Host "  Re-run without -Offline, or install manually: & `"$finalPython`" -m pip install -r `"$requirementsFile`""
        exit 1
      }
      Write-Host "  Installing packages: & `"$finalPython`" -m pip install -r `"$requirementsFile`""
      $previous = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $finalPython -m pip install -r $requirementsFile
        $pipExit = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $previous
      }
      if ($pipExit -ne 0) {
        Write-Host "  pip install failed (exit $pipExit). Check network / Python 3.11 64-bit and re-run."
        exit 1
      }
      if (-not (Test-PythonPackages -PythonExe $finalPython)) {
        Write-Host '  Packages are still not importable after pip install (vieneu, onnxruntime, soundfile, librosa).'
        Write-Host "  Inspect: & `"$finalPython`" -c `"import vieneu, onnxruntime, soundfile, librosa`""
        exit 1
      }
      Write-Host '  Packages OK: vieneu, onnxruntime, soundfile, librosa'
    }
  }

  Write-Host ''
  Write-Host '[2/5] Resolve model cache (VieNeu v3 Turbo + MOSS codec)'
  $resolvedModelDir = $null
  if (-not [string]::IsNullOrWhiteSpace($ModelDir)) {
    $resolvedModelDir = Resolve-FullPath -Path $ModelDir -Base $repoRoot
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_MODEL)) {
    $resolvedModelDir = Resolve-FullPath -Path $env:READALOUD_MODEL -Base $repoRoot
  } elseif (-not [string]::IsNullOrWhiteSpace($env:HF_HOME)) {
    $resolvedModelDir = Resolve-FullPath -Path $env:HF_HOME -Base $repoRoot
  } else {
    $resolvedModelDir = $defaultModelDir
  }
  Write-Host "  Model  : $resolvedModelDir"
  Ensure-Model -ModelDirPath $resolvedModelDir -PythonExe $finalPython

  Write-Host ''
  Write-Host '[3/5] Resolve voices.json (25 voices, schema 2)'
  $resolvedVoicesFile = $null
  if (-not [string]::IsNullOrWhiteSpace($VoicesFile)) {
    $resolvedVoicesFile = Resolve-FullPath -Path $VoicesFile -Base $repoRoot
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_VOICES)) {
    $resolvedVoicesFile = Resolve-FullPath -Path $env:READALOUD_VOICES -Base $repoRoot
  } elseif (-not [string]::IsNullOrWhiteSpace($defaultVoicesFile)) {
    $resolvedVoicesFile = Resolve-FullPath -Path $defaultVoicesFile -Base $repoRoot
  } else {
    throw 'APPDATA is not set and -VoicesFile was not given. Pass -VoicesFile or define %APPDATA%.'
  }
  Write-Host "  Voices : $resolvedVoicesFile"
  Ensure-Voices -VoicesFilePath $resolvedVoicesFile -PythonExe $finalPython

  Write-Host ''
  Write-Host '[4/5] Install native host (host\install.ps1) with the resolved paths'
  if ($WhatIfPreference -and -not (Test-PythonExe -Path $finalPython)) {
    # host\install.ps1 rejects a -PythonPath that does not exist yet, so on a
    # fresh machine (-WhatIf, venv would be created later) preview its work
    # instead of calling it with the not-yet-created venv interpreter.
    Write-Host "  Would run host\install.ps1 -PythonPath `"$finalPython`" -ModelDir `"$resolvedModelDir`" -VoicesFile `"$resolvedVoicesFile`" -InstallDir `"$InstallDir`" -WhatIf"
    Write-Host "  Would copy host files to $hostDir, write $launcherPath, write the native host manifest and register HKCU NativeMessagingHosts keys for Chrome/Edge/Chromium/Brave."
    Write-Host "  (preview only: $finalPython does not exist yet and would be created in [1/5])"
  } else {
    $installArgs = @{
      PythonPath = $finalPython
      ModelDir   = $resolvedModelDir
      VoicesFile = $resolvedVoicesFile
      InstallDir = $InstallDir
    }
    if ($WhatIfPreference) { $installArgs['WhatIf'] = $true }
    & $installScript @installArgs
  }

  Write-Host ''
  Write-Host '[5/5] Smoke test installed host\_smoke.py'
  Invoke-HostSmoke -InstalledHostDir $hostDir -InstalledLauncherPath $launcherPath -PythonExe $finalPython
}

# ---------------------------------------------------------------------------
# 3. Update flow (validate existing launcher paths, repair, delegate to
#    scripts\update-host.ps1 keeping its CLI backward compatible)
# ---------------------------------------------------------------------------

function Invoke-UpdateFlow {
  if (-not (Test-Path -LiteralPath $updateScript -PathType Leaf)) {
    throw "Missing scripts\update-host.ps1 under $repoRoot - run this script from the extension repo root."
  }
  $existing = Read-LauncherValues -LauncherPath $launcherPath
  Write-Host ''
  Write-Host '[bootstrap] Validating installed launcher.cmd paths (repair bad/missing values)'

  # --- Python: explicit wins; else existing launcher if still usable; else env,
  # default venv or PATH - repair instead of repeating the old broken path.
  $resolvedPython = $null
  $pythonSource = ''
  if (-not [string]::IsNullOrWhiteSpace($PythonPath)) {
    $explicitFull = Resolve-FullPath -Path $PythonPath -Base $repoRoot
    if (-not (Test-PythonExe -Path $explicitFull)) {
      throw "Not a usable python.exe at -PythonPath: $explicitFull (must be a real .exe, not a .cmd/.bat shim or the 0-byte Microsoft Store alias)."
    }
    if (-not $WhatIfPreference -and -not (Test-PythonPackages -PythonExe $explicitFull)) {
      throw "-PythonPath does not import vieneu/onnxruntime/soundfile/librosa: $explicitFull"
    }
    $resolvedPython = $explicitFull
    $pythonSource = '-PythonPath'
  } else {
    $pyCandidates = @()
    $existingPy = Get-LauncherEnv -Values $existing -Name 'READALOUD_PY'
    if ($existingPy) {
      $pyCandidates += [pscustomobject]@{ Value = $existingPy; Source = 'launcher.cmd' }
    }
    if (-not [string]::IsNullOrWhiteSpace($env:READALOUD_PY)) {
      $pyCandidates += [pscustomobject]@{ Value = $env:READALOUD_PY; Source = '$env:READALOUD_PY' }
    }
    $pyCandidates += [pscustomobject]@{ Value = $venvPython; Source = 'default venv' }
    foreach ($name in @('python.exe', 'python3.exe')) {
      $command = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($command -and $command.Source) {
        $pyCandidates += [pscustomobject]@{ Value = $command.Source; Source = "Get-Command $name (PATH)" }
      }
    }
    foreach ($candidate in $pyCandidates) {
      $full = Resolve-FullPath -Path $candidate.Value -Base $repoRoot
      if (-not (Test-PythonExe -Path $full)) {
        Write-Verbose "Update: rejected Python candidate $full [$($candidate.Source)] (not a real python.exe)."
        continue
      }
      if (-not $WhatIfPreference -and -not (Test-PythonPackages -PythonExe $full)) {
        Write-Host "  Repair: Python $full [$($candidate.Source)] cannot import the TTS packages - skipping."
        continue
      }
      $resolvedPython = $full
      $pythonSource = $candidate.Source
      break
    }
    if (-not $resolvedPython -and -not $WhatIfPreference) {
      Write-Host '  No usable Python interpreter (vieneu/onnxruntime/soundfile/librosa) was found for the update.'
      Write-Host '  Run the full install once: powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\bootstrap.ps1 -Mode install'
      Write-Host '  or pass -PythonPath pointing at a TTS venv python.exe.'
      exit 1
    }
    if ($resolvedPython -and $existingPy -and ($resolvedPython -ne (Resolve-FullPath -Path $existingPy -Base $repoRoot))) {
      Write-Host "  Repair: launcher READALOUD_PY was '$existingPy' (unusable); using '$resolvedPython' [$pythonSource]."
    }
  }
  if ($resolvedPython) {
    $resolvedPython = Assert-PythonPath -Value $resolvedPython -Label 'Resolved update Python interpreter' -AllowMissing:$WhatIfPreference
  }
  if ($resolvedPython) { Write-Host "  Python : $resolvedPython [$pythonSource]" } else { Write-Host '  Python : (auto-detect preview)' }

  # --- Model dir: existing launcher if complete; else explicit/env/default.
  $resolvedModel = $null
  if (-not [string]::IsNullOrWhiteSpace($ModelDir)) {
    $resolvedModel = Resolve-FullPath -Path $ModelDir -Base $repoRoot
  } elseif ($SkipModel) {
    $candidateModel = Get-LauncherEnv -Values $existing -Name 'READALOUD_MODEL'
    if (-not $candidateModel) { $candidateModel = $env:READALOUD_MODEL }
    if (-not $candidateModel) { $candidateModel = $env:HF_HOME }
    if (-not $candidateModel) { $candidateModel = $defaultModelDir }
    $resolvedModel = Resolve-FullPath -Path $candidateModel -Base $repoRoot
  } else {
    $existingModel = Get-LauncherEnv -Values $existing -Name 'READALOUD_MODEL'
    if ($existingModel) {
      $existingModelFull = Resolve-FullPath -Path $existingModel -Base $repoRoot
      if (Test-ModelComplete -ModelDirPath $existingModelFull) { $resolvedModel = $existingModelFull }
    }
    if (-not $resolvedModel -and -not [string]::IsNullOrWhiteSpace($env:READALOUD_MODEL)) {
      $envModelFull = Resolve-FullPath -Path $env:READALOUD_MODEL -Base $repoRoot
      if (Test-ModelComplete -ModelDirPath $envModelFull) { $resolvedModel = $envModelFull }
    }
    if (-not $resolvedModel -and -not [string]::IsNullOrWhiteSpace($env:HF_HOME)) {
      $hfFull = Resolve-FullPath -Path $env:HF_HOME -Base $repoRoot
      if (Test-ModelComplete -ModelDirPath $hfFull) { $resolvedModel = $hfFull }
    }
    if (-not $resolvedModel -and (Test-ModelComplete -ModelDirPath $defaultModelDir)) {
      $resolvedModel = $defaultModelDir
    }
    if (-not $resolvedModel) {
      if (-not [string]::IsNullOrWhiteSpace($env:READALOUD_MODEL)) {
        $resolvedModel = Resolve-FullPath -Path $env:READALOUD_MODEL -Base $repoRoot
      } elseif (-not [string]::IsNullOrWhiteSpace($env:HF_HOME)) {
        $resolvedModel = Resolve-FullPath -Path $env:HF_HOME -Base $repoRoot
      } else {
        $resolvedModel = $defaultModelDir
      }
    }
    if ($existingModel -and ($resolvedModel -ne (Resolve-FullPath -Path $existingModel -Base $repoRoot))) {
      Write-Host "  Repair: launcher READALOUD_MODEL was '$existingModel' (missing/incomplete); using '$resolvedModel'."
    }
  }
  Write-Host "  Model  : $resolvedModel"
  Ensure-Model -ModelDirPath $resolvedModel -PythonExe $resolvedPython

  # --- Voices: explicit; else existing if file exists; else env/default; generate only if absent.
  $resolvedVoices = $null
  $existingVoices = Get-LauncherEnv -Values $existing -Name 'READALOUD_VOICES'
  if (-not [string]::IsNullOrWhiteSpace($VoicesFile)) {
    $resolvedVoices = Resolve-FullPath -Path $VoicesFile -Base $repoRoot
  } elseif ($existingVoices -and (Test-Path -LiteralPath (Resolve-FullPath -Path $existingVoices -Base $repoRoot) -PathType Leaf)) {
    $resolvedVoices = Resolve-FullPath -Path $existingVoices -Base $repoRoot
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_VOICES) -and (Test-Path -LiteralPath (Resolve-FullPath -Path $env:READALOUD_VOICES -Base $repoRoot) -PathType Leaf)) {
    $resolvedVoices = Resolve-FullPath -Path $env:READALOUD_VOICES -Base $repoRoot
  } elseif (-not [string]::IsNullOrWhiteSpace($defaultVoicesFile) -and (Test-Path -LiteralPath $defaultVoicesFile -PathType Leaf)) {
    $resolvedVoices = Resolve-FullPath -Path $defaultVoicesFile -Base $repoRoot
  } else {
    if (-not [string]::IsNullOrWhiteSpace($defaultVoicesFile)) {
      $resolvedVoices = Resolve-FullPath -Path $defaultVoicesFile -Base $repoRoot
    } else {
      throw 'APPDATA is not set and -VoicesFile was not given. Pass -VoicesFile or define %APPDATA%.'
    }
  }
  if ($existingVoices -and ($resolvedVoices -ne (Resolve-FullPath -Path $existingVoices -Base $repoRoot)) -and (Test-Path -LiteralPath $resolvedVoices -PathType Leaf)) {
    Write-Host "  Repair: launcher READALOUD_VOICES was '$existingVoices' (missing); using '$resolvedVoices'."
  }
  Write-Host "  Voices : $resolvedVoices"
  Ensure-Voices -VoicesFilePath $resolvedVoices -PythonExe $resolvedPython

  Write-Host ''
  Write-Host '[bootstrap] Delegating host copy/launcher/process-stop/smoke to scripts\update-host.ps1'
  $updateArgs = @{ InstallDir = $InstallDir }
  if ($resolvedPython) { $updateArgs['PythonPath'] = $resolvedPython }
  if ($resolvedModel) { $updateArgs['ModelDir'] = $resolvedModel }
  if ($resolvedVoices) { $updateArgs['VoicesFile'] = $resolvedVoices }
  if ($NoKill) { $updateArgs['NoKill'] = $true }
  if ($WhatIfPreference) { $updateArgs['WhatIf'] = $true }
  & $updateScript @updateArgs
}

# ---------------------------------------------------------------------------
# 4. Dispatch
# ---------------------------------------------------------------------------
if ($resolvedMode -eq 'update') {
  Invoke-UpdateFlow
} else {
  Invoke-InstallFlow
}

Write-NextSteps
