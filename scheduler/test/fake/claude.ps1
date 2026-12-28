# 假 Claude 入口：参数原样转给 node 假实现
# node 装在别处的电脑从 PATH 里找
$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $node)) { $node = 'node' }
& $node (Join-Path $PSScriptRoot 'fake-claude.mjs') @args
exit $LASTEXITCODE
