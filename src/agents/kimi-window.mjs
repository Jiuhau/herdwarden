// Kimi Code 的窗口：会话记录怎么读、屏幕怎么认、怎么起名和交接。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { joined, lastOutcome, PROGRESS, RUNNING, settle, stoppedAs, textOf, UNKNOWN } from './common.mjs';
import screen from './kimi-screen.mjs';
import effort from '../../scheduler/lib/kimi-effort.cjs';

function outcome(row) {
  if ((row.agentId && row.agentId !== 'main') || !['turn.ended', 'prompt.completed'].includes(row.type)) return null;
  if (row.reason !== 'failed') return 'complete';
  if (row.type === 'turn.ended' && row.agentId === 'main' && row.error?.code === 'provider.api_error') {
    if (/^API(?:Connection|Timeout|InternalServer|ServiceUnavailable)Error$/.test(row.error.name)) return { transport: row.error.name };
    if (row.error.name === 'APIProviderQuotaExhaustedError') return 'quota';
  }
  return 'provider_error';
}
const stateOf = (row) => settle(outcome(row), row.time);
const isMain = (row) => !row.agentId || row.agentId === 'main';

function ending(child, row, count) {
  for (let i = count - 1; i >= 0; i--) {
    const item = row(i);
    if (!isMain(item)) continue;
    if (['turn.prompt', 'turn.started', 'turn.steer', 'context.append_loop_event'].includes(item.type)) return RUNNING;
    if (item.type === 'prompt.completed' && item.reason === 'completed') return stoppedAs('complete');
    if (item.type !== 'turn.ended') continue;
    if (item.reason === 'completed') return stoppedAs('complete');
    if (item.reason === 'cancelled') return stoppedAs('aborted');
    const state = item.reason === 'failed' ? stateOf(item) : RUNNING;
    return state.ended ? stoppedAs(state.outcome) : RUNNING;
  }
  return RUNNING;
}

function last(child, row) {
  if (!isMain(row)) return undefined;
  if (['turn.cancel', 'prompt.aborted'].includes(row.type)) return { kind: 'stopped' };
  if (row.type === 'turn.prompt' || (row.type === 'context.append_loop_event' && row.event?.type === 'step.begin')) return PROGRESS;
  if (row.type === 'turn.ended') {
    if (row.reason === 'cancelled') return { kind: 'stopped', at: row.time };
    return lastOutcome(stateOf(row), row.time, `${row.turnId}-${row.time}`) ?? UNKNOWN;
  }
  // 失败的回合后面还跟一条不带错误类型的 prompt.completed，跳过它看 turn.ended
  if (row.type === 'prompt.completed') return row.reason === 'failed' ? undefined : { kind: 'done', at: row.time };
  return undefined;
}

const startsTurn = (row) => row.type === 'turn.prompt' || (row.type === 'context.append_loop_event' && row.event?.type === 'step.begin') ||
  (row.type === 'context.append_message' && row.message?.role === 'user');
function quotaBoundary(row, child, evidence) {
  if (row.agentId !== 'main') return undefined;
  if (startsTurn(row) || (row.type === 'prompt.completed' && row.reason !== 'failed')) return null;
  if (row.type !== 'turn.ended') return undefined;
  if (!Number.isSafeInteger(row.turnId) || row.turnId < 0 || row.reason !== 'failed' ||
      row.error?.code !== 'provider.api_error' || row.error.name !== 'APIProviderQuotaExhaustedError') return null;
  return evidence(child, row.turnId, row.time);
}

// 提交钩子的输出并进同一条输入，单独一段，不算用户的话
const spoken = (parts) => Array.isArray(parts) ? parts.filter((p) => !/^<hook_result(?:\s|>)/.test(p.text)) : parts;
const typed = (parts) => Array.isArray(parts) ? joined(spoken(parts), ['text']) : '';
const QUIET = new Set(['metadata', 'environment.set_binding', 'mcp.tools_discovered', 'permission.set_mode', 'changeNotifier.snapshot', 'profile.bind']);
const userSteer = (row) => row.type === 'turn.steer' && row.origin?.kind === 'user' && (row.agentId ?? 'main') === 'main';
const userPrompt = (row) => row.type === 'turn.prompt' && row.origin?.kind === 'user';

