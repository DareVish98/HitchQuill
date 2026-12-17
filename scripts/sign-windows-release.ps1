param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("x64", "arm64")]
    [string]$Architecture
)

$ErrorActionPreference = "Stop"
if (-not $env:WINDOWS_SIGNING_CERTIFICATE) {
    throw "WINDOWS_SIGNING_CERTIFICATE protected file variable is required"
}
if (-not $env:WINDOWS_SIGNING_PASSWORD) {
    throw "WINDOWS_SIGNING_PASSWORD protected masked variable is required"
}
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root "apps/hitchquill-code/.build/VSCode-win32-$Architecture"
if (-not (Test-Path $app)) {
    throw "packaged HitchQuill Code directory not found: $app"
}
$binaries = Get-ChildItem $app -Recurse -File |
    Where-Object { $_.Extension -in @(".exe", ".dll", ".node") }
if ($binaries.Count -eq 0) {
    throw "no Windows binaries found to sign"
}
foreach ($binary in $binaries) {
    & signtool sign /fd SHA256 /td SHA256 /tr "http://timestamp.digicert.com" `
        /f $env:WINDOWS_SIGNING_CERTIFICATE /p $env:WINDOWS_SIGNING_PASSWORD `
        $binary.FullName
    if ($LASTEXITCODE -ne 0) { throw "signtool failed: $($binary.FullName)" }
    & signtool verify /pa /all $binary.FullName
    if ($LASTEXITCODE -ne 0) { throw "signature verification failed: $($binary.FullName)" }
}
$output = Join-Path $root "hitchquill-code-windows-$Architecture.zip"
Compress-Archive -Path (Join-Path $app "*") -DestinationPath $output -Force
