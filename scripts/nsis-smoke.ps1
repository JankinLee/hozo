param(
  [string]$Installer = (Join-Path (Split-Path -Parent $PSScriptRoot) 'release\nsis\Hozo-1.1.0-setup.exe')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path $Installer)) { throw "installer not found: $Installer" }
$work = Join-Path $env:TEMP ('hozo-nsis-' + [guid]::NewGuid().ToString('N'))
$install = Join-Path $work 'app'
$install2 = Join-Path $work 'app2'
$data = Join-Path $work 'data'
$profileDir = Join-Path $work 'profile'
$appLocal = Join-Path $profileDir 'AppData\Local'
$appRoaming = Join-Path $profileDir 'AppData\Roaming'
$tempDir = Join-Path $work 'temp'
$backup = Join-Path $work 'backup'
New-Item -ItemType Directory -Force $work,$profileDir,$appLocal,$appRoaming,$tempDir,$backup | Out-Null

$desktop = [Environment]::GetFolderPath('Desktop')
$programs = [Environment]::GetFolderPath('Programs')
$lnk = Join-Path $desktop 'Hozo.lnk'
$menuLnk = Join-Path $programs 'Hozo.lnk'
# electron-builder NSIS GUID for appId app.hozo.attention (stable across builds).
$guid = '30081714-077f-59b6-94cd-b23ce26905c4'
$installReg = "HKCU:\Software\$guid"
$uninstallReg = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$guid"

# Snapshot any pre-existing Hozo install. Without hiding these keys the installer
# would run the old uninstaller and would overwrite the existing shortcuts while
# this smoke installs to a temp directory.
$hadDesktopLink = Test-Path -LiteralPath $lnk
if ($hadDesktopLink) { Copy-Item -LiteralPath $lnk -Destination (Join-Path $backup 'desktop-Hozo.lnk') -Force }
$hadMenuLink = Test-Path -LiteralPath $menuLnk
if ($hadMenuLink) { Copy-Item -LiteralPath $menuLnk -Destination (Join-Path $backup 'menu-Hozo.lnk') -Force }
$hadInstallReg = Test-Path -LiteralPath $installReg
if ($hadInstallReg) {
  & reg.exe export "HKCU\Software\$guid" (Join-Path $backup 'install.reg') /y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'could not back up existing Hozo install registry key' }
}
$hadUninstallReg = Test-Path -LiteralPath $uninstallReg
if ($hadUninstallReg) {
  & reg.exe export "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\$guid" (Join-Path $backup 'uninstall.reg') /y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'could not back up existing Hozo uninstall registry key' }
}

$saved = @{
  USERPROFILE = $env:USERPROFILE
  HOME = $env:HOME
  LOCALAPPDATA = $env:LOCALAPPDATA
  APPDATA = $env:APPDATA
  TEMP = $env:TEMP
  TMP = $env:TMP
  HOZO_ATTENTION_DIR = $env:HOZO_ATTENTION_DIR
  HOZO_SMOKE = $env:HOZO_SMOKE
  ELECTRON_RUN_AS_NODE = $env:ELECTRON_RUN_AS_NODE
}

function Restore-ExistingState {
  # Remove anything this smoke left, then put the pre-existing state back verbatim.
  if (Test-Path -LiteralPath $installReg) { Remove-Item -LiteralPath $installReg -Recurse -Force }
  if (Test-Path -LiteralPath $uninstallReg) { Remove-Item -LiteralPath $uninstallReg -Recurse -Force }
  if ($hadInstallReg) {
    & reg.exe import (Join-Path $backup 'install.reg') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'failed to restore Hozo install registry backup' }
  }
  if ($hadUninstallReg) {
    & reg.exe import (Join-Path $backup 'uninstall.reg') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'failed to restore Hozo uninstall registry backup' }
  }
  if ($hadDesktopLink) { Copy-Item -LiteralPath (Join-Path $backup 'desktop-Hozo.lnk') -Destination $lnk -Force }
  elseif (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue }
  if ($hadMenuLink) { Copy-Item -LiteralPath (Join-Path $backup 'menu-Hozo.lnk') -Destination $menuLnk -Force }
  elseif (Test-Path -LiteralPath $menuLnk) { Remove-Item -LiteralPath $menuLnk -Force -ErrorAction SilentlyContinue }
}

