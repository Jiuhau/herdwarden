// 统一派活入口 agent_control：把一次调用转到后台派活或窗口工具，两边各管各的身份、规则和记录。
// 这个进程只是一层薄外壳，跟着客户端的会话一直开着。窗口工具每次另起进程从盘上读，装了新版不用重连；
// 后台派活的工具定义和下面这层外壳本身要重连才换新。
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { retiredCall, SHELL as VERSION } from '../window/bin/dispatch-retired.mjs';
import { TOOLS, createTools, check, rejected, serveLines } from './mcp.mjs';

const mode = { type: 'string', enum: ['background', 'window'], description: '默认 background；用户自己接管的独立窗口用 window' };
const aliases = { options: 'candidates', tasks: 'status', say: 'send', inbox: 'reports', result: 'reports' };
const hidden = new Set(Object.values(aliases));
// 停用的旧工具名：清单里没有了，开着的旧会话还会按名字调，照样转过去回一句现在怎么做
const RETIRED = ['recover', 'accept', 'close'];
const taskMode = id => typeof id !== 'string' ? null : path.isAbsolute(id) ? 'window' : /^[a-f0-9]{8}(?:-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/i.test(id) ? 'background' : null;

export function createControl({ windowTools, background = createTools(), windowCall, env = process.env }) {
  const bg = new Map(TOOLS.map(t => [t.name, t]));
  const win = new Map(windowTools.map(t => [t.name, t]));
  const names = new Set([...bg.keys(), ...win.keys()].filter(n => !hidden.has(n)));
  const tools = [...names].map(name => {
    const a = bg.get(name), b = win.get(aliases[name] || name);
    // 只有一边有的工具不用填 mode，填了也得是那一边
    const properties = { ...b?.inputSchema.properties, ...a?.inputSchema.properties, mode: a && b ? mode : { ...mode, description: `不用填，这个工具只管${a ? '后台任务' : '窗口'}` } };
    const bgRequired = a?.inputSchema.required ?? [];
    const winRequired = b?.inputSchema.required ?? [];
    let required = a ? bgRequired : winRequired;
    if (a && b) {
      required = bgRequired.filter(key => winRequired.includes(key));
      for (const [keys, label] of [[bgRequired, '后台必填'], [winRequired, '独立窗口必填']]) {
        for (const key of keys) {
          if (required.includes(key)) continue;
          const field = properties[key];
          properties[key] = { ...field, description: `${label}。${field.description ?? ''}` };
        }
      }
    }
    // The chosen backend validates its complete schema before execution.
    return { name, description: `${a?.description || b?.description}${a && b ? ' 用 mode 写明走哪边；task 填后台任务编号，或开独立窗口时返回的任务绝对路径，会自动认。' : ''}`, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
  });
  function route(name, args) {
    const { mode: explicit, ...a } = args;
    if (!names.has(name) && !RETIRED.includes(name)) throw Error('没有这个工具：' + name);
    if (explicit !== undefined && !mode.enum.includes(explicit)) throw Error('mode 只能是 background 或 window');
    const target = name === 'dispatch' ? undefined : a.task;
    const inferred = target === undefined ? null : taskMode(target);
    if (target !== undefined && !inferred) throw Error('task 须为后台任务编号或已登记窗口任务绝对路径；面板 ID 不能当任务编号');
    if (explicit && inferred && explicit !== inferred) throw Error('mode 与真实任务标识类型不一致');
    const backend = explicit || inferred || (!bg.has(name) ? 'window' : 'background');
    if (env.AGENT_TASK_ID && !(backend === 'background' && name === 'options')) throw Error('后台任务不能再派活或操作任务；最后回复交给主窗');
    const method = backend === 'window' ? aliases[name] || name : name;
    const retired = backend === 'window' ? retiredCall(method, a) : null;
    if (retired) throw Error(retired);
    const schema = (backend === 'window' ? win : bg).get(method);
    if (!schema) throw Error(`该后端没有工具 ${name}`);
    check({ ...schema.inputSchema, required: schema.inputSchema.required || [] }, a);
    return { backend, method, args: a };
  }
  async function invoke(name, args, routed = route(name, args)) {
    return routed.backend === 'background' ? background[routed.method](routed.args) : windowCall(routed.method, routed.args);
  }
  return { tools, route, invoke };
}

const INSTRUCTIONS = '统一派活：options 后 dispatch，默认 mode:background。用户直接接管的独立窗口用 mode:window 和 independent:true。任务编号、窗口任务绝对路径、面板 ID 不可混用。列表与收件按 mode 选择。后台任务不再派活。取结果不等于验收。';
const SHELL_NOTE = '提示：agent_control 的连接外壳在本连接启动后有改动，窗口工具已是新版，后台派活的工具和外壳本身要本窗重连 MCP 后才换新。';
const WINDOW = path.join(import.meta.dirname, '..', 'window', 'mcp', 'window-dispatch');
// 改了要重连才生效的文件
const SHELL = [import.meta.filename, path.join(import.meta.dirname, 'mcp.mjs'), path.join(import.meta.dirname, 'lib/whoami.mjs'), path.join(WINDOW, 'caller-v2.mjs'), path.join(WINDOW, 'events.mjs'), path.join(WINDOW, '..', '..', 'bin', 'dispatch-retired.mjs')];
const stamp = files => files.map(f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join('|');

/**
 * 起外壳。worker、shell、caller 和两个间隔都能换，测试用。
 * @param {object} io worker：窗口工具进程；interval：多久看一次独立窗口的回传；heartbeat：慢调用多久报一次进度
 */
export async function serve({ background = createTools(), input = process.stdin, output = process.stdout, interval = 5000, heartbeat = 10_000,
  env = process.env, worker = path.join(WINDOW, 'worker.mjs'), shell = SHELL, caller } = {}) {
  const load = (name) => import(pathToFileURL(path.join(WINDOW, name)).href);
  caller ??= (await load('caller-v2.mjs')).createCaller(env);
  const { openTasks, rememberTask, reportStamp } = await load('events.mjs');
  const shellStamp = stamp(shell);
  let control, servedHash = null;
  const run = (name, args, validate) => new Promise((resolve, reject) => {
    const child = fork(worker, [], { env: caller.env, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    child.once('error', reject);
    child.once('exit', (code) => reject(Error('工具进程结束，退出码 ' + code + '。重试操作请沿用原请求编号。')));
    child.once('message', (m) => {
      if (m.toolsHash && servedHash && m.toolsHash !== servedHash) refresh(m.toolsHash);
      servedHash ??= m.toolsHash;
      m.error ? reject(Error(m.error)) : resolve(m.value);
    });
    child.send({ name, args, validate, shell: VERSION }, (err) => { if (err) reject(err); });
  });
  const build = async () => { control = createControl({ windowTools: await run('__list_tools', { clean: true }), background, windowCall: (n, a) => run(n, a, true), env }); };
  // 盘上的工具换了新版：换成新清单，再告诉客户端重新取。一个版本只做一次
  function refresh(hash) {
    servedHash = hash;
    build().then(() => send({ method: 'notifications/tools/list_changed' })).catch(() => {});
  }
  await build();
  const text = (value, notes = []) => ({ content: [value, ...notes].map((t) => ({ type: 'text', text: t })) });
  /** 开窗、接管这类慢调用期间定时报进度，免得客户端按没动静超时。 */
  function progress(token) {
    if (token === undefined) return null;
    let n = 0;
    return setInterval(() => send({ method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: '正在核验窗口状态' } }), heartbeat).unref();
  }
  async function windowTool(name, args, route, token) {
    // 游戏更新的脚本没有窗口，只有登记用户的答复才要核是哪个窗口
    const actor = name !== 'request_update_priority' || args.action === 'answer' ? await caller.pin() : null;
    const beat = progress(token);
    let value;
    try { value = await control.invoke(name, args, route); } finally { clearInterval(beat); }
    const task = route.method === 'dispatch' ? value?.return_to_launcher && value.task : route.args.task;
    if (actor && route.method !== 'report' && (task || (watch && route.method === 'reports'))) {
      // 工具已经执行成功。临时读不到登记时留给定时器恢复，不能把成功的写操作报成失败。
      try {
        if (task) rememberTask(actor, task);
        track(actor);
      } catch { start(); }
    }
    return text(JSON.stringify(value ?? {}, null, 2), stamp(shell) === shellStamp ? [] : [SHELL_NOTE]);
  }
  const handle = async (method, p) => {
    if (method === 'initialize') return { protocolVersion: p?.protocolVersion ?? '2025-06-18', capabilities: { tools: { listChanged: true }, logging: {} }, serverInfo: { name: 'agent_control', version: '1.0.0' }, instructions: INSTRUCTIONS };
    if (method === 'ping' || method === 'logging/setLevel') return {}; // 日志只有新回传那一种提示，不分级别
    if (method === 'tools/list') return { tools: control.tools };
    if (method !== 'tools/call') throw Object.assign(new Error('不支持：' + method), { rpc: -32601 });
    const { name, arguments: args = {}, _meta: meta } = p ?? {};
    try {
      const route = control.route(name, args);
      if (route.backend === 'window') return await windowTool(name, args, route, meta?.progressToken);
      return text(JSON.stringify(await control.invoke(name, args, route) ?? {}));
    } catch (e) { return { ...text(rejected(e)), isError: true }; }
  };
  // watch 只给本地变更检查用。取件、发通知之前仍重新核实调用者。
  let watch, timer, busy = false, offered = new Set();
  const { lines, send } = serveLines(handle, { input, output });
  function start() {
    if (lines.closed) return;
    timer ??= setInterval(poll, interval).unref();
  }
  function stop() {
    clearInterval(timer);
    timer = watch = undefined;
    offered.clear();
  }
  function track(actor) {
    const tasks = openTasks(actor);
    if (!tasks.length) return stop();
    watch = {actor, tasks};
    start();
    return watch;
  }
  async function poll() {
    if (busy) return;
    busy = true;
    const previous = watch;
    try {
      if (watch && Date.now() < watch.next && reportStamp(watch.actor, watch.tasks) === watch.stamp) return;
      const actor = await caller.pin();
      if (lines.closed || previous !== watch) return;
      const current = track(actor);
      if (!current) return;
      // 在启动子进程前取样，执行期间到达的回传下一轮仍能发现。
      current.stamp = reportStamp(actor, current.tasks);
      current.next = Date.now() + 60_000;
      const events = await run('servicePending', {});
      if (watch !== current) return;
      const fresh = events.filter((e) => !offered.has(e.id));
      if (fresh.length) send({ method: 'notifications/message', params: { level: 'notice', logger: 'agent_control', data: { message: '独立窗口有新回传，用 inbox（mode 填 window）取。', events: fresh } } });
      offered = new Set(events.map((e) => e.id));
    } catch { if (!watch) stop(); }
    finally { busy = false; }
  }
  if (!env.AGENT_TASK_ID) start();
  lines.on('close', stop);
  return lines;
}
if (import.meta.main) (await serve()).on('close', () => process.exit(0));
