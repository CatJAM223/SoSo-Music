param([string]$ExecutablePath)

$ErrorActionPreference = 'Stop'
if (-not $ExecutablePath) {
    $ExecutablePath = Join-Path $env:LOCALAPPDATA 'SoSo Music\soso-music.exe'
}
if (-not (Test-Path -LiteralPath $ExecutablePath -PathType Leaf)) {
    throw 'Install SoSo Music or pass the path to the installed Tauri executable with -ExecutablePath.'
}
$target = (Resolve-Path -LiteralPath $ExecutablePath).Path
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktop 'SoSo Music.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $target
$shortcut.WorkingDirectory = Split-Path -LiteralPath $target
$shortcut.IconLocation = "$target,0"
$shortcut.Description = 'SoSo Music Player'
$shortcut.Save()
Write-Output "Shortcut created at $shortcutPath"