// 原生会话清单按编号列。A duplicate or missing ID is not evidence of a successful rename.
export function sessionTitle(raw, sessionId) {
  const list = JSON.parse(raw);
  if (!Array.isArray(list)) return null;
  const matching = list.filter((item) => item?.id === sessionId);
  return matching.length === 1 && typeof matching[0].title === 'string' ? matching[0].title : null;
}

export default {
  open: true,
  ownEnv: ['KIMI_CODE_SESSION_ID', 'KIMI_SESSION_ID', 'KIMI_MODEL_THINKING_EFFORT'],
  // 档位走环境变量，不是参数
  launchEnv: (level) => ({ KIMI_MODEL_THINKING_EFFORT: level || '' }),
  args: ({ model, flag = '-m' }) => model ? [flag, model] : [],
  /** 开窗前核对这个号的这个型号认不认要的档位，不认就抛错。 */
  prepare: (step, { home }) => { effort.kimiEffortEnv(home, step.model, step.effort); },
  effortsOf: (home, model) => effort.kimiModels(home).find((m) => model ? m.model === model : m.defaultModel)?.efforts,
  // May create its session before the first model request, so /title alone need not produce any effective-effort evidence.
  lateRuntime: true,
  currentOnly: true, // 会话只在当前账号目录里找
  runtime: ({ account, ownHome, currentHome, sessionId, entries, lines }) => {
    const root = path.join(account ? ownHome() : currentHome(), 'sessions');
    let file;
    for (const item of entries(root).filter((e) => e.isDirectory())) {
      const candidate = path.join(root, item.name, sessionId, 'agents', 'main', 'wire.jsonl');
      if (fs.existsSync(candidate)) { file = candidate; break; }
    }
    const bind = lines(file).findLast((event) => event.type === 'profile.bind' && event.agentId === 'main' && event.modelAlias);
    return effort.kimiRequest(file, bind?.time) || (bind ? { model: bind.modelAlias, effort: null } : null);
  },
  sessionIds: ({ currentHome }) => [[path.join(currentHome(), 'sessions'), /^(session_[0-9a-f-]{36})$/i, 1]],

  outcome, ending, last, quotaBoundary,
  relayRow(row) {
    if (!isMain(row)) return;
    if (userPrompt(row) || userSteer(row)) return { user: textOf(spoken(row.input)) };
    if (row.type === 'context.compacted' || row.type === 'context.compaction') return { summary: textOf(row.summary ?? row.message?.content) };
    if (row.type === 'context.append_loop_event' && row.event?.type === 'content.part' && row.event.part?.type === 'text')
      return { reply: row.event.part.text };
    if (row.type === 'context.append_message' && row.message?.role === 'assistant')
      return { reply: textOf(row.message.content), step: row.message.tool_calls?.at(-1)?.function?.name };
    if (row.type === 'file_history.checkpoint') return { paths: Object.keys(row.files ?? {}) };
  },
  at: (row) => row.time,
  // Kimi's context contains synthesized user-role messages (skill and
  // system notifications). The native prompt records the actual origin.
  steerText: row => userSteer(row) ? typed(row.input) : '',
  userText: (row) => row.type === 'turn.prompt' && ['normal', 'notify'].includes(row.trigger) && row.origin?.kind === 'user' && row.agentId === 'main'
    ? textOf(spoken(row.input)) : '',
  header: (row) => row.type === 'metadata' && typeof row.protocol_version === 'string' && /^1\.\d+$/.test(row.protocol_version),
  // 工具清单、权限模式这些行和对话无关，停着的窗口也会补写（装新版后派活工具清单一换就是一行）
  skip: (child, row) => QUIET.has(row.type) || row.agentId === 'main' && (row.type === 'token_counting.turn_recorded' ||
    row.type === 'file_history.checkpoint' && row.phase === 'end') ? 0 : -1,
  /** 每种收场都写 turn.ended，出错的 Herdr 看不到。undefined 接着往前找，null 又开了新一轮。 */
  turnEnded(row, child) {
    if (row.agentId !== 'main') return undefined;
    if (row.type === 'turn.started' || startsTurn(row)) return null;
    if (row.type !== 'turn.ended') return undefined;
    if (!Number.isSafeInteger(row.turnId) || !Number.isSafeInteger(row.time)) return null;
    return { id: `kimi:${child.sessionId}:${row.turnId}`, at: new Date(row.time).toISOString(), reason: row.reason };
  },
  said(row) {
    if (['turn.prompt', 'turn.steer'].includes(row.type)) return row.origin?.kind === 'user' ? { text: typed(row.input) } : 'reply';
    if (row.type === 'context.append_message') {
      if (row.message?.origin?.kind === 'injection') return null;
      return row.message?.role === 'user' ? { text: typed(row.message.content) } : 'reply';
    }
    if (row.type === 'context.append_loop_event') return 'reply';
    return QUIET.has(row.type) ? null : 'unknown';
  },
  blankLog: (rows) => rows.some((row) => row.type === 'metadata'),
  // 首句之前只有会话目录
  holds: (home, id) => fs.readdirSync(path.join(home, 'sessions')).some((dir) => fs.existsSync(path.join(home, 'sessions', dir, id))),
  settings(records, file) {
    for (const o of records) if (o.type === 'profile.bind' && o.agentId === 'main') return effort.kimiRequest(file, o.time) || { model: o.modelAlias, effort: o.thinkingEffort };
    return { ctx: null };
  },

  pushKeys: ['ctrl+s'],
  ...screen,
  // 启动时自己升级以后，会用同样的命令行再起一个自己，面板前台只列外面那个（2026-12-25 实测 2.10.1 → 2.10.2）
  process: { exe: /^kimi\.exe$/i, relaunches: true },

  naming: {
    follows: true, customOnly: true, needsHerdr: true, readbackMs: 15_000, typed: '/title ',
    read({ sessionId, env, currentHome }) {
      const root = path.join(currentHome(), 'sessions'), states = [];
      try {
        for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
          if (!dir.isDirectory()) continue;
          try { states.push(JSON.parse(fs.readFileSync(path.join(root, dir.name, sessionId, 'state.json'), 'utf8'))); } catch (e) {
            if (e.code !== 'ENOENT') return { title: null };
          }
        }
      } catch {}
      if (states.length) {
        const [state] = states;
        if (states.length !== 1 || state?.id !== sessionId || typeof state.title !== 'string') return { title: null };
        return { title: state.title, custom: state.isCustomTitle === true || state.titleKind === 'custom' };
      }
      const result = spawnSync(process.platform === 'win32' ? 'kimi.exe' : 'kimi',
        ['session', 'list', '--all', '--archived', '--limit', '500', '--json'],
        { env, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
      return { title: result.status === 0 ? sessionTitle(result.stdout, sessionId) : null };
    },
    titles({ sessionId, file, text }) {
      const state = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(path.dirname(file))), 'state.json'), 'utf8'));
      if (state.id !== sessionId) return { given: null, generated: null };
      if (state.isCustomTitle === true || state.titleKind === 'custom') return { given: text(state.title), generated: null };
      return { given: null, generated: state.titleKind === 'generated' ? text(state.title) : null };
    },
  },

  hookScript: 'context-watch',
  handoff: { effortByModel: true },
  input: (row) => userPrompt(row) ? typed(row.input) : undefined,
  /** 交接期间收到的全部输入里，哪几行是途中插话、和某条 turn.prompt 不是同一句的（编号对得上，没编号就看原文）。 */
  steers(rows) {
    const prompts = rows.filter(userPrompt), paired = new Set(), own = new Set();
    for (const steer of rows.filter(userSteer)) {
      const ids = [steer.messageId, ...steer.promptIds || []].filter(Boolean);
      const twin = prompts.find((p) => !paired.has(p) && (p.promptId && ids.length ? ids.includes(p.promptId) : typed(p.input) === typed(steer.input)));
      if (twin) paired.add(twin); else own.add(steer);
    }
    return own;
  },
  typedInput: (row) => typed(row.input || []),
  completes: (row) => row.type === 'turn.ended' && (row.agentId ?? 'main') === 'main' && row.reason === 'completed',
  reply: (row) => row.type === 'context.append_loop_event' && row.event?.type === 'content.part' && row.event.part?.type === 'text' ? row.event.part.text : '',
};
