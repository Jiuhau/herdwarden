# 使用说明

装法见根目录 README。下面的 `$hm` 是安装目录：

```powershell
$hm = "$env:LOCALAPPDATA\Programs\Herdwarden"
```

## 网关入口

向导给每家生成一个同名小程序（`claude.exe` 等），放在安装目录的 `build\entry`，并把这个目录排到用户 PATH 最前面。原来的程序不改不盖。新开的 PowerShell、命令提示符、Git Bash 生效。

- 参数、退出码、标准输入输出原样传给原程序。
- 网关出任何问题 AI 照常启动，里面的 Herdr 命令报错，不改走直连。
- 临时不接某一家：`node $hm\bin\herdr-switch.mjs codex off`，再开用 `on`。

下面几种情况向导不动它：原程序装在系统 PATH 里（用户 PATH 盖不过）；PowerShell 或 Git Bash 的配置里自己定义了同名命令；入口是向导认不出的脚本。自己写的启动脚本里已经接了网关的，认出来后也不动。已经接好的写「已接好，不改」，认不准的写「没把握，不改」。

## 写自己的启动脚本

不想用网关入口时，在自己的脚本里接。写进 PowerShell 的 `$PROFILE`：

```powershell
function claude-managed {
  . "$env:LOCALAPPDATA\Programs\Herdwarden\launcher\herdr-env.ps1"
  $herdr = Enter-Herdwarden
  try { claude @args } finally { Exit-Herdwarden $herdr }
}
```

其他几家照样换掉 `claude`。

| 入口 | 写法 | 还原 |
| --- | --- | --- |
| PowerShell | `. '<安装目录>\launcher\herdr-env.ps1'`，然后 `$herdr = Enter-Herdwarden` | `finally` 里 `Exit-Herdwarden $herdr` |
| 批处理 | `setlocal` 之后 `call "<安装目录>\launcher\herdr-env.cmd"` | `endlocal` 自动还原 |
| Git Bash | `. '<安装目录>/launcher/herdr-env.sh'` | 用 `exec` 结尾的不用管，其他调 `herdwarden_exit` |

`herdr-switch.mjs` 按客户端记开或关，脚本读它决定要不要接网关。

## 账号和额度

账号名单是数据目录里的 `accounts.json`。`dispatch` 写 `auto`（AI 可以自己选）、`named`（你点名才用）或 `off`（不派）。

默认开着这些，都能随时改，马上生效：

| 做什么 | 默认 | 怎么改 |
| --- | --- | --- |
| 上下文快满时提醒 AI 写续接、换新会话 | Claude、Codex、Antigravity、Pi 默认开启，Kimi 默认关闭 | `cli.mjs auto-continue on\|off [客户端]` |
| 掉线或额度恢复后，让中断的窗口接着做 | Claude、Codex、Antigravity、Pi 默认开启，Kimi 默认关闭 | `cli.mjs auto-resume on\|off [客户端]` |
| 定时巡查开着的窗口，往里发上面两种话 | 开 | `cli.mjs patrol on\|off`；只记录不发送用 `patrol-send off` |
| 同一家有多个自动账号时，自动挑号、用完换号 | 关，按客户端同意才开 | `herdr-setup.mjs agree <客户端>`；撤销用 `revoke` |

Antigravity 的巡查从会话库 `conversations/<会话编号>.db` 的 `gen_metadata` 读取上下文用量和窗口大小。缺少窗口大小时按短窗口提前提醒。状态栏快照 `cache/ctx-<会话编号>.json` 可补充窗口大小和当前型号。会话库里有多种生成记录，无法据此确认当前选择。交接时读不到型号就用客户端自己的设置，结果会提示。没有后台状态快照时，交接前检查旧窗的进程树，自动关窗仍需空闲快照。缺少 agy 状态栏数据，旧窗要手动关。先确认旧窗没有后台任务或子代理。

