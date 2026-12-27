$ErrorActionPreference = 'Stop'
$desktop = [Environment]::GetFolderPath('Desktop')
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$version = (Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    throw 'Invalid release version.'
}
$installer = Join-Path $projectRoot "src-tauri\target\release\bundle\nsis\SoSo Music_${version}_x64-setup.exe"
if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
    throw 'Build the Windows installer with npm run tauri:build -- --bundles nsis first.'
}
$destination = Join-Path $desktop "SoSo-Music-$version-windows-x64-setup.exe"
Copy-Item -LiteralPath $installer -Destination $destination -Force
Write-Output "Copied installer to $destination"
