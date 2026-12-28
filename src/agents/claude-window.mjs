// Claude Code 的窗口：会话记录怎么读、屏幕怎么认、怎么起名和交接。
import fs from 'node:fs';
import path from 'node:path';
import { unwrapPasted } from '../pasted.mjs';
import { blocksOf, joined, lastOutcome, PROGRESS, RUNNING, SAFE_MODEL, settle, stamp, stoppedAs, textOf, UUID } from './common.mjs';
import screen from './claude-screen.mjs';

function outcome(row, sessionId) {
  if (row.sessionId !== sessionId) return null;
  const m = row.message;
  if (row.isSidechain !== false) return null;
  if (row.type === 'system' && ['stop_hook_summary', 'turn_duration'].includes(row.subtype)) return 'complete';
  if (row.type !== 'assistant' || m?.role !== 'assistant') return null;
  if (row.isApiErrorMessage !== true) return m.stop_reason === 'end_turn' ? 'complete' : null;
  if (m.model !== '<synthetic>') return null;
  if (m.stop_reason === 'refusal') return 'refused';
  if (m.stop_reason != null && m.stop_reason !== 'stop_sequence') return null;
  if ([502, 503, 504, 529].includes(row.apiErrorStatus)) return { transport: 'http-' + row.apiErrorStatus };
  if (row.apiErrorStatus === 429 && row.error === 'rate_limit' &&
      row.apiError === 'usage_limit_reached' && row.quotaLimits?.status === 'rejected') return 'quota';
  if (m.stop_reason !== 'stop_sequence') return null;
  if (row.error === 'server_error' && row.apiError === 'connection_failed' && row.apiErrorStatus == null)
    return { transport: 'connection_failed' };
  if (row.apiErrorStatus === 429 && !row.apiError && row.quotaLimits?.status !== 'allowed' && Array.isArray(m.content) &&
      m.content.some((b) => b.type === 'text' && /(?:hit|reached|exceeded) (?:your |the )?(?:weekly |daily |usage |five.hour )?(?:limit|quota)/i.test(b.text)))
    return 'quota';
  if (['authentication_failed', 'model_not_found'].includes(row.error)) return 'provider_error';
  return null;
}
const stateOf = (child, row) => settle(outcome(row, child.sessionId), Date.parse(row.timestamp));

// A local /rename appends a synthetic user row. Require the whole linked
// command, result and reminder before ignoring it. Never skip arbitrary meta input.
const isLocalRename = (child, reminder, result, command) => [reminder, result, command].every((row) =>
  row?.sessionId === child.sessionId && row.isSidechain === false && row.uuid) &&
  reminder.type === 'user' && reminder.isMeta === true && reminder.rowSource === 'local' &&
  reminder.parentUuid === result.uuid && result.parentUuid === command.uuid &&
  [result, command].every((row) => row.type === 'system' && row.subtype === 'local_command') &&
  result.commandRun?.command === 'rename' && command.content?.startsWith('<command-name>/rename</command-name>');

// ---- 最后一轮结束没有（native-turn） ----
// 每轮结束后还会补写这些没有时间戳的状态行，不代表有新活动。不认识的类型一律当作还没结束。
const TRAILER = new Set(['last-prompt', 'custom-title', 'ai-title', 'agent-name', 'mode', 'permission-mode', 'session-owner',
  'atis-latch', 'api-request-route', 'cost-state', 'relocated', 'worktree-state']);
// 窗口闲置几分钟后客户端自己补一条「离开摘要」（带时间），它不说明这一轮结束没有，跳过继续往前看。
const trailer = (row, child) => row.sessionId === child.sessionId && (TRAILER.has(row.type) && !('timestamp' in row) ||
  row.type === 'system' && row.subtype === 'away_summary' && !row.isSidechain);

// 本地斜杠命令（/effort、/model 之类）不发给模型，后面不会有回复。跳过它和它的输出看前一轮；
// 会交给模型的技能命令没有这种输出行，照常当作还没结束。返回还要往前多跳几行，不是本地命令返回 -1。
function localCommand(child, rows, i, row) {
  if (row.type === 'file-history-snapshot') return 0;
  if (row.sessionId !== child.sessionId || row.isSidechain !== false) return -1;
  if (row.type === 'system' && row.subtype === 'local_command') return 0;
  const text = (r) => r.type === 'user' && typeof r.message?.content === 'string' ? r.message.content : '';
  if (row.isMeta && text(row).startsWith('<local-command-caveat>')) return 0;
  return /^<local-command-std(?:out|err)>/.test(text(row)) && i > 0 &&
    /^<command-(?:name|message)>/.test(text(JSON.parse(rows[i - 1]))) ? 1 : -1;
}