要接入状态栏，在该账号的 `antigravity-cli/settings.json` 中配置 `statusLine`，将 `type` 设为 `command`，`command` 指向自己的状态栏脚本，例如 `node "脚本绝对路径"`。公开包不附带这个脚本。脚本从标准输入读取客户端状态，在默认账号的 `antigravity-cli/cache` 下按会话更新 `runtime-<会话编号>.json`。写入 `version: 1`、`conversationId`、毫秒时间戳 `ts`、`agentState`、`taskCount`、`runningSubagents`、`known` 和 `backgroundIdle`。只有核实了状态和两项计数才设 `known: true`，两项都为零才设 `backgroundIdle: true`。关窗要求最后一轮结束后写入的 `idle` 快照。

`cli.mjs` 在 `$hm\scheduler`，`herdr-setup.mjs` 在 `$hm\bin`。客户端参数可填 `claude`、`codex`、`agy`、`kimi` 或 `pi`。省略该参数时，设置对全部五个客户端生效。

### 同一家加第二个账号

> 本工具非各厂商官方产品，只用于你本人的账号。多账号轮换、超限换号和无人值守运行可能违反服务条款，导致限流或封号。开启前请自行阅读所用服务的现行条款。

```powershell
node $hm\bin\herdr-setup.mjs add codex --id second-codex --home <新的账号目录>            # 先看说明和会写什么
node $hm\bin\herdr-setup.mjs add codex --id second-codex --home <新的账号目录> --apply    # 登记并补上派活工具和状态集成，再到那个目录里登录一次
node $hm\bin\herdr-setup.mjs agree codex --apply                                        # 看过说明并同意，才自动挑号、换号
```

给它单独起了启动命令的，加 `--command <命令名>` 一起记上。新账号接入了哪些照同一家第一个账号填，没补成的会写明原因。

没同意时只自动用名单里排第一的那个账号，它额度用完也不换到第二个。你点名用哪个账号不受影响。直接改名单加的账号也一样，`options` 和中控台派活页会提示怎么同意。同意以后不想自动换号，用 `cli.mjs auto-switch off`。

### 额度数字

```powershell
node $hm\quota\ai-pool.mjs quota --fresh
```

Claude 和 Kimi 使用本地凭证查询各自的用量接口，凭证不会另存或打印。Codex 和 Antigravity 通过客户端获取额度。Pi 仅校验登录状态，官方不提供剩余额度。无法获取额度时，系统将其标记为未知，仍可调度。为 Claude 分配独立窗口时，必须确认有剩余额度。后台调度不会主动刷新额度。如需根据最新额度选择或切换账号，请定期运行上述命令。细节见 [额度](../quota/README.md)。

## 设置文件

都不写也能用。

| 文件（数据目录里） | 管什么 | 说明 |
| --- | --- | --- |
| `config.json` | 额度、线路检查、分工、后台派活 | [额度](../quota/README.md)、[后台派活](../scheduler/README.md) |
| `window.json` | 窗口工具的位置和个人约定 | [窗口管理](../window/README.md) |
| `console.json` | 中控台插件 | [插件](../console-plugin/README.md) |
| `name.json` | 弹窗、插件页和报错前缀里显示的名字，默认 Herdwarden | `{ "name": "…" }`；改完重装一次中控台插件 |

完整清单见 [设置文件](设置文件.md)。

## 出错时

| 情况 | AI 看到 |
| --- | --- |
| 薄命令拒绝 | `manager_denied`，附原因和正确做法 |
| 网关拒绝 | `gateway_denied`，附原因和正确做法 |
| 网关没开 | `manager_gateway_unavailable`，没有执行 |
| 网关连不上 Herdr | `gateway_upstream_unavailable`，没有执行 |
| 发出后没收到完整答复 | `gateway_upstream_interrupted`，执行没执行不确定，先查状态 |

都不自动重发，也不改走直连。

## 升级时注意

后台派活的底座正在跑、这次安装又要换掉它核对的文件时，会拒绝安装并说明先做什么。退回上一版不会退回配置：给新版加过设置的，先对照上面几份说明看旧版认不认。
