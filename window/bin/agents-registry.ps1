# 总登记的 PowerShell 只读入口，给各家启动脚本用。主文件坏了用 .last-good，和 Node、Python 侧一致。
$script:AgentsRegistryFile = Join-Path $env:USERPROFILE '.agents\agents-registry.json'

function Get-AgentAccounts {
    param([Parameter(Mandatory)][string]$Client)
    foreach ($file in @($script:AgentsRegistryFile, "$script:AgentsRegistryFile.last-good")) {
        try {
            $data = Get-Content -LiteralPath $file -Raw -Encoding utf8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            $rows = @($data.accounts | Where-Object { $_.client -eq $Client -and $_.home })
            if ($data.schema -eq 1 -and $rows.Count) { return $rows }
        } catch { }
    }
    throw "总登记不可用：$script:AgentsRegistryFile"
}

# 会话编号属于哪个账号。查不到、查不清或 Node 不可用都返回 $null，由调用方决定怎么办。
function Get-AgentSessionAccount {
    param([Parameter(Mandatory)][string]$Client, [Parameter(Mandatory)][string]$SessionId)
    try {
        $node = 'C:\Program Files\nodejs\node.exe'
        if (-not (Test-Path -LiteralPath $node)) { $node = 'node' }
        $out = & $node (Join-Path $PSScriptRoot 'agents-registry.mjs') session $Client $SessionId --json 2>$null | Out-String
        if ($LASTEXITCODE -ne 0) { return $null }
        return ($out | ConvertFrom-Json).account
    } catch { return $null }
}