// 手动 /compact 之后只有压缩摘要、命令记录和重新挂上的附件，没有回复：看压缩之前那一轮。
// 边界后面只要有别的用户输入或回复，就按原样判断。
function compactResidue(row) {
  if (row.type === 'assistant') return false;
  if (row.type === 'attachment') return row.attachment?.type !== 'queued_command';
  if (row.type !== 'user' || row.isMeta || row.isCompactSummary) return true;
  return typeof row.message?.content === 'string' &&
    /^(?:<command-(?:name|message)>\/?compact<|<local-command-std(?:out|err)>|\/compact(?:\s|$))/.test(row.message.content);
}
// 边界前面还有这条命令自己留下的行：忙时敲的排队记录、纯文字的 /compact、快照和状态行。
const beforeBoundary = (row) => row.type === 'queue-operation' || row.type === 'file-history-snapshot' ||
  TRAILER.has(row.type) && !('timestamp' in row) ||
  row.type === 'user' && typeof row.message?.content === 'string' && /^\/compact(?:\s|$)/.test(row.message.content);
function beforeManualCompact(child, rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!rows[i].trim()) continue;
    const row = JSON.parse(rows[i]);
    if (row.type === 'system' && row.subtype === 'compact_boundary' && row.compactMetadata?.trigger === 'manual' &&
        row.sessionId === child.sessionId && row.isSidechain === false) {
      const head = rows.slice(0, i);
      while (head.length && (!head.at(-1).trim() || beforeBoundary(JSON.parse(head.at(-1))))) head.pop();
      return head;
    }
    if (!compactResidue(row)) break;
  }
  return rows;
}

// 窗口闲着时客户端自己压缩一次（auto），压完补一条「Compacted while idle」提示就停了。干活途中的自动压缩没有
// 这条提示、压完接着跑。只有压缩前是正常答完、有这条提示、之后没有新输入和回复时，才看压缩之前那一轮。
function beforeIdleCompact(child, rows) {
  const read = (i) => rows[i].trim() ? JSON.parse(rows[i]) : null;
  let i = rows.length - 1, noticed = false;
  for (; i >= 0; i--) {
    const row = read(i);
    if (!row || row.isSidechain) continue;
    if (row.type === 'system') {
      if (row.subtype === 'compact_boundary' && row.compactMetadata?.trigger === 'auto' && row.sessionId === child.sessionId) break;
      if (row.subtype === 'api_error' || /continuing/i.test(row.content)) return rows;
      if (row.sessionId === child.sessionId && row.subtype === 'informational' && /^Compacted while idle\b/.test(row.content)) noticed = true;
    }
    if (row.type === 'assistant' || row.type === 'user' && !row.isCompactSummary ||
        row.type === 'queue-operation' && row.operation !== 'enqueue' ||
        row.type === 'attachment' && row.attachment?.type === 'queued_command') return rows;
  }
  if (!noticed) return rows;
  // 退到最后一条助手消息为止：它后面的钩子附件没有结果，留着会盖掉「正常答完」。
  for (i--; i >= 0; i--) {
    const row = read(i);
    if (!row || row.isSidechain) continue;
    if (row.type === 'assistant')
      return row.message?.stop_reason === 'end_turn' && !row.isApiErrorMessage ? rows.slice(0, i + 1) : rows;
    const skip = localCommand(child, rows, i, row);
    if (skip >= 0) { i -= skip; continue; }
    if (row.type === 'user' || row.type === 'queue-operation' && row.operation !== 'enqueue' ||
        row.type === 'attachment' && row.attachment?.type === 'queued_command') return rows;
  }
  return rows;
}

