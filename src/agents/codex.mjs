// Codex。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EFFORTS, endsWithId, fold, fromTail, millis, parseLine, percent, quotaRow, readText, rewrite, SAFE_MODEL, samePeriod, subdirs, tailRecords } from './common.mjs';
import window from './codex-window.mjs';

// Only Codex background tasks need the additional completion guidance. A text-only answer is valid.
const COMPLETION = '\n\n（调度说明）如果任务需要在本机读取、修改或验证，请在授权和安全范围内先用当前实际提供的工具做一项必要的低风险操作（例如读取项目规则或检查工作目录）。工具是否可用以真实调用或明确的工具缺失/授权回执为准；有工具就按实际能力调用，缺工具或被拒绝就如实说明，不绕过限制。任务可以纯文字回答时无需调用工具。正常的上下文续接按现行续接流程处理；因阻塞实际未完成的任务，在最终回复单独一行写「【未完成】：原因」，说明已做、未做及真实调用结果；政策拒绝仍按上面的拒绝格式。';
const INCOMPLETE_MARK = /(?:^|\r?\n)\s*(?:\*\*)?【未完成】\s*[：:]?([^\r\n]+?)(?:\*\*)?[ \t]*(?:\r?\n\s*====== el psy congroo ======)?\s*$/u;
// Compatibility with replies issued before the marker was introduced. Require a direct self-report.
const INCOMPLETE_TASK = /^(?:\*\*)?(?:这次|本次|本轮|当前)(?:的)?任务(?:尚未|还未|未能|没有|未)完成(?:[，。！,.:：\s]|$)/u;
const CANNOT_CALL = /^(?:\*\*)?(?:当前|本次|本轮)(?:的)?会话(?:无法|不能|没有办法)调用(?:本机|本地|命令|文件|工具)/u;
const BLOCKED = /(?:卡在|停在)(?:第[一二三四五六七八九十\d]+步|起步|第一阶段)|(?:本轮|本次|这次)(?:仍)?(?:未生成|未产出|未完成)/u;
const NO_EXECUTION = /(?:^|[。！\n])\s*(?:本轮|这次|本次|我)?(?:没有实际|未实际|没有|未)(?:命令执行|执行任何(?:命令|操作)|调用任何工具)/u;
const TOOL_MISSING = /(?:unknown tool|tool (?:not found|is unavailable|does not exist|is not registered)|工具(?:不存在|未注册|不可用))/iu;
const PERMISSION_DENIED = /(?:permission denied|access denied|not authorized|approval (?:denied|rejected)|user (?:denied|rejected)|权限(?:不足|拒绝)|授权(?:被)?拒绝)/iu;

