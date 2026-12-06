param(
    [Parameter(Mandatory)][string]$Feed,
    [string]$KeyPath = (Join-Path $env:LOCALAPPDATA 'TezSmartCRM-Release/publisher-rsa-v1.dpapi')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$path = (Resolve-Path -LiteralPath $Feed).Path
$key = [Security.Cryptography.RSACryptoServiceProvider]::new()
$key.PersistKeyInCsp = $false
try {
    $secret = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($KeyPath), $null, 'CurrentUser')
    $key.ImportCspBlob($secret)
    $bytes = [IO.File]::ReadAllBytes($path)
    $signature = $key.SignData($bytes, 'SHA256')
    [IO.File]::WriteAllText($path + '.sig', [Convert]::ToBase64String($signature), [Text.Encoding]::ASCII)
} finally {
    if ($secret) { [Array]::Clear($secret, 0, $secret.Length) }
    $key.Dispose()
}
