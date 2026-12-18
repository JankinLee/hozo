param(
  [string]$Destination = (Join-Path $env:LOCALAPPDATA 'Hozo'),
  [switch]$NoShortcut
)
$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dest = $Destination
New-Item -ItemType Directory -Force $dest | Out-Null
$srcPath = (Resolve-Path $src).Path.TrimEnd("\")
$destPath = (Resolve-Path $dest).Path.TrimEnd("\")
if ($destPath.StartsWith($srcPath + "\")) { throw "Destination must be outside the extracted folder: $dest" }
Copy-Item (Join-Path $src '*') $dest -Recurse -Force
if (-not $NoShortcut) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut((Join-Path $desktop 'Hozo.lnk'))
  $lnk.TargetPath = Join-Path $dest 'Hozo.exe'
  $lnk.WorkingDirectory = $dest
  $lnk.Save()
}
Write-Host "Hozo installed to $dest"
Write-Host "Data stays in $env:USERPROFILE\.hozo"