$sw = [Diagnostics.Stopwatch]::StartNew()
$restoreError = $null
try {
  if ($hadInstallReg) { Remove-Item -LiteralPath $installReg -Recurse -Force }
  if ($hadUninstallReg) { Remove-Item -LiteralPath $uninstallReg -Recurse -Force }

  $env:USERPROFILE = $profileDir
  $env:HOME = $profileDir
  $env:LOCALAPPDATA = $appLocal
  $env:APPDATA = $appRoaming
  $env:TEMP = $tempDir
  $env:TMP = $tempDir
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  $env:HOZO_ATTENTION_DIR = $data
  $env:HOZO_SMOKE = '1'

  $p = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$install") -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw "installer exit $($p.ExitCode)" }
  $exe = Join-Path $install 'Hozo.exe'
  if (-not (Test-Path $exe)) { throw "Hozo.exe not installed at $install" }
  $app = Start-Process -FilePath $exe -PassThru
  if (-not $app.WaitForExit(30000)) { throw 'app did not exit within 30s' }
  for ($i = 0; $i -lt 20 -and -not (Test-Path (Join-Path $data "workspace\app-smoke.png")); $i++) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-Path (Join-Path $data 'frames\work.md'))) { throw 'bootstrap frame missing' }
  if (-not (Test-Path (Join-Path $data 'workspace\app-smoke.png'))) { throw 'screenshot missing' }
  Copy-Item (Join-Path $data 'workspace\app-smoke.png') (Join-Path $root 'release\nsis-smoke.png') -Force

  # The app used the HOZO_ATTENTION_DIR override; simulate the normal ~/.hozo history
  # location inside the throwaway profile so silent uninstall has something to keep.
  $histDir = Join-Path $profileDir '.hozo\attention'
  New-Item -ItemType Directory -Force $histDir | Out-Null
  $sentinel = Join-Path $histDir 'ledger.jsonl'
  Set-Content -LiteralPath $sentinel -Value '{"sentinel":"keep"}' -Encoding Ascii

  $uninstaller = Join-Path $install 'Uninstall Hozo.exe'
  if (-not (Test-Path -LiteralPath $uninstaller)) { throw 'uninstaller missing after install' }
  Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait
  for ($i = 0; $i -lt 40 -and (Test-Path -LiteralPath $install); $i++) { Start-Sleep -Milliseconds 250 }
  if (Test-Path -LiteralPath $install) { throw 'silent uninstall left the install directory' }
  if (-not (Test-Path -LiteralPath $sentinel)) { throw 'silent uninstall (/S) deleted ~/.hozo history data' }
  $logPath = Join-Path $tempDir 'Hozo-uninstall.log'
  if (-not (Test-Path -LiteralPath $logPath)) { throw "silent uninstall did not write $logPath" }
  $log = Get-Content -LiteralPath $logPath -Raw
  if ($log -notmatch 'history data kept at') { throw "silent uninstall log lacks keep message: $log" }
  'PASS NSIS /S kept history data and wrote the silent-keep message'

  # A second silent uninstall with the explicit opt-in must delete the kept data.
  $p2 = Start-Process -FilePath $Installer -ArgumentList @('/S', "/D=$install2") -PassThru -Wait
  if ($p2.ExitCode -ne 0) { throw "second installer exit $($p2.ExitCode)" }
  $uninstaller2 = Join-Path $install2 'Uninstall Hozo.exe'
  if (-not (Test-Path -LiteralPath $uninstaller2)) { throw 'second install has no uninstaller' }
  Start-Process -FilePath $uninstaller2 -ArgumentList @('/S', '/DELETE_DATA') -Wait
  for ($i = 0; $i -lt 40 -and (Test-Path -LiteralPath $install2); $i++) { Start-Sleep -Milliseconds 250 }
  if (Test-Path -LiteralPath $install2) { throw 'silent delete uninstall left the install directory' }
  if (Test-Path -LiteralPath (Join-Path $profileDir '.hozo')) { throw '/S /DELETE_DATA did not delete the temp profile .hozo' }
  $log2 = Get-Content -LiteralPath $logPath -Raw
  if ($log2 -notmatch 'history data deleted') { throw "silent delete log lacks deleted message: $log2" }
  Copy-Item -LiteralPath $logPath -Destination (Join-Path $root 'release\nsis-uninstall-choice.log') -Force
  'PASS NSIS /S /DELETE_DATA deleted the temp profile .hozo (explicit opt-in only)'

  $sw.Stop()
  "PASS NSIS install + first run + uninstall choices in $([math]::Round($sw.Elapsed.TotalSeconds,1))s"
} finally {
  # Leave nothing installed even when an assertion failed, while still inside the temp profile.
  foreach ($dir in @($install, $install2)) {
    $u = Join-Path $dir 'Uninstall Hozo.exe'
    if (Test-Path -LiteralPath $u) { try { Start-Process -FilePath $u -ArgumentList '/S' -Wait -ErrorAction SilentlyContinue } catch {} }
  }
  Start-Sleep -Milliseconds 500
  foreach ($dir in @($install, $install2)) { if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue } }
  try { Restore-ExistingState } catch { $restoreError = $_ }
  foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
  if ($null -ne $restoreError) {
    Write-Error "could not restore the pre-existing Hozo state: $restoreError (backups remain in $backup)"
  } else {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}
