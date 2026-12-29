# Herdwarden

**Windows 多 CLI 真实订阅调度器**：看板按额度路由、撞限跨家自动接力、上下文到线自动续窗、Herdr 防误操作网关、撞限预测与官方状态灯。

![MIT License](https://img.shields.io/badge/License-MIT-green)
![Windows 10/11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4)
![Node.js 24.2+](https://img.shields.io/badge/Node.js-24.2%2B-5FA04E)
[![GitHub Release](https://img.shields.io/github/v/release/Jiuhau/herdwarden)](https://github.com/Jiuhau/herdwarden/releases/latest)

**简体中文** | [English](README.en.md) | [日本語](README.ja.md)

![额度页面](docs/images/quota.png)

<sub>演示数据。此页面需要可选的 [Agent Console](https://github.com/jiuhau/agent-console)。</sub>

## 核心能力

| 功能 | 作用 |
| --- | --- |
| 看板按额度路由 | 在调度看板按任务类型编排客户端与账号顺序，结合实时剩余额度自动选号。 |
| 撞限跨家自动接力 | 账号额度耗尽或限流时按看板顺位无缝接力到其他可用账号或厂商，减少任务中断。 |
| 上下文到线自动续窗 | 接近上下文上限时自动交接并续开新窗口，保持长任务连续推进。 |
| Herdr 防误操作网关 | 默认拒绝受控写操作，防止误关面板、误发输入或停止 Herdr。 |
| 撞限预测与官方状态灯 | 按近 24 小时和本周期的平均用量估算预计耗尽时间（或确认可撑到重置），并轻量轮询服务商公开状态页以区分官方故障与本机线路问题。 |

## 配套项目

| 仓库 | 作用 |
| --- | --- |
| [agent-console](https://github.com/jiuhau/agent-console) | 可选控制台，提供额度、工作台和派活页面。 |
| [herdwarden](https://github.com/jiuhau/herdwarden) | Herdr 网关、调度和窗口管理。 |
| [emuwarden](https://github.com/jiuhau/emuwarden) | 独立的模拟器操作提示工具。 |

## 工作原理

1. 网关转发查询，按策略检查经启动入口发送的 Herdr 请求。
2. 常驻调度器根据账号设置和可用额度分配任务，将结果返回发起窗口。
3. 窗口工具管理会话交接。关闭其他窗口须获得用户明确授权。

## 安装

### 环境要求

Windows 10/11、Node.js 24.2+、原版 Herdr（已验证 0.9.5）及至少一个已登录的受支持客户端。尚未在全新系统上验证。

后台调度和打包需要 Python 3.11+。Claude 的调度、开窗和额度查询需要 PowerShell 7。源码打包需要 Git，Bash 启动脚本需要 Git Bash。

### 一行快速安装（可选）

引导脚本仅通过 HTTPS 从 `github.com/Jiuhau/herdwarden` 下载发布包，强制校验 SHA-256 后解压运行 `scripts/install.mjs`。建议先使用 `-DryRun` 预览。

```powershell
# 预览（不下载、不安装）
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/Jiuhau/herdwarden/main/scripts/bootstrap.ps1'))) -DryRun

# 安装最新版（或追加 -Version v<版本> 指定版本）
& ([scriptblock]::Create((Invoke-RestMethod 'https://raw.githubusercontent.com/Jiuhau/herdwarden/main/scripts/bootstrap.ps1')))
```

### 下载与校验

[最新发布](https://github.com/Jiuhau/herdwarden/releases/latest) · `herdwarden-<版本>.zip`

下载对应版本的包，在下载目录运行以下命令。将占位符替换为实际版本号。逐位核对发布页的 SHA-256，缺失或不一致时停止安装。

```powershell
$zip = '.\herdwarden-<版本>.zip'
Get-FileHash -Algorithm SHA256 -LiteralPath $zip
```

校验通过后解压并安装。也可通过 Agent Console 的插件页从文件安装程序和页面。

```powershell
$dir = Join-Path $env:TEMP "herdwarden-setup-$(Get-Random)"
Expand-Archive -LiteralPath $zip -DestinationPath $dir
node "$dir\scripts\install.mjs"
```

- 默认安装目录 `%LOCALAPPDATA%\Programs\Herdwarden`
- 数据目录 `%LOCALAPPDATA%\Herdwarden`

安装阶段仅部署文件。客户端配置由向导管理。

### 从源码打包

在 PowerShell 中构建，使用生成的 ZIP 执行上述安装步骤。

```powershell
git clone https://github.com/jiuhau/herdwarden
Set-Location herdwarden
node scripts/pack.mjs
Get-ChildItem dist\herdwarden-*.zip
```

## 向导配置与验证

先预览依赖、文件变更及撤销方式，再应用配置。

```powershell
$hm = "$env:LOCALAPPDATA\Programs\Herdwarden"
node $hm\bin\herdr-setup.mjs
node $hm\bin\herdr-setup.mjs --apply
```

用以下选项跳过指定步骤。 `--skip entry,autostart`

| 步骤 | 作用 |
| --- | --- |
| `accounts` | 为每个客户端登记默认账号和启动入口，保留现有配置。 |
| `mcp` | 注册派活工具 `agent_control` |
| `entry` | 在用户 PATH 前端添加同名网关入口。 |
| `integration` | 安装 Herdr 状态集成。 `herdr integration install` |
| `autostart` | 调度底座通过自检后注册登录启动任务。 |

### 后台调度

从 npm 安装第三方运行时 Paseo。自检使用模拟客户端，约十几分钟，不发起 AI 请求。

```powershell
node $hm\scheduler\install-paseo.mjs
node $hm\scheduler\check-paseo.mjs
node $hm\bin\herdr-setup.mjs --apply
Start-ScheduledTask -TaskName Agent-Scheduler-Autostart
```

手动启动时，先在向导中跳过自启，再用以下命令替代最后两行。

```powershell
node $hm\scheduler\cli.mjs start
```

在新终端中通过 Herdr 启动客户端，调用以下工具方法检查可用账号。运行诊断命令检查依赖和配置。

- `agent_control` → `options`

```powershell
node $hm\scripts\doctor.mjs
```

### 账号配置

[`accounts.json`](docs/usage.md) · `dispatch`

在账号清单中设置调度方式。多账号自动选择与轮换须按客户端明确授权。

- `auto` · 自动选择
- `named` · 仅按指定账号调度
- `off` · 禁用调度

可在安装目录的配置文件中设置数据路径，或用环境变量临时覆盖。

按客户端查看授权说明并确认，或撤销授权。

```powershell
node $hm\bin\herdr-setup.mjs agree codex
node $hm\bin\herdr-setup.mjs agree codex --apply
node $hm\bin\herdr-setup.mjs revoke codex
```

`local.json` · `{ "home": "<path>" }` · `HERDWARDEN_HOME`

## 安全边界

- 独立的非官方项目，与 Herdr 和 AI 服务商无隶属或背书关系。客户端或 Herdr 升级可能影响兼容性。
- 网关防止误操作，不提供沙箱隔离。用户直接操作、绝对路径调用、未接入网关的窗口（包括默认调度启动的窗口）及未知方法可绕过保护。强隔离需独立系统账号或虚拟机。
- 受控操作包括会话和面板管理、输入、焦点切换、显示设置、插件和集成管理、远程连接及 Herdr 启停和更新。允许查询及自身状态和名称上报。
- 额度接口未公开，可能变更或失效。多账号轮换、超限换号及无人值守运行可能违反服务条款，导致限流或封号。使用前请核对现行条款。
- 安装包和生成的启动程序未经代码签名。

### 数据与隐私

- Herdwarden 无遥测和自动更新检查。工作台、交接和关窗授权读取本地会话记录。任务内容与结果保存在数据目录。网关日志仅记录方法、类别、目标编号和结果。
- Claude 和 Kimi 的额度查询使用本地凭证，通过 HTTPS 直连各自的用量接口，忽略代理环境变量，不另存或打印凭证。客户端自行管理其网络请求。
- 安装 Paseo 时移除内置插件和技能，禁用远程中继和内置额度查询，启动时核验设置。第三方代码未经全面审计。

## 支持的客户端

| 客户端 | 入口 | 额度来源 | 默认自动续接 |
| --- | --- | --- | --- |
| Claude Code | `claude` | 用量接口 `api.anthropic.com` | 开启 |
| Codex | `codex` | 客户端 | 开启 |
| Kimi Code | `kimi` | 用量接口 `api.kimi.com` | 关闭 |
| Antigravity CLI | `agy` | 客户端 | 开启 |
| Pi | `pi` | 登录校验（官方不提供剩余额度） | 开启 |

各客户端支持的操作有所差异。额度未知时仍可调度，但 Claude 独立窗口要求可确认的剩余额度。工具提示和详细文档以中文为主。

## 维护

更新时运行新包的安装脚本并按提示操作，或通过插件页面更新。安装脚本支持检查、回滚和修复。 `--check` · `--rollback` · `--repair`

卸载前先预览变更。使用中的窗口或后台任务会阻止卸载。手动添加的配置需自行移除。默认保留数据，删除数据不可恢复。

```powershell
node $hm\scripts\uninstall.mjs
node $hm\scripts\uninstall.mjs --apply
```

- `--stop-tools` · 停止窗口中的派活工具
- `--remove-data` · 删除数据

## 文档与许可

[使用与故障排查](docs/usage.md) · [设置文件](docs/设置文件.md) · [开发](docs/development.md) · [控制台插件](console-plugin/README.md) · [安装指南](install.md)

[MIT 许可证](LICENSE)
