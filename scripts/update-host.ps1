#requires -Version 5.1
<#
.SYNOPSIS
  One-command upgrade for the installed Read Aloud Lite native host.

.DESCRIPTION
  Idempotent and safe to run from the repository root after `host/` code
  changes. It does three things in order:

    1. Runs host\install.ps1 (copies host files + regenerates launcher.cmd +
       refreshes the native manifest/registry keys). Detected paths are read
       from the existing launcher.cmd so an existing install keeps its
       Python/model/voices configuration; explicit parameters win.
    2. Stops only ReadAloudLite host python processes, matched by command line
       containing <InstallDir>\host\host.py. Unrelated python processes are
       never touched. Skip with -NoKill (or just Reload the extension, which
       drops the port and lets the host exit on EOF).
    3. Runs the installed host\_smoke.py with the same interpreter and env the
       launcher uses, proving the upgraded host still synthesises speech.

  No admin rights are needed (everything is per-user: %LOCALAPPDATA% and HKCU).
  No secrets/tokens are read or printed. Restarting the browser or rebooting
  does NOT need this script: the browser spawns the installed launcher itself.
  Re-run it only after pulling/merging changes under host/.

.PARAMETER PythonPath
  Interpreter that owns the TTS venv. Default: READALOUD_PY from the existing
  launcher.cmd, else $env:READALOUD_PY, else install.ps1 auto-detection.

.PARAMETER ModelDir
  Hugging Face cache folder of the model (HF_HOME). Default: READALOUD_MODEL
  from the existing launcher.cmd, else $env:READALOUD_MODEL / $env:HF_HOME,
  else install.ps1 auto-detection.

.PARAMETER VoicesFile
  Path to voices.json. Default: READALOUD_VOICES from the existing
  launcher.cmd, else $env:READALOUD_VOICES, else install.ps1 auto-detection.

.PARAMETER InstallDir
  Where the host is installed. Default: %LOCALAPPDATA%\ReadAloudLite.

.PARAMETER NoKill
  Skip stopping the running host python process (step 2).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1 -WhatIf

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\update-host.ps1 -NoKill
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$PythonPath,
  [string]$ModelDir,
  [string]$VoicesFile,
  [string]$InstallDir,
  [switch]$NoKill
)

$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $here
$installScript = Join-Path $repoRoot 'host\install.ps1'

if (-not (Test-Path -LiteralPath $installScript -PathType Leaf)) {
  throw "Missing host\install.ps1 under $repoRoot - run this script from the extension repo."
}
if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'manifest.json') -PathType Leaf)) {
  throw "Missing manifest.json under $repoRoot - run this script from the extension repo."
}

