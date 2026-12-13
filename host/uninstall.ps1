#requires -Version 5.1
<#
.SYNOPSIS
  Uninstall the Read Aloud Lite native messaging host.

.DESCRIPTION
  Removes the HKCU\...\NativeMessagingHosts keys for Chrome/Edge/Chromium/Brave
  and deletes %LOCALAPPDATA%\ReadAloudLite (host copy, native manifest, log).
  The extension itself is removed from chrome://extensions by the user.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$HostName = 'com.readaloudlite.host'

$browserRoots = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts',
  'HKCU:\Software\Chromium\NativeMessagingHosts',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts'
)

foreach ($root in $browserRoots) {
  $key = Join-Path $root $HostName
  if (Test-Path $key) {
    Remove-Item $key -Recurse -Force
    Write-Host "Đã xoá: $key"
  } else {
    Write-Host "Không có (bỏ qua): $key"
  }
}

$appRoot = Join-Path $env:LOCALAPPDATA 'ReadAloudLite'
if (Test-Path $appRoot) {
  Remove-Item $appRoot -Recurse -Force
  Write-Host "Đã xoá: $appRoot"
} else {
  Write-Host "Không có (bỏ qua): $appRoot"
}

Write-Host ''
Write-Host 'Đã gỡ native host. Extension vẫn đọc được bằng giọng hệ điều hành.'
