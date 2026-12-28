// 每家 AI 的资料和差异都在自己的适配器里。加一家：写一个适配器文件，在下面登记（引进来、放进 agentList）。
// 别处不写「是哪家」，只问适配器有没有某项能力；没写的能力就是还不支持，不套用别家的做法。
//
// 适配器的各节（都可以不写）：
//   sessionEnv   会话编号放在哪个环境变量        setup / mcp / integration  安装向导用
//   background   后台派活                        models                     读型号清单，按总登记的 modelSource 找
//   sessions     会话记录文件怎么摆              quota                      额度来源，用到时才引
//   trust        目录信任                        context                    上下文用量和提醒记录
//   statusline   状态栏里的额度                  blocks                     被官方直接拦下的回复
//   window       窗口。里面按能力分：open 能开独立窗口，naming 能起名，composer 读得懂输入框（能投话），
//                interruptHint 或 tui 能按停，handoff 能自动交接（一项都不用另写就给空对象），
//                process 它的进程长什么样（关窗时认哪些是客户端自己的），startup 启动时会停在哪些提示上
//                看屏幕的几项（composer、interruptHint、tui、queued、startup）放在 *-screen.mjs
// 写了某项能力就要把它离不开的几项写全，缺了一加载就报错，见 check.mjs。
//
// 下面几项背后只有一家的实现，新家写上也用不了，要先给流程补上它自己的做法：
//   Kimi         window.tui（弹窗、压缩、按两下 Esc 的按法；认不认得出在 composer.covered），naming.typed（在输入框里敲改名命令）
//   Codex        sharedServer，window.sharedSubmit、handoff.shared、handoffByTool（共享服务投话、工具读回正文），threadNames
//   Antigravity  handoff.transcript（首句分两轮投），settingsInCache（状态栏快照）
//   Claude       window.queueLogged（排队的话写进记录），manyRoots，naming.queued（登记后等空闲改名）
//
// 状态栏脚本每次重画都会用 require 引到这里：适配器里不能有顶层 await，重的东西用到时再引。
import { checkAgent } from './check.mjs';
import agy from './agy.mjs';
import claude from './claude.mjs';
import codex from './codex.mjs';
import dsh from './dsh.mjs';
import kimi from './kimi.mjs';
import pi from './pi.mjs';

export const agentList = [pi, claude, codex, agy, kimi, dsh].map(checkAgent);
const byId = new Map(agentList.map((agent) => [agent.id, agent]));
/** 没登记的返回空对象：问什么能力都是「没有」。 */
export const agentOf = (id) => byId.get(id) ?? {};
/** 有这项能力的几家的编号。 */
export const agentsWith = (part) => agentList.filter((agent) => agent[part]).map((agent) => agent.id);
export const labelOf = (id) => agentOf(id).label ?? id ?? '这个客户端';
export const unsupported = (id, what) => `${labelOf(id)} 这家还不支持${what}`;
/** 进程名以哪家的程序名开头。 */
export const AI_PROCESS = new RegExp(`^(${agentsWith('background').join('|')})`, 'i');
/** 环境变量里带着的会话编号，[客户端, 编号]。 */
export const sessionsInEnv = (env) => agentList.filter((a) => a.sessionEnv)
  .map((a) => [a.id, a.sessionEnv.map((key) => env[key]).find(Boolean)]).filter(([, id]) => id);
/** 总登记里的型号来源由谁来读。 */
export const modelReader = (source) => agentList.map((a) => a.models?.[source]).find(Boolean);
/** 各家的会话标记都清空：新开的窗不能带着发起窗的身份。 */
export const cleanEnv = () => Object.fromEntries(agentList.flatMap((a) => a.window?.ownEnv ?? []).map((key) => [key, '']));
