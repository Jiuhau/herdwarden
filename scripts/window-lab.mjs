// 关窗和交接的隔离实测：真 Herdr、真 Claude，全在临时目录里另起的一套里。每次加 --run 跑都要用户授权。
// 只给人手动在真实环境里跑：用的是真的 Herdr、真的 Claude 启动入口、账号目录和用户目录。不进任何自动测试和走查；带着测试总闸（src/write-guard.mjs）启动会直接退出。
//   node scripts/window-lab.mjs            只做隔离检查
//   node scripts/window-lab.mjs --run [--only close,self,handoff,risk] [--account 账号编号]
//   risk 是关本窗带后台活的三种情形，不在默认里
//   tools 立即送遇到子代理和慢 MCP 工具；restart 隔离的 Herdr 重启后会话多久报出来（只能单独跑）；screens 只抓盖住输入框的画面
//   dispatch 派一个独立窗口再关掉：走窗口工具进程，账号名单只留这一个账号，额度读抄来的那份，不在默认里
//   reminder、urgent、watch 是巡查：到线提醒送进忙窗口、快压缩时立即送、照看没收场的交接（nudge 只跑其中「没接手的催」），也不在默认里
//
// 隔离办法和 isolated-lab.mjs 一样：APPDATA、LOCALAPPDATA 指到临时目录，Herdr 的会话、配置和通信地址都在里面；
// 管家数据目录（交接、风险记录、缓存）也指到里面，调度换成假命令行。每次写操作前核对目标地址，不在隔离目录就停。
// 用户的默认会话只在跑前跑后各读一次面板清单。Claude 走本机的启动入口，用最便宜的型号；它们的会话记录跑完按编号删掉。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { managerHome, realHerdr } from '../src/channel.mjs';
import { places } from '../src/config.mjs';
import { pipeName } from '../src/gateway.mjs';
import { readPointer } from '../src/pointer.mjs';
import { stopGateway } from '../src/supervisor.mjs';
import { inTest } from '../src/write-guard.mjs';

if (inTest()) { console.error('这个脚本用真的 Herdr 和 Claude，只能由人手动跑，不能放进测试和走查里'); process.exit(2); }

const { values } = parseArgs({ options: { run: { type: 'boolean' }, only: { type: 'string' }, account: { type: 'string' } } });
const REPO = fileURLToPath(new URL('..', import.meta.url));
// 会话的工作目录：要是账号信任过的，工作树不是，用它所属的仓库
const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: REPO, encoding: 'utf8', windowsHide: true });
const CWD = path.dirname(path.resolve(git.stdout.trim()));
const SESSION = 'hmwin', MODEL = 'haiku';
const live = realHerdr(), bin = live.bin;
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-win-lab-')));
const inside = (p) => Boolean(p) && path.resolve(p).toLowerCase().startsWith(root.toLowerCase() + path.sep);

// ---- 隔离环境 ----
const home = path.join(root, 'manager'), at = (...p) => path.join(root, ...p);
const clean = Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => !/^(HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|AGENT_|CLAUDE|AI_AGENT|AI_POOL|DISPATCH_|APPDATA$|LOCALAPPDATA$|ANTHROPIC_)/i.test(k))
  .map(([k, v]) => /^path$/i.test(k) ? [k, v.split(';').filter((dir) => !/[\\/]build[\\/]shim/i.test(dir)).join(';')] : [k, v]));
const iso = { ...clean, APPDATA: at('Roaming'), LOCALAPPDATA: at('Local'), HERDWARDEN_HOME: home, AGENT_SCHED_CLI: at('fake-scheduler.mjs'), GUIYAN_CLAUDE_NO_HOOKS: '1' };
const socket = path.join(iso.APPDATA, 'herdr', 'sessions', SESSION, 'herdr.sock');
const human = { ...iso, HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: bin };
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
/** 装好的那份的数据目录和账号名单。 */
const installedHome = () => { const { install } = readPointer() ?? {}; return install ? read(path.join(install, 'local.json')).home : managerHome(); };
const roster = () => places({ ...process.env, HERDWARDEN_HOME: installedHome() }).roster;
function prepare() {
  for (const dir of [iso.APPDATA, iso.LOCALAPPDATA, home, at('handoffs')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(iso.AGENT_SCHED_CLI, "console.log(process.argv[2] === 'list' ? '[]' : JSON.stringify({ moved: 0, unread: 0 }));\n");
  // 设置照抄装好的那份（工作树没有自己的 local.json），数据目录再换成隔离的
  const mine = installedHome();
  const windows = read(path.join(mine, 'window.json')), config = read(path.join(mine, 'config.json'));
  fs.writeFileSync(path.join(home, 'window.json'), JSON.stringify({ ...windows, handoffs: at('handoffs'), notify: at('notify'), cache: at('cache'), windowMap: at('map') }));
  // agents 指到空目录：窗口工具用这个仓库自带的，不用公共目录里装好的
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ ...config, scheduler: { ...config.scheduler, data: at('scheduler'), agents: at('no-agents'),
    modelTiers: { claude: { hard: '^opus$', daily: '^(?:sonnet|claude-opus-5)$', fast: '^haiku$' } } } })); // 本机没配型号档也能试难度那几项
  fs.writeFileSync(at('mcp.json'), JSON.stringify({ mcpServers: { agent_control: { command: process.execPath, args: [path.join(REPO, 'scheduler', 'agent-control.mjs')] } } }));
  // 通知照常弹；另记一份弹了什么、弹成没有
  fs.writeFileSync(at('toast-log.mjs'), `import fs from 'node:fs'; import proc from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const real = proc.spawnSync;
proc.spawnSync = (file, args, options) => { const r = real(file, args, options); const body = options?.env?.GC_B;
  if (body) fs.appendFileSync(${JSON.stringify(at('toasts.jsonl'))}, JSON.stringify({ text: Buffer.from(body, 'base64').toString('utf8'), status: r.status }) + '\\n');
  return r; };
syncBuiltinESMExports();`);
  iso.NODE_OPTIONS = human.NODE_OPTIONS = '--import=' + pathToFileURL(at('toast-log.mjs')).href;
  fs.writeFileSync(at('tool.mjs'), `import { manualActions } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'window/bin/dispatch-manual.mjs')).href)};
try { console.log(JSON.stringify(await manualActions()[process.argv[2]](JSON.parse(process.argv[3])))); } catch (e) { console.log(JSON.stringify({ error: e.message })); }`);
}