// 往回找结束行时跳过哪一行：返回还要多跳几行，-1 不跳。
function skip(child, row, rows, i) {
  if (trailer(row, child)) return 0;
  const jump = localCommand(child, rows, i, row);
  if (jump >= 0) return jump;
  return i >= 2 && row.type === 'user' && row.isMeta && row.rowSource === 'local' &&
    isLocalRename(child, row, JSON.parse(rows[i - 1]), JSON.parse(rows[i - 2])) ? 2 : -1;
}
// 去掉尾部不说明问题的行。先去掉它们才认得出前面的压缩；压缩之前也可能还有。
function peel(child, rows) {
  let n = rows.length;
  while (n > 0) {
    const jump = rows[n - 1].trim() ? skip(child, JSON.parse(rows[n - 1]), rows, n - 1) : 0;
    if (jump < 0) break;
    n -= jump + 1;
  }
  return rows.slice(0, Math.max(n, 0));
}
const trim = (child, rows) => peel(child, beforeIdleCompact(child, beforeManualCompact(child, peel(child, rows))));

/**
 * 会话记录的尾巴是不是「空闲时自动压缩」：压缩完了（补上了那条提示）、之后没有新的一轮、压缩之前那一轮正常答完，
 * 三样都有才算，返回证据；差一样返回 null。空闲压缩让 Herdr 的 state_change_seq 自己动了一次，又不算完成一轮，
 * 窗口从此被当成「状态尚未稳定」，用它来放行（window/bin/idle-compaction.mjs）。
 */
function idleCompacted(child, rows) {
  const head = peel(child, rows);
  return beforeIdleCompact(child, head) === head ? null : { kind: 'idle-compaction' };
}

// ---- 旧窗那一轮停了没有（turn-end） ----
const NOISE = new Set(['file-history-snapshot', 'last-prompt', 'custom-title', 'ai-title', 'agent-name', 'mode',
  'permission-mode', 'session-owner', 'atis-latch', 'api-request-route', 'api-request', 'api-request-blob', 'cost-state',
  'relocated', 'worktree-state', 'tools-used', 'isolation-latch', 'bridge-session', 'api-request-shape', 'file-history-delta']);
const head = (row) => {
  const content = row?.message?.content;
  return (typeof content === 'string' ? content : content?.find?.((part) => part.type === 'text')?.text) || '';
};
function ending(child, row, count) {
  for (let i = count - 1; i >= 0; i--) {
    const item = row(i);
    if (NOISE.has(item.type) || item.isSidechain) continue;
    // 排队的话刚被取出来，还没写进记录；还排着的另在 turnEnd 里按时间算
    if (item.type === 'queue-operation') { if (item.operation === 'dequeue') return RUNNING; continue; }
    if (item.type === 'attachment') { if (item.attachment?.type === 'queued_command') return null; continue; }
    if (item.sessionId !== child.sessionId) return null;
    if (item.type === 'system') {
      // api_error 是正在自动重试；「Continuing automatically」「continuing with …」是客户端自己接着跑了
      if (item.subtype === 'api_error') return RUNNING;
      if (item.subtype === 'informational' && /continuing/i.test(item.content)) return RUNNING;
      if (['informational', 'turn_duration', 'stop_hook_summary', 'local_command', 'away_summary', 'bridge_status'].includes(item.subtype)) continue;
      return null;
    }
    if (item.type === 'user') {
      const text = head(item);
      if (text.startsWith('<local-command-std')) {
        if (i > 0 && /^<command-(?:name|message)>/.test(head(row(i - 1)))) i--;
        continue;
      }
      if (item.isMeta && text.startsWith('<local-command-caveat>')) continue;
      if (item.isMeta && i >= 2 && isLocalRename(child, item, row(i - 1), row(i - 2))) { i -= 2; continue; }
      return text.startsWith('[Request interrupted') ? stoppedAs('aborted') : null;
    }
    if (item.type !== 'assistant') return null;
    const stop = item.message?.stop_reason;
    if (item.isApiErrorMessage !== true) return stop === 'end_turn' ? stoppedAs('complete') : null;
    // 带 api-error 的最后一条是客户端重试用尽后写的
    if (item.message?.model !== '<synthetic>') return null;
    if (stop === 'refusal') return stoppedAs('refused');
    if (stop != null && stop !== 'stop_sequence') return null;
    return stoppedAs(stateOf(child, item).outcome === 'quota' ? 'quota' : 'error');
  }
  return null;
}

