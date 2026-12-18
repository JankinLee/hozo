param(
  [switch]$NoUi
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$installerInclude = Join-Path $root 'build\installer.nsh'
if (-not (Test-Path -LiteralPath $installerInclude)) { throw "NSIS include not found: $installerInclude" }
$makensis = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'electron-builder\Cache') -Directory -Filter 'nsis-*' -ErrorAction SilentlyContinue |
  ForEach-Object { Get-ChildItem $_.FullName -Recurse -Filter 'makensis.exe' -ErrorAction SilentlyContinue } |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $makensis) { throw 'makensis.exe not found in the electron-builder cache; run pnpm package:nsis once first.' }

$work = Join-Path $env:TEMP ('hozo-nsis-choice-harness-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$harnessExe = Join-Path $work 'hozo-n8-harness-installer.exe'
$windowTitle = 'HozoN8Harness Uninstall'
$includeLine = '!include "' + $installerInclude + '"'

$nsi = @(
  'Unicode true',
  'Name "HozoN8Harness"',
  'OutFile "hozo-n8-harness-installer.exe"',
  'InstallDir "$TEMP\hozo-n8-harness-install"',
  'RequestExecutionLevel user',
  '',
  '!include "MUI2.nsh"',
  '!define BUILD_UNINSTALLER',
  $includeLine,
  '',
  '!insertmacro MUI_PAGE_INSTFILES',
  '!insertmacro customUnWelcomePage',
  '!insertmacro MUI_UNPAGE_INSTFILES',
  '!insertmacro MUI_UNPAGE_FINISH',
  '!insertmacro MUI_LANGUAGE "English"',
  '',
  'Function un.onInit',
  '  !insertmacro customUnInit',
  'FunctionEnd',
  '',
  'Section "Install"',
  '  SetOutPath $INSTDIR',
  '  FileOpen $0 "$INSTDIR\placeholder.txt" w',
  '  FileWrite $0 "harness"',
  '  FileClose $0',
  '  WriteUninstaller "$INSTDIR\uninstall.exe"',
  'SectionEnd',
  '',
  'Section "Uninstall"',
  '  !insertmacro customUnInstall',
  'SectionEnd',
  ''
) -join [Environment]::NewLine
Set-Content -LiteralPath (Join-Path $work 'harness.nsi') -Value $nsi -Encoding UTF8
Push-Location $work
try {
  $compileLog = & $makensis /V2 'harness.nsi' 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "NSIS harness compile failed: $compileLog" }
} finally { Pop-Location }
if (-not (Test-Path -LiteralPath $harnessExe)) { throw 'NSIS harness exe was not produced' }
'PASS NSIS checkbox harness compiled with build/installer.nsh'

