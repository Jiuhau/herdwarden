# PowerShell launchers:
#   . '<install>\launcher\herdr-env.ps1'
#   $herdr = Enter-Herdwarden
#   try { <start the AI> } finally { Exit-Herdwarden $herdr }
$script:HerdwardenLauncher = $PSScriptRoot

function Set-HerdwardenVariables {
    param($Values)
    foreach ($item in $Values.PSObject.Properties) {
        # PowerShell passes $null to .NET as '', which PowerShell 7.5+ keeps as an empty variable
        if ($null -eq $item.Value) { Remove-Item -LiteralPath "Env:$($item.Name)" -ErrorAction SilentlyContinue }
        else { [Environment]::SetEnvironmentVariable($item.Name, $item.Value, 'Process') }
    }
}

function Enter-Herdwarden {
    $plan = $null
    try {
        $text = & node (Join-Path $script:HerdwardenLauncher '..\bin\herdr-env.mjs') --format json
        if ($LASTEXITCODE -eq 0 -and $text) { $plan = ($text | Out-String) | ConvertFrom-Json }
    } catch { [Console]::Error.WriteLine("[Herdwarden] $_") }
    if (-not $plan) {
        # Never fall back to the live Herdr: point at an address nobody listens on, keep the real one for manager scripts.
        $dead = Join-Path $script:HerdwardenLauncher 'gateway-unavailable.sock'
        $set = [ordered]@{ HERDR_SOCKET_PATH = $dead; HERDWARDEN_GATEWAY = $dead }
        if ($env:HERDR_SOCKET_PATH -and $env:HERDR_SOCKET_PATH -ne $env:HERDWARDEN_GATEWAY) { $set.HERDWARDEN_SOCKET = $env:HERDR_SOCKET_PATH }
        # Keep the shim in front when it has been built: a bare 'herdr' on a dead address would start a second server
        $shim = [IO.Path]::GetFullPath((Join-Path $script:HerdwardenLauncher '..\build\shim'))
        if (Test-Path -LiteralPath (Join-Path $shim 'herdr.exe')) {
            if ($env:HERDR_BIN_PATH -and (Split-Path -Parent $env:HERDR_BIN_PATH) -ne $shim) { $set.HERDWARDEN_BIN = $env:HERDR_BIN_PATH }
            $set.HERDR_BIN_PATH = Join-Path $shim 'herdr.exe'
            $set.PATH = "$shim;$env:PATH"
        }
        $previous = [ordered]@{}
        foreach ($name in $set.Keys) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
        $plan = [pscustomobject]@{ set = [pscustomobject]$set; previous = [pscustomobject]$previous }
    }
    Set-HerdwardenVariables $plan.set
    return $plan.previous
}

function Exit-Herdwarden {
    param($Previous)
    if ($Previous) { Set-HerdwardenVariables $Previous }
}