function Resolve-FullPath {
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

function Test-UsablePythonExe {
  <# True only for a real, non-empty python.exe (never a .cmd/.bat shim or
     the 0-byte Microsoft Store alias). Used so -WhatIf never hands
     host\install.ps1 a stale/nonexistent -PythonPath. #>
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  if ([IO.Path]::GetExtension($Path) -ne '.exe') { return $false }
  try {
    return (Get-Item -LiteralPath $Path -Force).Length -gt 0
  } catch {
    return $false
  }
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

function Get-HostPythonProcesses {
  <# Only python processes whose command line runs <InstallDir>\host\host.py. #>
  param([Parameter(Mandatory)][string]$HostPy)
  $found = @()
  # The preference variable (set by -WhatIf) would make the CimCmdlets module
  # import print noisy "Set Alias" What-if lines; the query itself is read-only.
  $previousWhatIf = $WhatIfPreference
  $WhatIfPreference = $false
  try {
    $candidates = Get-CimInstance -ClassName Win32_Process `
      -Filter "Name = 'python.exe' OR Name = 'pythonw.exe'" -ErrorAction Stop
  } catch {
    Write-Warning "Could not inspect python process command lines: $($_.Exception.Message)"
    return $found
  } finally {
    $WhatIfPreference = $previousWhatIf
  }
  foreach ($proc in $candidates) {
      if ([int]$proc.ProcessId -eq $PID) { continue }
      $commandLine = $proc.CommandLine
      if ([string]::IsNullOrWhiteSpace($commandLine)) { continue }
      if ($commandLine.IndexOf($HostPy, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $found += $proc
      }
  }
  return $found
}

# ---------------------------------------------------------------------------
# 0. Resolve the install dir and keep the existing launcher's configuration
# ---------------------------------------------------------------------------
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw 'LOCALAPPDATA is not set. Pass -InstallDir to choose the install folder.'
  }
  $InstallDir = Join-Path $env:LOCALAPPDATA 'ReadAloudLite'
}
$InstallDir = Resolve-FullPath -Path $InstallDir -Base $repoRoot
$hostDir = Join-Path $InstallDir 'host'
$launcherPath = Join-Path $hostDir 'launcher.cmd'
$hostScript = Join-Path $hostDir 'host.py'
$existing = Read-LauncherValues -LauncherPath $launcherPath

# Explicit parameter > existing launcher.cmd > environment (installer also
# auto-detects when nothing is passed).
if ([string]::IsNullOrWhiteSpace($PythonPath)) {
  if ($existing.ContainsKey('READALOUD_PY') -and -not [string]::IsNullOrWhiteSpace($existing['READALOUD_PY'])) {
    $PythonPath = $existing['READALOUD_PY']
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_PY)) {
    $PythonPath = $env:READALOUD_PY
  }
}
if ([string]::IsNullOrWhiteSpace($ModelDir)) {
  if ($existing.ContainsKey('READALOUD_MODEL') -and -not [string]::IsNullOrWhiteSpace($existing['READALOUD_MODEL'])) {
    $ModelDir = $existing['READALOUD_MODEL']
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_MODEL)) {
    $ModelDir = $env:READALOUD_MODEL
  } elseif (-not [string]::IsNullOrWhiteSpace($env:HF_HOME)) {
    $ModelDir = $env:HF_HOME
  }
}
if ([string]::IsNullOrWhiteSpace($VoicesFile)) {
  if ($existing.ContainsKey('READALOUD_VOICES') -and -not [string]::IsNullOrWhiteSpace($existing['READALOUD_VOICES'])) {
    $VoicesFile = $existing['READALOUD_VOICES']
  } elseif (-not [string]::IsNullOrWhiteSpace($env:READALOUD_VOICES)) {
    $VoicesFile = $env:READALOUD_VOICES
  }
}

Write-Host ''
Write-Host 'Read Aloud Lite - one-command host update'
Write-Host "  Repo        : $repoRoot"
Write-Host "  Install dir : $InstallDir"
Write-Host "  Python      : $(if ($PythonPath) { $PythonPath } else { '(auto-detect)' })"
Write-Host "  Model       : $(if ($ModelDir) { $ModelDir } else { '(auto-detect)' })"
Write-Host "  Voices      : $(if ($VoicesFile) { $VoicesFile } else { '(auto-detect)' })"
if ($WhatIfPreference) { Write-Host '  -WhatIf: preview only, nothing will be changed or stopped.' }
if ($NoKill) { Write-Host '  -NoKill: running host processes will not be stopped.' }

# ---------------------------------------------------------------------------
# 1. Install/copy host + regenerate launcher + refresh manifest/registry
# ---------------------------------------------------------------------------
$installArgs = @{ InstallDir = $InstallDir }
if (-not [string]::IsNullOrWhiteSpace($PythonPath)) { $installArgs['PythonPath'] = $PythonPath }
if (-not [string]::IsNullOrWhiteSpace($ModelDir)) { $installArgs['ModelDir'] = $ModelDir }
if (-not [string]::IsNullOrWhiteSpace($VoicesFile)) { $installArgs['VoicesFile'] = $VoicesFile }
if ($WhatIfPreference) { $installArgs['WhatIf'] = $true }

Write-Host ''
Write-Host '[1/3] Copy host files and regenerate launcher.cmd (host\install.ps1)'
if ($WhatIfPreference -and -not (Test-UsablePythonExe -Path $PythonPath)) {
  # install.ps1 requires a real python.exe even in preview mode; show the
  # step instead of crashing on a stale/missing launcher READALOUD_PY or blank PATH.
  $pythonLabel = if ([string]::IsNullOrWhiteSpace($PythonPath)) { '(none resolved yet)' } else { "'$PythonPath'" }
  Write-Host "  Would run host\install.ps1 -InstallDir `"$InstallDir`" once a usable python.exe is available (resolved PythonPath: $pythonLabel)."
  Write-Host '  Preview skipped calling install.ps1 because no real python.exe exists yet; without -WhatIf it auto-detects or stops with setup instructions.'
} elseif ($PSCmdlet.ShouldProcess($InstallDir, 'Run host\install.ps1')) {
  & $installScript @installArgs
} elseif ($WhatIfPreference) {
  # Preview with the installer's own -WhatIf so every copy/registry step is shown.
  & $installScript @installArgs
}

# ---------------------------------------------------------------------------
# 2. Stop the old host python process (only the ReadAloudLite host.py one)
# ---------------------------------------------------------------------------
Write-Host ''
Write-Host '[2/3] Stop old ReadAloudLite host python process'
if ($NoKill) {
  Write-Host '  Skipped (-NoKill). Reload the extension to drop the port instead.'
} else {
  $targets = @(Get-HostPythonProcesses -HostPy $hostScript)
  if ($targets.Count -eq 0) {
    Write-Host '  No running ReadAloudLite host process found.'
  } else {
    foreach ($proc in $targets) {
      $targetId = [int]$proc.ProcessId
      if ($PSCmdlet.ShouldProcess("python PID $targetId ($hostScript)", 'Stop-Process -Force')) {
        try {
          Stop-Process -Id $targetId -Force -ErrorAction Stop
          Write-Host "  Stopped PID $targetId"
        } catch {
          Write-Warning "Could not stop PID ${targetId}: $($_.Exception.Message)"
        }
      }
    }
  }
}

# ---------------------------------------------------------------------------
# 3. Smoke test the installed host with the new launcher's interpreter/env
# ---------------------------------------------------------------------------
Write-Host ''
Write-Host '[3/3] Smoke test installed host\_smoke.py'
if ($WhatIfPreference) {
  $previewPython = $PythonPath
  if (-not $previewPython) {
    $preview = Read-LauncherValues -LauncherPath $launcherPath
    if ($preview.ContainsKey('READALOUD_PY')) { $previewPython = $preview['READALOUD_PY'] }
  }
  if ($previewPython -and (Test-UsablePythonExe -Path $previewPython)) {
    Write-Host "  Would run: `"$previewPython`" -u `"$hostDir\_smoke.py`""
  } else {
    Write-Host '  Would run host\_smoke.py once install.ps1 resolves python.exe.'
  }
} else {
  $installed = Read-LauncherValues -LauncherPath $launcherPath
  $smokePython = $installed['READALOUD_PY']
  if (-not $smokePython) { $smokePython = $PythonPath }
  if (-not $smokePython -or -not (Test-Path -LiteralPath $smokePython -PathType Leaf)) {
    throw "Cannot run _smoke.py: READALOUD_PY was not found in $launcherPath. Re-run host\install.ps1 -PythonPath <venv\Scripts\python.exe>."
  }
  $smokeScript = Join-Path $hostDir '_smoke.py'
  if (-not (Test-Path -LiteralPath $smokeScript -PathType Leaf)) {
    throw "Missing smoke script: $smokeScript"
  }

  $env:PYTHONUTF8 = '1'
  $env:PYTHONIOENCODING = 'utf-8'
  $env:PYTHONNOUSERSITE = '1'
  if ($installed.ContainsKey('READALOUD_MODEL') -and $installed['READALOUD_MODEL']) {
    $env:READALOUD_MODEL = $installed['READALOUD_MODEL']
  }
  if ($installed.ContainsKey('READALOUD_VOICES') -and $installed['READALOUD_VOICES']) {
    $env:READALOUD_VOICES = $installed['READALOUD_VOICES']
  }

  Push-Location $hostDir
  try {
    & $smokePython -u $smokeScript
  } finally {
    Pop-Location
  }
  if ($LASTEXITCODE -ne 0) {
    throw "Smoke test failed (exit $LASTEXITCODE). Check host.log and docs/native-host-packaging.md."
  }
  Write-Host '  Smoke test OK (host\_smoke.py exited 0).'
}

Write-Host ''
if ($WhatIfPreference) {
  Write-Host 'Done (-WhatIf): nothing was copied, stopped or run.'
} else {
  Write-Host 'Done. Next: Reload the extension and reload the reading tab.'
  Write-Host 'Normal browser restart/reboot does NOT need this script - the browser spawns the installed host itself.'
  Write-Host 'Run it again only when host\ code changes (or the extension warns that the host is outdated).'
}
