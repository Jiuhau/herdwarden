// One normalized name, one result per layer. Never treat an API acknowledgement or a terminal caption as native title readback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { claudeSessionRoots } from './claude-accounts.mjs';
import { scriptArg } from '../lib/settings.mjs';
import { agentOf, labelOf, unsupported } from '../../src/agents/index.mjs';
import { accountHome, accountsOf, currentHome, dispatchClients, sessionHome } from './agents-registry.mjs';
import { getHerdrPane, herdrCall, identifyWindow, paneIdentity, sameTerminal, sameWindow } from './window-identity.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { composerState } from '../window-state.mjs';
import { verifiedCodexComposer } from './codex-native-handoff.mjs';
import { findLostSession, knownSessions, reportSession } from './lost-session.mjs';
import titleSignal from './window-title-signal.cjs';
import { programInput, promptPane } from '../core/program-text.mjs';
import { detectStartupPrompt, isBlockedStart, readScreen, pollDelay, settleStartup } from '../lib/startup-guard.mjs';
import { startInShell } from '../lib/shell-start.mjs';
export { SHELL_WAIT_MS, shellPromptShown } from '../lib/shell-start.mjs';

export function normalizeWindowName(value) {
  const name = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!name || name.length > 80 || /[<>＜＞\x00-\x1f\x7f]/.test(name) || name.startsWith('-')) return null;
  return name;
}

export function windowNameCommand(name) {
  const title = normalizeWindowName(name);
  if (!title) throw new TypeError('无效窗口名');
  return 'node ' + scriptArg('bin/window-name.mjs') + ' --name64 ' + Buffer.from(title).toString('base64url');
}

