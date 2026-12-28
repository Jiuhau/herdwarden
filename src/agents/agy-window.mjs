// Antigravity 命令行的窗口：会话库和记录怎么读、屏幕怎么认、怎么起名和交接。
import fs from 'node:fs';
import path from 'node:path';
import { fromEnd, PROGRESS, proto, RUNNING, stoppedAs, UNKNOWN, UUID } from './common.mjs';
import screen from './agy-screen.mjs';

// 用到才引：状态栏每次重画都会读到这个文件，不能带出 SQLite 的警告
const sqlite = () => process.getBuiltinModule('node:sqlite').DatabaseSync;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const dataDir = (home) => path.join(home, 'antigravity-cli');
const cleanId = (value) => String(value || '').replace(/[^A-Za-z0-9-]/g, '');

function one(fields, key) {
  const values = fields.get(key);
  if (values?.length !== 1) throw new Error('missing or ambiguous native field');
  return values[0];
}

const ERROR_INFO = 'type.googleapis.com/google.rpc.ErrorInfo';
const RETRY_INFO = 'type.googleapis.com/google.rpc.RetryInfo';
function rpcDetail(details, type) {
  const matches = details.filter(item => item?.['@type'] === type);
  if (matches.length !== 1) throw new Error('missing or ambiguous Google RPC detail');
  return matches[0];
}

/** 额度用完停下的证据，只看库里最后一步。evidence 把编号和时间拼成一条。 */
function quotaFailure(child, file, evidence) {
  let db;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    db = new (sqlite())(file, { readOnly: true });
    // The PK lookup reads only the newest step. A newer user, model or tool
    // step wins even if an old quota record is still present in the DB.
    const rows = db.prepare(`SELECT t.trajectory_id, t.cascade_id, t.trajectory_type, t.source,
      s.idx, s.step_type, s.status, s.step_format, s.has_subtrajectory, s.error_details IS NULL AS no_step_error,
      CASE WHEN length(s.metadata) <= 4096 THEN s.metadata END AS metadata,
      CASE WHEN length(s.step_payload) <= 65536 THEN s.step_payload END AS step_payload
      FROM trajectory_meta t CROSS JOIN steps s
      WHERE s.idx=(SELECT max(idx) FROM steps) LIMIT 2`).all();
    if (rows.length !== 1) return null;
    const row = rows[0];
    if (row.cascade_id !== child.sessionId || !UUID.test(row.trajectory_id ?? '') ||
        row.trajectory_type !== 4 || row.source !== 17 ||
        !Number.isSafeInteger(row.idx) || row.idx < 0 || row.step_type !== 17 || row.status !== 3 ||
        row.step_format !== 0 || row.has_subtrajectory !== 0 || row.no_step_error !== 1) return null;
    const step = proto(row.step_payload);
    if (one(step, 1) !== 17 || one(step, 4) !== 3 ||
        !Buffer.from(row.metadata).equals(one(step, 5))) return null;
    const metadata = proto(row.metadata);
    if (one(metadata, 3) !== 5) return null;
    const created = proto(one(metadata, 1));
    const seconds = one(created, 1);
    const nanos = created.has(2) ? one(created, 2) : 0;
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9) return null;
    const occurred = seconds * 1000 + Math.floor(nanos / 1e6);
    // The native terminal step contains both the HTTP response status in its
    // protobuf and the original provider ErrorInfo + RetryInfo in typed fields.
    // Compare the original response body with the decoded RPC detail copies.
    const terminal = proto(one(step, 24));
    if (one(terminal, 5) !== 1) return null;
    const transport = proto(one(terminal, 3));
    if (one(transport, 7) !== 429) return null;
    const error = JSON.parse(one(transport, 5).toString('utf8')).error;
    if (error?.code !== 429 || error.status !== 'RESOURCE_EXHAUSTED' || !Array.isArray(error.details)) return null;
    const details = transport.get(10)?.map(value => JSON.parse(value.toString('utf8'))) ?? [];
    const info = rpcDetail(details, ERROR_INFO);
    const retry = rpcDetail(details, RETRY_INFO);
    const bodyInfo = rpcDetail(error.details, ERROR_INFO);
    const bodyRetry = rpcDetail(error.details, RETRY_INFO);
    if (info.reason !== 'QUOTA_EXHAUSTED' || info.domain !== 'cloudcode-pa.googleapis.com' ||
        bodyInfo.reason !== info.reason || bodyInfo.domain !== info.domain ||
        retry.retryDelay !== bodyRetry.retryDelay) return null;
    const meta = info.metadata;
    if (!meta || meta.uiMessage !== 'true' || typeof meta.model !== 'string' ||
        !/^gemini-[a-z0-9][a-z0-9.-]{0,100}$/.test(meta.model)) return null;
    if (['model', 'quotaResetTimeStamp', 'quotaResetDelay', 'uiMessage'].some(k => meta[k] !== bodyInfo.metadata?.[k]) ||
        typeof meta.quotaResetTimeStamp !== 'string' || !TIMESTAMP.test(meta.quotaResetTimeStamp) ||
        typeof meta.quotaResetDelay !== 'string' || !/^(?:\d+h)?(?:\d+m)?\d+(?:\.\d+)?s$/.test(meta.quotaResetDelay) ||
        typeof retry.retryDelay !== 'string' || !/^\d+(?:\.\d+)?s$/.test(retry.retryDelay)) return null;
    const [, h, m, s] = /^(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s$/.exec(meta.quotaResetDelay);
    const delay = Number(retry.retryDelay.slice(0, -1));
    const resetIn = Date.parse(meta.quotaResetTimeStamp) - occurred;
    if (!(delay > 0) || Math.abs((Number(h || 0) * 3600 + Number(m || 0) * 60 + Number(s)) - delay) > 0.01 ||
        !Number.isFinite(resetIn) || resetIn <= 0 || Math.abs(resetIn - delay * 1000) > 5000) return null;
    // This trajectory/step pair is also the ID shown by agy's TUI. We only
    // return it from the database, never by matching text on the pane.
    return evidence(child, row.trajectory_id + '-' + row.idx, new Date(occurred).toISOString());
  } catch {
    return null;
  } finally {
    if (db) db.close();
  }
}

