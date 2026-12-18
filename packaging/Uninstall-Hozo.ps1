param(
  [string]$Destination = (Join-Path $env:LOCALAPPDATA 'Hozo'),
  [switch]$NoShortcut,
  [switch]$NoPrompt,
  [switch]$DeleteData
)
$ErrorActionPreference = 'Stop'

# The portable uninstaller is intentionally non-interactive: it never prompts or blocks.
# History data is kept by default; deleting it requires the explicit -DeleteData opt-in.
# -NoPrompt is still accepted for compatibility with earlier invocations.
#
# Resolve the same data root the app uses: %USERPROFILE%\.hozo (Node os.homedir() on Windows
# honors USERPROFILE, so tests can point this at a throwaway profile).
$userProfile = $env:USERPROFILE
if ([string]::IsNullOrWhiteSpace($userProfile)) {
  $userProfile = [Environment]::GetFolderPath('UserProfile')
}
if ([string]::IsNullOrWhiteSpace($userProfile)) { throw 'Hozo uninstall: cannot determine the user profile directory.' }
$profilePath = [IO.Path]::GetFullPath($userProfile).TrimEnd('\')
$dataPath = [IO.Path]::GetFullPath((Join-Path $profilePath '.hozo')).TrimEnd('\')
if ((Split-Path -Leaf $dataPath) -ne '.hozo' -or (Split-Path -Parent $dataPath) -ne $profilePath) {
  throw "Hozo uninstall: refusing unexpected data directory '$dataPath'."
}

$destPath = [IO.Path]::GetFullPath($Destination).TrimEnd('\')
$destRoot = [IO.Path]::GetPathRoot($destPath).TrimEnd('\')
if ([string]::IsNullOrEmpty($destPath) -or $destPath -eq $destRoot -or $destPath -eq $profilePath -or $destPath -eq $dataPath -or $dataPath.StartsWith($destPath + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Hozo uninstall: refusing unsafe install destination '$destPath'."
}

$deleteHistory = [bool]$DeleteData

if (-not $NoShortcut) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  if (-not [string]::IsNullOrWhiteSpace($desktop)) {
    Remove-Item -LiteralPath (Join-Path $desktop 'Hozo.lnk') -Force -ErrorAction SilentlyContinue
  }
}

if (Test-Path -LiteralPath $destPath) {
  Remove-Item -LiteralPath $destPath -Recurse -Force
}
if (Test-Path -LiteralPath $destPath) { throw "Hozo uninstall: could not remove install directory '$destPath'." }

$dataExists = Test-Path -LiteralPath $dataPath
if ($deleteHistory) {
  if ($dataExists) {
    Remove-Item -LiteralPath $dataPath -Recurse -Force
    if (Test-Path -LiteralPath $dataPath) { throw "Hozo uninstall: could not delete history data at '$dataPath'." }
    Write-Output "Hozo history data deleted: $dataPath"
  } else {
    Write-Output "No Hozo history data found at $dataPath; nothing to delete."
  }
} elseif ($dataExists) {
  Write-Output "Hozo history data kept at $dataPath (default; pass -DeleteData to delete it)."
} else {
  Write-Output "Hozo history data kept (no data folder at $dataPath)."
}
Write-Output "Hozo removed from $destPath."