function incompleteCodex(text, tools, permissionDenied) {
  const message = text.trim();
  const mark = INCOMPLETE_MARK.exec(message);
  const marked = mark && ((message.slice(0, mark.index).match(/^\s*(?:`{3,}|~{3,})/gm)?.length ?? 0) % 2 === 0);
  if (!marked && !INCOMPLETE_TASK.test(message) && !(CANNOT_CALL.test(message) && NO_EXECUTION.test(message) && BLOCKED.test(message))) return null;
  // Tool evidence is from the current response interval's projected native tool receipts.
  // Unavailable history is distinct from a complete interval with zero calls.
  const failed = tools?.filter(t => t.status === 'failed' || t.status === 'canceled') ?? [];
  const diagnostic = failed.map(t => typeof t.error === 'string' ? t.error : t.error?.message ?? '').join('\n');
  const counts = tools === null ? '工具调用记录无法核对' :
    `末次回复区间 ${tools.length} 次工具调用，${tools.filter(t => t.status === 'completed').length} 次完成，${failed.length} 次失败或取消`;
  let detail = '任务自报未完成';
  if (permissionDenied || PERMISSION_DENIED.test(diagnostic)) detail = '任务自报未完成，有权限拒绝回执';
  else if (TOOL_MISSING.test(diagnostic)) detail = '任务自报未完成，有工具缺失或不可用回执';
  else if (tools?.length === 0) detail = '任务自报未完成，末次回复区间未执行任何工具调用；工具是否不可用未经调用回执证实';
  else if (failed.length) detail = '任务自报未完成，有工具失败或取消回执';
  return { reason: 'failed', detail: `${detail}（${counts}）`, noRetry: true };
}

const TOML = `import json, sys, tomllib
data = tomllib.loads(sys.stdin.buffer.read().decode('utf-8-sig'))
print(json.dumps([[p, e.get('trust_level')] for p, e in data.get('projects', {}).items() if isinstance(e, dict)]))`;
const PROJECT_HEADER = /^[ \t]*\[projects\.((?:'[^']*'|"(?:\\.|[^"\\])*"|[A-Za-z0-9_-]+))\][ \t]*(?:#.*)?$/;
function unquoteTomlKey(raw) {
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith('"') && raw.endsWith('"')) { try { return JSON.parse(raw); } catch { return null; } }
  return raw;
}

function projectsOf(text) {
  const r = spawnSync('python', ['-I', '-c', TOML], { input: text, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (r.status !== 0) throw Error('Codex 设置解析不了');
  return JSON.parse(r.stdout);
}

// ---- 状态栏额度 ----
const homeIn = (env) => env.CODEX_HOME || path.join(os.homedir(), '.codex');
function statuslineWindows(input) {
  return (Array.isArray(input.limits) ? input.limits : []).flatMap((limit) => {
    const key = { 300: 'five_hour', 10080: 'week' }[limit?.window_minutes];
    const left = Number.isFinite(limit?.used_percent) ? percent(100 - limit.used_percent) : null;
    return key && left !== null ? [quotaRow(key, left, millis(limit.resets_at))] : [];
  });
}
// 终端编号能和后续 write_stdin 配对。没有明确的退出回执就保留，交给底座数量复核。
function commands(file) {
  const calls = new Map(), running = new Map();
  let text = null, replyId = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const { type, payload: p, timestamp } = JSON.parse(line);
    if (type === 'event_msg' && p?.type === 'task_complete') {
      text = p.last_agent_message;
      replyId = p.turn_id;
    }
    if (type === 'event_msg' && ['task_started', 'user_message', 'turn_aborted'].includes(p?.type)) text = null;
    if (type !== 'response_item') continue;
    if (p?.type === 'message' && p.role === 'user') text = null;
    if (p?.type === 'function_call' && ['exec_command', 'write_stdin'].includes(p.name)) {
      const args = JSON.parse(p.arguments);
      calls.set(p.call_id, { command: args.cmd, started: Date.parse(timestamp), id: String(args.session_id ?? '') });
      text = null;
    }
    if (p?.type !== 'function_call_output' || !calls.has(p.call_id) || typeof p.output !== 'string') continue;
    const call = calls.get(p.call_id);
    const id = p.output.match(/^Process running with session ID (\d+)$/m)?.[1];
    if (id && call.command) running.set(id, { ...call, id });
    if (call.id && /^Process exited with code /m.test(p.output)) running.delete(call.id);
  }
  return { text, replyId, running: [...running.values()] };
}

function rolloutOf(home, thread) {
  if (!/^[0-9a-z][0-9a-z_-]{7,127}$/i.test(thread ?? '')) return null;
  const root = path.join(home, 'sessions');
  const name = fs.readdirSync(root, { recursive: true }).find((f) => f.endsWith(`-${thread}.jsonl`));
  return name ? path.join(root, name) : null;
}
// 会话记录里最后一次额度和手上的对得上，就用那一条的时间；
// 对不上但状态栏进程亲眼看到数值变了（live），说明是刚拿到的；两样都没有就不记。
function observed({ input, env, windows, now }) {
  let latest = null;
  try {
    const file = rolloutOf(homeIn(env), input.thread);
    latest = file && tailRecords(file, '"rate_limits"')
      .find((r) => r.payload?.rate_limits && (r.payload.rate_limits.limit_id ?? 'codex') === 'codex');
  } catch {}
  if (latest) {
    const limits = latest.payload.rate_limits;
    const recorded = statuslineWindows({ limits: [limits.primary, limits.secondary] });
    const matches = recorded.length === windows.length && windows.every((w) => recorded.some((r) => r.key === w.key
      && r.remainingPercent === w.remainingPercent && samePeriod(r.resetsAt, w.resetsAt)));
    if (matches) return Date.parse(latest.timestamp) || null;
  }
  return input.live === true ? now : null;
}

export default {
  id: 'codex', label: 'Codex',
  sessionEnv: ['CODEX_THREAD_ID'],
  // 几个窗口共用一个 app-server，MCP 调用归哪个窗口要另外核验（bin/codex-native-handoff.mjs）
  sharedServer: true,
  sharedEndpoint(args) {
    const server = args[0] === 'app-server';
    const flag = server ? '--listen' : '--remote';
    const index = args.indexOf(flag);
    if (index < 0) return;
    const endpoint = args[index + 1];
    if (/^ws:\/\/127\.0\.0\.1:\d{1,5}$/.test(endpoint)) return { server, endpoint };
  },
  entrySwitch: true,

  setup: { name: 'Codex', how: 'npm install -g @openai/codex，装完登录一次',
    home: '.codex', quota: 'codex-rollout', extension: '.cmd',
    capabilities: { homeEnv: 'CODEX_HOME', herdrSource: 'herdr:codex', efforts: [...EFFORTS, 'ultra'], effortFlag: true },
    models: [], modelSource: 'codex-models-cache' },
  mcp: { homeEnv: 'CODEX_HOME',
    file: (home) => path.join(home, 'config.toml'),
    add: (name, script) => ['mcp', 'add', name, '--', 'node', script],
    remove: (name) => ['mcp', 'remove', name] },
  integration: { id: 'codex' },

  background: {
    wakeArgs: ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'model_reasoning_effort=low', 'Reply-only-OK-without-tools'],
    base: 'codex', entry: 'cmd', args: [], mode: 'full-access', realTested: false,
    // 立即打断在 Codex 上等于停掉当前轮再开一轮
    tiers: { now: 'restart', step: 'step', restart: 'restart' },
    takeover: (t) => ['resume', t.sessionId, '-c', 'check_for_update_on_startup=false', '-C', t.cwd],
    notes: ['会话绑定创建时的模型线路，续接时不要改模型提供方', '可能先弹更新或选目录提示'],
    subagents: 'engine', commands,
    promptNote: COMPLETION, unfinished: incompleteCodex,
    // 历史里分得清是哪一轮的，只取这一轮
    historyByTurn: true,
    // 这个时间之后的线路可能加了提示词，拒绝记录上标一下
    relayedSince: Date.parse('2026-12-12T00:00:00+08:00'),
  },

  models: {
    'codex-models-cache': ({ home, client }) => JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')).models
      .filter((m) => m.visibility === 'list' && SAFE_MODEL.test(m.slug))
      .map((m) => ({ model: m.slug, efforts: (m.supported_reasoning_levels ?? []).map((r) => r.effort).filter((e) => client.capabilities.efforts.includes(e)) })),
  },
  quota: () => import('../../quota/lib/sources/codex.mjs'),

  sessions: {
    files(home, id) {
      const days = subdirs(path.join(home, 'sessions')).flatMap(subdirs).flatMap(subdirs);
      return endsWithId([...days, path.join(home, 'archived_sessions')], id);
    },
  },

  trust: {
    // 自己会依次查本目录和仓库根，任何一个记着信任就不弹；哪条被信任就带哪条
    askAll: true, proofs: ({ cwd, repo }) => [repo, cwd],
    state(home, dir) {
      const hits = projectsOf(readText(path.join(home, 'config.toml'))).filter(([key]) => fold(key) === fold(dir));
      const denied = hits.some(([, level]) => level !== 'trusted' && level != null);
      return { trusted: !denied && hits.some(([, level]) => level === 'trusted'), denied, listed: hits.length > 0 };
    },
    write(home, dir) {
      const file = path.join(home, 'config.toml');
      if (!fs.existsSync(home)) throw Error('账号还没初始化');
      rewrite(file, () => {
        const text = readText(file);
        const hits = projectsOf(text).filter(([k]) => fold(k) === fold(dir));
        if (hits.some(([, level]) => level !== 'trusted' && level != null)) throw Error('Codex 已明确标为不信任');
        if (hits.some(([, level]) => level === 'trusted')) return text;
        let next = null;
        if (hits.length > 0) {
          const eol = text.includes('\r\n') ? '\r\n' : '\n';
          const lines = text.split(/\r?\n/);
          const idx = lines.findIndex((line) => {
            const m = PROJECT_HEADER.exec(line);
            const parsed = m && unquoteTomlKey(m[1]);
            return parsed != null && fold(parsed) === fold(dir);
          });
          if (idx >= 0) {
            lines.splice(idx + 1, 0, 'trust_level = "trusted"');
            next = lines.join(eol);
          }
        }
        if (next === null) {
          const key = dir.includes("'") ? JSON.stringify(dir) : `'${dir}'`;
          next = `${text}${!text || text.endsWith('\n') ? '' : '\n'}\n[projects.${key}]\ntrust_level = "trusted"\n`;
        }
        const verified = projectsOf(next).filter(([k]) => fold(k) === fold(dir));
        if (!verified.some(([, level]) => level === 'trusted')) throw Error('Codex 信任写入核验失败');
        return next;
      });
    },
  },

  context: {
    hookConfig: ['hooks.json'],
    usage: (file) => fromTail(file, (l) => {
      if (!l.includes('"token_count"') && !l.includes('"compacted"')) return undefined;
      const r = parseLine(l);
      if (r?.type === 'compacted') return null; // 压缩后还没有新的数
      if (r?.type !== 'event_msg' || r.payload?.type !== 'token_count') return undefined;
      const used = r.payload.info?.last_token_usage?.total_tokens;
      return Number.isSafeInteger(used) ? { used, window: r.payload.info.model_context_window } : undefined;
    }),
    // 会话现在用的型号和档位（部分型号的提醒线按它们提前）
    settings(file) {
      const out = {};
      const pick = (line) => {
        if (!line.includes('"turn_context"') && !line.includes('"thread_settings_applied"')) return undefined;
        const r = parseLine(line), p = r?.type === 'turn_context' ? r.payload : r?.payload?.type === 'thread_settings_applied' ? r.payload.thread_settings : null;
        out.model ??= typeof p?.model === 'string' ? p.model : undefined;
        out.effort ??= typeof p?.effort === 'string' ? p.effort : typeof p?.reasoning_effort === 'string' ? p.reasoning_effort : undefined;
        return out.model && out.effort ? out : undefined;
      };
      try { fromTail(file, pick); } catch { /* 读不到按默认线 */ }
      return out;
    },
    hookDirs: ({ home }) => [path.join(home, 'context-watch-state')],
    claim({ file, level }) {
      if (!file) return null; // 它的记录认的是会话文件本身
      const f = fs.statSync(file, { bigint: true });
      return { key: `${f.dev}:${f.ino}`, at: Number(f.size), level };
    },
  },

  statusline: {
    windows: statuslineWindows,
    account: ({ env, homeIs }) => homeIs(homeIn(env)),
    observed,
    // 观察时间不看会话记录什么时候改过
    anyTime: true,
    complete: (has) => has(null, 'week'),
    // 一次给全账号的所有窗口：新的一份里没有 5 小时，就是这个套餐不限
    whole: true,
  },

  statusPage: { url: 'https://status.openai.com/api/v2/status.json', pageUrl: 'https://status.openai.com/', format: 'statuspage', label: 'OpenAI' },

  window,
};