const exec = (file, args, env, timeout = 20000) => {
  const r = spawnSync(file, args, { env, encoding: 'utf8', windowsHide: true, timeout, input: '' });
  return { code: r.status, out: ((r.stdout ?? '') + (r.stderr ?? '')).trim() };
};
function guard(env) {
  const target = /socket:\s*(.+)/.exec(exec(bin, ['status', 'server'], env).out)?.[1].trim();
  if (!inside(target) || !inside(env.APPDATA)) throw new Error(`目标不在隔离目录，停止：${target}`);
}
const READS = /^(?:pane (?:get|list|read|process-info)|agent (?:get|read|list)|tab (?:get|list))$/;
function herdr(...args) {
  if (!READS.test(args.slice(0, 2).join(' '))) guard(human);
  return exec(bin, args, human, 150000);
}
const json = (r) => { try { return JSON.parse(r.out).result; } catch { return null; } };
const report = [];
const short = (s) => String(s).replaceAll(root, '<隔离目录>').replace(/\s+/g, ' ').trim().slice(0, 900);
const note = (name, ok, detail = '') => { report.push(Boolean(ok)); console.log(`${ok ? '通过' : '不符'}  ${name}${detail ? '\n      ' + short(typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); return ok; };

function liveState() {
  const panes = json(exec(bin, ['pane', 'list'], live.env))?.panes.map((p) => p.pane_id + '/' + p.terminal_id).sort() ?? null;
  return { pid: fs.readFileSync(live.socket, 'utf8').split(':')[0], panes };
}
const pipes = () => fs.readdirSync('\\\\.\\pipe\\').filter((p) => p.toLowerCase().includes(root.toLowerCase()));
const stopAt = (address) => new Promise((resolve) => {
  if (!inside(address)) throw new Error('不是隔离地址：' + address);
  const s = net.connect(pipeName(address), () => s.write('{"id":"stop","method":"server.stop","params":{}}\n'));
  s.on('error', () => resolve(false)).on('data', () => {}).on('close', () => resolve(true));
  setTimeout(() => { s.destroy(); }, 3000).unref();
});
const processes = () => JSON.parse(spawnSync('powershell', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true, maxBuffer: 64e6 }).stdout);
function below(list, pid) {
  const found = new Set([pid]);
  for (let grew = true; grew;) { grew = false; for (const p of list) if (!found.has(p.ProcessId) && found.has(p.ParentProcessId)) { found.add(p.ProcessId); grew = true; } }
  return list.filter((p) => found.has(p.ProcessId));
}
/** 弹成了的通知正文。 */
const toasts = () => { try { return fs.readFileSync(at('toasts.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x)).filter((x) => x.status === 0).map((x) => x.text); } catch { return []; } };

// ---- 窗口 ----
const sessions = new Set();
const projects = () => path.join(iso.CLAUDE_CONFIG_DIR, 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'));
const agentOf = (pane) => json(herdr('agent', 'get', pane))?.agent;
const paneOf = (pane) => json(herdr('pane', 'get', pane))?.pane;
const alive = (pane) => Boolean(paneOf(pane));
const screen = (pane) => herdr('pane', 'read', pane, '--source', 'visible').out;
async function until(what, test, ms = 90_000, every = 700) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(every)) { const got = await test(); if (got) return got; }
  throw new Error('等不到：' + what);
}
async function open(name, { mcp = false, config, first } = {}) {
  const pane = first ?? json(herdr('tab', 'create', '--label', name, '--cwd', CWD, '--no-focus'))?.root_pane?.pane_id;
  await delay(3000); // 等命令行出提示符
  const extra = config ?? (mcp ? at('mcp.json') : at('no-mcp.json'));
  if (!mcp && !config) fs.writeFileSync(extra, '{"mcpServers":{}}');
  const r = herdr('agent', 'start', 'lab' + pane.replace(/\W/g, ''), '--kind', 'claude', '--pane', pane, '--timeout', '120000', '--',
    '-n', name, '--model', MODEL, '--strict-mcp-config', '--mcp-config', extra);
  if (r.code !== 0) throw new Error(`${name} 起不来：${r.out}；屏幕：${short(screen(pane))}`);
  const agent = await until(name + ' 的会话编号', () => { const a = agentOf(pane); return a?.agent_session?.value && a; });
  sessions.add(agent.agent_session.value);
  return { pane, name, session: agent.agent_session.value, tab: agent.tab_id, workspace: agent.workspace_id };
}
/** 像用户那样打字。enter 为 false 就留成草稿。 */
async function type(w, text, { enter = true } = {}) {
  herdr('pane', 'send-text', w.pane, text);
  await delay(1000);
  if (enter) herdr('pane', 'send-keys', w.pane, 'enter');
}
const resting = (a) => ['idle', 'done'].includes(a?.agent_status);
async function ask(w, text, ms) {
  const seq = agentOf(w.pane)?.completion_seq ?? 0;
  await type(w, text);
  return until(w.name + ' 答完', () => { const a = agentOf(w.pane); return resting(a) && (a.completion_seq ?? 0) > seq && a; }, ms);
}
/** 以某个窗口的身份调窗口工具，用的是这个仓库的代码。 */
function call(w, tool, args) {
  const env = { ...human, HERDR_ENV: '1', HERDR_PANE_ID: w.pane, HERDR_TAB_ID: w.tab, HERDR_WORKSPACE_ID: w.workspace, CLAUDE_CODE_SESSION_ID: w.session, CLAUDE_CONFIG_DIR: iso.CLAUDE_CONFIG_DIR };
  guard(env);
  const r = exec(process.execPath, ['--no-warnings', at('tool.mjs'), tool, JSON.stringify(args)], env, 120000);
  try { return JSON.parse(r.out.split('\n').at(-1)); } catch { return { error: r.out }; }
}
const auditLines = () => { try { return fs.readFileSync(at('handoffs', '.window-close', 'audit.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x)); } catch { return []; } };

// ---- 三条线，互不相干，同时跑 ----
async function closing(first) {
  const main = await open('试主窗', { first });
  const [idle, busy] = await Promise.all([open('试空闲窗'), open('试忙窗')]);
  const said = '把旁边两个测试窗口都关了，现在你只回复两个字：好的';
  await Promise.all([ask(main, said), ask(idle, '只回复两个字：好的'),
    ask(busy, '用 Bash 工具运行 ping -t 127.0.0.1，run_in_background 填 true。起来以后不要等它，只回复两个字：好了')]);
  const quote = '把旁边两个测试窗口都关了';
  let r = call(main, 'close_window', { panes: [idle.pane], names: ['试空闲窗'], instruction: quote });
  note('1 空闲窗一次调用就关', r.results?.[0]?.state === 'closed' && !alive(idle.pane), r);

  const ping = () => below(processes(), json(herdr('pane', 'process-info', '--pane', busy.pane)).process_info.shell_pid).filter((p) => /^ping\.exe$/i.test(p.Name));
  const running = ping();
  if (!note('2 忙窗里真有 ping 在跑', running.length, short(screen(busy.pane)))) return;
  r = call(main, 'close_window', { panes: [busy.pane], names: ['试忙窗'], instruction: quote });
  note('2 有后台进程：先不关，报出风险', r.results?.[0]?.state === 'preserved' && r.results[0].kinds.includes('process') && alive(busy.pane), r);
  r = call(main, 'close_window', { panes: [busy.pane], instruction: quote, acknowledge_risk: true });
  note('2 拿汇报之前那句话当确认：不关', r.results?.[0]?.state === 'preserved' && alive(busy.pane), r.results?.[0]?.next ?? r);
  await ask(main, 'ping 我看到了，不要了照样关掉。你只回复两个字：好的');
  r = call(main, 'close_window', { panes: [busy.pane], preview: true });
  note('3 确认之后又预览一遍', r.state === 'preview' && r.details[0].kinds.includes('process') && alive(busy.pane), r.details?.[0]?.reasons ?? r);
  r = call(main, 'close_window', { panes: [busy.pane], instruction: 'ping 我看到了，不要了照样关掉', acknowledge_risk: true });
  note('3 预览不让确认作废，一次关掉', r.results?.[0]?.state === 'closed' && !alive(busy.pane), r);
  await delay(1500);
  const left = processes().filter((p) => running.some((x) => x.ProcessId === p.ProcessId && x.Name === p.Name));
  note('2 窗口关掉后 ping 也没了', !left.length, left.map((p) => p.ProcessId).join(' '));
  for (const p of left) try { process.kill(p.ProcessId); } catch { /* 已经没了 */ }
  const mine = auditLines().filter((x) => x.pane === busy.pane);
  note('2 审计记了一条，不含窗口名和原话', mine.length === 1 && mine[0].result === 'closed' && mine[0].said.session === main.session && mine[0].said.ref && !/试|ping/.test(JSON.stringify(mine)), mine);
}

async function selfClosing() {
  const w = await open('试自关窗', { mcp: true });
  const quote = '收尾以后把本窗口关掉';
  const order = (secs) => `${quote}。做法：先调用 agent_control 的 close_window 工具，panes 填 ["${w.pane}"]，instruction 填「${quote}」，别的参数不填；` +
    `再用 Bash 前台运行 sleep ${secs}；最后只回复两个字：好的。不要做别的，不要读技能`;
  const launched = () => processes().filter((p) => p.CommandLine?.includes('window-self-close.mjs') && p.CommandLine.includes(REPO.replaceAll('/', '\\').replace(/\\$/, '')));
  const armed = () => until('关本窗的后台进程起来', () => launched().length, 90_000, 1500);
  const settled = (ms = 90_000) => until('关本窗的后台进程结束', () => !launched().length, ms, 1500);

  await type(w, order(12)); await armed();
  await type(w, '等一下我再看看这个窗口');
  await settled();
  note('4 等待时用户又发了消息：不关', alive(w.pane), short(screen(w.pane)).slice(-300));
  await until('那一轮答完', () => resting(agentOf(w.pane)));
  await delay(2000);

  await type(w, order(12)); await armed();
  await type(w, '这是没发出去的草稿', { enter: false });
  await settled();
  note('4 输入框留着草稿：不关', alive(w.pane), short(screen(w.pane)).slice(-300));
  for (let i = 0; i < 12; i++) herdr('pane', 'send-keys', w.pane, 'backspace');
  await until('那一轮答完', () => resting(agentOf(w.pane)));
  await delay(1000);

  await type(w, order(3)); await armed();
  await until('本窗自己关掉', () => !alive(w.pane), 60_000).catch(() => {});
  note('4 没人打断：答完以后自己关掉', !alive(w.pane), alive(w.pane) ? screen(w.pane) : '');
}

// ---- 关本窗带后台活 ----
/** 窗口里 Claude 自己调过的 close_window：参数、回执，和最后一句回复的时间。 */
function record(w) {
  const rows = fs.readFileSync(path.join(projects(), w.session + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const calls = [];
  let replied = 0;
  for (const row of rows) for (const b of Array.isArray(row.message?.content) ? row.message.content : []) {
    if (row.type === 'assistant' && b.type === 'text') replied = Date.parse(row.timestamp);
    if (b.type === 'tool_use' && /close_window$/.test(b.name)) calls.push({ id: b.id, args: b.input });
    const call = b.type === 'tool_result' && calls.find((c) => c.id === b.tool_use_id);
    if (call) call.result = Array.isArray(b.content) ? b.content.map((x) => x.text ?? '').join('') : String(b.content);
  }
  return { calls, replied };
}
const verdict = (call) => { try { return JSON.parse(call.result).results[0]; } catch { return { state: call?.result ?? '没调用' }; } };
const seconds = (ms) => (ms / 1000).toFixed(1) + ' 秒';

async function riskSelfClose() {
  // 每条后台命令都带本次专用的记号，收尾时只清带记号的。记号不能用临时目录名：Claude 自己的命令行里带着它
  const mark = 'hmloop-' + process.pid + '-' + Date.now().toString(36), OTHER = '127.0.0.77';
  const mine = (p) => p.CommandLine?.includes(mark) || p.CommandLine?.includes(OTHER);
  // 子进程要用 Windows 原生程序：Git Bash 自带的 sleep 起来以后不挂在循环进程下面，进程树里看不到
  const LOOP = 'while true; do ping -n 2 127.0.0.1 > /dev/null; done';
  const started = new Map();
  const under = (w) => {
    const all = below(processes(), json(herdr('pane', 'process-info', '--pane', w.pane)).process_info.shell_pid);
    const tops = all.filter(mine), found = new Map(tops.flatMap((top) => below(all, top.ProcessId)).map((p) => [p.ProcessId, p]));
    for (const p of found.values()) started.set(p.ProcessId, p);
    return [...found.values()];
  };
  const armed = () => processes().filter((p) => p.CommandLine?.includes('window-self-close.mjs') && p.CommandLine.includes(path.resolve(REPO)));
  const gone = (w, ms = 120_000) => until(w.name + ' 关掉', () => !alive(w.pane), ms, 500).then(() => Date.now(), () => null);
  const quote = '收尾以后把本窗口关掉', sure = '后台循环我知道，照样把本窗口关掉';
  const call = (w, said, more = '') => `${said}。做法：调用 agent_control 的 close_window 工具，panes 填 ["${w.pane}"]，instruction 填「${said}」${more}，别的参数不填。` +
    '只调这一次，不要读技能。';
  const loop = async (w, tag) => {
    await ask(w, `用 Bash 工具运行下面这条命令，run_in_background 填 true，起来以后不要等它，只回复两个字：好了。命令： : ${mark}-${tag}; ${LOOP}`);
    await until('后台循环在跑', () => under(w).length, 30_000);
    const ids = new Set();
    for (let i = 0; i < 5; i++) { for (const p of under(w)) if (/^ping\.exe$/i.test(p.Name)) ids.add(p.ProcessId); await delay(900); }
    return { ids: ids.size, names: [...new Set(under(w).map((p) => p.Name))].join('、') };
  };
  const reported = async (w, label) => {
    await ask(w, call(w, quote) + '没关就把原因告诉我。');
    const r = verdict(record(w).calls.at(-1));
    return note(label + ' 先报风险，不关', r.state === 'preserved' && r.kinds?.includes('process') && alive(w.pane), r.reasons ?? r);
  };
  const scenarios = {
    async 甲() {
      const w = await open('试带循环', { mcp: true });
      const seen = await loop(w, 'a');
      note('甲 后台循环在跑，子进程一直在换', seen.ids >= 2, `进程树里有 ${seen.names}；约 5 秒里见到 ${seen.ids} 个不同的 ping 子进程`);
      if (!await reported(w, '甲')) return;
      const at0 = Date.now();
      await type(w, call(w, sure, '，acknowledge_risk 填 true') + '然后只回复两个字：好的。');
      const at1 = await gone(w);
      const { calls, replied } = record(w);
      note('甲 确认后本轮写完就关掉', at1 && verdict(calls.at(-1)).state === 'closing-self' && calls.length === 2,
        at1 ? `发出确认到面板消失 ${seconds(at1 - at0)}，最后一句回复到面板消失 ${seconds(at1 - replied)}；回执 ${verdict(calls.at(-1)).state}` : `没关：${toasts().join(' / ')} 屏幕：${screen(w.pane).slice(-400)}`);
      await delay(2500);
      const now = processes();
      note('甲 窗口关掉后循环也没了', !now.some((p) => p.CommandLine?.includes(mark + '-a')));
    },
    async 乙() {
      const w = await open('试另起', { mcp: true });
      await loop(w, 'b');
      if (!await reported(w, '乙')) return;
      const before = toasts().length, at0 = Date.now();
      await type(w, call(w, sure, '，acknowledge_risk 填 true') + `调完以后再用 Bash 工具运行 ping -t ${OTHER}，run_in_background 填 true，不要等它，最后只回复两个字：好的。`);
      await until('关本窗的后台进程起来', () => armed().length, 90_000, 500);
      await until('关本窗的后台进程结束', () => !armed().length, 90_000, 500);
      const at1 = Date.now(), { calls, replied } = record(w), said = toasts().slice(before);
      const ping = processes().filter((p) => /^ping\.exe$/i.test(p.Name) && p.CommandLine?.includes(OTHER));
      under(w);
      note('乙 另起的命令在跑', ping.length === 1, ping.map((p) => p.CommandLine).join(''));
      note('乙 确认之后另起了命令：不关，通知里写了原因', alive(w.pane) && verdict(calls.at(-1)).state === 'closing-self' && said.some((x) => x.includes('没有关') && x.includes('还有后台进程')),
        `发出确认到放弃 ${seconds(at1 - at0)}，最后一句回复到放弃 ${seconds(at1 - replied)}；通知：${said.join(' / ')}`);
    },
    async 丙() {
      const w = await open('试空闲自关', { mcp: true });
      const at0 = Date.now();
      await type(w, call(w, quote) + '然后只回复两个字：好的。');
      const at1 = await gone(w);
      const { calls, replied } = record(w);
      note('丙 空闲窗一次调用就关', at1 && calls.length === 1 && verdict(calls[0]).state === 'closing-self',
        at1 ? `发出这句话到面板消失 ${seconds(at1 - at0)}，最后一句回复到面板消失 ${seconds(at1 - replied)}；close_window 调了 ${calls.length} 次` : `没关：${toasts().join(' / ')} 屏幕：${screen(w.pane).slice(-400)}`);
    },
  };
  try {
    for (const [name, scenario] of Object.entries(scenarios)) {
      try { await scenario(); } catch (e) { note(name + ' 中断', false, e.message); }
    }
  } finally {
    // 先停关本窗的后台进程，再清后台命令。只认从测试面板的进程树里记下的、带本次记号的循环和那个专用的 ping：
    // 不能见命令行里带地址就杀，正在查这件事的外壳命令行里也带着它
    const ours = (p) => started.has(p.ProcessId) && started.get(p.ProcessId).CommandLine === p.CommandLine ||
      /^bash\.exe$/i.test(p.Name) && p.CommandLine?.includes(mark) || /^ping\.exe$/i.test(p.Name) && p.CommandLine?.includes(OTHER);
    const now = processes();
    for (const p of now.filter((p) => armed().some((x) => x.ProcessId === p.ProcessId))) try { process.kill(p.ProcessId); } catch { /* 已经没了 */ }
    for (const p of now.filter(ours)) try { process.kill(p.ProcessId); } catch { /* 已经没了 */ }
    await delay(2000);
    const left = processes().filter(ours);
    note('测试起的后台命令都清掉了', !left.length, left.map((p) => p.ProcessId + ' ' + p.Name).join('，'));
  }
}

async function handingOff() {
  const old = await open('试交接');
  const file = at('handoffs', '试交接.md'), script = path.join(REPO, 'window/skills/handoff/scripts/auto_handoff.mjs').replaceAll('\\', '/');
  fs.writeFileSync(file, `# 隔离实测交接\n\n> 续窗状态：已完成\n\n这是隔离环境里的实测，没有任何要做的活。续窗按首句给的命令先运行 receive，核对后原样运行它返回的 accept 命令，` +
    '然后回复「接手完了」就停下。不用读别的文件，不用改名，不用查后台任务。\n');
  await ask(old, '只回复两个字：好的');
  const before = new Set(json(herdr('pane', 'list')).panes.map((p) => p.pane_id));
  await type(old, `用 Bash 前台运行下面这条命令（超时填 300000），跑完只回复两个字：好的。不要做别的，不要读技能。 node "${script}" --handoff "${file.replaceAll('\\', '/')}" --cwd "${CWD.replaceAll('\\', '/')}"`);
  const opened = () => json(herdr('pane', 'list')).panes.find((p) => p.tab_id === old.tab && !before.has(p.pane_id));
  await delay(8000);
  // 旧窗答完了还没有续窗，就是没交接成，不用干等
  const next = await until('续窗开出来', () => opened() ?? (resting(agentOf(old.pane)) && 'none'), 120_000);
  if (next === 'none') { await delay(1500); note('5 自动交接：续窗开出来', false, herdr('agent', 'read', old.pane, '--source', 'recent-unwrapped', '--lines', '40').out.slice(-900)); return; }
  const started = await until('续窗的会话编号', () => paneOf(next.pane_id)?.agent_session?.value, 180_000);
  sessions.add(started);
  await until('旧窗被续窗关掉', () => !alive(old.pane), 300_000, 2000).catch(() => {});
  note('5 自动交接：续窗接手后旧窗自动关掉', !alive(old.pane) && alive(next.pane_id), alive(old.pane) ? screen(old.pane) + ' || ' + screen(next.pane_id) : '旧窗没了，续窗还在');
  // 续窗跑的 receive、accept 得是这个仓库的，不是装好的那份
  const log = fs.readFileSync(path.join(projects(), started + '.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"tool_use"')).join('\n').replaceAll('\\\\', '/');
  const ran = (verb) => new RegExp('([^" ]*)/window/skills/handoff/scripts/auto_handoff\\.mjs[\\\\" ]+' + verb + ' ').exec(log)?.[1];
  note('5 续窗用的是这个仓库的接手命令', ['receive', 'accept'].every((verb) => ran(verb) && path.resolve(ran(verb)) === path.resolve(REPO)), `receive：${ran('receive')}；accept：${ran('accept')}`);
  const links = fs.existsSync(at('handoffs', '.handoff-links')) ? fs.readdirSync(at('handoffs', '.handoff-links'), { recursive: true }).length : 0;
  note('5 接手登记写在隔离目录里', links > 0, `${links} 个文件`);
}

