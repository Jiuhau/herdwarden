# Use the same entry as the interactive client: the one registered for the line,
# so its guards apply, or claude from PATH.
param([switch]$CheckRoute, [switch]$IncludeUsage)
$ErrorActionPreference = 'Stop'
$exe = if ($env:CLAUDE_ENTRY) { $env:CLAUDE_ENTRY } else { (Get-Command claude -ErrorAction SilentlyContinue).Source }
if (!$exe -or !(Test-Path -LiteralPath $exe -PathType Leaf)) { exit 2 }
foreach ($name in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY')) {
    [Environment]::SetEnvironmentVariable($name,$null,'Process')
}
if ($CheckRoute) {
    # A missing account home must not mark other accounts offline.
    $version = & $exe --version 2>$null
    if ($LASTEXITCODE -ne 0 -or ($version -join '') -notmatch '\d+\.\d+\.\d+.*Claude Code') { exit 2 }
    Write-Output 'ENTRY_READY'
    exit 0
}
if (!$env:CLAUDE_ACCOUNT -or !$env:CLAUDE_CONFIG_DIR -or
    !(Test-Path -LiteralPath $env:CLAUDE_CONFIG_DIR -PathType Container)) { exit 2 }
$result = & $exe --safe-mode auth status --json 2>$null
$code = $LASTEXITCODE
if ($code -notin 0,1 -or !$result) { exit 2 }
$value = ($result -join [Environment]::NewLine) | ConvertFrom-Json
if ($value.loggedIn -isnot [bool]) { exit 2 }
$official = ($value.authMethod -eq 'claude.ai' -and $value.apiProvider -eq 'firstParty' -and [bool]$value.orgId)
$usage = @()
if ($IncludeUsage -and $value.loggedIn -and $official) {
    $raw = & $exe --safe-mode --no-session-persistence -p '/usage' 2>$null
    if ($LASTEXITCODE -eq 0) {
        $usage = @(($raw -join [Environment]::NewLine) -split '\r?\n' | Where-Object { $_ -match '^Current (session|week \(all models\)):' })
    }
}
[pscustomobject]@{
    loggedIn = $value.loggedIn
    officialLogin = $official
    subscriptionType = if ($value.subscriptionType -in 'team','enterprise','max','pro','free') { $value.subscriptionType }
    usage = $usage
} | ConvertTo-Json -Compress
exit 0
