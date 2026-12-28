# 给 AI 的安装说明：Herdwarden

你在帮用户把 Herdwarden（下称「管家」）装到他们的 Windows 电脑上。它套在原版 Herdr 外面：拦住 AI 的误操作，让几个 AI 之间能分活。

## 守则

- 不确定就问用户，别猜。
- 一步失败最多重试一次，还不行就停下，把原样的输出给用户看。
- 不手改安装目录、数据目录和各 AI 的设置文件来绕过向导。
- 不需要管理员权限，不要提权。
- 装前置软件、接向导、装底座、卸载、删数据，先问用户。
- **不要停止、重启或更新用户的 Herdr，不要关、改、往里打字到任何现有窗口。** 你自己可能就跑在里面。

## 它会改什么

| 哪一步 | 改什么 |
| --- | --- |
| 安装 | 程序 `%LOCALAPPDATA%\Programs\Herdwarden`，数据 `%LOCALAPPDATA%\Herdwarden` |
| 向导 | 账号名单和配置；各 AI 设置里登记 `agent_control`；用户 PATH 最前面加网关入口目录；Herdr 状态集成；登录自启的计划任务 |
| 后台派活 | 从 npm 下载 Paseo 到数据目录 |

## 1. 查前置

- Windows 10 或 11。
- `node --version` 是 24.2 以上。
- 原版 Herdr 装着（`herdr --version`）。
- Claude Code、Codex、Kimi Code、`agy` 至少一种装好并登录。登录只能用户自己做。
- 要后台派活：Python 3.11 以上。用 Claude：PowerShell 7（`pwsh`）。从源码出包：Git 和 Python。

不满足就告诉用户缺什么，经同意再装，例如 `winget install OpenJS.NodeJS`、`winget install Python.Python.3.13`、`winget install Microsoft.PowerShell`。装完开一个新终端。

## 2. 问用户

1. 有现成的安装包（zip）吗？没有就问用户要下载还是从源码出包。
2. 装过吗？看 `%LOCALAPPDATA%\Herdwarden\location.json`。装过就先跑体检，告诉用户现在的版本，确认要升级再继续。
3. 向导的五项哪些不要：`accounts`、`mcp`、`entry`、`integration`、`autostart`。
4. 要不要后台派活（下载第三方程序，自检约十几分钟）。
5. 装了 Agent 中控台、想要页面吗。

## 3. 安装

从[最新发布页](https://github.com/Jiuhau/herdwarden/releases/latest)下载 herdwarden-*.zip。在下载目录用 PowerShell 计算摘要，文件名换成实际包名。逐位对照同一版本公布的 SHA-256，缺少摘要或不一致就停止安装。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\Herdwarden-0.1.0.390.zip
```

从[源码仓库](https://github.com/Jiuhau/herdwarden)出包时，在 PowerShell 里运行下列命令。已有源码就进入源码目录执行最后一行。

```powershell
git clone https://github.com/Jiuhau/herdwarden herdwarden
cd herdwarden
node scripts/pack.mjs
```

出包成功时会打印路径和摘要。解压到一个新的空文件夹再装：

```powershell
$dir = Join-Path $env:TEMP "herdwarden-setup-$(Get-Random)"
Expand-Archive -LiteralPath "<zip 路径>" -DestinationPath $dir
node "$dir\scripts\install.mjs"
```

退出码 0 是成功。输出里以「下一步：」开头的行照着办或原样转告。

想要中控台页面的，改用[Agent 中控台](https://github.com/Jiuhau/agent-console)装（程序和页面一起装）。命令行在 `%LOCALAPPDATA%\AgentConsole\location.json` 的 `cli` 里，后面接 `plugin install "<zip 路径>" --json`。

## 4. 接上各家 AI

先预演，把输出给用户看，同意后再加 `--apply`：

```powershell
$hm = "$env:LOCALAPPDATA\Programs\Herdwarden"
node $hm\bin\herdr-setup.mjs
node $hm\bin\herdr-setup.mjs --apply
```

不要的项加 `--skip entry,autostart` 这样写。输出里带 `[失败]` 或「没把握，不改」的原样告诉用户。

## 5. 后台派活（用户要才做）

```powershell
node $hm\scheduler\install-paseo.mjs
node $hm\scheduler\check-paseo.mjs
node $hm\bin\herdr-setup.mjs --apply
Start-ScheduledTask -TaskName Agent-Scheduler-Autostart
```

自检约十几分钟，不发 AI 请求，输出长是正常的，等它结束看退出码。用户不要登录自启时，向导加 `--skip autostart`，最后一行换成 `node $hm\scheduler\cli.mjs start`。

## 6. 验证

```powershell
node $hm\scripts\doctor.mjs --json
```

退出码 0 且 `ok` 为 `true` 是装好了。否则把 `state` 为 `bad` 的项连同它的 `fix` 告诉用户。`note` 是没装或没接，可能是用户不想要的。

## 7. 向用户汇报

- 装了哪一版、装在哪、体检结果。
- 向导接了哪几项，改了哪些文件。
- 要用户亲手做的：新开终端和 AI 窗口（旧的用不上新设置）；没登录的 AI 去登录；在 Herdr 里开一个窗口，让 AI「用 agent_control 的 options 看看能派谁」。
- 一句提醒：它只防误操作，不防故意绕过。
- 同一家有多个账号时，自动换号要用户自己看过风险说明并同意（`herdr-setup.mjs agree <客户端>`），**不要替用户同意**。

## 更新与卸载

- 更新：拿新包重复第 3 步，照「下一步」做，再跑体检。
- 卸载：先不带 `--apply` 运行（只预演），把输出给用户看，同意后再加。

```powershell
node "$env:LOCALAPPDATA\Programs\Herdwarden\scripts\uninstall.mjs"
```

被占用时它会列出是谁，让用户决定关窗口还是加 `--stop-tools`（那些窗口里会派不了活）。数据默认保留；`--remove-data` 删掉就找不回来，用户明确要求才加。