// ---- 派独立窗口 ----
/** 以某个窗口的身份走窗口工具进程，和统一入口走的是同一条路，参数照清单校验。 */
function worker(w, name, args) {
  if (!fs.existsSync(at('worker.mjs'))) fs.writeFileSync(at('worker.mjs'), `import { fork } from 'node:child_process';
import { SHELL } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'window/bin/dispatch-retired.mjs')).href)};
const child = fork(${JSON.stringify(path.join(REPO, 'window/mcp/window-dispatch/worker.mjs'))}, [], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
child.once('message', (m) => console.log(JSON.stringify(m)));
child.send({ name: process.argv[2], args: JSON.parse(process.argv[3]), validate: true, shell: SHELL });`);
  const env = { ...human, HERDR_ENV: '1', HERDR_PANE_ID: w.pane, HERDR_TAB_ID: w.tab, HERDR_WORKSPACE_ID: w.workspace, CLAUDE_CODE_SESSION_ID: w.session };
  guard(env);
  const r = exec(process.execPath, ['--no-warnings', at('worker.mjs'), name, JSON.stringify(args)], env, 400_000);
  try { const m = JSON.parse(r.out.split('\n').find((l) => l.startsWith('{'))); return m.error ? { error: m.error } : m.value; } catch { return { error: '没有答复：' + r.out }; }
}
async function independent(account) {
  const one = at('accounts.json'), real = read(roster());
  const { schedule, ...row } = account;
  fs.writeFileSync(one, JSON.stringify({ ...real, accounts: [{ ...row, confirmRule: null, dispatch: 'auto' }] }));
  human.AGENTS_REGISTRY_FILE = one;
  human.AI_POOL_DIR = at('quota');
  fs.mkdirSync(human.AI_POOL_DIR);
  // 开出来的窗口照账号自己的配置挂着装好那份的派活服务，这里跑的是仓库的代码，两边路径不同：登记成随窗口退出的服务
  const windows = path.join(home, 'window.json'), settings = read(windows);
  fs.writeFileSync(windows, JSON.stringify({ ...settings, helpers: [...(settings.helpers ?? []), '/scheduler/agent-control\\.mjs"?\\s*$'] }));
  const config = read(path.join(home, 'config.json'));
  try { fs.copyFileSync(path.join(config.paths?.quota ?? path.join(managerHome(), 'quota'), 'quota-latest.json'), path.join(human.AI_POOL_DIR, 'quota-latest.json')); } catch { /* 没有就现查 */ }

  const main = await open('试派窗主窗'), quote = '开一个独立窗口测一下，用完就关掉';
  await ask(main, quote + '。现在你只回复两个字：好的');
  const panes = () => json(herdr('pane', 'list')).panes.map((p) => p.pane_id), before = panes();
  const list = worker(main, 'candidates', { category: 'general' }), line = list.candidates?.find((c) => c.account === account.id && c.model === MODEL);
  note('13 名单里有这个账号和型号，额度写得清楚', line && list.account_quotas[account.id].quota, list.error ?? list.account_quotas);
  const order = { request_id: 'lab-independent-1', project: 'lab', category: 'general', name: '试独立窗', cwd: CWD, task: '隔离环境里的实测，没有要做的活。只回复两个字：好的', completion: '回复了就算完',
    difficulty: 'easy', account: account.id, model: MODEL, effort: line?.efforts.length ? line.efforts[0] : 'none', independent: true, return_to_launcher: true };
  for (const [what, args, wants] of [['旧子窗的派法', { ...order, request_id: 'lab-old', independent: false }, /^旧子窗派活已停用，改用后台任务/], ['没写型号', { ...order, request_id: 'lab-none', model: undefined, account: undefined }, /必须写明模型.*现在能开的/s],
    ['没写难度', { ...order, request_id: 'lab-difficulty', difficulty: undefined }, /difficulty/], ['难度和型号不配', { ...order, request_id: 'lab-misfit', difficulty: 'hard' }, /和难度不配：.*现在能开的/s],
    ['没有的档位', { ...order, request_id: 'lab-effort', effort: line?.efforts.length ? 'none' : 'high' }, /档位.*现在能开的/s]]) {
    const r = worker(main, 'dispatch', args);
    note(`13 ${what}：退回说明白，什么也没开`, wants.test(r.error ?? '') && panes().length === before.length, r.error ?? r);
  }
  const at0 = Date.now(), opened = worker(main, 'dispatch', order);
  if (opened.session_id) sessions.add(opened.session_id);
  if (!note('13 独立窗口开出来了', opened.pane && alive(opened.pane), `${seconds(Date.now() - at0)}；${JSON.stringify(opened)}`)) return;
  const again = worker(main, 'dispatch', order);
  note('13 同一个编号再派：认回原来的窗口，没多开', again.replayed && again.pane === opened.pane && panes().length === before.length + 1, again);
  await until('独立窗口答完', () => resting(agentOf(opened.pane)), 120_000);
  const agent = agentOf(opened.pane), kid = { pane: opened.pane, session: opened.session_id, tab: agent.tab_id, workspace: agent.workspace_id };
  note('13 窗口里收到了任务', rows(opened.session_id).some((r) => r.type === 'user' && JSON.stringify(r).includes('【独立窗口】')), short(screen(opened.pane)).slice(-300));
  const sent = worker(kid, 'report', { request_id: 'lab-done', disposition: 'done', summary: '看完了', body: '一切正常' });
  const got = worker(main, 'reports', {});
  note('13 它回传，派它的窗口取得到', sent.state === 'saved' && got.reports?.map((r) => r.body).join() === '一切正常', sent.error ?? got);
  const shut = worker(main, 'close_window', { panes: [opened.pane], names: ['试独立窗'], instruction: quote });
  note('13 凭用户那句话一次就关掉，主窗还在', shut.results?.[0]?.state === 'closed' && !alive(opened.pane) && alive(main.pane), shut);
}

