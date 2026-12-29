<#
.SYNOPSIS
  Download, verify (SHA-256), extract, and install Herdwarden from GitHub Releases.
.DESCRIPTION
  Only downloads over HTTPS from github.com/Jiuhau/herdwarden and refuses to install
  unless a valid 64-hex SHA-256 digest is obtained and matches the downloaded archive.
.PARAMETER Version
  Release version or tag (e.g. "0.1.0" or "v0.1.0"). Defaults to the latest release.
.PARAMETER DryRun
  Print the resolved release URL and verification steps without downloading or installing.
.PARAMETER Target
  Optional install directory forwarded to scripts/install.mjs as --target.
.PARAMETER DataDir
  Optional data directory forwarded to scripts/install.mjs as --home.
#>
[CmdletBinding()]
param(
  [string]$Version,
  [switch]$DryRun,
  [string]$Target,
  [string]$DataDir
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Repo = 'Jiuhau/herdwarden'
$ReleaseBase = "https://github.com/$Repo/releases/download"
$ApiBase = "https://api.github.com/repos/$Repo/releases"

function Assert-HttpsGithubUrl {
  param([Parameter(Mandatory)][string]$Url, [Parameter(Mandatory)][string]$AllowedHost, [string]$RequiredPrefix = '')
  $uri = [Uri]$Url
  if ($uri.Scheme -ne 'https') {
    throw "拒绝非 HTTPS 下载地址：$Url"
  }
  if ($uri.Host -ine $AllowedHost) {
    throw "拒绝非官方域名：$($uri.Host)（仅允许 $AllowedHost）"
  }
  if ($RequiredPrefix -and -not $uri.AbsoluteUri.StartsWith($RequiredPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "拒绝非本仓库发布地址：$Url"
  }
}

function Assert-ValidVersion {
  param([Parameter(Mandatory)][string]$Value)
  if ($Value -notmatch '^v?[0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9.-]+)?$') {
    throw "版本号格式不对：$Value"
  }
}

function Parse-Sha256Text {
  param([string]$Text, [string]$AssetName)
  if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
  foreach ($line in ($Text -split "`r?`n")) {
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    if ($trimmed -match '^([0-9a-fA-F]{64})\s+\*?([^\s]+)$') {
      if ($Matches[2] -ieq $AssetName -or [IO.Path]::GetFileName($Matches[2]) -ieq $AssetName) {
        return $Matches[1].ToLowerInvariant()
      }
    }
    if ($trimmed -match '^([0-9a-fA-F]{64})$') {
      return $Matches[1].ToLowerInvariant()
    }
  }
  return $null
}

function Assert-NodeVersion {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) {
    throw '未找到 Node.js。请先安装 Node.js 24.2 或以上：winget install OpenJS.NodeJS'
  }
  $raw = (& $node.Source -p "process.versions.node").Trim()
  $parts = $raw -split '\.'
  $major = [int]$parts[0]
  $minor = [int]$parts[1]
  if ($major -lt 24 -or ($major -eq 24 -and $minor -lt 2)) {
    throw "需要 Node.js 24.2 或以上，当前是 $raw"
  }
}

function Build-InstallArgs {
  param([string]$InstallScript)
  $argsList = @($InstallScript)
  if ($Target) { $argsList += @('--target', $Target) }
  if ($DataDir) { $argsList += @('--home', $DataDir) }
  return $argsList
}

$tag = $null
if ($Version) {
  Assert-ValidVersion $Version
  $tag = if ($Version.StartsWith('v')) { $Version } else { "v$Version" }
  $bare = $tag.TrimStart('v')
}

if ($DryRun) {
  if ($tag) {
    $assetName = "herdwarden-$bare.zip"
    $downloadUrl = "$ReleaseBase/$tag/$assetName"
    Assert-HttpsGithubUrl -Url $downloadUrl -AllowedHost 'github.com' -RequiredPrefix "$ReleaseBase/"
    $extraArgs = @()
    if ($Target) { $extraArgs += "--target `"$Target`"" }
    if ($DataDir) { $extraArgs += "--home `"$DataDir`"" }
    $suffix = if ($extraArgs.Count) { ' ' + ($extraArgs -join ' ') } else { '' }
    Write-Output "DryRun: 仓库 https://github.com/$Repo"
    Write-Output "DryRun: 版本 $tag"
    Write-Output "DryRun: 预期包地址 $downloadUrl"
    Write-Output "DryRun: 校验策略 强制核对 SHA-256（来自 Release digest 或 .sha256 文件，缺失即中止）"
    Write-Output "DryRun: 安装命令 node <解压目录>\scripts\install.mjs$suffix"
  } else {
    $metaUrl = "$ApiBase/latest"
    Assert-HttpsGithubUrl -Url $metaUrl -AllowedHost 'api.github.com' -RequiredPrefix "$ApiBase"
    Write-Output "DryRun: 仓库 https://github.com/$Repo"
    Write-Output "DryRun: 将查询最新发布 $metaUrl"
    Write-Output "DryRun: 仅允许从 $ReleaseBase/ 下载并强制核对 SHA-256 后解压运行 scripts\install.mjs"
  }
  return
}

Assert-NodeVersion

$metaUrl = if ($tag) { "$ApiBase/tags/$tag" } else { "$ApiBase/latest" }
Assert-HttpsGithubUrl -Url $metaUrl -AllowedHost 'api.github.com' -RequiredPrefix "$ApiBase"
$headers = @{ Accept = 'application/vnd.github+json'; 'User-Agent' = 'herdwarden-bootstrap' }
$release = Invoke-RestMethod -Uri $metaUrl -Headers $headers -Method Get

$zipAsset = @($release.assets | Where-Object { $_.name -match '^herdwarden-[0-9].*\.zip$' }) | Select-Object -First 1
if (-not $zipAsset) {
  throw "发布 $($release.tag_name) 中没有找到 herdwarden-*.zip"
}

$zipUrl = [string]$zipAsset.browser_download_url
Assert-HttpsGithubUrl -Url $zipUrl -AllowedHost 'github.com' -RequiredPrefix "$ReleaseBase/"

$expectedSha = $null
if ($zipAsset.PSObject.Properties['digest'] -and [string]$zipAsset.digest -match '^sha256:([0-9a-fA-F]{64})$') {
  $expectedSha = $Matches[1].ToLowerInvariant()
}

if (-not $expectedSha) {
  $sumAsset = @($release.assets | Where-Object {
    $_.name -ieq "$($zipAsset.name).sha256" -or $_.name -ieq 'SHA256SUMS' -or $_.name -ieq 'SHA256SUMS.txt'
  }) | Select-Object -First 1
  if ($sumAsset) {
    $sumUrl = [string]$sumAsset.browser_download_url
    Assert-HttpsGithubUrl -Url $sumUrl -AllowedHost 'github.com' -RequiredPrefix "$ReleaseBase/"
    $sumText = (Invoke-WebRequest -Uri $sumUrl -Headers $headers -UseBasicParsing).Content
    $expectedSha = Parse-Sha256Text -Text ([string]$sumText) -AssetName $zipAsset.name
  }
}

if (-not $expectedSha) {
  throw "未找到 $($zipAsset.name) 的有效 SHA-256 校验值，已中止安装。"
}

$workDir = Join-Path ([IO.Path]::GetTempPath()) ("herdwarden-bootstrap-" + [Guid]::NewGuid().ToString('N'))
$zipPath = Join-Path $workDir $zipAsset.name
$extractDir = Join-Path $workDir 'extract'

try {
  New-Item -ItemType Directory -Path $workDir | Out-Null
  Write-Output "正在下载 $zipUrl ..."
  Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -Headers $headers -UseBasicParsing
  $actualSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipPath).Hash.ToLowerInvariant()
  if ($actualSha -ne $expectedSha) {
    throw "SHA-256 校验失败：期望 $expectedSha，实际 $actualSha。已中止安装。"
  }
  Write-Output "SHA-256 校验通过：$actualSha"
  Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
  $installScript = Join-Path $extractDir 'scripts\install.mjs'
  if (-not (Test-Path -LiteralPath $installScript)) {
    throw '安装包里缺少 scripts\install.mjs，已中止安装。'
  }
  $nodeArgs = Build-InstallArgs -InstallScript $installScript
  & node @nodeArgs
  if ($LASTEXITCODE -ne 0) {
    throw "安装脚本退出码为 $LASTEXITCODE"
  }
} finally {
  if (Test-Path -LiteralPath $workDir) {
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
