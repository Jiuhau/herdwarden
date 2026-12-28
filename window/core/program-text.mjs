// 往窗口里投话的唯一出口，和「哪些话是程序投的」的唯一登记。
//
// 投进窗口的话在客户端的会话记录里和用户打的一模一样。授权核对（consent.mjs）只认这里的登记：
// 新加一种投话，在 OPENINGS 里登记它的开头，再从 promptPane 投，授权那边不用改。
// 没登记的开头 promptPane 不投；绕开出口直接投的，test/window-prompts.test.mjs 扫全仓会报。
import { SETTINGS } from '../lib/settings.mjs';
import { unwrapPasted } from '../lib/pasted.mjs';

const OPENINGS = {
  派活与换窗: /^【(?:分发|独立窗口|自动交接)】/,
  派活工具: /^\[dispatch /,             // 补充说明、停止请求、叫醒主窗和巡查的提醒
  子窗回报: /^【子窗/,                    // 回报、拒绝、活性提醒、被手动关闭
  窗口互发: /^【窗口消息·/,
  启动命名: /^(?:只做启动命名。请运行 |仅回复 READY，不要读取任务和调用工具。$)/,
  客户端命令: /^\/(?:rename |title |name |stop$|mcp reconnect agent_control$)/,
  // Claude 把投进去的 /rename 记成这个样子
  客户端命令的记录: /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/(?:rename|title|stop|mcp)</,
  // 现在这些都带 [dispatch ] 标记投，会话记录里还留着以前没带的
  巡查与调度: /^(?:【后台任务消息】|【上下文 |继续。（自动续跑|本窗口现在挂的是临时名)/,
};
// 常驻的调度服务内存里可能还是装之前的设置模块，没有这一项
const outside = SETTINGS.programOpenings ?? [];

/** 这句话是不是程序投的。Claude 会给投进来的话包一层粘贴标签，先脱掉再认。 */
export function isProgramText(text) {
  const plain = unwrapPasted(String(text ?? '')).trim();
  return Object.values(OPENINGS).some(opening => opening.test(plain)) || outside.some(opening => plain.startsWith(opening));
}

/** 投出去之前核一次登记，返回原文。 */
export function programInput(text) {
  if (!isProgramText(text)) throw Error('这种投话还没登记，没有投（window/core/program-text.mjs）');
  return text;
}

/** 投一句话。send 是 herdr 或 herdrAction，options 原样跟在后面。 */
export const promptPane = (send, pane, text, ...options) => send('agent', 'prompt', pane, programInput(text), ...options);

// 调度投给后台任务的话。任务正文没有固定开头，认它末尾附的说明；会话里见到一条，它和它之前的就都是调度投的。
const SCHEDULED = /\n（调度说明）(?:如果以安全或政策为由不做|如果任务需要在本机读取)|\n【后台任务 [0-9a-f-]{36}】你由调度程序在后台运行|^【上下文 \d+ 万，到红线了】你是后台任务/;
export const isScheduledText = text => SCHEDULED.test(String(text ?? ''));