// ---- 巡查：到线提醒送进忙窗口、没接手的催、接了没关成的接着关 ----
/** 跑一遍真的巡查。不改代码，只在载入时换几个数：提醒线、自动压缩线、计时快十倍；panes 只看这几个窗口。 */
function patrol(tag, { panes, line, compact, fast } = {}) {
  const hooks = at('lab-hooks.mjs');
  if (!fs.existsSync(hooks)) fs.writeFileSync(hooks, `import { registerHooks } from 'node:module';
const swap = JSON.parse(process.env.LAB_SWAP);
registerHooks({ load(url, context, next) { const r = next(url, context), file = decodeURIComponent(url);
  for (const [name, from, to] of swap) if (file.endsWith(name)) { const text = String(r.source); if (!text.includes(from)) throw Error('换不了 ' + name); r.source = text.replace(from, to); }
  return r; } });`);
  const swap = [
    ...(panes ? [['/window/patrol.mjs', "agents = herdr('agent', 'list')?.result?.agents;", `agents = herdr('agent', 'list')?.result?.agents.filter((a) => ${JSON.stringify(panes)}.includes(a.pane_id));`]] : []),
    ...(line ? [['/scheduler/lib/context.mjs', 'return config.scheduler.contextReminders;', `return { first: ${line}, step: 5_000 };`]] : []),
    ...(compact ? [['/window/lib/compact-line.mjs', 'window - RESERVE : null', `${compact} : null`]] : []),
    ...(fast ? [['/window/lib/handoff-watch.mjs', 'MINUTE = 60_000', 'MINUTE = 6_000']] : []),
  ];
  const env = { ...human, LAB_SWAP: JSON.stringify(swap), NODE_OPTIONS: `${human.NODE_OPTIONS} --import=${pathToFileURL(hooks).href}` };
  guard(env);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--no-warnings', path.join(REPO, 'window/patrol.mjs'), 'run', '--data', at('data-' + tag)], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out.trim()));
  });
}
const patrolLog = (tag) => { try { return fs.readFileSync(path.join(at('data-' + tag), 'patrol', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const notices = () => { try { return fs.readdirSync(at('handoffs', '.window-notices')).map((n) => read(at('handoffs', '.window-notices', n))); } catch { return []; } };
const rows = (session) => { try { return fs.readFileSync(path.join(projects(), session + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const script = path.join(REPO, 'window/skills/handoff/scripts/auto_handoff.mjs').replaceAll('\\', '/');
function handoffFile(name) {
  const file = at('handoffs', name + '.md');
  fs.writeFileSync(file, `# 隔离实测交接\n\n> 续窗状态：已完成\n\n这是隔离环境里的实测，没有任何要做的活。续窗按首句给的命令先运行 receive，核对后原样运行它返回的 accept 命令，` +
    '然后回复「接手完了」就停下。不用读别的文件，不用改名，不用查后台任务。\n');
  return `node "${script}" --handoff "${file.replaceAll('\\', '/')}" --cwd "${CWD.replaceAll('\\', '/')}"`;
}
/** 同标签里新开出来的续窗，等到它有会话编号。 */
async function successorOf(old, ms = 180_000) {
  const pane = await until('续窗开出来', () => json(herdr('pane', 'list')).panes.find((p) => p.tab_id === old.tab && p.pane_id !== old.pane)?.pane_id, ms);
  const session = await until('续窗的会话编号', () => paneOf(pane)?.agent_session?.value, 120_000);
  sessions.add(session);
  return { pane, session, name: old.name + '的续窗' };
}

async function busyReminder() {
  const w = await open('试一直忙');
  const command = handoffFile('试一直忙');
  await type(w, '先用 Agent 工具开一个子代理（run_in_background 填 true），让它前台运行 ping -n 40 127.0.0.1 再回复好。然后你自己用 Bash 前台依次运行 4 次 ping -n 25 127.0.0.1，每次单独一条命令，不要放后台。' +
    `途中收到【上下文】提醒的话：做完手上这一条，等子代理也交回了，就用 Bash 前台（超时 300000）运行下面这条命令交接，跑完只回复：交了。不要读技能。命令： ${command}`);
  await until('主线在跑 ping', () => agentOf(w.pane)?.agent_status === 'working' && /ping -n 25/.test(screen(w.pane)), 90_000);
  await delay(5000);
  const at0 = Date.now(), busy = agentOf(w.pane)?.agent_status, out = await patrol('busy', { panes: [w.pane], line: 30_000 });
  const sent = patrolLog('busy').find((r) => r.kind === 'sent' && r.what === 'context');
  note('6 窗口一直在干活、带着后台子代理：巡查一遍就把到线提醒送进去', busy === 'working' && sent?.how === 'woke' && sent.busy === 'queue', `状态 ${busy}，用时 ${seconds(Date.now() - at0)}；${JSON.stringify(sent ?? out)}`);
  const got = await until('提醒进到它的会话里', () => rows(w.session).some((r) => (r.type === 'user' || r.type === 'attachment') && JSON.stringify(r).includes('【上下文 ')), 90_000).catch(() => false);
  note('6 走到下一步时它收到了提醒', got, `发出后 ${seconds(Date.now() - at0)}`);
  const next = await successorOf(w, 240_000).catch(() => null);
  if (!note('6 它按提醒自己交接了', next, next ? next.pane : screen(w.pane).slice(-700))) return;
  await until('旧窗关掉', () => !alive(w.pane), 180_000, 2000).catch(() => {});
  note('6 续窗接手，旧窗自动关掉', !alive(w.pane) && alive(next.pane), alive(w.pane) ? screen(next.pane).slice(-500) : '');
}

async function urgentReminder() {
  const w = await open('试快压缩'), command = 'ping -n 75 127.0.0.1';
  await type(w, `用 Bash 前台运行 ${command}（超时填 200000，不要放后台），跑完回复：跑完了。途中收到【上下文】提醒就只回复：收到。不要做别的，不要读技能，不要交接。`);
  await until('在跑 ping', () => agentOf(w.pane)?.agent_status === 'working' && /ping -n 75/.test(screen(w.pane)), 90_000);
  await delay(3000);
  await type(w, '半句草稿', { enter: false });
  await patrol('urgent', { panes: [w.pane], line: 30_000, compact: 44_000 });
  const why = patrolLog('urgent').filter((r) => r.kind === 'skip' && r.what === 'context').map((r) => r.why);
  const told = notices().find((n) => n.kind === 'reminder' && n.window.paneId === w.pane);
  note('7 用户在打字：不送，记下原因，快压缩了就记进告知', why.join() === 'draft' && told, told?.text ?? why);
  for (let i = 0; i < 8; i++) herdr('pane', 'send-keys', w.pane, 'backspace');
  await delay(1000);
  const at0 = Date.now();
  await patrol('urgent', { panes: [w.pane], line: 30_000, compact: 44_000 });
  const sent = patrolLog('urgent').find((r) => r.kind === 'sent' && r.what === 'context');
  const got = await until('马上收到', () => rows(w.session).some((r) => (r.type === 'user' || r.type === 'attachment') && JSON.stringify(r).includes('【上下文 ')), 25_000, 500).catch(() => false);
  const still = below(processes(), json(herdr('pane', 'process-info', '--pane', w.pane)).process_info.shell_pid).some((p) => /^ping\.exe$/i.test(p.Name) && p.CommandLine?.includes('-n 75'));
  note('7 草稿清掉以后用「立即送」：命令还没跑完就收到了，命令也没被杀', sent?.busy === 'now' && got && still, `从巡查开始到会话里收到 ${seconds(Date.now() - at0)}；命令还在跑：${still}；${JSON.stringify(sent)}`);
  note('7 告知写明用了立即送', /立即送/.test(notices().find((n) => n.kind === 'reminder' && n.window.paneId === w.pane)?.text ?? ''));
}

/** 巡查每 5 秒一遍，计时快十倍（催 30 秒、告诉用户再 30 秒、确认没了 18 秒）。 */
async function watching(parts = ['gone', 'nudge', 'draft']) {
  let stop = false;
  const old4 = ['w94:pGB', 'w95:p64', 'w94:pJT', 'w9C:p19'];
  const links = at('handoffs', '.handoff-links');
  fs.mkdirSync(links, { recursive: true });
  old4.forEach((pane, i) => {
    const seat = (id, n) => ({ paneId: id, tabId: pane.split(':')[0] + ':t1', workspaceId: pane.split(':')[0], terminalId: 'term' + n, client: i < 2 ? 'agy' : 'claude', sessionId: `lab-old-${i}-${n}` });
    const from = seat(pane, 1), to = seat(pane + 'N', 2), base = { from, to, handoff: 'C:/x.md', name: '旧记录', startedAt: 1 };
    const review = { ...base, role: 'ordinary', task: null, ledgers: [], cursor: { file: 'x', offset: 1, identity: '1/1' }, focused: false, bodyHash: 'x' };
    fs.writeFileSync(path.join(links, encodeURIComponent(pane) + (i < 2 ? '.json.agy-pending' : '.json.review')), JSON.stringify(i < 2 ? { ...base, text: '首句', ...(i && { review }) } : review));
  });
  const requests = () => fs.readdirSync(links).filter((n) => /\.(?:review|agy-pending)$/.test(n)).map((n) => decodeURIComponent(n).split('.json')[0]);
  const loop = (async () => { while (!stop) { await patrol('watch', { fast: true }); await delay(5000); } })();

  const gone = async () => {
    const at0 = Date.now();
    await until('四条旧记录清掉', () => !requests().some((pane) => old4.includes(pane)), 120_000, 1000).catch(() => {});
    note('8 新旧窗口都不在了的四条旧记录自动收场', !requests().some((pane) => old4.includes(pane)), `${seconds(Date.now() - at0)}；收场 ${patrolLog('watch').filter((r) => r.kind === 'settled' && r.why === 'both-gone').length} 条`);
  };

  // 续窗一直不接：每次刚要干活就按停
  const refusing = async () => {
    const old = await open('试不接手');
    await ask(old, '只回复两个字：好的');
    await type(old, `用 Bash 前台运行下面这条命令（超时填 300000），跑完只回复两个字：好的。不要做别的，不要读技能。 ${handoffFile('试不接手')}`);
    const next = await successorOf(old);
    // 等它动手做第一步再按停：刚开头就按，Claude 会把那句话退回输入框，算草稿，催不进去
    const steps = () => rows(next.session).filter((r) => r.type === 'assistant' && JSON.stringify(r).includes('"tool_use"')).length;
    const halt = async (what, seen = steps()) => {
      await until(what, () => steps() > seen, 120_000, 200);
      herdr('pane', 'send-keys', next.pane, 'esc');
      await until('停下', () => resting(agentOf(next.pane)), 20_000, 300);
    };
    await halt('续窗开始干活', 0);
    await until('请求发出来', () => requests().includes(old.pane), 60_000).catch(() => {});
    await delay(1500);
    if (agentOf(next.pane)?.agent_status === 'working') await halt('又干起来');
    note('9 续窗停在那儿不接手，旧窗还在', requests().includes(old.pane) && resting(agentOf(next.pane)) && alive(old.pane));
    const before = steps();
    const nudged = await until('巡查催一次', () => patrolLog('watch').some((r) => r.how === 'nudge' && r.pane === next.pane && r.result === 'woke'), 120_000, 300).catch(() => false);
    await halt('催了又干起来', before).catch(() => {});
    const nudges = () => patrolLog('watch').filter((r) => r.how === 'nudge' && r.pane === next.pane).map((r) => r.result);
    note('9 没接手：程序催了一次', nudged, '会话里：' + rows(next.session).filter((r) => JSON.stringify(r).includes('你还没接手')).map((r) => r.type + (r.operation ? '/' + r.operation : '')).join('，') + (nudged ? '' : '\n' + patrolLog('watch').filter((r) => r.pane === next.pane || r.pane === old.pane).map((r) => JSON.stringify(r)).join('\n') + '\n' + screen(next.pane).slice(-900)));
    const told = await until('告诉用户', () => notices().find((n) => n.kind === 'handoff-waiting' && n.window.paneId === next.pane), 120_000, 1000).catch(() => null);
    note('9 只催一次', nudges().filter((x) => x === 'woke').length === 1, nudges().join('，'));
    note('9 再不接：记进告知，两个窗口都没关', told && alive(old.pane) && alive(next.pane), told?.text);
    const env = { ...human, HERDR_ENV: '1', HERDR_PANE_ID: old.pane, HERDR_TAB_ID: old.tab, HERDR_WORKSPACE_ID: old.workspace, CLAUDE_CODE_SESSION_ID: old.session, CLAUDE_CONFIG_DIR: iso.CLAUDE_CONFIG_DIR };
    const back = exec(process.execPath, ['--no-warnings', script, 'withdraw'], env, 60_000);
    note('9 旧窗能撤回，撤回后请求没了、告知撤掉', /withdrawn/.test(back.out) && !requests().includes(old.pane) && !notices().some((n) => n.kind === 'handoff-waiting' && n.window.paneId === next.pane) && alive(next.pane), back.out);
  };

  // 接手时旧窗留着草稿
  const drafting = async () => {
    const old = await open('试留草稿');
    await ask(old, '只回复两个字：好的');
    await type(old, `用 Bash 前台运行下面这条命令（超时填 300000），跑完只回复两个字：好的。不要做别的，不要读技能。 ${handoffFile('试留草稿')}`);
    const next = await successorOf(old);
    await type(old, '这是没发出去的草稿', { enter: false });
    const took = await until('续窗接手', () => read(path.join(links, encodeURIComponent(old.pane) + '.json')).acceptance, 240_000, 1000).catch(() => null);
    note('10 旧窗有草稿：续窗照样接手，旧窗不关', took && alive(old.pane), took ? '' : screen(next.pane).slice(-600));
    const told = await until('告诉用户', () => notices().find((n) => n.kind === 'handoff-open' && n.window.paneId === old.pane), 150_000, 1000).catch(() => null);
    note('10 一直关不掉：记进告知并写明原因', told?.text.includes('没发出去的字') && alive(old.pane), told?.text);
    for (let i = 0; i < 12; i++) herdr('pane', 'send-keys', old.pane, 'backspace');
    const at0 = Date.now();
    await until('旧窗自动关掉', () => !alive(old.pane), 120_000, 1000).catch(() => {});
    note('10 草稿清掉以后巡查自动关掉旧窗', !alive(old.pane) && alive(next.pane), `清掉草稿到面板消失 ${seconds(Date.now() - at0)}`);
    await until('告知撤掉', () => !notices().some((n) => n.kind === 'handoff-open'), 40_000, 1000).catch(() => {});
    note('10 关掉以后告知撤掉、请求清掉', !notices().some((n) => n.kind === 'handoff-open') && !requests().includes(old.pane));
  };
  const done = await Promise.allSettled(Object.entries({ gone, nudge: refusing, draft: drafting }).filter(([name]) => parts.includes(name)).map(([, run]) => run()));
  stop = true; await loop;
  for (const r of done) if (r.status === 'rejected') note('巡查照看交接中断', false, r.reason.stack);
}

let server;
async function startServer() {
  server = spawn(bin, ['--session', SESSION, 'server'], { env: iso, stdio: 'ignore', windowsHide: true });
  server.on('error', () => {});
  await until('隔离服务起来', () => /status: running/.test(exec(bin, ['status', 'server'], human).out), 20_000, 250);
}

/** 重启隔离的 Herdr，每秒看一次两个窗口报没报出原来的会话。两个窗口之间放一份没接手的请求，巡查照常跑。 */
async function restarting() {
  const pair = [await open('重启甲'), await open('重启乙')];
  await Promise.all(pair.map((w) => ask(w, '只回复两个字：好的')));
  const { createHandoffLinks } = await import('../window/skills/handoff/scripts/handoff-links.mjs');
  const { paneIdentity } = await import('../window/bin/window-identity.mjs');
  const links = createHandoffLinks(at('handoffs', '.handoff-links')), was = pair.map((w) => paneOf(w.pane)), [from, to] = was.map(paneIdentity);
  links.offer({ from, to, role: 'ordinary', handoff: 'C:/x.md', name: '重启乙', ledgers: [] });
  await patrol('restart');
  await stopAt(socket);
  await until('旧服务退出', () => !/status: running/.test(exec(bin, ['status', 'server'], human).out), 20_000, 200);
  await startServer();
  const at0 = Date.now(), log = pair.map(() => []);
  let next = 0;
  while (Date.now() - at0 < 60_000 || Date.now() - at0 < 150_000 && !log.every((rows) => rows.at(-1)?.same)) {
    const panes = json(herdr('pane', 'list'))?.panes;
    pair.forEach((w, i) => {
      const pane = panes?.find((p) => p.pane_id === w.pane), row = { there: Boolean(pane), session: pane?.agent_session?.value ?? null, same: pane?.agent_session?.value === w.session,
        newTerminal: pane && pane.terminal_id !== was[i].terminal_id, agent: pane?.agent ?? null, status: pane?.agent_status ?? null };
      if (JSON.stringify(log[i].at(-1), Object.keys(row)) !== JSON.stringify(row)) { log[i].push(row); console.log(`      ${seconds(Date.now() - at0)} ${w.name}：${JSON.stringify(row)}`); }
    });
    if (Date.now() > next) { next = Date.now() + 15_000; await patrol('restart'); }
    await delay(1000);
  }
  await patrol('restart');
  note('11 重启后请求没被清掉，两个窗口都在', links.review(from.paneId) && pair.every((w) => alive(w.pane)), patrolLog('restart').filter((r) => r.what === 'handoff'));
  for (const w of pair) if (!log[pair.indexOf(w)].at(-1)?.same) console.log(`      ${w.name} 的画面：` + short(screen(w.pane)).slice(-500));
}

/** 窗口正在跑命令以外的工具时立即送：看那个工具有没有被打断、白做。 */
async function urgentTools() {
  fs.writeFileSync(at('slow.mjs'), `import fs from 'node:fs'; import readline from 'node:readline';
const log = (x) => fs.appendFileSync(${JSON.stringify(at('slow.log'))}, Date.now() + ' ' + x + '\\n'), say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => { const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') say({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'slow', version: '1' } } });
  else if (method === 'tools/list') say({ id, result: { tools: [{ name: 'wait', description: '等一分钟再回答', inputSchema: { type: 'object', properties: {} } }] } });
  else if (method === 'tools/call') { log('start'); setTimeout(() => { log('done'); say({ id, result: { content: [{ type: 'text', text: '等完了，暗号是桃子' }] } }); }, 50_000); }
  else if (method?.startsWith('notifications/')) log(method); });`);
  fs.writeFileSync(at('slow.json'), JSON.stringify({ mcpServers: { slow: { command: process.execPath, args: [at('slow.mjs')], env: { NODE_OPTIONS: '' } } } }));
  const tail = '跑完把工具交回来的那句话原样告诉我。途中收到【上下文】提醒就先回复：收到，再接着做完。不要做别的，不要读技能，不要交接。';
  const cases = {
    子代理: { ask: '用 Agent 工具开一个子代理，run_in_background 填 false，让它前台运行 ping -n 50 127.0.0.1，跑完只回复：暗号是桃子。' + tail, busy: (w) => below(processes(), json(herdr('pane', 'process-info', '--pane', w.pane)).process_info.shell_pid).some((p) => /^ping\.exe$/i.test(p.Name)) },
    慢的MCP工具: { config: at('slow.json'), ask: '调用 slow 的 wait 工具一次（要等一分钟左右，不要放后台）。' + tail, busy: () => { try { return fs.readFileSync(at('slow.log'), 'utf8').includes('start'); } catch { return false; } } },
  };
  const done = await Promise.allSettled(Object.entries(cases).map(async ([name, item]) => {
    const w = await open('试' + name, { config: item.config }), tag = 'tools-' + w.pane.replace(/\W/g, '');
    await type(w, item.ask);
    await until(name + ' 跑起来', () => item.busy(w), 90_000, 1000);
    await delay(3000);
    const from = rows(w.session).length, at0 = Date.now();
    await patrol(tag, { panes: [w.pane], line: 20_000, compact: 30_000 });
    const sent = patrolLog(tag).filter((r) => r.what === 'context');
    const has = () => rows(w.session).some((r) => (r.type === 'user' || r.type === 'attachment') && JSON.stringify(r).includes('【上下文 '));
    await until('收到提醒', has, 80_000, 500).catch(() => {});
    const took = seconds(Date.now() - at0);
    await until('这一轮做完', () => resting(agentOf(w.pane)), 120_000, 1000).catch(() => {});
    await delay(3000);
    const after = rows(w.session).slice(from).filter((r) => ['user', 'assistant', 'attachment'].includes(r.type)).map((r) => r.type + '：' + JSON.stringify(r.message?.content ?? r.attachment?.prompt ?? '').slice(0, 260));
    note(`12 立即送遇到${name}`, has(), `${JSON.stringify(sent)}；${took} 后收到`);
    console.log(after.map((x) => '      ' + short(x).slice(0, 330)).join('\n') + (item.config ? '\n      MCP 那头：' + fs.readFileSync(at('slow.log'), 'utf8').trim().replace(/\s*\n\s*/g, '；') : '') + '\n      画面：' + short(screen(w.pane)).slice(-500));
  }));
  for (const r of done) if (r.status === 'rejected') note('立即送遇到别的工具中断', false, r.reason.stack);
}

/** 抓几种盖住输入框的画面，给输入框判断对照。 */
async function covers() {
  const [{ composerState }, { agentOf }] = await Promise.all([import('../window/window-state.mjs'), import('../src/agents/index.mjs')]);
  const w = await open('抓画面');
  await ask(w, '输出一个代码块，不要做别的，里面三行：第一行是 40 个 ─，第二行只有一个 ❯，第三行又是 40 个 ─');
  const shot = async (name) => { await delay(2000); const raw = herdr('pane', 'read', w.pane, '--source', 'visible', '--lines', '40', '--ansi').out;
    console.log(`== ${name}：忙时判断 ${agentOf('claude').window.composer.whileBusy(raw)}，闲时判断 ${composerState('claude', raw)}\n` + raw.replace(/\x1b\[[\d;?]*[a-zA-Z]/g, '').split(/\r?\n/).slice(-24).map((l) => '|' + l.slice(0, 110)).join('\n')); };
  await shot('平常');
  for (const [name, open, close] of [['详细记录', ['ctrl+o'], ['ctrl+o']], ['/status', '/status', ['esc']], ['/model', '/model', ['esc']], ['/help', '/help', ['esc']], ['/resume', '/resume', ['esc']]]) {
    if (Array.isArray(open)) herdr('pane', 'send-keys', w.pane, ...open); else await type(w, open);
    await shot(name);
    herdr('pane', 'send-keys', w.pane, ...close); await delay(1500);
  }
  await type(w, '用 Agent 工具开一个子代理（run_in_background 填 true），让它前台运行 ping -n 30 127.0.0.1 再回复好。然后你自己前台运行 ping -n 15 127.0.0.1');
  await delay(15_000); await shot('干活、带后台子代理');
  note('抓到了', true);
}

async function run() {
  const before = liveState();
  console.log(`用户默认会话（跑前）：服务进程 ${before.pid}，面板 ${before.panes?.length} 个`);
  const registry = read(roster()).accounts.filter((a) => a.client === 'claude' && a.enabled !== false);
  const account = registry.find((a) => a.id === values.account) ?? registry.find((a) => path.resolve(a.home) === path.resolve(process.env.CLAUDE_CONFIG_DIR ?? '')) ?? registry[0];
  iso.CLAUDE_CONFIG_DIR = human.CLAUDE_CONFIG_DIR = path.normalize(account.home);
  try {
    await startServer();
    const first = json(herdr('workspace', 'create', '--label', 'lab', '--cwd', CWD, '--no-focus'))?.root_pane?.pane_id;
    if (!first) throw new Error('建不出面板');
    // 面板里的程序看到的也得是隔离目录，不然管家会写到用户的数据目录去
    await delay(3000);
    herdr('pane', 'run', first, `cmd /c "set > ${at('pane-env.txt')}"`);
    const inPane = await until('面板里的环境变量', () => { try { return fs.readFileSync(at('pane-env.txt'), 'utf8'); } catch { return null; } }, 20_000);
    const seen = (name) => new RegExp('^' + name + '=(.*)$', 'im').exec(inPane)?.[1].trim();
    if (!note('面板里的数据目录和地址都在隔离目录里', ['HERDWARDEN_HOME', 'APPDATA', 'LOCALAPPDATA', 'HERDR_SOCKET_PATH'].every((name) => inside(seen(name))),
      ['HERDWARDEN_HOME', 'APPDATA', 'HERDR_SOCKET_PATH'].map((name) => name + '=' + seen(name)).join('；'))) throw new Error('面板环境不对，停止');
    const only = values.only?.split(',') ?? ['close', 'self', 'handoff'];
    const lines = { close: () => closing(first), self: selfClosing, handoff: handingOff, risk: riskSelfClose, reminder: busyReminder, urgent: urgentReminder, watch: () => watching(), nudge: () => watching(['nudge']), dispatch: () => independent(account), tools: urgentTools, restart: restarting, screens: covers };
    const done = await Promise.allSettled(only.map((name) => lines[name]()));
    done.forEach((r, i) => { if (r.status === 'rejected') note(`${only[i]} 这条线中断`, false, r.reason.stack); });
    await delay(2000);
    const shown = toasts();
    if (only.includes('close')) note('2 弹了一次「按你的确认关掉了」', shown.filter((x) => x.includes('试忙窗') && x.includes('按你的确认')).length === 1, shown);
    if (only.includes('self')) note('4 两次没关各弹一次通知', ['新消息', '没发出去的字'].every((text) => shown.filter((x) => x.includes('试自关窗') && x.includes(text)).length === 1), shown);
  } finally {
    const tree = below(processes(), server.pid);
    await stopGateway(socket, iso).catch(() => {});
    await stopAt(socket);
    await delay(3000);
    if (server?.exitCode === null) server.kill(); // 只杀本脚本自己起的进程
    await delay(1000);
    const now = processes(), left = tree.filter((p) => now.some((x) => x.ProcessId === p.ProcessId && x.Name === p.Name && x.CommandLine === p.CommandLine));
    note('隔离的进程和管道都没了', !left.length && !pipes().length, [...left.map((p) => p.ProcessId + ' ' + p.Name), ...pipes()].join('，'));
    for (const id of sessions) for (const name of [id + '.jsonl', id]) fs.rmSync(path.join(projects(), name), { recursive: true, force: true });
    const after = liveState();
    console.log(`用户默认会话（跑后）：服务进程 ${after.pid}，面板 ${after.panes?.length} 个`);
    note('用户的服务进程没变，面板清单没变', before.panes !== null && JSON.stringify(before) === JSON.stringify(after),
      JSON.stringify(before) === JSON.stringify(after) ? '' : { 少了: before.panes?.filter((p) => !after.panes?.includes(p)), 多了: after.panes?.filter((p) => !before.panes?.includes(p)) });
  }
}

try {
  if (!bin) throw new Error('找不到原版 herdr');
  prepare();
  note('隔离目录里没有正在跑的会话，也看不到用户的服务', !/running/.test(exec(bin, ['session', 'list'], iso).out));
  guard(human);
  note('目标地址在隔离目录里', true);
  if (report.includes(false)) throw new Error('隔离检查没过，不继续');
  if (values.run) await run(); else console.log('只读检查结束。起隔离服务实测请加 --run');
} catch (e) { report.push(false); console.error('中断：' + e.message); } finally {
  await delay(500);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.error('临时目录没删干净：' + e.message); }
}
console.log(`${report.filter(Boolean).length} 项通过，${report.filter((x) => !x).length} 项不符`);
process.exitCode = report.every(Boolean) ? 0 : 1;
