import fs from 'node:fs';
import path from 'node:path';
import { fold, fromEnd, fromTail, parseLine, PROGRESS, RUNNING, SAFE_MODEL, stoppedAs, textOf, UNKNOWN } from './common.mjs';
import screen, { startupTitle } from './pi-screen.mjs';

const filename = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i;
const header = row => row?.type === 'session' && row.version === 3 && typeof row.cwd === 'string';
const folder = cwd => '--' + cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--';

function checkFile(file, id) {
  if (!fs.lstatSync(file).isFile() || filename.exec(path.basename(file))?.[1] !== id) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(65536);
    const end = bytes.subarray(0, fs.readSync(fd, bytes)).indexOf(10);
    const first = end < 0 ? null : parseLine(bytes.subarray(0, end).toString());
    return header(first) && first.id === id && folder(first.cwd).toLowerCase() === path.basename(path.dirname(file)).toLowerCase();
  } finally { fs.closeSync(fd); }
}

// v9 的 TUI 优先报绝对路径。首句之前目录和文件都可能还没建，已有的每一层都不得跳出账号目录。
function resolveSession({ kind, value }, homes, files, cwd) {
  if (typeof value !== 'string') return null;
  const byPath = kind === 'path';
  if (!byPath && kind !== 'id') return null;
  if (byPath && (!path.isAbsolute(value) || /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(value))) return null;
  const id = byPath ? filename.exec(path.basename(value))?.[1] : value;
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) return null;
  const roots = homes.filter(home => !byPath || fold(path.dirname(path.dirname(value))) === fold(path.join(home, 'sessions')));
  if (byPath && (roots.length !== 1 || !/^--[^\\/:]+--$/.test(path.basename(path.dirname(value))))) return null;
  const hits = homes.flatMap(home => files(home, id));
  if (hits.length > 1) return null;
  const file = hits[0] ?? (byPath ? value : null);
  if (!file || byPath && fold(file) !== fold(value)) return null;
  for (const part of [path.dirname(path.dirname(file)), path.dirname(file), file]) {
    if (fs.lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  }
  if (hits.length || fs.existsSync(file)) {
    if (!checkFile(file, id)) return null;
  } else if (!byPath || !cwd || folder(cwd).toLowerCase() !== path.basename(path.dirname(file)).toLowerCase()) return null;
  return id;
}

function title(file, id) {
  if (!file || !checkFile(file, id)) return null;
  return fromEnd(file, bytes => {
    if (!bytes.length) return;
    const row = JSON.parse(bytes.toString());
    if (row.type === 'session_info') return typeof row.name === 'string' && row.name.trim() ? row.name : null;
  });
}

const message = row => row.type === 'message' ? row.message : null;
const assistant = row => message(row)?.role === 'assistant' ? row.message : null;
const input = row => message(row)?.role === 'user' ? textOf(row.message.content) : undefined;
const reply = row => textOf(assistant(row)?.content);
const quiet = row => ['session_info', 'label', 'model_change', 'thinking_level_change'].includes(row.type);
function outcome(row) {
  switch (assistant(row)?.stopReason) {
    case 'stop': return 'complete';
    case 'aborted': return 'aborted';
    case 'error': case 'length': return 'provider_error';
    default: return null;
  }
}

function settings(records) {
  let model, effort;
  for (const row of records) {
    if (row.type === 'thinking_level_change') effort ??= row.thinkingLevel;
    const m = assistant(row);
    if (m?.provider && m.model) model ??= m.provider + '/' + m.model;
    if (row.type === 'model_change' && row.provider && row.modelId) model ??= row.provider + '/' + row.modelId;
    if (model && effort) break;
  }
  return { model: model && SAFE_MODEL.test(model) ? model : null,
    effort: /^(off|minimal|low|medium|high|xhigh)$/.test(effort) ? effort : null };
}

export const context = {
  usage: file => fromTail(file, line => {
    if (!line.trim()) return;
    const row = parseLine(line);
    if (!row || ['compaction', 'branch_summary'].includes(row.type)) return null;
    const m = assistant(row);
    if (!m?.usage || ['error', 'aborted'].includes(m.stopReason)) return;
    const { totalTokens, input, output, cacheRead, cacheWrite } = m.usage;
    const used = totalTokens || input + output + cacheRead + cacheWrite;
    if (Number.isSafeInteger(used) && used > 0) return { used };
  }),
  // 没有可共享的提醒钩子，巡查自己记档，不在账号目录创建记录。
  hookDirs: ({ home }) => [path.join(home, 'context-watch-state')], claim: () => null,
};

