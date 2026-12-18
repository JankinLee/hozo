param(
  [string]$Zip = (Join-Path (Split-Path -Parent $PSScriptRoot) 'release\Hozo-1.1.0-portable-win-x64.zip')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path $Zip)) { throw "ZIP not found: $Zip" }
$work = Join-Path $env:TEMP ('hozo-clean-' + [guid]::NewGuid().ToString('N'))
$unzipped = Join-Path $work 'unzipped'
$installed = Join-Path $work 'installed'
$profile = Join-Path $work 'profile'
$appLocal = Join-Path $profile 'AppData\Local'
$appRoaming = Join-Path $profile 'AppData\Roaming'
$data = Join-Path $profile '.hozo\attention'
New-Item -ItemType Directory -Force $unzipped,$profile,$appLocal,$appRoaming | Out-Null
Expand-Archive -Path $Zip -DestinationPath $unzipped -Force
& (Join-Path $unzipped 'Install-Hozo.ps1') -Destination $installed -NoShortcut
$saved = @{
  USERPROFILE = $env:USERPROFILE
  HOME = $env:HOME
  LOCALAPPDATA = $env:LOCALAPPDATA
  APPDATA = $env:APPDATA
  HOZO_ATTENTION_DIR = $env:HOZO_ATTENTION_DIR
  HOZO_SMOKE = $env:HOZO_SMOKE
}
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$env:USERPROFILE = $profile
$env:HOME = $profile
$env:LOCALAPPDATA = $appLocal
$env:APPDATA = $appRoaming
Remove-Item Env:HOZO_ATTENTION_DIR -ErrorAction SilentlyContinue
$env:HOZO_SMOKE = '1'
$sw = [Diagnostics.Stopwatch]::StartNew()
$uninstalled = $false
try {
  $p = Start-Process -FilePath (Join-Path $installed 'Hozo.exe') -PassThru
  if (-not $p.WaitForExit(30000)) { throw 'Hozo did not exit within 30s' }
  for ($i = 0; $i -lt 20 -and -not (Test-Path (Join-Path $data "workspace\app-smoke.png")); $i++) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-Path (Join-Path $data 'frames\work.md'))) { throw 'bootstrap frame missing in fresh profile' }
  if (-not (Test-Path (Join-Path $data 'workspace\app-smoke.png'))) { throw 'screenshot missing' }
  $sw.Stop()
  Copy-Item (Join-Path $data 'workspace\app-smoke.png') (Join-Path $root 'release\clean-profile-smoke.png') -Force
  "PASS fresh-profile install + first run in $([math]::Round($sw.Elapsed.TotalSeconds,1))s"
  "profile: $profile"

  # Uninstall while USERPROFILE/HOME still point at the throwaway profile. The
  # portable uninstaller is non-interactive: default = keep, no prompt/blocking.
  $uninstallOut = (& (Join-Path $unzipped 'Uninstall-Hozo.ps1') -Destination $installed -NoShortcut 2>&1 | Out-String)
  if (Test-Path $installed) { throw 'uninstall left the install directory' }
  if (-not (Test-Path (Join-Path $profile '.hozo\attention\frames\work.md'))) { throw 'default uninstall deleted profile history' }
  if ($uninstallOut -notmatch 'kept') { throw "default uninstall did not say history was kept: $uninstallOut" }
  $uninstalled = $true
  'PASS default uninstall kept history data (temp profile only)'
} finally {
  if (-not $uninstalled -and (Test-Path (Join-Path $unzipped 'Uninstall-Hozo.ps1')) -and (Test-Path $installed)) {
    try { & (Join-Path $unzipped 'Uninstall-Hozo.ps1') -Destination $installed -NoShortcut | Out-Null } catch {}
  }
  if ($null -eq $saved.USERPROFILE) { Remove-Item Env:USERPROFILE -ErrorAction SilentlyContinue } else { $env:USERPROFILE = $saved.USERPROFILE }
  if ($null -eq $saved.HOME) { Remove-Item Env:HOME -ErrorAction SilentlyContinue } else { $env:HOME = $saved.HOME }
  if ($null -eq $saved.LOCALAPPDATA) { Remove-Item Env:LOCALAPPDATA -ErrorAction SilentlyContinue } else { $env:LOCALAPPDATA = $saved.LOCALAPPDATA }
  if ($null -eq $saved.APPDATA) { Remove-Item Env:APPDATA -ErrorAction SilentlyContinue } else { $env:APPDATA = $saved.APPDATA }
  if ($null -eq $saved.HOZO_ATTENTION_DIR) { Remove-Item Env:HOZO_ATTENTION_DIR -ErrorAction SilentlyContinue } else { $env:HOZO_ATTENTION_DIR = $saved.HOZO_ATTENTION_DIR }
  if ($null -eq $saved.HOZO_SMOKE) { Remove-Item Env:HOZO_SMOKE -ErrorAction SilentlyContinue } else { $env:HOZO_SMOKE = $saved.HOZO_SMOKE }
  Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}
