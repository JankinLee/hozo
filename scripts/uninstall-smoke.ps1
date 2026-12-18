param(
  [string]$Script = (Join-Path (Split-Path -Parent $PSScriptRoot) 'packaging\Uninstall-Hozo.ps1')
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Script)) { throw "Uninstall script not found: $Script" }
$scriptPath = (Resolve-Path -LiteralPath $Script).Path
$ps = (Get-Command powershell.exe -ErrorAction SilentlyContinue).Source
if (-not $ps) { $ps = (Get-Command pwsh.exe).Source }
$work = Join-Path $env:TEMP ('hozo-uninstall-smoke-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$caseCount = 0

function Assert-True {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) { throw "ASSERT FAILED: $Message" }
}

function New-Case {
  param([string]$Name, [switch]$NoData)
  $caseDir = Join-Path $work $Name
  $profileDir = Join-Path $caseDir 'profile'
  $installDir = Join-Path $caseDir 'install'
  $hozoDir = Join-Path $profileDir '.hozo'
  New-Item -ItemType Directory -Force -Path $installDir, $profileDir | Out-Null
  Set-Content -LiteralPath (Join-Path $installDir 'Hozo.exe') -Value 'stub' -Encoding Ascii
  Set-Content -LiteralPath (Join-Path $profileDir 'outside.txt') -Value 'must survive' -Encoding Ascii
  if (-not $NoData) {
    New-Item -ItemType Directory -Force -Path (Join-Path $hozoDir 'attention\frames') | Out-Null
    Set-Content -LiteralPath (Join-Path $hozoDir 'attention\frames\work.md') -Value 'stub frame' -Encoding Ascii
    Set-Content -LiteralPath (Join-Path $hozoDir 'attention\ledger.jsonl') -Value '{"sentinel":true}' -Encoding Ascii
    Set-Content -LiteralPath (Join-Path $hozoDir '.env') -Value 'DEEPSEEK_API_KEY=temp-only' -Encoding Ascii
  }
  return [pscustomobject]@{ Name = $Name; Dir = $caseDir; Profile = $profileDir; Install = $installDir; Hozo = $hozoDir }
}

function Invoke-Uninstall {
  param([object]$Case, [AllowNull()][string]$StdinText, [string[]]$Extra = @(), [string]$DestinationOverride = '', [switch]$KeepStdinOpen)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $ps
  $destArg = $Case.Install
  if ($DestinationOverride -ne '') { $destArg = $DestinationOverride }
  $argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $scriptPath + '" -Destination "' + $destArg + '" -NoShortcut'
  if ($Extra.Count -gt 0) { $argLine += ' ' + ($Extra -join ' ') }
  $psi.Arguments = $argLine
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  # Every case gets a throwaway profile; never let the child resolve the real ~/.hozo.
  $psi.EnvironmentVariables['USERPROFILE'] = $Case.Profile
  $psi.EnvironmentVariables['HOME'] = $Case.Profile
  $psi.EnvironmentVariables['LOCALAPPDATA'] = (Join-Path $Case.Profile 'AppData\Local')
  $psi.EnvironmentVariables['APPDATA'] = (Join-Path $Case.Profile 'AppData\Roaming')
  $p = New-Object System.Diagnostics.Process
  $p.StartInfo = $psi
  [void]$p.Start()
  if ($null -ne $StdinText) { $p.StandardInput.Write($StdinText); $p.StandardInput.Flush() }
  if (-not $KeepStdinOpen) { $p.StandardInput.Close() }
  # KeepStdinOpen + a live empty pipe proves the uninstaller never blocks on input.
  if (-not $p.WaitForExit(15000)) {
    try { $p.Kill() } catch {}
    throw "Uninstaller timed out (would have blocked waiting for input): $($Case.Name)"
  }
  $stdout = $p.StandardOutput.ReadToEnd()
  $stderr = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  $exitCode = $p.ExitCode
  try { $p.StandardInput.Close() } catch {}
  $p.Dispose()
  return [pscustomobject]@{ ExitCode = $exitCode; Stdout = $stdout; Stderr = $stderr; Text = ($stdout + $stderr) }
}