// ---- 会话最后停在什么上（巡查）。只看库里最后一步 ----
// 错误步之后它自己重试或用户又说话，都会有更新的步盖住它。
// 额度错误比派活换号那套（只认 gemini 型号）放得宽：用 Claude 型号撞额度也要能续。
const ERROR_STEP = 17;
const TRANSPORT = /^API error \(attempt \d+\): (?:request failed|stream reading error|transport error \(Unavailable)/;
const first = (fields, key) => fields.get(key)?.[0];
function lastEvent(sessionId, file) {
  const db = new (sqlite())(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    const row = db.prepare('select idx, step_type, status, metadata, step_payload from steps order by idx desc limit 1').get();
    if (!row) return PROGRESS; // 还没开始过的空会话
    const created = first(proto(row.metadata), 1), at = created ? first(proto(created), 1) * 1000 : NaN;
    // 3 是做完；别的状态停在那儿多半是被取消了
    if (row.step_type !== ERROR_STEP) return { kind: row.status === 3 ? 'done' : 'stopped', at };
    if (row.status !== 3 || !Number.isFinite(at)) return UNKNOWN;
    const id = `${sessionId}:${row.idx}`;
    const terminal = proto(first(proto(row.step_payload), 24)), wire = first(terminal, 3);
    if (!wire) return UNKNOWN;
    const transport = proto(wire), status = first(transport, 7), message = first(transport, 2)?.toString('utf8') ?? '';
    if (status === 429) {
      const error = JSON.parse(first(transport, 5).toString('utf8')).error;
      const info = error?.details?.find((d) => d.reason === 'QUOTA_EXHAUSTED');
      if (error?.status !== 'RESOURCE_EXHAUSTED' || !info) return { kind: 'stopped', at };
      const resetsAt = Date.parse(info.metadata?.quotaResetTimeStamp);
      return { kind: 'quota', id, at, ...(resetsAt > 0 && { resetsAt }) };
    }
    if ([502, 503, 504, 529].includes(status) || TRANSPORT.test(message)) return { kind: 'transport', id, at, code: status >= 500 ? 'http-' + status : 'agy-connection' };
    return { kind: 'stopped', at };
  } finally { db.close(); }
}

// 旧窗那一轮停了没有。按停和出错只在会话库里看得全：6 是取消，17 是错误步。
function ended(child, transcript, quietMs) {
  const file = path.join(path.resolve(transcript, '../../../../..'), 'conversations', child.sessionId + '.db');
  let last;
  try {
    const db = new (sqlite())(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2000');
      last = db.prepare('select idx, step_type, status from steps order by idx desc limit 1').get();
    } finally { db.close(); }
  } catch { return null; }
  if (!last) return null;
  const at = (found) => ({ ...found, step: last.idx });
  if (last.status === 6) return at(stoppedAs('aborted'));
  if (last.status !== 3) return RUNNING;
  if (last.step_type !== ERROR_STEP) return null;
  let error;
  try { error = lastEvent(child.sessionId, file); } catch { error = UNKNOWN; }
  if (error.kind === 'quota') return at(stoppedAs('quota'));
  // 掉线和 5xx 之后它会自己重试，下一步落库之前看着和停了一样：静置够久才算
  if (error.kind === 'transport' && !(Date.now() - error.at >= quietMs)) return RUNNING;
  return ['transport', 'stopped'].includes(error.kind) ? at(stoppedAs('error')) : RUNNING;
}

// ---- 起名：发给窗口自己的本地服务 ----
function localAddress(value) {
  // Do not send a local CSRF credential to a host chosen by inherited environment.
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/i.exec(value || '');
  const port = match && Number(match[2]);
  if (!port || port > 65535) throw new Error('Antigravity 本地服务地址不可核验');
  return { hostname: match[1].replace(/^\[|\]$/g, ''), port };
}
function rename(name, identity, { env }) {
  const address = localAddress(env.ANTIGRAVITY_LS_ADDRESS);
  if (!env.ANTIGRAVITY_CSRF_TOKEN || env.ANTIGRAVITY_CONVERSATION_ID !== identity.sessionId) {
    throw new Error('Antigravity 当前会话或本地令牌不可核验');
  }
  const body = JSON.stringify({ conversationId: identity.sessionId, annotations: { title: name } });
  return new Promise((resolve, reject) => {
    // 用到才引：状态栏每次重画都会读到这个文件，网络模块占加载时间的大头
    const req = process.getBuiltinModule('node:http').request({ ...address, path: '/product.v1.ConversationService/UpdateConversation', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': env.ANTIGRAVITY_CSRF_TOKEN, 'Content-Length': Buffer.byteLength(body) },
      timeout: 5000,
    }, (res) => {
      res.resume();
      res.once('error', reject);
      res.once('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error('Antigravity 原生命名服务返回 HTTP ' + res.statusCode));
      });
    });
    req.once('error', reject);
    req.once('timeout', () => req.destroy(new Error('Antigravity 原生命名服务超时')));
    req.end(body);
  });
}
const annotation = (data, id) => path.join(data, 'annotations', id + '.pbtxt');
const titleIn = (text) => { const hit = text.match(/^\s*title\s*:\s*("(?:\\.|[^"\\])*")/m); return hit && JSON.parse(hit[1]); };

// Read complete JSONL records backwards, without a fixed tail cutoff or raw text matching.
const latestPlan = (transcript) => fromEnd(transcript, (line) => {
  if (!line.toString('utf8').trim()) return undefined;
  const record = JSON.parse(line.toString('utf8'));
  if (record.type !== 'PLANNER_RESPONSE' || record.status !== 'DONE' || record.error || !Array.isArray(record.tool_calls)) return undefined;
  for (const call of [...record.tool_calls].reverse()) {
    if (call.name !== 'update_steps' || call.error || ['ERROR', 'FAILED'].includes(call.status)) continue;
    const steps = typeof call.args?.steps === 'string' ? JSON.parse(call.args.steps) : call.args?.steps;
    if (!Array.isArray(steps) || steps.some((s) => !s || !['pending', 'in_progress', 'done'].includes(s.status))) throw new Error('InvalidPlan');
    return steps;
  }
  return undefined;
});

const request = (row) => row.content?.match(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)?.[1];

export default {
  open: true,
  ownEnv: ['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN'],
  // 型号要换成它认的写法（见 agy_model.mjs，要连网查 agy models）。目录留着，开窗后核对型号用同一份。
  async prepare(step, { accountArgs }) {
    const { agyModelMatches, listAgyCatalog, resolveAgyModel } = await import('../../window/skills/handoff/scripts/agy_model.mjs');
    const catalog = listAgyCatalog(accountArgs, { requested: step.model, effort: step.effort }), r = resolveAgyModel(step.model, step.effort, { catalog });
    return { model: r.model, effort: r.effort, args: [...accountArgs, ...r.args], matches: (observed, now) => agyModelMatches(observed, now, catalog) };
  },
  /** 没核到型号时交给客户端自己的设置，不能猜型号或档位。 */
  async resolve(model, effort, { accountArgs }) {
    if (model == null) return { model: null, effort: null, args: [...accountArgs], warning: '未核到型号，续窗使用客户端自己的设置。' };
    const { resolveAgyModel } = await import('../../window/skills/handoff/scripts/agy_model.mjs');
    const r = resolveAgyModel(model, effort, { accountArgs });
    return { ...r, args: [...accountArgs, ...r.args] };
  },
  // 型号名里可能已经带了档位
  effortIn: (model) => model?.match(/(?:-|\s*\()(low|medium|high|xhigh|max)\)?$/i)?.[1]?.toLowerCase(),
  runtime: ({ cacheDir, sessionId, read }) => {
    const row = read(path.join(cacheDir(), 'ctx-' + sessionId + '.json'));
    return row?.conversationId === sessionId && row.model ? { model: row.model, effort: row.effort || null } : null;
  },
  sessionIds: ({ ownHome }) => [[path.join(dataDir(ownHome()), 'conversations'), /^([0-9a-f-]{36})\.db$/i, 0], [path.join(dataDir(ownHome()), 'brain'), /^([0-9a-f-]{36})$/i, 0]],

  // 只认对话记录：会话库另有读法
  logs: (roots, id, env) => [env.ANTIGRAVITY_APP_DATA_DIR, ...roots.map(dataDir)].filter(Boolean).map((root) => path.join(root, 'brain', id, '.system_generated/logs/transcript.jsonl')),
  outcome: (row) => row.type === 'PLANNER_RESPONSE' && row.status === 'DONE' && !row.error &&
    (row.tool_calls == null || (Array.isArray(row.tool_calls) && !row.tool_calls.length)) ? 'complete' : null,
  userText: (row) => row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' ? /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(row.content || '')?.[1] || '' : '',
  ended, lastEvent,
  relayRow(row) {
    if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') return { user: request(row) };
    if (['CONVERSATION_SUMMARY', 'CHECKPOINT', 'CONVERSATION_HISTORY'].includes(row.type)) return { summary: row.summary ?? row.content };
    if (row.type === 'PLANNER_RESPONSE') return { reply: row.content ?? row.response, step: row.tool_calls?.at(-1)?.name };
    if (['CODE_ACTION', 'FILE_EDIT', 'WRITE_TO_FILE'].includes(row.type)) return { paths: [row.target_file ?? row.path], step: row.type };
  },
  quotaFailure: (child, { homeOf, evidence }) => UUID.test(child.sessionId)
    ? quotaFailure(child, path.join(dataDir(homeOf()), 'conversations', child.sessionId + '.db'), evidence) : null,
  proofInDb: true,      // 对话记录可能还没有，证据在库里
  retriesErrors: true,  // 错误步后面可能还在自动重试，不拿它推翻「在干活」
  said: (row) => row.type === 'USER_INPUT' ? { text: request(row) ?? String(row.content ?? '') } : row.type === 'PLANNER_RESPONSE' ? 'reply' : 'unknown',
  // 会话库里的型号是生成时的选择，可能是辅助模型，也不含当前档位。
  settingsInCache({ id, cache, now, usage }) {
    let snap;
    try { snap = JSON.parse(fs.readFileSync(path.join(cache, `ctx-${id}.json`), 'utf8')); }
    catch { snap = null; }
    if (snap?.version === 1 && snap.known === true && snap.conversationId === id &&
        Number.isFinite(snap.ts) && now - snap.ts <= 120000 && snap.ts <= now + 5000) {
      return { model: snap.model || null, effort: snap.effort || null, ctx: snap.used ?? usage()?.used ?? null };
    }
    const record = usage();
    return record ? { ctx: record.used } : {};
  },
  /** 巡查按状态栏快照里的型号和窗口大小认，跟它自己的钩子一致。 */
  snapshot: ({ cacheDir, sessionId }) => {
    const snap = JSON.parse(fs.readFileSync(path.join(cacheDir(), `ctx-${sessionId}.json`), 'utf8'));
    return { model: snap.model ?? null, window: snap.winSize };
  },
  // 收尾时把后台任务和子代理的状态写进快照。since 之后写的、并且晚于最后一轮结束的才算数。
  quiet({ cacheDir, sessionId, since, turnAt }) {
    let snap;
    try { snap = JSON.parse(fs.readFileSync(path.join(cacheDir(), 'runtime-' + sessionId + '.json'), 'utf8')); }
    catch (e) {
      if (e.code === 'ENOENT') return '缺少 agy 状态栏数据，旧窗要手动关';
      return false;
    }
    return snap.version === 1 && snap.conversationId === sessionId && Boolean(snap.known) && Number.isFinite(snap.ts) &&
      snap.ts >= since && snap.ts <= Date.now() + 1000 && Boolean(snap.backgroundIdle) &&
      snap.taskCount === 0 && snap.runningSubagents === 0 && snap.agentState === 'idle' && snap.ts >= turnAt;
  },

  pushKeys: ['ctrl+enter'],
  ...screen,
  // 面板的前台是 agy.cmd 的 cmd.exe，真正的客户端是它起的 agy.exe；这个程序的命令行 Windows 下读不到，
  // 只能按「程序名 + 父进程是本面板前台的 cmd」认（2026-12-06：没认它时每个窗口都关不掉）。
  process: { exe: /^agy\.exe$/i, startedBy: /^cmd\.exe$/i },

  naming: {
    combineHandoff: true, verifyOnly: true, inPane: true, apply: rename,
    read({ sessionId, homes }) {
      // 改名不挑账号；读回要到会话所在的那个号里找，两个号都有就算没核实。
      const files = homes().map((home) => annotation(dataDir(home), sessionId)).filter((file) => fs.existsSync(file));
      return { title: files.length === 1 ? titleIn(fs.readFileSync(files[0], 'utf8')) ?? null : null };
    },
    titles: ({ sessionId, home, text, bySeparator }) => bySeparator(text(titleIn(fs.readFileSync(annotation(dataDir(home), sessionId), 'utf8')))),
    /** 读不到正式名时：改名记录里的，再不行看状态栏缓存。 */
    current({ env, homeOf, cacheDir }) {
      const id = cleanId(env.ANTIGRAVITY_CONVERSATION_ID);
      if (!id) return null;
      try {
        const match = fs.readFileSync(annotation(dataDir(homeOf(id)), id), 'utf8').match(/\btitle\s*:\s*"((?:\\.|[^"\\])*)"/);
        if (match) return JSON.parse(`"${match[1]}"`).trim() || null;
      } catch {}
      try { return fs.readFileSync(path.join(cacheDir(), `named-${id}.txt`), 'utf8').trim() || null; } catch { return null; }
    },
  },

  hookScript: 'context-watch', namingHook: true,
  reminder({ wan, used, window, auto, trigger, rest }) {
    const pct = window > 0 ? `（约 ${Math.round((used / window) * 100)}%）` : '';
    return `【上下文 ${wan} 万${pct}，到红线了】${auto}${trigger}${rest}不另行关窗。`;
  },

  handoff: {
    // 已绑定的新会话把命名并入首句，首句由 agy-handoff.mjs 投、按对话记录核
    transcript: true, resumes: true, refreshesQuota: true,
    // 这次调用自己可能被它挪进后台任务：交接前看一次快照，之后只核有没有新输入
    detaches: true,
    /** 后台没活才能交接，看它自己写的快照。 */
    assertIdle({ env, sessionId, cacheDir }) {
      if (env.ANTIGRAVITY_CONVERSATION_ID !== sessionId) throw Error('agy 原生会话与旧面板身份不符');
      const id = cleanId(env.ANTIGRAVITY_CONVERSATION_ID);
      if (!id) throw new Error('agy 会话身份未知');
      let snap;
      try { snap = JSON.parse(fs.readFileSync(path.join(cacheDir(), `runtime-${id}.json`), 'utf8')); }
      catch (e) {
        if (e.code === 'ENOENT') return { checkProcesses: true };
        throw e;
      }
      if (snap.version !== 1 || snap.conversationId !== id || snap.known !== true || !Number.isFinite(snap.ts) ||
          Date.now() - snap.ts > 10000 || snap.ts > Date.now() + 1000 ||
          !Number.isInteger(snap.taskCount) || snap.taskCount < 0 ||
          !Number.isInteger(snap.runningSubagents) || snap.runningSubagents < 0 ||
          !['idle', 'working', 'tool_use'].includes(snap.agentState)) throw new Error('agy 后台状态未知、陈旧或不可关闭');
      if (!snap.backgroundIdle || snap.taskCount !== 0 || snap.runningSubagents !== 0) throw new Error('agy 后台任务或子代理仍在运行；先用 manage_task 查询并等待结束');
    },
    openTasks({ env, homeOf, dryRun }) {
      const id = cleanId(env.ANTIGRAVITY_CONVERSATION_ID);
      if (!id) throw new Error('agy 会话身份未知，无法搬运计划');
      const transcript = path.join(dataDir(homeOf(id)), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(transcript)) {
        if (dryRun) return [];
        throw new Error('MissingPlanTranscript');
      }
      return (latestPlan(transcript) || []).filter((s) => s.status !== 'done');
    },
    // 别家的清单格式对不上，只有自己续自己时能原样重建
    taskText: (tasks, plain, own) => own ? ` 旧窗口未完成计划 ${tasks.length} 条：先调用 update_steps，args.steps 用以下 JSON 字符串重建（原顺序和状态），再继续：${JSON.stringify(JSON.stringify(tasks))}` : null,
  },
  input: (row) => row.type === 'USER_INPUT' ? request(row) ?? row.content ?? '' : undefined,
  reply: (row) => row.type === 'PLANNER_RESPONSE' && typeof row.content === 'string' ? row.content : '',
};