export default {
  open: true, accountProfile: true, lateRuntime: true,
  ownEnv: ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_MODEL', 'PI_PROVIDER', 'PI_REASONING_LEVEL'],
  args: ({ model, effort }) => [...(model ? ['--model', model] : []), ...(effort ? ['--thinking', effort] : [])],
  resolveSession,
  // MCP 不一定继承会话变量。只从已核验的实时路径补齐，已有的相冲突就拒绝。
  mcpSessionEnv(session, id, env) {
    if (session?.kind !== 'path' || env.PI_SESSION_ID && env.PI_SESSION_ID !== id) return null;
    const vars = { PI_SESSION_ID: id, PI_SESSION_FILE: env.PI_SESSION_FILE || session.value };
    return this.callerMatches(session, { ...env, ...vars }) ? vars : null;
  },
  callerMatches(session, env) {
    if (!env.PI_SESSION_ID || !env.PI_SESSION_FILE) return false;
    return session?.kind === 'path' && path.isAbsolute(env.PI_SESSION_FILE) && fold(env.PI_SESSION_FILE) === fold(session.value) &&
      (!env.PI_CODING_AGENT_DIR || fold(env.PI_CODING_AGENT_DIR) === fold(path.dirname(path.dirname(path.dirname(session.value)))));
  },
  launchedFor(session, home) {
    return session?.kind === 'path' && home && fold(path.dirname(path.dirname(session.value))) === fold(path.join(home, 'sessions'));
  },
  sessionIds: ({ currentHome }) => [[path.join(currentHome(), 'sessions'), filename, 1]],
  firstReceipt(home, id, name, text) {
    const files = sessionFiles(home, id);
    if (files.length !== 1 || title(files[0], id) !== name || fs.statSync(files[0]).size > 8 * 1024 * 1024) return false;
    const lines = fs.readFileSync(files[0], 'utf8').split('\n');
    if (lines.pop() !== '') return false;
    const inputs = lines.map(line => input(JSON.parse(line))).filter(value => value !== undefined);
    return inputs[0] === text && inputs.filter(value => value === text).length === 1;
  },
  runtime({ account, ownHome, currentHome, sessionId }) {
    const files = sessionFiles(account ? ownHome() : currentHome(), sessionId);
    if (files.length !== 1 || !checkFile(files[0], sessionId)) return null;
    let model, effort;
    fromEnd(files[0], bytes => {
      if (!bytes.length) return;
      const result = settings([JSON.parse(bytes.toString())]);
      model ||= result.model;
      effort ||= result.effort;
      if (model && effort) return true;
    });
    return model ? { model, effort } : null;
  },
  process: { exe: /^pi\.exe$/i, startedBy: /^cmd\.exe$/i,
    nodeScript: /^(?:"[^"]*\/node\.exe"|(?:\S*\/)?node(?:\.exe)?)\s+(?!.*\s(?:--mode|--print|-p)(?:[=\s]|$))(?:"[^"]*\/|\S*\/)node_modules\/@earendil-works\/pi-coding-agent\/dist\/bundle\/cli\.js"?(?:\s|$)/i },
  ...screen,
  naming: {
    follows: true, needsHerdr: true, needsSession: true, customOnly: true,
    typed: '/name ', checkComposer: true, startNamed: true, startArgs: name => ['--name', name], startupTitle,
    read({ sessionId, homes }) {
      const files = homes().flatMap(home => sessionFiles(home, sessionId));
      return { title: files.length === 1 ? title(files[0], sessionId) : null, custom: true, unwritten: files.length === 0 };
    },
    titles: ({ sessionId, file }) => ({ given: title(file, sessionId), generated: null }),
    current: ({ env }) => env.PI_SESSION_FILE && title(env.PI_SESSION_FILE, env.PI_SESSION_ID),
  },
  settings: (records, file) => ({ ...settings(records), ctx: context.usage(file)?.used ?? null }),
  header: (row, { sessionId }) => header(row) && row.id === sessionId, outcome, input, reply,
  handoff: {},
  userText: row => input(row) ?? '',
  said(row) {
    const text = input(row);
    if (text !== undefined) return { text };
    if (quiet(row) || header(row)) return null;
    return message(row) ? 'reply' : 'unknown';
  },
  relayRow(row) {
    if (input(row) !== undefined) return { user: input(row) };
    if (row.type === 'compaction' || row.type === 'branch_summary') return { summary: textOf(row.summary) };
    if (assistant(row)) return { reply: reply(row) };
  },
  skip: (_, row) => quiet(row) ? 0 : -1,
  ending(_, row, count) {
    for (let i = count - 1; i >= 0; i--) {
      const item = row(i);
      if (!quiet(item)) return outcome(item) ? stoppedAs(outcome(item)) : RUNNING;
    }
    return RUNNING;
  },
  last(_, row) {
    if (quiet(row)) return;
    const at = Date.parse(row.timestamp);
    if (outcome(row) && Number.isFinite(at)) return { kind: outcome(row) === 'complete' ? 'done' : 'stopped', at };
    return message(row) ? PROGRESS : UNKNOWN;
  },
};

export function sessionFiles(home, id) {
  if (!home || !/^[a-z0-9-]+$/i.test(id)) return [];
  return fs.globSync('sessions/*/*_' + id + '.jsonl', { cwd: home }).map(file => path.join(home, file));
}
