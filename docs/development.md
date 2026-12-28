# 开发说明

## 组成

| 部分 | 作用 |
| --- | --- |
| 网关 | AI 的 Herdr 请求先到这里。写操作默认拒绝，其余原样转发 |
| 薄命令 `herdr.exe` | 放在 AI 进程 PATH 最前面，拦网关看不到的本地操作。第一次用时由 Windows 自带的编译器生成 |
| 看护 | 网关没开就拉起，同一个 Herdr 只有一个，崩了自己重启 |
| `quota/` | 额度查询和选号 |
| `scheduler/` | 后台派活 |
| `window/` | 开窗、起名、交接、关窗 |
| `console-plugin/` | 中控台插件 |
| `src/agents/` | 每家 AI 一个适配器：装在哪、怎么派、额度怎么读、会话文件怎么摆、窗口怎么认 |

## 命令

| 命令 | 用途 |
| --- | --- |
| `npm test` | 自动测试，只用假上游和假程序 |
| `npm run test:scheduler` | 后台派活的测试，全用假程序，要装了底座 |
| `npm run test:window` | 窗口管理的测试，在临时的用户目录里跑 |
| `node scripts/pack.mjs` | 出安装包到 `dist\`，只打已提交的文件 |
| `node smoke/blank.mjs` | 在临时的空白用户目录里从安装、向导接入走到撤销和卸载，客户端和 Herdr 全是假的，约二十分钟；`--install-only` 只走安装链路 |
| `node contract/compare.mjs` | 比对对外接口和基准 |
| `python scripts/scan.py --words <词表>` | 公开前查个人内容 |
| `node scripts/export.mjs <空目录>` | 导出公开版 |
| `node scripts/isolated-lab.mjs` | 只读检查隔离是否成立；加 `--run` 会起一个隔离的真实 Herdr 实测 |
| `node scripts/window-lab.mjs` | 同样的隔离办法，加 `--run` 用真 Claude 实测关窗、关本窗和自动交接，约两分钟；派独立窗口用 `--only dispatch`，巡查那几条线用 `--only reminder,urgent,watch`。每次跑都要用户授权 |
| `node scripts/compat-check.mjs [基线]` | 换版前查：开着的常驻进程内存里是旧模块，再载入新文件会不会缺导出 |

## 加一家 AI

1. 在 `src/agents/` 加一个 `<名字>.mjs`，默认导出一个对象。各节是什么写在 `src/agents/index.mjs` 开头，照着现有的抄。会话记录、读屏这些窗口的内容多，可以另放一个 `<名字>-window.mjs`。
2. 在 `src/agents/index.mjs` 引进来，放进 `agentList`。
3. 要读额度的，在 `quota/lib/sources/` 加一个来源文件，适配器的 `quota` 指过去。
4. 在账号名单里加上这家客户端和它的账号，照现有的填：`node window/bin/agents-registry.mjs add-client --data '<客户端 JSON>'`，再 `add --data '<账号 JSON>'`；加错了先删账号，再 `remove-client <编号>`。已经有名单时安装向导不会代加。
5. 要用它的窗口，适配器的 `window` 里写 `process`（它的进程长什么样，关窗时认哪些是客户端自己的）和 `startup`（启动时会停在哪些提示上），看屏幕的几项另放一个 `<名字>-screen.mjs`。没写 `process` 的，它自己的程序会被当成后台进程，关窗时会说这家还不支持。
   能开窗的，再写上 `sessionIds`、`said`、`userText`、`outcome`、`reply`：机器满载、Herdr 没登记上新会话时，管家靠它们从会话记录里把会话认回来（`window/bin/lost-session.mjs`）；客户端按进程号登记会话的，`sessionProcess` 也写上，两个窗口同时开也分得清。没写就照旧报开窗失败。

会话进程一退、底座就不肯再对这个会话发话的客户端，`background` 写上 `reopenBeforeResume: true`：续跑前先让底座按原会话重开一次，不写的照旧直接发。

别处的代码不用动。`base: 'acp'` 的新家会自动带上「不让底座代跑终端」（`scheduler/lib/paseo-config.mjs`）：不关的话客户端的终端命令由底座起，和 AI 进程平级，优先级、PATH、作业对象都不是任务外壳那一套，停任务也收不掉；漏了由 `auditConfig` 拦住。能力可以只写一部分，但写了一项就要把它离不开的几项写全，缺了一加载就报缺哪项。没写的能力（开独立窗口、起名、投话、按停、自动交接、目录信任）用到时会回「这家还不支持」，不会套用别家的做法。有几项能力背后只有一家的实现，新家写上也用不了，列在 `src/agents/index.mjs` 开头。`test/agents.test.mjs` 按每家自己写明的能力核对，加一家不用改它；它也挡住写在适配器外面的「是不是某一家」（挡不住的写法列在文件开头），`scheduler/test/fifth.test.mjs` 拿一个假的第五家把这几步走一遍。