// ---- 会话最后停在什么上（巡查） ----
function last(child, row) {
  if (row.sessionId !== child.sessionId || row.isSidechain) return undefined;
  // 用户按 Esc 打断会留下一条固定开头的话；只认开头，不带出内容
  if (row.type === 'user') {
    const c = row.message?.content, text = typeof c === 'string' ? c : c?.find?.((b) => b.type === 'text')?.text;
    // /rename 这类本地命令后面带的系统说明不是新一轮
    if (row.isMeta && text?.startsWith('<system-reminder>')) return undefined;
    return text?.startsWith('[Request interrupted') ? { kind: 'stopped', at: stamp(row.timestamp) } : PROGRESS;
  }
  if (row.type === 'system') return row.subtype === 'compact_boundary' ? PROGRESS : undefined;
  if (row.type !== 'assistant') return undefined;
  const resetsAt = Number(row.quotaLimits?.resetsAt) * 1000;
  return lastOutcome(stateOf(child, row), stamp(row.timestamp), row.uuid, resetsAt > 0 ? { resetsAt } : {}) ?? PROGRESS;
}

// 额度用完停下的证据。A 429 alone may be transient. These fields identify Claude Code's
// synthetic terminal output for a rejected account quota window.
function quotaBoundary(row, child, evidence) {
  if (row.sessionId !== child.sessionId || row.isSidechain !== false) return undefined;
  if (row.type === 'user' || (row.type === 'system' && ['api_error', 'compact_boundary'].includes(row.subtype))) return null;
  if (row.type !== 'assistant') return undefined;
  if (row.isApiErrorMessage !== true || row.error !== 'rate_limit' ||
      row.apiError !== 'usage_limit_reached' || row.apiErrorStatus !== 429 ||
      row.apiErrorType !== 'rate_limit_error' || row.quotaLimits?.status !== 'rejected' ||
      row.message?.role !== 'assistant' || row.message.model !== '<synthetic>' ||
      !UUID.test(row.uuid ?? '')) return null;
  return evidence(child, row.uuid, row.timestamp);
}

const humanQueued = (row) => row.type === 'attachment' && row.attachment?.type === 'queued_command' && row.attachment.origin?.kind === 'human' &&
  row.attachment.humanTurn === true && row.attachment.commandMode === 'prompt';
function userText(row, delivered) {
  const read = (blocks) => delivered ? unwrapPasted(textOf(blocks)) : textOf(blocks);
  if (row.type === 'user' && row.message?.role === 'user' && !row.isMeta && !row.isSidechain) return read(row.message.content);
  if (humanQueued(row) && !row.isSidechain) return read(row.attachment.prompt);
  return '';
}

const QUIET = new Set(['system', 'file-history-snapshot', 'last-prompt', 'custom-title', 'ai-title', 'agent-name', 'mode',
  'permission-mode', 'session-owner', 'atis-latch', 'api-request-route', 'cost-state', 'relocated', 'worktree-state']);

/** 账号目录 sessions 里登记的会话，一个进程一个文件：[{ file, row }]。读不了的跳过；目录不在是空的。strict：目录在却读不了就抛错。 */
function registered(home, strict = false) {
  let names;
  try { names = fs.readdirSync(path.join(home, 'sessions')); } catch (e) { if (strict && e.code !== 'ENOENT') throw e; return []; }
  return names.filter((name) => name.endsWith('.json')).flatMap((name) => {
    const file = path.join(home, 'sessions', name);
    try { const row = JSON.parse(fs.readFileSync(file, 'utf8')); return row ? [{ file, row }] : []; } catch { return []; }
  });
}
const pendingFile = (home, sessionId) => path.join(home, '.claude', 'window-title-pending', sessionId + '.txt');