function New-TempEnvironment {
  param([string]$Dir)
  $envProfile = Join-Path $Dir 'profile'
  $envInstall = Join-Path $Dir 'install'
  $envTemp = Join-Path $Dir 'temp'
  New-Item -ItemType Directory -Force -Path $envProfile, $envTemp | Out-Null
  $saved = @{}
  foreach ($k in @('USERPROFILE', 'HOME', 'TEMP', 'TMP')) { $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process') }
  $env:USERPROFILE = $envProfile
  $env:HOME = $envProfile
  $env:TEMP = $envTemp
  $env:TMP = $envTemp
  return [pscustomobject]@{ Profile = $envProfile; Install = $envInstall; Temp = $envTemp; Saved = $saved }
}
function Restore-TempEnvironment([hashtable]$Saved) {
  foreach ($k in $Saved.Keys) { [Environment]::SetEnvironmentVariable($k, $Saved[$k], 'Process') }
}
function Stop-HarnessProcesses {
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($work, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object {
    try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {}
  }
}
function New-HistoricalProfile([string]$Profile) {
  $hozo = Join-Path $Profile '.hozo'
  New-Item -ItemType Directory -Force (Join-Path $hozo 'attention') | Out-Null
  Set-Content -LiteralPath (Join-Path $hozo 'attention\ledger.jsonl') -Value '{"sentinel":true}' -Encoding Ascii
  Set-Content -LiteralPath (Join-Path $hozo '.env') -Value 'DEEPSEEK_API_KEY=temp-only' -Encoding Ascii
  return $hozo
}

# 1) Silent branches: /S keeps and logs, /S /DELETE_DATA deletes; no HKCU/shortcut writes.
$silentDir = Join-Path $work 'silent'
$envState = New-TempEnvironment $silentDir
try {
  $hozo = New-HistoricalProfile $envState.Profile
  $p = Start-Process -FilePath $harnessExe -ArgumentList @('/S', "/D=$($envState.Install)") -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw "harness installer exit $($p.ExitCode)" }
  $uninstaller = Join-Path $envState.Install 'uninstall.exe'
  if (-not (Test-Path -LiteralPath $uninstaller)) { throw 'harness uninstaller missing' }
  Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait
  if (-not (Test-Path -LiteralPath (Join-Path $hozo 'attention\ledger.jsonl'))) { throw 'silent /S deleted history data' }
  $log = Join-Path $envState.Temp 'Hozo-uninstall.log'
  if (-not (Test-Path -LiteralPath $log)) { throw 'silent /S did not write Hozo-uninstall.log' }
  if ((Get-Content -LiteralPath $log -Raw) -notmatch 'history data kept at') { throw 'silent /S log missing the keep message' }
  'PASS harness /S kept temp .hozo and logged the keep message'
  Start-Process -FilePath $uninstaller -ArgumentList @('/S', '/DELETE_DATA') -Wait
  if (Test-Path -LiteralPath $hozo) { throw 'silent /S /DELETE_DATA did not delete temp .hozo' }
  if ((Get-Content -LiteralPath $log -Raw) -notmatch 'history data deleted') { throw 'silent /S /DELETE_DATA log missing the deleted message' }
  'PASS harness /S /DELETE_DATA deleted temp .hozo'
} finally { Restore-TempEnvironment $envState.Saved }

if ($NoUi) {
  'SKIP interactive checkbox UI checks (-NoUi)'
} else {
  if (-not ('N8Win' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class N8Win {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr h, EnumProc f, IntPtr p);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  public static string Text(IntPtr h) { var sb=new StringBuilder(2048); GetWindowText(h,sb,sb.Capacity); return sb.ToString(); }
  public static string Cls(IntPtr h) { var sb=new StringBuilder(256); GetClassName(h,sb,sb.Capacity); return sb.ToString(); }
  public static List<string> Top() { var r=new List<string>(); EnumWindows(delegate(IntPtr h, IntPtr l) { if (IsWindowVisible(h)) { uint pid; GetWindowThreadProcessId(h, out pid); r.Add(h.ToInt64()+"|"+pid+"|"+Cls(h)+"|"+Text(h)); } return true; }, IntPtr.Zero); return r; }
  public static List<string> Children(IntPtr h) { var r=new List<string>(); EnumChildWindows(h, delegate(IntPtr c, IntPtr l) { r.Add(c.ToInt64()+"|"+Cls(c)+"|"+Text(c)); return true; }, IntPtr.Zero); return r; }
  public static long Click(IntPtr h) { return SendMessage(h, 0x00F5, IntPtr.Zero, IntPtr.Zero).ToInt64(); }
  public static int Check(IntPtr h) { return SendMessage(h, 0x00F0, IntPtr.Zero, IntPtr.Zero).ToInt32(); }
  public static bool Close(IntPtr h) { return PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
'@
  }
  function Get-TopHwnd {
    foreach ($line in [N8Win]::Top()) {
      $parts = $line -split '\|', 4
      if ($parts.Length -ge 4 -and $parts[2] -eq '#32770' -and $parts[3] -eq $windowTitle) { return [long]$parts[0] }
    }
    return 0
  }
  function Get-ChildButtonHwnd([long]$dlg, [string]$pattern) {
    foreach ($line in [N8Win]::Children([IntPtr]$dlg)) {
      $parts = $line -split '\|', 3
      if ($parts.Length -ge 3 -and $parts[1] -eq 'Button' -and $parts[2] -match $pattern) { return [long]$parts[0] }
    }
    return 0
  }
  function Wait-TopHwnd([int]$seconds = 10) {
    $until = (Get-Date).AddSeconds($seconds)
    do { $h = Get-TopHwnd; if ($h -ne 0) { return $h }; Start-Sleep -Milliseconds 150 } while ((Get-Date) -lt $until)
    return 0
  }
  function Wait-Button([long]$dlg, [string]$pattern, [int]$seconds = 8) {
    $until = (Get-Date).AddSeconds($seconds)
    do { $h = Get-ChildButtonHwnd $dlg $pattern; if ($h -ne 0) { return $h }; Start-Sleep -Milliseconds 150 } while ((Get-Date) -lt $until)
    return 0
  }
  function Wait-TopGone([int]$seconds = 20) {
    $until = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $until -and (Get-TopHwnd) -ne 0) { Start-Sleep -Milliseconds 150 }
    return ((Get-TopHwnd) -eq 0)
  }
  function Run-UiScenario([string]$name, [bool]$tickDelete, [bool]$expectHozo) {
    $scenarioDir = Join-Path $work ('ui-' + $name)
    $envState = New-TempEnvironment $scenarioDir
    try {
      $p = Start-Process -FilePath $harnessExe -ArgumentList @('/S', "/D=$($envState.Install)") -PassThru -Wait
      if ($p.ExitCode -ne 0) { throw "${name}: harness installer exit $($p.ExitCode)" }
      $hozo = New-HistoricalProfile $envState.Profile
      $uninstaller = Join-Path $envState.Install 'uninstall.exe'
      [void](Start-Process -FilePath $uninstaller)
      $dlg = Wait-TopHwnd 10
      if ($dlg -eq 0) { throw "${name}: uninstaller window not found" }
      $next = Wait-Button $dlg 'Next' 5
      if ($next -eq 0) { throw "${name}: Next button not found on welcome page" }
      [N8Win]::Click([IntPtr]$next) | Out-Null
      $checkbox = Wait-Button $dlg 'Also delete Hozo history data' 8
      if ($checkbox -eq 0) { throw "${name}: checkbox not found on options page" }
      $initial = [N8Win]::Check([IntPtr]$checkbox)
      if ($initial -ne 0) { throw "${name}: checkbox should default to unchecked, got state $initial" }
      "PASS ${name}: checkbox present and unchecked by default (state=$initial)"
      if ($tickDelete) {
        [N8Win]::Click([IntPtr]$checkbox) | Out-Null
        Start-Sleep -Milliseconds 200
        $after = [N8Win]::Check([IntPtr]$checkbox)
        if ($after -ne 1) { throw "${name}: checkbox did not toggle to checked, got state $after" }
        "PASS ${name}: clicking checkbox sets checked (state=$after)"
      }
      $go = Wait-Button $dlg 'Uninstall' 5
      if ($go -eq 0) { throw "${name}: Uninstall button not found on options page" }
      [N8Win]::Click([IntPtr]$go) | Out-Null
      # With MUI_UNPAGE_FINISH the uninstaller waits on the Finish page after the
      # uninstall section completes; click it so no harness process is left behind.
      $finish = Wait-Button $dlg 'Finish|Close' 25
      if ($finish -eq 0) { throw "${name}: Finish button not found after uninstall section" }
      [N8Win]::Click([IntPtr]$finish) | Out-Null
      if (-not (Wait-TopGone 10)) { throw "${name}: uninstaller window did not close after Finish" }
      $kept = Test-Path -LiteralPath $hozo
      if ($kept -ne $expectHozo) { throw "${name}: expected .hozo exists=$expectHozo, actual=$kept" }
      "PASS ${name}: .hozo $(if ($kept) { 'kept' } else { 'deleted' }) as expected"
    } finally {
      $h = Get-TopHwnd
      if ($h -ne 0) { [N8Win]::Close([IntPtr]$h) | Out-Null; Start-Sleep -Milliseconds 400 }
      Stop-HarnessProcesses
      Restore-TempEnvironment $envState.Saved
    }
  }
  Run-UiScenario 'keep-default' $false $true
  Run-UiScenario 'tick-delete' $true $false
}

Stop-HarnessProcesses
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
'PASS NSIS checkbox harness: silent branches + (unless -NoUi) checkbox default/tick flows'
