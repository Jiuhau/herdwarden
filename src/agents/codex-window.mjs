// Codex 的窗口：会话记录怎么读、屏幕怎么认、怎么起名和交接。
import fs from 'node:fs';
import path from 'node:path';
import { blocksOf, joined, lastOutcome, PROGRESS, RUNNING, settle, stamp, stoppedAs, textOf, UNKNOWN, UUID } from './common.mjs';
import screen from './codex-screen.mjs';
import { launcherFile, needsBash } from '../launcher.mjs';

const transportCodes = new Set([
  'response_stream_disconnected', 'response_too_many_failed_attempts', 'http_connection_failed',
  'server_overloaded', 'internal_server_error', 'responseStreamDisconnected', 'responseTooManyFailedAttempts',
  'httpConnectionFailed', 'serverOverloaded', 'internalServerError'
]);
// 它自己以用户身份写进记录的说明，不是用户输入。
const INJECTED = /^\s*(?:# AGENTS\.md instructions|<environment_context>|<user_instructions>)/;

function outcome(row, sessionId) {
  const p = row.payload;
  if (row.type !== 'event_msg' || !['task_complete', 'turn_aborted'].includes(p?.type) ||
      (p.root_turn_id && p.root_turn_id !== p.turn_id) || (p.thread_id && p.thread_id !== sessionId)) return null;
  if (p.type === 'turn_aborted') return 'aborted';
  const info = p.error?.codex_error_info;
  const code = typeof info === 'string' ? info : Object.keys(info ?? {})[0];
  if (p.turn_id && p.root_turn_id === p.turn_id && !p.last_agent_message && transportCodes.has(code)) return { transport: code };
  if (code === 'usage_limit_exceeded') return 'quota';
  return p.error ? 'provider_error' : 'complete';
}
const stateOf = (child, row) => settle(outcome(row, child.sessionId), Date.parse(row.timestamp));

// 记录里不算新活动的行：往回找一轮结束没有时跳过。
function passive({ type, payload }) {
  if (type === 'token_usage_record' || type === 'realtime_item') return true;
  if (type === 'response_item') return payload?.type === 'message' && payload.role === 'developer';
  if (type !== 'event_msg') return false;
  // 这几种会补写在一轮结束之后（后台命令跑完就补一行 item_completed）
  if (['token_count', 'thread_settings_applied', 'item_completed'].includes(payload?.type)) return true;
  // 子代理的结束不算主会话的结束
  return ['task_complete', 'turn_aborted'].includes(payload?.type) &&
    Boolean(payload.root_turn_id) && payload.root_turn_id !== payload.turn_id;
}

function ending(child, row, count) {
  for (let i = count - 1; i >= 0; i--) {
    const item = row(i);
    if (passive(item)) continue;
    if (item.type !== 'event_msg' || !['task_complete', 'turn_aborted'].includes(item.payload?.type)) return RUNNING;
    const state = stateOf(child, item);
    return state.ended ? stoppedAs(state.outcome) : RUNNING;
  }
  return RUNNING;
}

function last(child, row) {
  const p = row.payload;
  if (row.type !== 'event_msg') return undefined;
  if (p?.type === 'turn_aborted') return { kind: 'stopped', at: stamp(row.timestamp) };
  if (['task_started', 'user_message', 'thread_rolled_back'].includes(p?.type)) return PROGRESS;
  if (p?.type !== 'task_complete') return undefined;
  if (p.root_turn_id && p.root_turn_id !== p.turn_id) return undefined; // 子代理的结束不算
  return lastOutcome(stateOf(child, row), stamp(row.timestamp), p.turn_id) ?? UNKNOWN;
}

function quotaBoundary(row, child, evidence) {
  const p = row.payload;
  if (row.type === 'turn_context' ||
      (row.type === 'response_item' && p?.type === 'message' && ['user', 'assistant'].includes(p.role))) return null;
  if (row.type !== 'event_msg') return undefined;
  if (['task_started', 'turn_aborted', 'thread_rolled_back', 'user_message', 'error'].includes(p?.type)) return null;
  if (['item_started', 'item_completed'].includes(p?.type) && p.thread_id === child.sessionId) return null;
  if (p?.type !== 'task_complete') return undefined;
  // Ignore child work inside a root turn. Only the root terminal transition
  // can establish that the dispatched session's turn cannot continue.
  if (p.root_turn_id && p.root_turn_id !== p.turn_id) return undefined;
  if (!UUID.test(p.turn_id ?? '') || p.root_turn_id !== p.turn_id ||
      p.error?.codex_error_info !== 'usage_limit_exceeded') return null;
  return evidence(child, p.turn_id, row.timestamp);
}

const isUser = (row) => row.type === 'response_item' && row.payload?.type === 'message' && row.payload.role === 'user';
const userText = (row) => isUser(row) ? textOf(row.payload.content) : '';
// 停止类钩子拦下时，它的话记成一条 user 消息（上下文到线提醒就是这么发的）
const HOOK_PROMPT = /^\s*<hook_prompt\b[\s\S]*<\/hook_prompt>\s*$/;
// Herdr 用 codex 这个命令名启动。主机登记的是无后缀脚本，Windows 还要用同名包装器。
function handoffLaunchEnv({ id, launcher }) {
  const file = launcher && launcherFile(launcher);
  const missing = () => new Error(`账号 ${id} 找不到登记的 Codex 启动壳 ${launcher || '（未填写 launcher）'}，停止交接。`);
  if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw missing();
  if (process.platform !== 'win32' || path.parse(file).name.toLowerCase() !== 'codex' || (path.extname(file) && needsBash(file)))
    throw Error(`账号 ${id} 的启动壳 ${file} 无法通过 Windows 的 codex 命令启动，停止交接。`);
  if (!path.extname(file) && !fs.statSync(file + '.cmd', { throwIfNoEntry: false })?.isFile())
    throw Error(`账号 ${id} 缺少 Windows 启动壳 ${file}.cmd，停止交接。`);
  return { PATH: path.dirname(file) + path.delimiter + (process.env.PATH || ''), NoDefaultCurrentDirectoryInExePath: '1' };
}

export default {
  open: true,
  ownEnv: ['CODEX_THREAD_ID'],
  args: ({ model, effort }) => [...(model ? ['-m', model] : []), ...(effort ? ['-c', 'model_reasoning_effort=' + effort] : [])],
  // 启动和核验都要认准账号目录，不靠继承
  accountProfile: true,
  runtime: ({ ownHome, sessionId, findFile, lines }) => {
    const dir = path.join(ownHome(), 'sessions');
    let file;
    // The task is newly launched; the local or UTC date can be on either side of midnight.
    for (const tick of [Date.now(), Date.now() - 86400000, Date.now() + 86400000]) {
      const day = new Date(tick).toISOString().slice(0, 10).split('-');
      if ((file = findFile(path.join(dir, ...day), (name) => name.endsWith('-' + sessionId + '.jsonl'), 0))) break;
    }
    const turn = lines(file).findLast((event) => event.type === 'turn_context' && event.payload?.model)?.payload;
    return turn ? { model: turn.model, effort: turn.effort || null } : null;
  },
  sessionIds: ({ ownHome }) => ['sessions', 'archived_sessions'].map((sub) => [path.join(ownHome(), sub), /([0-9a-f-]{36})\.jsonl$/i, 3]),

  outcome, userText, ending, last, quotaBoundary,
  relayRow(row, session) {
    const p = row.payload;
    if (p?.thread_id && p.thread_id !== session) return;
    if (row.type === 'compacted') return { summary: p?.message };
    if (row.type === 'event_msg') {
      if (p?.type === 'user_message') return { user: p.message };
      if (p?.type === 'agent_message') return { reply: p.message };
      if (p?.type === 'patch_apply_end' && p.success !== false) return { paths: Object.keys(p.changes ?? {}), step: '应用补丁' };
    }
    if (row.type !== 'response_item') return;
    if (isUser(row) && !HOOK_PROMPT.test(userText(row))) return { fallbackUser: userText(row) };
    if (p?.type === 'message' && p.role === 'assistant') return { reply: joined(p.content ?? [], ['output_text', 'text']) };
    if (['function_call','custom_tool_call'].includes(p?.type)) return { step: p.name,
      paths: p.name === 'apply_patch' ? [...String(p.input).matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(m => m[1]) : [] };
  },
  /** 记录第一行要对得上这个会话。 */
  header: (row, child) => row.type === 'session_meta' && row.payload?.id === child.sessionId &&
    (row.payload.session_id === undefined || row.payload.session_id === child.sessionId),
  skip: (child, row) => passive(row) ? 0 : -1,
  said(row) {
    if (row.type === 'response_item') {
      const p = row.payload;
      if (p?.type !== 'message') return 'reply';
      if (['developer', 'system'].includes(p.role)) return null;
      if (p.role !== 'user') return 'reply';
      const text = userText(row);
      return INJECTED.test(text) ? null : { text };
    }
    if (row.type === 'event_msg' && row.payload?.type === 'user_message') return { text: String(row.payload.message ?? '') };
    return ['session_meta', 'turn_context', 'event_msg'].includes(row.type) ? null : 'unknown';
  },
  injected: (text) => INJECTED.test(text),
  // 问答框的回答写进用户输入里，要对得上提问才算
  asksInLog: true,
  settings(records) {
    for (const o of records) if (o.type === 'turn_context') return { model: o.payload?.model, effort: o.payload?.effort };
    return { ctx: null };
  },

  busySteers: true,
  ...screen,
  process: {
    exe: /^codex\.exe$/i,
    // npm 入口只转发参数，不能把服务端当成交互客户端。
    forwardingScript: /^(?:"[^"]*node(?:\.exe)?"|\S*node(?:\.exe)?)\s+"?[^"]*\/node_modules\/@openai\/codex\/bin\/codex\.js"?(?:\s|$)/i,
    interactive: args => !args.includes('app-server') && !['exec', 'review', 'mcp', 'login', 'logout'].includes(args[0]),
    startedBy: /^node\.exe$/i, // npm 装的：面板前台是 node 跑的入口脚本，真正的程序挂在它下面
    scriptForwards: true,       // 那个脚本只是转手，两层都算客户端
    helpers: [{ name: /^codex-code-mode-host\.exe$/i }],
  },
  // 忙时 Herdr 可能说没就绪，改走共享服务投
  sharedSubmit: true,
  threadNames: 'state_5.sqlite',

  naming: {
    verifyOnly: true, inPane: true, follows: true,
    byId: true, // 知道会话编号就能改，不靠窗口里才有的凭据
    firstPrompt: true, // 第一句话之前没有会话，命名那句随启动一起给
    apply: async (name, identity, { env }) => (await import('../../window/bin/codex-native-title.mjs')).setCodexTitle(name, identity, env),
    read({ sessionId, sessionHome }) {
      const lines = fs.readFileSync(path.join(sessionHome(), 'session_index.jsonl'), 'utf8').split(/\r?\n/).reverse();
      for (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record.id === sessionId && typeof record.thread_name === 'string') return { title: record.thread_name };
      }
      return { title: null };
    },
    titles({ sessionId, home, lines, text, bySeparator }) {
      let title = null;
      for (const line of lines(path.join(home, 'session_index.jsonl'))) {
        if (!line.includes(sessionId)) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.id === sessionId) title = text(row.thread_name) ?? title;
      }
      return bySeparator(title);
    },
  },

  hookScript: 'codex-context-watch',
  reminder: ({ wan, trigger, rest, tool }) => `【上下文 ${wan} 万，到提醒线了】这是给当前 AI 的自动交接提醒，不用用户输入命令，不要让用户手动交接。${trigger}` +
    `执行前核对命令环境中的 CODEX_THREAD_ID 属于当前会话。仅用已通过离线安全检查的本机入口：node ${tool} ` +
    `--handoff <交接绝对路径> --cwd <当前项目绝对路径>。${rest}续窗确认接手后通过专用工具关闭并核实旧面板。后台状态或原生信任未核验、入口拒绝或遇到待审时保留原窗，报告实际阻碍，不另找绕行办法。`,

  handoffByTool: true, // 续窗用派活工具读回交接正文
  handoff: {
    launchEnv: handoffLaunchEnv,
    // 命名那句随启动给、交接首句走共享服务、用工具读回正文才算送到
    shared: true, resumes: true, sameAccount: true, readyGraceMs: 90_000,
  },
  input: (row) => HOOK_PROMPT.test(userText(row)) ? undefined : userText(row) || (isUser(row) ? '' : undefined),
  // 按停时客户端自己补的那一行不是用户说的话
  notInput: (row, text) => INJECTED.test(text) || /^\s*<turn_aborted>/.test(text),
  filePaths: (row) => [...joined(blocksOf(row), ['input_text']).matchAll(/<(?:image|file)\b[^>]*\bpath="([^"]+)"/g)].map((m) => m[1]),
  reply: (row) => row.type === 'response_item' && row.payload?.type === 'message' && row.payload.role === 'assistant' ? joined(blocksOf(row), ['output_text']) : '',
};