const NAMING_BOOTSTRAP = '只做启动命名。请运行 ';
export const codexNamingPrompt = name => `${NAMING_BOOTSTRAP}${windowNameCommand(name)}。不要读取任务，不要执行其它操作，简短回复命名结果后停下。`;
// Herdr only watches 5 s for a state change; a cold client can answer later.
export const READY_GRACE_MS = 55_000;
// Re-runs `check` until it stops reporting a failure or the grace runs out.
// Returns the last failure, or null once the pane answered.
export async function awaitReadyProbe({ check, graceMs = 0, wait, now = () => Date.now(), interval }) {
  const deadline = now() + graceMs;
  for (;;) {
    const failure = check();
    if (!failure || now() >= deadline) return failure;
    await wait(interval ?? pollDelay(now() - (deadline - graceMs)));
  }
}
const READY_BOOTSTRAP = '仅回复 READY，不要读取任务和调用工具。';
// ConPTY 的同步输出应答可能只剩末尾。其他应答保留 CSI 标记才识别。
export function stripTerminalReplyNoise(text) {
  return text.replace(/^(?:(?:\x1b?\[\?|\?)\d{1,5};[0-4]\$y|(?:2026|26);2\$y|\x1b?\[\d{1,5};\d{1,5}R|\x1b?\[\?\d{1,5}(?:;\d{1,5})*c)+/, '');
}

export const isNamingBootstrap = (text) => text.startsWith(NAMING_BOOTSTRAP) || text === READY_BOOTSTRAP;

export const isPromptStall = (error) => error?.code === 'agent_prompt_stalled' ||
  /"code"\s*:\s*"agent_prompt_stalled"/.test(error?.message || '');
const settled = (agent) => ['idle', 'done'].includes(agent?.agent_status) && agent.interactive_ready === true;
export function freshPromptCompletion(before, after) {
  return settled(after) && Number.isSafeInteger(after.completion_seq) &&
    after.completion_seq > Math.max(before?.completion_seq ?? 0, before?.state_change_seq ?? 0);
}

const squeeze = (value) => String(value ?? '').replace(/\s+/g, '');
// The first stretch of the task is distinctive enough to spot on the child's
// own screen, and short enough to survive wrapping and caption truncation.
export const promptMarker = (text) => squeeze(text).slice(0, 24);
// Herdr cannot observe a transient `working` state on every client (Kimi runs
// with screen detection skipped), so a stall is not evidence either way. Only a
// screen that still lacks the task proves the prompt never landed; anything we
// cannot read keeps the old conservative answer: report the stall, resend
// nothing.
export function promptUndelivered({ identity, herdr, before, after, text }) {
  if (!settled(after) || !before || !after) return false;
  if (after.completion_seq !== before.completion_seq) return false;
  if (after.state_change_seq !== before.state_change_seq) return false;
  let screen;
  try {
    screen = herdr('agent', 'read', identity.paneId, '--source', 'recent-unwrapped', '--lines', '120');
  } catch { return false; }
  if (typeof screen !== 'string' || !screen) return false;
  return !squeeze(screen).includes(promptMarker(text));
}

// A fast native turn can finish between Herdr's polling ticks. It must not
// become an automatic second submission, nor can an old READY prove delivery.
export function submitDispatchedPrompt({ identity, herdr, readAgent, text }) {
  const strict = agentOf(identity.client).window?.naming?.checkComposer;
  const exact = () => {
    const agent = readAgent();
    if (!(strict ? sameTerminal : sameWindow)(identity, paneIdentity(agent))) throw Error('任务投递时子窗原生身份已变');
    return agent;
  };
  const before = exact();
  if (strict && (composerState(identity.client, readScreen(herdr, identity.paneId)) !== 'empty' || !settled(exact()))) throw Error('新窗口身份或输入框无法确认，未提交任务');
  if (!settled(before)) throw Error('启动命名轮尚未结束或子窗未就绪，未提交任务');
  const send = () => promptPane(herdr, identity.paneId, text, '--wait', '--until', 'working', '--timeout', '30000');
  try {
    send();
  } catch (e) {
    if (!isPromptStall(e)) throw e;
    const after = exact();
    if (freshPromptCompletion(before, after)) { exact(); return; }
    // Proven non-delivery: the child never saw the task, so one resend cannot
    // duplicate work. Any later stall is reported, never retried again.
    if (strict || !promptUndelivered({ identity, herdr, before, after, text })) throw e;
    try {
      send();
    } catch (retry) {
      if (!isPromptStall(retry) || !freshPromptCompletion(after, exact())) throw retry;
    }
  }
  exact();
}

/** 客户端自己记着的会话名：{ title, pending?, custom? }。从哪读写在各家适配器里（window.naming.read）。 */
export function nativeReadback({ client, sessionId }, env = process.env, home = os.homedir()) {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(sessionId || '')) return { title: null };
  try {
    return agentOf(client).window?.naming?.read?.({ sessionId, env, home,
      roots: () => claudeSessionRoots(null, { env, home }), homes: () => accountsOf(client).map(a => accountHome(a, { home })),
      sessionHome: () => sessionHome(client, sessionId, { home, env }), currentHome: () => currentHome(client, { env, home }) }) ?? { title: null };
  } catch { return { title: null }; }
}

// 只能在自己的进程里改会话名的（naming.queued），这里写下待办。三处来收：状态栏回调在窗口空闲时发 /rename，
// 窗口巡查兜底，公共起名钩子（还装着的话）随下一条消息带上。待办的位置和内容三处一致。
function registerPending(name, client, env, home) {
  const { sessionEnv, window: { naming } } = agentOf(client), sid = env[sessionEnv[0]];
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(sid || '')) throw new Error(`${labelOf(client)} 原生会话 ID 不可核验，未登记命名`);
  const file = naming.pendingFile(home, sid);
  const staged = `${file}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(staged, name, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(staged, file);
  } finally { fs.rmSync(staged, { force: true }); }
  titleSignal.signal(client, sid, null, env);
}

// 在窗口里敲改名命令，必须先核对输入框和终端。
// Use the process that owns the session. A separate web process cannot
// reliably commit a rename while the TUI owns an active turn.
function typeRename(name, identity, herdr) {
  const command = agentOf(identity.client).window.naming.typed;
  const agent = herdr('agent', 'get', identity.paneId)?.result?.agent;
  const live = paneIdentity(agent);
  if (agentOf(identity.client).window.naming.checkComposer) {
    const checkTarget = target => {
      if (!sameTerminal(identity, target) || target.tabId !== identity.tabId)
        throw Error('会话或终端已变化，或标签不符，未提交改名');
    };
    checkTarget(live);
    if (agent.launch_pending || agent.interactive_ready === false || !['idle', 'done', 'working'].includes(agent.agent_status))
      throw Error('窗口当前不可交互，未提交改名');
    const composer = composerState(identity.client, readScreen(herdr, identity.paneId));
    checkTarget(getHerdrPane(identity.paneId, { herdr }));
    if (composer !== 'empty') throw Error('输入框未核实为空，未提交改名');
    return promptPane(herdr, identity.paneId, command + name);
  }
  // Herdr omits this managed-launch flag for ordinary launches, including
  // panes whose Kimi lifecycle hooks have taken over screen detection.
  if (!sameWindow(identity, live) || agent.launch_pending === true || agent.interactive_ready === false ||
      !['idle', 'done', 'working'].includes(agent.agent_status)) {
    throw Error('Kimi 当前会话不可交互或身份已变化，未提交 /title');
  }
  // Require the current, empty agent input, not a historical prompt, draft,
  // shell-mode input, or an approval dialog. Never clear or replace a draft.
  let read;
  try {
    read = herdr('pane', 'wait-output', identity.paneId, '--source', 'visible', '--lines', '12',
      '--regex', '(?m)^[ \\t]*│[ \\t]*>[ \\t]*│[ \\t]*$', '--timeout', '350')?.result?.read;
  } catch {}
  const rows = typeof read?.text === 'string' ? read.text.split(/\r?\n/).map(line => line.trim()) : [];
  const bottom = rows.findLastIndex(line => /^╰─+╯$/.test(line));
  if (read?.pane_id !== live.paneId || read?.tab_id !== live.tabId || read?.workspace_id !== live.workspaceId ||
      bottom < 2 || !/^╭─+╮$/.test(rows[bottom - 2]) || !/^│\s*>\s*│$/.test(rows[bottom - 1]) ||
      rows.slice(bottom + 1).some(line => /^[╭╮╰╯│]/.test(line))) {
    throw Error('未确认 Kimi 输入框为空，未提交 /title');
  }
  const target = getHerdrPane(identity.paneId, { herdr });
  if (!sameWindow(live, target) || target.tabId !== live.tabId) throw Error('Kimi 当前面板会话或标签已更换');
  promptPane(herdr, identity.paneId, command + name);
}

// Herdr 自己给的占位标签：纯数字、空的，或启动流程的临时标记。有真名字的一律不动。
const PLACEHOLDER_TAB = /^(?:\d*|只做启动命名.*|【分发】.*|【独立窗口】.*|dp-.*)$/;

export function provisionalName(cwd) {
  const base = path.basename(String(cwd || '').replace(/[\\/]+$/, ''));
  return normalizeWindowName('未命名·' + (base || '新窗口')) || '未命名·新窗口';
}

// Match the temporary labels emitted by the current opening hook and legacy
// sweep for this exact pane/cwd. Arbitrary numeric or prefix matches are unsafe.
function passivePlaceholder(tab, pane) {
  const label = String(tab.label ?? '');
  if (!label || label === String(tab.number ?? '')) return true;
  if (!pane.cwd) return false;
  const name = provisionalName(pane.cwd);
  const suffix = pane.pane_id.split(':').pop();
  return label === name || label === name + '·' + suffix.slice(-2) ||
    label === normalizeWindowName(name + '·' + suffix.slice(1));
}

// 开窗就先给个糙名字，省得标签空着谁也找不到。只碰占位标签，正式名由 nameCurrentWindow 盖掉。
export function ensureProvisionalName({ cwd = process.cwd(), env = process.env,
  herdr = (...args) => herdrCall(env, ...args), identify = () => identifyWindow({ env, herdr }) } = {}) {
  const identity = identify();
  if (!identity.verified || !identity.herdr) return { changed: false, reason: '不在 Herdr 内或身份未核验' };
  const live = getHerdrPane(identity.paneId, { env, herdr });
  if (!live || !sameWindow(identity, live)) return { changed: false, reason: '面板身份已变化' };
  const tab = herdr('tab', 'get', live.tabId)?.result?.tab;
  if (!tab || tab.tab_id !== live.tabId || tab.workspace_id !== live.workspaceId) return { changed: false, reason: '读不到当前标签' };
  if (tab.pane_count !== 1) return { changed: false, reason: '共享标签不抢' };
  if (!PLACEHOLDER_TAB.test(String(tab.label ?? '').trim())) return { changed: false, reason: '标签已经有名字' };
  const name = provisionalName(cwd);
  herdr('tab', 'rename', live.tabId, name);
  return { changed: verifyHerdrTab(herdr, live.tabId, live.workspaceId, name), name };
}

// 兜底：裸标签往往属于没有客户端的面板（空终端、启动失败、启动探测残留），
// 这些面板永远不会触发会话钩子，所以单独扫一遍，谁没名字给谁补一个。
export function sweepPlaceholderTabs({ env = process.env, herdr = (...args) => herdrCall(env, ...args) } = {}) {
  const tabs = herdr('tab', 'list')?.result?.tabs ?? [];
  const panes = herdr('pane', 'list')?.result?.panes ?? [];
  const byTab = new Map();
  for (const pane of panes) byTab.set(pane.tab_id, [...(byTab.get(pane.tab_id) ?? []), pane]);
  const taken = new Map();
  const names = (workspace) => {
    if (!taken.has(workspace)) taken.set(workspace, new Set());
    return taken.get(workspace);
  };
  for (const tab of tabs) names(tab.workspace_id).add(String(tab.label ?? '').trim());
  const renamed = [];
  for (const tab of tabs) {
    const label = String(tab.label ?? '').trim();
    if (!PLACEHOLDER_TAB.test(label) || tab.pane_count !== 1) continue;
    const [pane] = byTab.get(tab.tab_id) ?? [];
    if (!pane || !pane.cwd) continue;
    const inUse = names(tab.workspace_id);
    let name = provisionalName(pane.cwd);
    if (inUse.has(name)) {
      // 同一目录开了几个裸窗，加面板号后缀，别让按名字找窗口的撞上。
      name = normalizeWindowName(name + '·' + String(pane.pane_id).split(':').pop().slice(-2)) || name;
      if (inUse.has(name)) continue;
    }
    try {
      herdr('tab', 'rename', tab.tab_id, name);
      if (!verifyHerdrTab(herdr, tab.tab_id, tab.workspace_id, name)) continue;
      inUse.delete(label);
      inUse.add(name);
      renamed.push({ tab: tab.tab_id, name });
    } catch { /* 一个标签改不动不该拖住其余的 */ }
  }
  return renamed;
}

export function verifyHerdrTab(herdr, tabId, workspaceId, label) {
  const tab = herdr('tab', 'get', tabId)?.result?.tab;
  return Boolean(tab?.tab_id === tabId && tab.workspace_id === workspaceId && tab.label === label);
}

// 身份不可信或改名途中出了岔子（会话换了、输入框有草稿、面板变了）就别碰标签。
// 只是「发了但没回读到」或「还在等落地」不算岔子，标签照改——它才是别人找本窗的依据。
const NO_TAB = new Set(['blocked', 'failed']);

const half = (status, detail, fields = {}) => ({ status, detail, ...fields });
const readFailure = (label) => half('unverified', label + '没有回读到请求的名字');

export async function nameCurrentWindow(value, {
  env = process.env, home = os.homedir(), mode = 'both',
  herdr = (...args) => herdrCall(env, ...args),
  identify = () => identifyWindow({ env, herdr }),
  readTitle = (identity) => nativeReadback(identity, env, home), // all readers must consult the native session ID
  // 怎么改会话名：先登记、等它空闲应用，在窗口里敲命令，或适配器自己的办法
  apply = (name, identity) => {
    const { naming } = agentOf(identity.client).window;
    return naming.queued ? registerPending(name, identity.client, env, home) : naming.typed ? typeRename(name, identity, herdr) : naming.apply(name, identity, { env });
  },
  singlePaneOnly = false, pendingCompletion = false, links = createHandoffLinks(),
  readbackMs = 2000, // a cold Kimi can persist its /title well after the prompt returns
} = {}) {
  const name = normalizeWindowName(value);
  if (!name) throw new TypeError('名字须为 1–80 字，不含尖括号或控制字符，也不能以连字符开头');
  // existing may repair a tab, but can never change a native session title.
  if (!['both', 'verify', 'existing'].includes(mode)) throw new TypeError('无效命名模式');
  const identity = identify();
  const absent = identity.reason === 'outside-herdr';
  const refused = !absent && !identity.verified;
  const naming = agentOf(identity.client).window?.naming, label = labelOf(identity.client);
  const matchesTarget = mode === 'both' && naming?.checkComposer
    ? (a, b) => sameTerminal(a, b) && a.tabId === b.tabId : sameWindow;
  const pendingSession = () => half('pending', identity.herdr
    ? label + ' 命名已登记，原生输入安全空闲后续办，尚未完成双回读'
    : label + ' 命名已登记，窗口空闲时应用，尚未回读');
  let session;
  if (refused) session = half('blocked', '当前面板和会话身份不一致或未核验（' + identity.reason + '）');
  else if (!identity.sessionId || !dispatchClients().includes(identity.client)) {
    session = half('unsupported', '当前客户端没有已核验的原生会话命名适配');
  } else if (!naming) {
    session = half('unsupported', unsupported(identity.client, '改会话名'));
  } else {
    try {
      let state = readTitle(identity);
      if (state.title === name && (!state.pending || state.pending === name)) session = half('verified', '原生会话名回读一致');
      else if (naming.queued && state.pending === name) session = pendingSession();
      else if (mode !== 'both') session = readFailure('原生会话名');
      else if (naming.needsHerdr && !identity.herdr) {
        session = half('unavailable', `未核验当前 Herdr 内的 ${label} 会话，未改名`);
      } else {
        if (identity.herdr && !sameWindow(identity, getHerdrPane(identity.paneId, { env, herdr }))) throw new Error('当前面板会话已更换');
        await apply(name, identity);
        // Local persistence can finish just after an RPC returns.
        const attempts = Math.max(1, Math.ceil(readbackMs / 250));
        for (let attempt = 0; attempt < attempts; attempt++) {
          state = readTitle(identity);
          if (state.title === name || state.pending === name) break;
          if (attempt < attempts - 1) await new Promise(resolve => setTimeout(resolve, 250));
        }
        if (state.title === name && (!state.pending || state.pending === name)) {
          session = half('verified', '原生会话名回读一致');
        } else if (naming.queued && state.pending === name) session = pendingSession();
        else session = readFailure('原生会话名');
      }
    } catch (e) { session = half('failed', e.message); }
  }

  let tab;
  if (absent) tab = half('not-applicable', '不在 Herdr 内');
  else if (refused) tab = half('blocked', '未核验当前 Herdr 面板，不会更改标签');
  else {
    try {
      const live = getHerdrPane(identity.paneId, { env, herdr });
      if (!matchesTarget(identity, live)) throw new Error('当前面板会话已更换');
      // 标签不等会话名：跨窗找人按的就是标签，它该先对。会话名慢一步或失败都单独汇报。
      // existing 是被动修复，不碰原生名，所以只在原生名已经对上时才修标签。
      const mayRename = mode === 'existing' ? session.status === 'verified' : !NO_TAB.has(session.status);
      if (mode !== 'verify' && mayRename && !verifyHerdrTab(herdr, live.tabId, live.workspaceId, name)) {
        // A passive startup hook must not take ownership of a shared tab.
        let passiveLabel;
        if (singlePaneOnly) {
          const target = herdr('tab', 'get', live.tabId)?.result?.tab;
          if (target?.tab_id !== live.tabId || target.workspace_id !== live.workspaceId || target.pane_count !== 1) {
            throw Error('无法确认是单面板标签，未自动更改共享标签');
          }
          if (mode === 'existing') {
            const pane = herdr('pane', 'get', live.paneId)?.result?.pane;
            if (!sameWindow(live, paneIdentity(pane)) || pane.terminal_id !== live.terminalId ||
                pane.tab_id !== live.tabId || !passivePlaceholder(target, pane)) {
              throw Error('标签已有自定义名字或面板已变化，未自动更改');
            }
            passiveLabel = String(target.label ?? '');
          }
        }
        const target = getHerdrPane(live.paneId, { env, herdr });
        if (!matchesTarget(live, target) || target.tabId !== live.tabId) throw Error('当前面板的会话或标签已变化');
        if (passiveLabel !== undefined) {
          const state = readTitle(identity);
          const latest = getHerdrPane(live.paneId, { env, herdr });
          if (state.title !== name || state.pending || (naming?.customOnly && state.custom !== true) ||
              !sameWindow(live, latest) || latest.tabId !== live.tabId || latest.terminalId !== live.terminalId) {
            throw Error('原生正式名或终端已变化，未自动更改');
          }
          const fresh = herdr('tab', 'get', live.tabId)?.result?.tab;
          if (fresh?.tab_id !== live.tabId || fresh.workspace_id !== live.workspaceId || fresh.pane_count !== 1 ||
              String(fresh.label ?? '') !== passiveLabel) throw Error('标签已变化，未自动更改');
        }
        // 延迟落地的原生改名可能晚于续窗命名。旧窗交接期间和接手后都让出标签。
        if (pendingCompletion) {
          const link = links.read(live.paneId);
          const tab = herdr('tab', 'get', live.tabId)?.result?.tab;
          if (links.busy(live.paneId) || (link?.closes && sameWindow(link.from, live)) ||
              tab?.tab_id !== live.tabId || tab.workspace_id !== live.workspaceId || tab.pane_count !== 1)
            throw Error('标签已共享或正在交接，保留现有标签名');
        }
        herdr('tab', 'rename', live.tabId, name);
      }
      const after = getHerdrPane(live.paneId, { env, herdr });
      tab = matchesTarget(live, after) && after.tabId === live.tabId && verifyHerdrTab(herdr, live.tabId, live.workspaceId, name)
        ? half('verified', 'Herdr 标签名回读一致', { tabId: live.tabId })
        : NO_TAB.has(session.status) || (mode === 'existing' && session.status !== 'verified')
          ? half('unchanged', '会话身份未核实或改名中断，未更改标签') : readFailure('Herdr 标签名');
      if (session.status === 'verified' && readTitle(identity).title !== name) session = readFailure('原生会话名的最后回读');
    } catch (e) { tab = half('failed', e.message); }
  }
  // visible：别人已经能按这个名字找到本窗（标签就是路由依据）。complete：两层都落实了。
  const visible = tab.status === 'verified' || tab.status === 'not-applicable';
  return { name, session, tab, visible, complete: session.status === 'verified' && visible };
}

// A submitted hook title is still only a request until the native session
// reflects it. Keep the pending file on either failure so the next prompt can
// retry, and never re-apply a native title from the detached completion process.
export async function completeClaudePending(value, {
  env = process.env, home = os.homedir(),
  herdr = (...args) => herdrCall(env, ...args),
  identify = () => identifyWindow({ env, herdr }),
  readTitle = (identity) => nativeReadback(identity, env, home),
  wait = () => new Promise(resolve => setTimeout(resolve, 250)),
  links,
  acknowledge = ({ client, sessionId }, name) => {
    const file = agentOf(client).window.naming.pendingFile(home, sessionId);
    try { if (fs.readFileSync(file, 'utf8') === name) fs.unlinkSync(file); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  },
} = {}) {
  const name = normalizeWindowName(value);
  if (!name) throw new TypeError('无效窗口名');
  const initial = identify();
  const allowed = (window) => agentOf(window.client).window?.naming?.queued && Boolean(window.sessionId) &&
    (window.verified || window.reason === 'outside-herdr');
  if (!allowed(initial)) throw Error('Claude 会话身份未核验');
  const pendingState = (identity) => {
    const state = readTitle(identity);
    if (state.pending !== name) throw Error('Claude 命名登记已变更或不存在，未同步旧标签');
    return state;
  };
  for (let i = 0; i < 20; i++) {
    if (pendingState(initial).title === name) {
      const result = await nameCurrentWindow(name, {
        env, herdr, links, pendingCompletion: true, identify: () => {
          const current = identify();
          const same = initial.reason === 'outside-herdr'
            ? current.reason === 'outside-herdr' && current.sessionId === initial.sessionId
            : sameWindow(initial, current);
          if (!allowed(current) || !same) throw Error('Claude 会话已变化');
          return current;
        }, readTitle: pendingState, mode: 'existing',
      });
      if (result.complete) acknowledge(initial, name);
      return result;
    }
    if (i < 19) await wait();
  }
  throw Error('Claude 尚未应用所登记的名字，未更改标签');
}

// Status-line callbacks only signal a possible rename. The worker verifies the
// exact live owner and native persisted title; a generated/display title alone
// cannot overwrite a tab. Explicit queued Claude names use the native slash
// command only once, at a verified empty idle prompt.
export async function syncObservedTitle({ client, sessionId, observed, pending }, {
  env = process.env, herdr = (...args) => herdrCall(env, ...args),
  identify = () => identifyWindow({ env, client, sessionId, herdr }),
  readTitle = (identity) => nativeReadback(identity, env),
  wait = () => new Promise(resolve => setTimeout(resolve, 3000)),
  attempts = 300,
  complete = (name, options) => completeClaudePending(name, options),
  claimSubmit = () => true,
} = {}) {
  // 会话名（客户端自己起的或改过的）也跟到标签上（用户 2026-12-18：Codex 窗口标签停在临时名）。
  const naming = agentOf(client).window?.naming;
  if (!naming?.follows) return false;
  const initial = identify();
  if (!initial.verified || !initial.herdr || initial.client !== client || initial.sessionId !== sessionId) return false;
  const current = () => {
    const live = getHerdrPane(initial.paneId, { herdr });
    if (!sameWindow(initial, live) || initial.tabId !== live.tabId) throw Error('命名时面板身份或标签已变更');
    return { ...live, verified: true, herdr: true };
  };
  const original = readTitle(initial);
  const options = { env, herdr, readTitle, identify: current };
  if (!naming.queued || !pending) {
    if (!observed || normalizeWindowName(observed) !== observed || original.pending || original.title !== observed ||
        (naming.customOnly && original.custom !== true)) return false;
    return (await nameCurrentWindow(observed, { ...options, mode: 'existing', singlePaneOnly: true })).complete;
  }
  if (normalizeWindowName(pending) !== pending || original.pending !== pending) return false;
  const ready = () => {
    const agent = herdr('agent', 'get', initial.paneId)?.result?.agent;
    const live = paneIdentity(agent);
    if (!sameWindow(initial, live) || live.tabId !== initial.tabId) throw Error('命名时面板身份或标签已变更');
    return ['idle', 'done'].includes(agent.agent_status) && agent.interactive_ready !== false && agent.launch_pending !== true;
  };
  for (let i = 0; i < attempts; i++) {
    const state = readTitle(initial);
    if (state.pending !== pending) return false;
    if (state.title === pending) return (await complete(pending, options)).complete;
    if (state.title !== original.title) return false;
    if (ready()) {
      let read;
      try {
        read = herdr('pane', 'wait-output', initial.paneId, '--source', 'visible', '--lines', '10',
          '--regex', '(?m)^[ \\t]*❯[ \\t]*$', '--timeout', '350')?.result?.read;
      } catch {}
      const screen = read?.pane_id === initial.paneId && read.tab_id === initial.tabId &&
        read.workspace_id === initial.workspaceId ? read.text : null;
      const rows = typeof screen === 'string' ? screen.split(/\r?\n/).map(line => line.trim()) : [];
      const prompt = rows.findLastIndex((line, i) => line === '❯' && /^─{8,}$/.test(rows[i - 1] || '') && /^─{8,}$/.test(rows[i + 1] || ''));
      // A historical prompt above a draft or modal is not the active input.
      if (prompt >= 0 && rows.slice(prompt + 2).every(line => !/^(?:❯|─{8,}|[╭╮╰╯│])/.test(line)) && ready()) {
        current();
        const latest = readTitle(initial);
        if (latest.pending !== pending || latest.title !== original.title) return false;
        if (claimSubmit()) {
          promptPane(herdr, initial.paneId, '/rename ' + pending);
          return (await complete(pending, options)).complete;
        }
        return false;
      }
    }
    if (i + 1 < attempts) await wait();
  }
  return false;
}

// 会话号和原生会话名由客户端自己落盘，机器忙时晚几秒到十几秒。
const SESSION_WAIT_MS = 30_000, TITLE_WAIT_MS = 15_000;

// This startup path owns the newly-created pane and can name it before handoff.
export async function startNamedWindow({ name, kind, account = null, anchor, herdr, start, readTitle, env = process.env,
  findSession = findLostSession,
  readyGraceMs = READY_GRACE_MS, resendDelayMs = 2000, initialCodexName = false, onCombinedNaming,
  verifyCodexReady = verifiedCodexComposer, onCodexNativeReady = () => {}, onBlocked = () => {},
  now = () => Date.now(), wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (!normalizeWindowName(name)) throw Error('无效窗口名，未启动');
  const naming = agentOf(kind).window?.naming;
  if (!naming) throw Error(unsupported(kind, '开窗起名'));
  const checkedPane = (beforeStart) => {
    const pane = herdr('pane', 'get', anchor.paneId)?.result?.pane;
    const live = paneIdentity(pane);
    if (!live || live.paneId !== anchor.paneId || live.tabId !== anchor.tabId || live.terminalId !== anchor.terminalId ||
        live.workspaceId !== anchor.workspaceId) throw Error('新面板身份已变化');
    if (beforeStart) return { occupied: pane.launch_pending ? '已有启动请求待确认' :
      pane.agent || pane.agent_session ? '已出现客户端或会话' : null };
    if (live.client && live.client !== kind) throw Error('新面板身份已变化');
    return live;
  };
  const guard = () => checkedPane(false);
  guard();
  const processes = () => {
    try { return herdr('pane', 'process-info', '--pane', anchor.paneId)?.result?.process_info; }
    catch { return null; }
  };
  // A blank Codex TUI can defer the native session until its first prompt.
  // Give it the naming-only turn at launch, then verify its native result.
  const initialPrompt = naming.firstPrompt && initialCodexName
    ? programInput(codexNamingPrompt(name))
    : null;
  // Herdr 没登记上会话时自己认（lost-session.mjs）。没说是哪个账号、列不出启动前有哪些会话，就不认，照旧等 Herdr。
  const since = Date.now();
  let known = null, probe = initialPrompt && { text: initialPrompt }, regained = null, lost = '', lookedAt = -Infinity;
  try { known = account && knownSessions(kind, account, { env }); } catch { /* 不认 */ }
  /** 面板现在有没有会话。没有就认一次，认出来补报给 Herdr，只报一次。 */
  const hasSession = (current = guard()) => {
    if (current.sessionId) return true;
    if (regained || !known || !probe || now() - lookedAt < 1000) return false;
    lookedAt = now();
    try {
      const found = findSession({ kind, account, paneId: anchor.paneId, known, since, probe, herdr, env });
      lost = found.why ? `（Herdr 没登记上会话，自己认也没认成：${found.why}）` : '';
      const reported = guard().sessionId;
      if (!found.id || reported) return Boolean(reported); // 找的工夫钩子报上来了，听它的
      regained = found.id;
      reportSession(herdr, { kind, paneId: anchor.paneId, id: found.id });
    } catch (e) { lost = `（Herdr 没登记上会话，补报没成：${e.message}）`; }
    return Boolean(guard().sessionId);
  };
  const sessionPane = () => {
    const current = guard();
    if (current.sessionId) return current;
    hasSession(current);
    return guard();
  };
  let startupTimeout = null, nativeReady = false, nativeFailure = '', blockedStart = false, sawPrompt = false;
  // 停在启动提示上（信任文件夹等）就等用户点完。提示还在时发话等于替用户按回车，所以每次发话前都先过这一步。
  const settle = () => {
    const blocked = blockedStart;
    blockedStart = false;
    return settleStartup({ herdr, paneId: anchor.paneId, check: guard, blocked,
      onBlocked: (prompt) => { sawPrompt = true; onBlocked(prompt); },
      ready: (agent, live) => naming.firstPrompt || (settled(agent) && (!naming.needsSession || Boolean(live.sessionId))) });
  };
  // 续投已核验的客户端时没有启动动作。
  const launch = async () => {
    try { await start(naming.startArgs?.(name) ?? [], initialPrompt); }
    catch (e) {
      // 客户端已经起来了，只是停在提示上：不当失败。
      if (isBlockedStart(e) || detectStartupPrompt(readScreen(herdr, anchor.paneId))) {
        blockedStart = true;
        guard();
        return;
      }
      // Herdr can time out while the shared Codex app-server is classified as a
      // background job. Recover only with exact native naming and readiness
      // evidence, without starting the pane twice or accepting other errors.
      if (initialPrompt && /"code"\s*:\s*"timeout"/.test(String(e?.message)) && /timed out waiting for agent startup/i.test(String(e?.message))) {
        startupTimeout = e;
        guard();
        return;
      }
      throw e;
    }
  };
  if (start !== null) await startInShell({ paneId: anchor.paneId, guard: () => checkedPane(true), processes,
    screen: () => readScreen(herdr, anchor.paneId), now, wait, start: launch });
  await settle();
  const read = readTitle ?? ((window) => {
    const state = nativeReadback(window, env);
    if (!state.unwritten || !naming.startupTitle || !sameTerminal(window, guard())) return state;
    const shown = naming.startupTitle(readScreen(herdr, window.paneId), name);
    return shown && sameTerminal(window, guard()) ? { title: name } : state;
  });
  const bind = async () => {
    for (const until = now() + SESSION_WAIT_MS; ;) {
      const live = sessionPane();
      if (regained && live.sessionId && live.sessionId !== regained) throw Error('补报之后面板换了会话');
      if (sameWindow(live, live)) return live;
      if (now() >= until) throw Error('新面板未报告原生会话 ID' + lost);
      await wait(250);
    }
  };
  const bootstrap = async (command) => {
    // This pane was just created and is not handed to the user until setup completes.
    const text = command ? `${NAMING_BOOTSTRAP}${command}。不要读取任务，不要执行其它操作，简短回复命名结果后停下。`
      : READY_BOOTSTRAP;
    const again = Boolean(regained);
    await settle();
    probe = { text, ready: !command };
    const agent = () => {
      const live = guard();
      const current = herdr('agent', 'get', anchor.paneId)?.result?.agent;
      const observed = paneIdentity(current);
      if (observed?.paneId !== live.paneId || observed.terminalId !== live.terminalId ||
          observed.workspaceId !== live.workspaceId || observed.tabId !== live.tabId ||
          (live.sessionId && !sameWindow(live, observed))) throw Error('启动探测身份不一致');
      return current;
    };
    const before = command ? null : agent();
    const readyReply = () => {
      // Kimi prints a banner plus its MCP inventory before the reply, so 40
      // lines can scroll the READY line out of view and read as "no answer".
      const screen = herdr('agent', 'read', anchor.paneId, '--source', 'recent-unwrapped', '--lines', '120');
      if (typeof screen !== 'string') throw Error('无法读取 READY 探测尾屏');
      return screen.split(/\r?\n/).some(line => /^(?:[●•]\s+)?READY$/.test(line.trim()));
    };
    const replied = () => { try { return readyReply(); } catch { return false; } }; // 读不到屏按还没回处理，由下面照常报
    const oldReady = !command && readyReply();
    let stalled;
    const submit = () => promptPane(herdr, anchor.paneId, text, '--wait', '--timeout', '55000');
    // agy can report interactive_ready before its input box takes keys and drop
    // the first prompt without a trace (2026-12-10 子·3256测试版: empty input,
    // 未命名会话, task never sent). An idle pane whose screen still lacks the
    // text proves the prompt never landed. The naming command is idempotent and
    // the READY probe asks for no work, so one resend cannot duplicate any.
    // Kimi drops the probe the same way (2026-12-22, 面板 w4:pJW).
    const undelivered = () => {
      try {
        const current = agent();
        if (!settled(current) || detectStartupPrompt(readScreen(herdr, anchor.paneId))) return false;
        // READY 探测：客户端和原生会话要和发之前一样，屏上也不能已经有回复。
        if (!command && (paneIdentity(current).client !== paneIdentity(before).client ||
            current.agent_session?.value !== before.agent_session?.value || readyReply())) return false;
        const screen = herdr('agent', 'read', anchor.paneId, '--source', 'recent-unwrapped', '--lines', '120');
        return typeof screen === 'string' && Boolean(screen) && !squeeze(screen).includes(promptMarker(text));
      } catch { return false; }
    };
    try { submit(); }
    catch (e) {
      if (!isPromptStall(e)) throw e;
      stalled = e;
    }
    if (stalled && undelivered()) {
      await wait(resendDelayMs);
      if (undelivered()) {
        try { submit(); }
        catch (e) { if (!isPromptStall(e)) throw e; }
      }
    }
    if (command && stalled) {
      // Herdr's 5 s stall only means it saw no state change. The naming command
      // may still have run (agy did on 2026-12-08), so accept the pane once its
      // native title reads back and it is idle again, within the same budget.
      const failure = await awaitReadyProbe({
        graceMs: readyGraceMs,
        wait,
        check: () => {
          if (!hasSession() || !settled(agent())) return stalled;
          if (regained && !again) return null; // 会话刚认回来：命名那句当时改不成，后面补
          const live = guard();
          try { return read(live).title === name ? null : stalled; } catch { return stalled; }
        },
      });
      if (failure && undelivered()) {
        throw Error(`启动命名提示重发后仍未送达 ${anchor.paneId} 的输入框，任务未投递。用 close_window 关掉这个空窗后重新派发`);
      }
      if (failure) throw failure;
    }
    if (!command) {
      // A cold client (Kimi) can need far longer than Herdr's 5 s observation
      // window to answer READY. The stall says Herdr saw no state change, not
      // that the pane is dead, so keep checking the pane itself up to the same
      // budget the prompt asked for before calling the launch unconfirmed.
      let after;
      // The grace applies whether or not Herdr reported a stall: a prompt call
      // that returns cleanly still only means Herdr accepted it, not that the
      // client has finished answering.
      const failure = await awaitReadyProbe({
        graceMs: readyGraceMs,
        wait,
        check: () => {
          after = agent();
          if (settled(after) && !after.agent_session && !oldReady && replied() && hasSession()) after = agent();
          if ((before.agent_session && !sameWindow(paneIdentity(before), paneIdentity(after))) ||
              !sameWindow(paneIdentity(after), guard()) || !settled(after)) {
            return stalled || Error('未核到新的 READY 探测完成状态' + lost);
          }
          if (oldReady || !readyReply()) return stalled || Error('未读到独立 READY 回复');
          return null;
        },
      });
      if (failure) throw failure;
      if (!sameWindow(paneIdentity(after), guard())) throw Error('READY 读取后原生身份已变化');
    }
  };
  // 仅限新开的自动交接窗。会话尚未上报或不是新会话时仍走命名探测。
  if (onCombinedNaming && naming.combineHandoff && start && known) {
    const live = guard();
    if (sameWindow(live, live) && !known.has(live.sessionId)) {
      onCombinedNaming();
      return live;
    }
  }
  if (initialPrompt) {
    const failure = await awaitReadyProbe({ graceMs: readyGraceMs, wait, check: () => {
      const live = sessionPane();
      const current = herdr('agent', 'get', anchor.paneId)?.result?.agent;
      if (sameWindow(live, paneIdentity(current)) && settled(current)) return null;
      if (sameWindow(live, paneIdentity(current)) && (regained || read(live).title === name) &&
          verifyCodexReady(live, { herdr, expectedPrompt: initialPrompt, env, allowFocused: sawPrompt, onFailure: reason => { nativeFailure = reason; } })) {
        nativeReady = true;
        return null;
      }
      return nativeFailure ? Error(`Codex 启动未核验：${nativeFailure}，原面板保留`)
        : startupTimeout || Error('Codex 启动命名未核验完成，原面板保留' + lost);
    } });
    if (failure) throw failure;
  } else if (naming.inPane) {
    // In-pane wrapper has the client's exact profile and conversation credentials;
    // the first Codex turn also makes its native title RPC possible.
    await bootstrap(windowNameCommand(name));
  } else if (!naming.startupTitle && !guard().sessionId) await bootstrap();
  const identity = await bind();
  const launchedFor = agentOf(kind).window.launchedFor;
  if (launchedFor) {
    const pane = herdr('pane', 'get', identity.paneId)?.result?.pane;
    if (!sameTerminal(identity, paneIdentity(pane)) || !launchedFor(pane.agent_session, account && accountHome(account)))
      throw Error('新窗会话和启动账号对不上，未改名或投话');
  }
  // 命名那句跑的时候会话还没登记上，在窗口里改不成。凭编号就能改的下面直接改，要窗口里凭据的把那句再投一次
  const unnamed = Boolean(regained && naming.inPane && read(identity).title !== name), direct = unnamed && naming.byId;
  if (unnamed && !direct) await bootstrap(windowNameCommand(name));
  // 这两种下一步只回读、不改名，回读一次没有就算失败，所以先等名字落盘；等不到交给下面照常报。
  if (naming.startNamed || naming.verifyOnly && !direct) {
    await awaitReadyProbe({ graceMs: TITLE_WAIT_MS, interval: 250, wait, now,
      check: () => { guard(); return read(identity).title === name ? null : true; } });
  }
  const result = await nameCurrentWindow(name, {
    env, herdr, identify: () => ({ ...identity, verified: true, herdr: true }), readTitle: read,
    readbackMs: Math.max(TITLE_WAIT_MS, naming.readbackMs ?? 0),
    ...(naming.typed && { apply: async (title) => {
      await settle();
      if (!sameWindow(identity, guard())) throw Error(labelOf(kind) + ' 原生会话已变化');
      const state = herdr('agent', 'get', identity.paneId)?.result?.agent;
      if (!['idle', 'done'].includes(state?.agent_status) || !state.interactive_ready) throw Error(`新 ${labelOf(kind)} 会话尚未可交互`);
      promptPane(herdr, identity.paneId, naming.typed + title);
    } }),
    // Never try to use the parent client's credentials to rename a child.
    ...(naming.verifyOnly && !direct && { mode: 'verify' }),
    // 会话编号是核过的，账号目录随 env 指到它自己那份
    ...(direct && { apply: (title) => naming.apply(title, identity, { env: { ...env, [agentOf(kind).sessionEnv[0]]: identity.sessionId } }) }),
    ...(naming.startNamed && { apply: () => { throw Error(labelOf(kind) + ' 启动时未核到原生名字，未给新面板单独改 Herdr 标签'); } }),
  });
  if (!result.complete) throw Error(`双命名未通过回读：会话 ${result.session.detail}，标签 ${result.tab.detail}`);
  if (nativeReady) onCodexNativeReady(initialPrompt);
  return identity;
}

