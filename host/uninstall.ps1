#requires -Version 5.1
<#
.SYNOPSIS
  Uninstall the Read Aloud Lite native messaging host.

.DESCRIPTION
  Removes the HKCU\...\NativeMessagingHosts keys for Chrome/Edge/Chromium/Brave
  and deletes the install folder (%LOCALAPPDATA%\ReadAloudLite: host copy, the
  generated launcher.cmd, the native manifest, host.log).
  The extension itself is removed from chrome://extensions by the user.

  Portable: nothing here is machine-specific. Pass -InstallDir only when
  install.ps1 was run with a custom -InstallDir.

  Safety (reviewer F3): an explicit -InstallDir is only deleted when its leaf is
  "ReadAloudLite" AND it lives under %LOCALAPPDATA%. Anything else (a portable
  install on another drive, a typo) is refused unless -Force is given, so a
  mistyped path can never wipe an unrelated folder. With -WhatIf nothing is
  removed; the same guard is evaluated first, so a bad target fails loudly
  instead of previewing a dangerous delete.

.PARAMETER InstallDir
  Install folder to delete. Default: %LOCALAPPDATA%\ReadAloudLite.

.PARAMETER Force
  Delete an explicit -InstallDir that fails the safety check above. Only use it
  when you know that folder is a Read Aloud Lite install (e.g. a portable one).

.EXAMPLE
  .\host\uninstall.ps1

.EXAMPLE
  .\host\uninstall.ps1 -WhatIf
  Print what would be removed, change nothing.

.EXAMPLE
  .\host\uninstall.ps1 -InstallDir 'D:\Portable\ReadAloudLite' -Force
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$InstallDir,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$HostName = 'com.readaloudlite.host'

# ---------------------------------------------------------------------------
# 1. Resolve the install folder, then refuse anything that is not clearly ours
# ---------------------------------------------------------------------------
$explicitTarget = -not [string]::IsNullOrWhiteSpace($InstallDir)
if (-not $explicitTarget) {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw 'Không thấy $env:LOCALAPPDATA. Truyền -InstallDir hoặc đặt biến môi trường LOCALAPPDATA.'
  }
  $InstallDir = Join-Path $env:LOCALAPPDATA 'ReadAloudLite'
}
$InstallDir = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($InstallDir))
if ($InstallDir.Length -gt 3) { $InstallDir = $InstallDir.TrimEnd([char]'\', [char]'/') }

if ($explicitTarget -and -not $Force) {
  $leafOk = (Split-Path -Leaf $InstallDir) -eq 'ReadAloudLite'
  $underLocalAppData = $false
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $localRoot = [IO.Path]::GetFullPath($env:LOCALAPPDATA)
    if ($localRoot.Length -gt 3) { $localRoot = $localRoot.TrimEnd([char]'\', [char]'/') }
    $prefix = $localRoot + [IO.Path]::DirectorySeparatorChar
    $underLocalAppData = $InstallDir.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  }
  if (-not $leafOk -or -not $underLocalAppData) {
    throw "Từ chối xoá '$InstallDir': -InstallDir chỉ được xoá khi thư mục tên 'ReadAloudLite' và nằm dưới $($env:LOCALAPPDATA). Nếu đây thực sự là thư mục bạn đã cài (ví dụ bản portable), chạy lại với -Force."
  }
}

# ---------------------------------------------------------------------------
# 2. Browser registry keys
# ---------------------------------------------------------------------------
$browserRoots = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
  'HKCU:\Software\Chromium\NativeMessagingHosts',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'
)

foreach ($root in $browserRoots) {
  $key = Join-Path $root $HostName
  if (Test-Path $key) {
    if ($PSCmdlet.ShouldProcess($key, 'Xoá khoá registry native host')) {
      Remove-Item $key -Recurse -Force
      Write-Host "Đã xoá: $key"
    }
  } else {
    Write-Host "Không có (bỏ qua): $key"
  }
}

# ---------------------------------------------------------------------------
# 3. Install folder (host, generated launcher.cmd, native manifest, host.log)
# ---------------------------------------------------------------------------
if (Test-Path $InstallDir) {
  if ($PSCmdlet.ShouldProcess($InstallDir, 'Xoá thư mục cài đặt (host, launcher sinh ra, manifest, log)')) {
    Remove-Item $InstallDir -Recurse -Force
    Write-Host "Đã xoá: $InstallDir"
  }
} else {
  Write-Host "Không có (bỏ qua): $InstallDir"
}

Write-Host ''
if ($WhatIfPreference) {
  Write-Host 'Xong (-WhatIf): không có gì bị xoá.'
} else {
  Write-Host 'Đã gỡ native host. Extension vẫn đọc được bằng giọng hệ điều hành.'
}