// Claude 的常驻语法分析器。只认完整的启动参数、解析入口和逐帧读写循环。
function syntaxWorker(command) {
  const match = command.match(/^\s*(?:"[^"]+"|\S+)\s+-NoProfile\s+-NonInteractive\s+-NoLogo\s+-EncodedCommand\s+([A-Za-z0-9+/]+={0,2})\s*$/i);
  if (!match || match[1].length > 32768) return false;
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.length % 2 || bytes.toString('base64') !== match[1]) return false;
  const script = bytes.toString('utf16le').trim();
  return script.startsWith("trap{exit 1};$env:PSModulePath=$PSHOME+'/Modules';$env:PATH=$PSHOME;$ErrorActionPreference='SilentlyContinue';$parseScript={") &&
    /\$EncodedCommand\s*=\s*\[Console\]::In\.ReadToEnd\(\)/.test(script) &&
    /\$Command\s*=\s*\[System\.Text\.Encoding\]::UTF8\.GetString\(\[System\.Convert\]::FromBase64String\(\$EncodedCommand\)\)/.test(script) &&
    /\[System\.Management\.Automation\.Language\.Parser\]::ParseInput\(\s*\$Command,\s*\[ref\]\$tokens,\s*\[ref\]\$parseErrors\s*\)/.test(script) &&
    script.includes('};$realInput=[Console]::In;') &&
    script.includes('while($null -ne ($frame=$realInput.ReadLine())){') &&
    script.includes('[Console]::SetIn([IO.StringReader]::new($part[2]));$answer=-join(&$parseScript);') &&
    script.endsWith('[Console]::Out.Flush();$known=$count}') &&
    !/\b(?:Invoke-Expression|iex|Invoke-Command|Start-Process)\b|[&.]\s*\$(?:Command|EncodedCommand)\b/i.test(script);
}

