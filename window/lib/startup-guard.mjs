// 客户端启动时停在提示上（信任文件夹、登录、条款……）：认出来，弹一次通知，有界等人点完再往下走。
// 这里只读屏幕，从不按键。提示还在时绝不能往面板里发话：回车会替用户选中默认项。
import { setTimeout as sleep } from 'node:timers/promises';
import { agentList } from '../../src/agents/index.mjs';
import { clearNotice, notice } from './notices.mjs';
import { windowsToast } from './windows-toast.mjs';

// 提示有哪几类、叫什么、要用户做什么。每家屏幕上怎么写在适配器的 window.startup 里：类别 → 几条正则。
// 面板上不一定认得出是哪家，所以各家的合在一起认：每一条都要对上，哪家的写法对上都算。启动阶段屏上只有横幅和提示，不会跟对话正文混。
const KINDS = [
  { kind: 'trust', label: '信任此文件夹', action: '选信任那一项（Yes, I trust… 或 Trust and continue）后回车' },
  { kind: 'login', label: '登录', action: '在该窗口里完成登录' },
  { kind: 'terms', label: '条款更新', action: '看过条款后自己决定' },
  { kind: 'permission', label: '权限模式确认', action: '看过后自己决定' },
  { kind: 'apikey', label: 'API Key 确认', action: '自己决定用不用' },
  { kind: 'mcp', label: 'MCP 服务确认', action: '自己决定启用哪些' },
  { kind: 'imports', label: '外部引用确认', action: '自己决定是否允许' },
  { kind: 'setup', label: '首次设置', action: '走完首次设置' },
  { kind: 'hooks', label: '钩子确认', action: '看过后自己决定' },
  { kind: 'update', label: '更新提示', action: '选更新或跳过' },
  { kind: 'choice', label: '启动选项', action: '选一项' },
];
const wordings = (kind) => agentList.map((agent) => agent.window?.startup?.[kind]).filter(Boolean);
const PROMPTS = KINDS.map((item) => {
  const said = wordings(item.kind), parts = Math.max(0, ...said.map((list) => list.length));
  // 第 n 条：各家第 n 条里有一个对上就行；少写一条的，那一条就不替它作证
  return { ...item, when: Array.from({ length: parts }, (_, n) => said.map((list) => list[n]).filter(Boolean)) };
}).filter((item) => item.when.length);
const UNKNOWN = { kind: 'unknown', label: '需要确认的提示', action: '看一下窗口并处理' };

// 窄分屏会把提示折行，先把空白并成一个。
export const detectStartupPrompt = (screen) => {
  const text = String(screen ?? '').replace(/\s+/g, ' ');
  return PROMPTS.find((item) => item.when.every((part) => part.some((re) => re.test(text)))) ?? null;
};

// 用 recent 不用 visible，原因见 dispatch-readiness.mjs 的 visibleScreen。
export function readScreen(herdr, paneId, { ansi = false } = {}) {
  try {
    const out = herdr('pane', 'read', paneId, '--source', 'recent', '--lines', '40', ...(ansi ? ['--format', 'ansi'] : []));
    return typeof out === 'string' ? out : String(out?.result?.read?.text ?? '');
  } catch { return ''; }
}

export const isBlockedStart = (error) => /blocked during startup|agent_blocked|is blocked/i.test(String(error?.message ?? ''));

const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
// 上限 8 分钟：派发进程超过 10 分钟会被当成已退出。
export const startupWaitMs = (env = process.env) => positive(env.HERDWARDEN_STARTUP_WAIT_MS, 8 * 60_000);
const pollMs = (env = process.env) => positive(env.HERDWARDEN_STARTUP_POLL_MS, undefined);
export const pollDelay = elapsed => elapsed < 5000 ? 250 : elapsed < 15000 ? 500 : 1000;

export function notifyBlocked(herdr, { name, paneId, prompt, waitMs = startupWaitMs() }) {
  const title = `「${name}」停在启动提示`;
  const body = `面板 ${paneId}：${prompt.label}。请切到这个标签，${prompt.action}。${Math.max(1, Math.round(waitMs / 60_000))} 分钟内点完会自动接着做。`;
  notice('startup/' + paneId, { kind: 'startup', window: { paneId }, name, details: { label: prompt.label, prompt: prompt.action }, text: `「${name}」（面板 ${paneId}）刚开出来，停在「${prompt.label}」上。切到这个标签，${prompt.action}。` });
  try { herdr('notification', 'show', title, '--body', body, '--sound', 'request'); }
  catch { windowsToast(title, body); }
}

export class StartupBlocked extends Error {
  constructor(paneId, prompt, waitMs) {
    super(`面板 ${paneId} 停在「${prompt.label}」超过 ${Math.max(1, Math.round(waitMs / 60_000))} 分钟没人处理（要做：${prompt.action}）`);
    this.code = 'startup_blocked';
    this.paneId = paneId;
    this.prompt = prompt;
  }
}

/**
 * 面板上有启动提示（或 Herdr 说客户端卡在启动上）就等到消失且客户端可用；没有就立刻返回 false。
 * check 每轮核对面板还是原来那个并返回身份；ready 判断客户端能不能接着用。
 * talked 说这个会话已经对话过：屏上的提示字样是正文，不认。
 */
export async function settleStartup({ herdr, paneId, check, ready, blocked = false, onBlocked = () => {},
  talked = () => false, waitMs = startupWaitMs(), interval = pollMs(), wait = sleep, now = Date.now }) {
  const promptOn = (screen) => { const found = detectStartupPrompt(screen); return found && !talked() ? found : null; };
  let prompt = promptOn(readScreen(herdr, paneId));
  // 清单认不出的提示，Herdr 说卡住了同样不能发话。
  if (!prompt && !blocked) {
    try { blocked = herdr('agent', 'get', paneId)?.result?.agent?.agent_status === 'blocked'; } catch { /* 客户端还没报上来 */ }
  }
  if (!prompt && !blocked) return false;
  let shown = prompt ?? UNKNOWN, stable = 0, gone = 0;
  onBlocked(shown);
  for (const deadline = now() + waitMs; ;) {
    const live = check();
    const screen = readScreen(herdr, paneId);
    prompt = promptOn(screen);
    if (prompt) shown = prompt;
    let agent = null;
    try { agent = herdr('agent', 'get', paneId)?.result?.agent ?? null; } catch { /* 客户端还没报上来 */ }
    stable = !prompt && agent && agent.agent_status !== 'blocked' && ready(agent, live) ? stable + 1 : 0;
    if (stable >= 2) { clearNotice('startup/' + paneId); return true; }
    // 选了退出时面板回到命令行，不用等满。
    gone = !prompt && !live.client && /(?:^|\n)PS [A-Z]:\\[^\n>]*>\s*$/i.test(screen.trimEnd()) ? gone + 1 : 0;
    if (gone >= 3) throw Error(`面板 ${paneId} 的客户端已退出（可能在提示上选了退出）`);
    if (now() >= deadline) throw new StartupBlocked(paneId, shown, waitMs);
    await wait(interval ?? pollDelay(now() - (deadline - waitMs)));
  }
}
