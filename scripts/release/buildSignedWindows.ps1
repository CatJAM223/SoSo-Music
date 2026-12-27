param(
    [string]$Thumbprint = $env:SOSO_SIGNING_THUMBPRINT,
    [string]$TimestampUrl = $env:SOSO_TIMESTAMP_URL
)

$ErrorActionPreference = 'Stop'
if ($Thumbprint -notmatch '^[A-Fa-f0-9]{40}$') {
    throw 'Set SOSO_SIGNING_THUMBPRINT to the SHA-1 thumbprint of your code signing certificate.'
}
$certificate = Get-ChildItem -Path Cert:/CurrentUser/My -CodeSigningCert |
    Where-Object { $_.Thumbprint -eq $Thumbprint -and $_.HasPrivateKey }
if (!$certificate -or $certificate.NotBefore -gt (Get-Date) -or $certificate.NotAfter -le (Get-Date)) {
    throw 'No valid code signing certificate with a private key was found in CurrentUser/My.'
}
if (!$TimestampUrl -or ![Uri]::IsWellFormedUriString($TimestampUrl, [UriKind]::Absolute) -or
    ([Uri]$TimestampUrl).Scheme -notin @('http','https')) {
    throw 'Set SOSO_TIMESTAMP_URL to your RFC 3161 timestamp service URL.'
}

Push-Location (Join-Path $PSScriptRoot '../..')
try {
    $version = (Get-Content -Raw -LiteralPath 'src-tauri/tauri.conf.json' | ConvertFrom-Json).version
    $config = @{bundle = @{windows = @{
        certificateThumbprint = $Thumbprint
        digestAlgorithm = 'sha256'
        timestampUrl = $TimestampUrl
        tsp = $true
    }}}
    $dir = New-Item -ItemType Directory -Force -Path 'scratch/signing'
    $path = Join-Path $dir.FullName 'tauri.sign.conf.json'
    [IO.File]::WriteAllText($path, ($config | ConvertTo-Json -Depth 4))
    node scripts/tauri/cli.mjs build --bundles nsis --config $path
    if ($LASTEXITCODE -ne 0) { throw 'Tauri signing build failed.' }

    foreach ($artifact in @('src-tauri/target/release/soso-music.exe',
        "src-tauri/target/release/bundle/nsis/SoSo Music_${version}_x64-setup.exe")) {
        $signature = Get-AuthenticodeSignature -LiteralPath $artifact
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $Thumbprint -or
            !$signature.TimeStamperCertificate) {
            throw "Missing or unexpected publisher signature or timestamp on $artifact"
        }
        Write-Output "Verified $artifact"
    }
} finally {
    Pop-Location
}