export default {
  // ---- 开窗 ----
  open: true,
  // 发起窗自己的会话标记，新开的窗不能带着
  ownEnv: ['CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CLAUDE_PID'],
  args: ({ model, effort }) => [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])],
  sameModel: (observed, step, plain) => plain === step.model.toLowerCase() || plain.split('-').includes(step.model.toLowerCase()),
  // 会话用完整型号，派活常用系列简称。只在完整型号没有单独分档时回退。
  dispatchModel: model => /^claude-(haiku|sonnet|opus)(?:-|$)/i.exec(model)?.[1].toLowerCase(),
  // 会话文件不只在本账号的目录里找，几个配置目录都看（claude-accounts.mjs）
  manyRoots: true,
  runtime: ({ roots, findFile, lines }) => {
    let file;
    for (const root of roots()) if ((file = findFile(path.join(root, 'projects'), (name, id) => name === id + '.jsonl', 1))) break;
    const message = lines(file).findLast((e) => e.type === 'assistant' && SAFE_MODEL.test(e.message?.model ?? ''))?.message;
    return message ? { model: message.model, effort: null } : null;
  },
  sessionIds: ({ roots }) => roots().map((root) => [path.join(root, 'projects'), /^([0-9a-f-]{36})\.jsonl$/i, 1]),

  // ---- 会话记录 ----
  outcome, userText, ending, last, quotaBoundary,
  relayRow(row, session) {
    if (row.sessionId !== session || row.isSidechain) return;
    if (row.isCompactSummary) return { summary: textOf(row.message?.content) };
    if (row.type === 'assistant' && !row.isApiErrorMessage) {
      const tools = blocksOf(row).filter(b => b.type === 'tool_use');
      return { reply: textOf(row.message?.content), step: tools.at(-1)?.name,
        paths: tools.filter(b => /^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(b.name)).map(b => b.input?.file_path ?? b.input?.notebook_path) };
    }
    const user = userText(row, true);
    if (user && !/^(?:<local-command-|<command-name>|\[Request interrupted)/.test(user)) return { user };
  },
  strictTurn: true, // 最后一行说了算，不拿更早的额度记录推翻它
  trim, skip, idleCompacted,
  // A duration or stop-hook closes the turn but carries no outcome.
  closesOnly: (row) => row.type === 'system',
  /** 这一行说明什么：null 与对话无关；{ text } 用户输入；'reply' 有过对话；'unknown' 不认识。 */
  said(row) {
    if (row.type === 'assistant' || row.isSidechain) return 'reply';
    if (row.type === 'user') {
      if (row.isMeta) return null;
      // 带图片、文档的是用户给的东西，不能当成只是回复，否则只剩命名首句时会被当空窗收掉。
      const content = row.message?.content;
      if (Array.isArray(content) && content.some((b) => ['image', 'document'].includes(b.type))) return { text: '' };
      const text = userText(row, true);
      return text ? { text } : 'reply';
    }
    if (row.type === 'attachment') return row.attachment?.type === 'queued_command' ? { text: userText(row, true) } : null;
    if (row.type === 'queue-operation') return row.operation === 'enqueue' ? { text: String(row.content ?? '') } : null;
    return QUIET.has(row.type) ? null : 'unknown';
  },
  blankLog: () => true, // 有记录、没有对话的行，就是从没对话过
  /** 第一句话之前没有会话记录：靠账号目录里按进程号写的登记证明这个会话开着。 */
  registeredRunning(homes, id, alive) {
    const hits = new Set();
    for (const { file, row } of homes.flatMap((home) => registered(home, true))) {
      const pid = /^(\d+)\.json$/.exec(path.basename(file))?.[1];
      if (pid && row.sessionId === id && row.pid === Number(pid) && alive(row.pid)) hits.add(fs.realpathSync.native(file).toLowerCase());
    }
    return hits.size === 1;
  },
  /** 这个会话由哪个进程开着：账号目录里按进程号登记。没登记、不止一份返回 null。 */
  sessionProcess(home, id) {
    const pids = registered(home).filter(({ file, row }) => row.sessionId === id && path.basename(file) === row.pid + '.json').map(({ row }) => row.pid);
    return pids.length === 1 ? pids[0] : null;
  },
  holds: (home, id) => registered(home).some(({ row }) => row.sessionId === id),
  // 后台任务是 sdk，任务通知等有 origin
  byProgram: (row) => row.promptSource === 'sdk' || /^sdk/.test(row.entrypoint ?? '') || Boolean(row.origin?.kind && row.origin.kind !== 'human'),
  settings(records) {
    let ctx = null;
    for (const o of records) {
      if (ctx === null && o.type === 'assistant' && o.message?.usage) {
        const u = o.message.usage;
        ctx = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      }
      if (o.type === 'api-request' && o.querySource === 'repl_main_thread') return { model: o.params?.model, effort: o.params?.output_config?.effort, ctx };
    }
    return { ctx };
  },
  /** 自动压缩在用量多少时发生。不等用满 autoCompactWindow 才压缩，要给回复和压缩本身留地方：2026-12-24 实测设 70 万、67.1 万时压缩。 */
  compactLine(home, modelNow) {
    const RESERVE = 33_000, settings = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
    if (settings.autoCompactEnabled === false) return null;
    const window = settings.modelSettings?.[modelNow()?.replace(/\[.*\]$/, '')]?.autoCompactWindow ?? settings.autoCompactWindow;
    return Number.isSafeInteger(window) && window > RESERVE ? window - RESERVE : null;
  },

  // ---- 忙时排队 ----
  queueLogged: true,     // 排队的话写进会话记录，干活时输入框照样收话
  pushKeys: ['ctrl+x', 'ctrl+s'], // 排着的话马上送出
  toolReconnect: '/mcp reconnect agent_control', // 装了新版以后重连派活工具，客户端自己处理，不触发模型回答

  // ---- 屏幕和进程 ----
  ...screen,
  process: {
    exe: /^claude(?:-[a-z0-9]+)?\.exe$/i,
    // 自带的搜索助手（rg --ant-search-server，进程名是客户端本身），随窗口退出（2026-12-19）
    helpers: [
      { name: /^(?:powershell|pwsh)\.exe$/i, command: syntaxWorker },
      { name: /^claude(?:-[a-z0-9]+)?\.exe$/i, command: /^\s*"?rg"?\s+--ant-search-server\s*$/i }],
  },

  // ---- 起名 ----
  naming: {
    startArgs: (name) => ['-n', name],
    startNamed: true, // 启动参数已经带了名字，开窗这一步不另改
    needsSession: true,
    follows: true,    // 会话名变了跟到标签上
    queued: true,     // 只能在它自己的进程里改名，先登记、空闲时发 /rename
    pendingFile,
    read({ sessionId, home, roots }) {
      // 父窗口和子窗口可能是不同的账号，所以每个已知配置目录都要查。
      const titles = new Set(roots().flatMap((home) => registered(home)).map(({ row }) => row)
        .filter((s) => s.sessionId === sessionId && s.nameSource && s.nameSource !== 'derived' && typeof s.name === 'string').map((s) => s.name));
      let pending;
      try { pending = fs.readFileSync(pendingFile(home, sessionId), 'utf8'); } catch {}
      return { title: titles.size === 1 ? [...titles][0] : null, pending };
    },
    /** 交接要续名、别处都读不到时：先看登记了还没生效的，再看会话登记里的。 */
    registeredName(sessionId, { home, roots }) {
      const safe = sessionId?.replace(/[^A-Za-z0-9-]/g, '');
      if (!safe) return null;
      try {
        const pending = fs.readFileSync(pendingFile(home, safe), 'utf8').trim();
        if (pending) return pending;
      } catch {}
      const row = roots().flatMap((root) => registered(root)).map(({ row }) => row)
        .find((s) => s.sessionId === sessionId && s.nameSource && s.nameSource !== 'derived');
      return row?.name?.trim() || null;
    },
    /** 起过的名字、客户端自己生成的标题。 */
    titles({ sessionId, home, file, lines, text }) {
      let given = null, generated = null, live = null, auto = null, since = null;
      for (const { row } of registered(home)) {
        if (row.sessionId !== sessionId) continue;
        if (['user', 'hook'].includes(row.nameSource) && text(row.name)) { live = row.name; since = row.nameSince ?? null; }
        else if (row.nameSource === 'auto') auto = text(row.name) ?? auto;
      }
      for (const line of lines(file)) {
        if (!line.includes('-title"')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.sessionId !== sessionId) continue;
        if (row.type === 'custom-title') given = text(row.customTitle) ?? given;
        else if (row.type === 'ai-title') generated = text(row.aiTitle) ?? generated;
      }
      return { given: live ?? given, generated: generated ?? auto, since };
    },
  },
  /** 本机登记过的会话。重名时它会把新会话改成带后缀的名字，开窗前要避开。 */
  sessionsOf: (home) => registered(home),

  // ---- 提醒 ----
  hookScript: 'context-watch', namingHook: true, hookSkipsLastWords: true,
  reminder: ({ wan, lead, trigger, rest }) => `【上下文 ${wan} 万】${lead}${trigger}${rest}续窗接管台账、监控与回报，原窗不自行关闭。`,

  // ---- 交接 ----
  handoff: {
    /** 没做完的任务清单，存在账号目录的 tasks/<会话号>/。 */
    openTasks({ env, homeOf }) {
      const sid = env.CLAUDE_CODE_SESSION_ID;
      if (!sid) return [];
      const dir = path.join(homeOf(sid), 'tasks', sid.replace(/[^A-Za-z0-9-]/g, ''));
      try {
        return fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
          .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
          .filter((t) => t && t.subject && t.status !== 'completed' && t.status !== 'deleted')
          .sort((a, b) => Number(a.id) - Number(b.id));
      } catch { return []; }
    },
    // 一行发出去（多行文本发进面板可能半截就被当成回车提交）
    taskText: (tasks, plain) => ` 旧窗口任务清单里还没做完的 ${tasks.length} 条（先用 TaskCreate 按原样、原顺序建上，进行中的那条标 in_progress，再接着做）：${plain}`,
  },
  /** 交接期间收到的一条输入，没有文字的（发图、发文件）给空串，不是输入返回 undefined。 */
  input(row) {
    const text = userText(row, true);
    if (text) return text;
    return row.type === 'user' && !row.isMeta && Array.isArray(row.message?.content) &&
      row.message.content.some((part) => part.type === 'image' || part.type === 'document') || humanQueued(row) ? '' : undefined;
  },
  // 按停时客户端自己补的那一行不是用户说的话
  notInput: (row, text) => row.isCompactSummary || /^(?:<local-command-std(?:out|err)>|\[Request interrupted)/.test(text),
  // 图片或文件落在哪。插话记在本行，普通发图记在紧跟的说明行里
  filePaths(row) {
    if (row.attachment?.inlinedImagePaths) return row.attachment.inlinedImagePaths;
    if (row.type === 'user' && row.isMeta) return [...joined(blocksOf(row), ['text']).matchAll(/^\[Image: source: (.+)\]$/gm)].map((m) => m[1]);
    if (row.type === 'api-request-blob' && row.message?.role === 'system')
      return [...joined(blocksOf(row), ['text']).matchAll(/also saved at "([^"]+)"/g)].map((m) => m[1]);
    return [];
  },
  reply: (row) => row.type === 'assistant' && !row.isSidechain ? joined(blocksOf(row), ['text']) : '',
};