function Invoke-KeepOrDeleteCase {
  param([string]$Name, [AllowNull()][string]$StdinText, [string[]]$Extra = @(), [switch]$NoData, [switch]$ExpectDelete, [switch]$ExpectNothingToDelete, [switch]$KeepStdinOpen, [string]$ExpectText = '')
  $script:caseCount++
  $c = New-Case -Name $Name -NoData:$NoData
  $r = Invoke-Uninstall -Case $c -StdinText $StdinText -Extra $Extra -KeepStdinOpen:$KeepStdinOpen
  if ($r.ExitCode -ne 0) { throw "$Name exited $($r.ExitCode): $($r.Text)" }
  Assert-True (-not (Test-Path -LiteralPath $c.Install)) "$Name should remove the install directory"
  Assert-True (Test-Path -LiteralPath (Join-Path $c.Profile 'outside.txt')) "$Name must not touch files outside .hozo"
  if ($ExpectDelete) {
    Assert-True (-not (Test-Path -LiteralPath $c.Hozo)) "$Name should delete .hozo"
    Assert-True ($r.Text -match 'deleted') "$Name should print a deleted message, got: $($r.Text)"
  } elseif ($ExpectNothingToDelete) {
    Assert-True (-not (Test-Path -LiteralPath $c.Hozo)) "$Name should not create .hozo"
    Assert-True ($r.Text -match 'nothing to delete') "$Name should say there was nothing to delete, got: $($r.Text)"
  } elseif ($NoData) {
    Assert-True (-not (Test-Path -LiteralPath $c.Hozo)) "$Name should not create .hozo"
    Assert-True ($r.Text -match 'kept') "$Name should print a kept message, got: $($r.Text)"
  } else {
    Assert-True (Test-Path -LiteralPath (Join-Path $c.Hozo 'attention\ledger.jsonl')) "$Name should keep the ledger"
    Assert-True (Test-Path -LiteralPath (Join-Path $c.Hozo 'attention\frames\work.md')) "$Name should keep frames"
    Assert-True (Test-Path -LiteralPath (Join-Path $c.Hozo '.env')) "$Name should keep .env"
    Assert-True ($r.Text -match 'kept') "$Name should print a kept message, got: $($r.Text)"
    Assert-True ($r.Text -notmatch 'Type Yes|to delete, or No') "$Name should not print an interactive prompt, got: $($r.Text)"
  }
  if ($ExpectText -ne '') { Assert-True ($r.Text -match $ExpectText) "$Name output should match '$ExpectText', got: $($r.Text)" }
  if (-not $NoData) { Assert-True ($r.Text.Contains($c.Hozo)) "$Name should name the temp data folder, got: $($r.Text)" }
  Write-Output "PASS $Name"
}

try {
  # Default invocation must return promptly even though stdin stays open: no blocking prompt.
  Invoke-KeepOrDeleteCase -Name 'default-keeps-open-stdin' -StdinText $null -KeepStdinOpen -ExpectText 'default'
  Invoke-KeepOrDeleteCase -Name 'default-ignores-open-stdin-yes' -StdinText "Yes`r`n" -KeepStdinOpen -ExpectText 'kept'
  Invoke-KeepOrDeleteCase -Name 'noprompt-compat-keeps' -Extra @('-NoPrompt') -StdinText $null -KeepStdinOpen -ExpectText 'kept'
  Invoke-KeepOrDeleteCase -Name 'noprompt-ignores-stdin-yes' -Extra @('-NoPrompt') -StdinText "Yes`r`n" -KeepStdinOpen
  Invoke-KeepOrDeleteCase -Name 'default-missing-data' -StdinText $null -NoData -KeepStdinOpen
  Invoke-KeepOrDeleteCase -Name 'delete-switch-deletes' -Extra @('-DeleteData') -StdinText $null -ExpectDelete -KeepStdinOpen
  Invoke-KeepOrDeleteCase -Name 'delete-switch-deletes-with-open-stdin-no' -Extra @('-DeleteData') -StdinText "No`r`n" -ExpectDelete -KeepStdinOpen
  Invoke-KeepOrDeleteCase -Name 'noprompt-delete-switch-deletes' -Extra @('-NoPrompt', '-DeleteData') -StdinText $null -ExpectDelete
  Invoke-KeepOrDeleteCase -Name 'delete-switch-missing-data' -Extra @('-DeleteData') -StdinText $null -NoData -ExpectNothingToDelete

  # Safety guard: an install destination that is the profile, the data dir, or an ancestor must be refused.
  $script:caseCount++
  $c = New-Case -Name 'unsafe-destination-profile'
  $r = Invoke-Uninstall -Case $c -StdinText $null -Extra @() -DestinationOverride $c.Profile
  Assert-True ($r.ExitCode -ne 0) 'unsafe destination (profile) should fail'
  Assert-True ($r.Text -match 'refusing unsafe') "unsafe destination should explain refusal, got: $($r.Text)"
  Assert-True (Test-Path -LiteralPath (Join-Path $c.Hozo 'attention\ledger.jsonl')) 'unsafe destination must not delete data'
  Assert-True (Test-Path -LiteralPath (Join-Path $c.Install 'Hozo.exe')) 'unsafe destination must not delete install'
  Write-Output 'PASS unsafe-destination-profile'

  $script:caseCount++
  $c = New-Case -Name 'unsafe-destination-ancestor'
  $r = Invoke-Uninstall -Case $c -StdinText $null -Extra @('-DeleteData') -DestinationOverride $c.Dir
  Assert-True ($r.ExitCode -ne 0) 'unsafe destination (ancestor) should fail'
  Assert-True ($r.Text -match 'refusing unsafe') "unsafe ancestor destination should explain refusal, got: $($r.Text)"
  Assert-True (Test-Path -LiteralPath (Join-Path $c.Hozo 'attention\ledger.jsonl')) 'unsafe ancestor destination must not delete data even with -DeleteData'
  Assert-True (Test-Path -LiteralPath (Join-Path $c.Install 'Hozo.exe')) 'unsafe ancestor destination must not delete install'
  Write-Output 'PASS unsafe-destination-ancestor'

  Write-Output "PASS uninstall-choice smoke: $script:caseCount cases (non-interactive, all in temp profiles)"
} finally {
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
