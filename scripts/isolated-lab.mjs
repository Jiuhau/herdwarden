// 用真实 Herdr 做隔离实测。默认只做只读检查；加 --run 才起隔离服务并执行写操作。
// 只给人手动在真实环境里跑：用的是真的 Herdr 程序，还会读一次用户默认会话。不进任何自动测试和走查；带着测试总闸（src/write-guard.mjs）启动会直接退出。
// 隔离靠把 APPDATA 指到临时目录：Herdr 的会话、配置和通信地址全在那里面，看不到用户正在用的服务。
// 每次写操作前都用同样的环境查一次目标地址，不在隔离目录里就停。
// 用户的默认会话只在跑前跑后各读一次面板清单，用来确认没有变化。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureShim } from '../src/build-shim.mjs';
import { gatewayFor, realHerdr } from '../src/channel.mjs';
import { managedEnv } from '../src/env.mjs';
import { pipeName } from '../src/gateway.mjs';
import { ensureGateway, stopGateway } from '../src/supervisor.mjs';
import { inTest } from '../src/write-guard.mjs';

if (inTest()) { console.error('这个脚本用真的 Herdr，只能由人手动跑，不能放进测试和走查里'); process.exit(2); }

const SESSION = 'hmgw', OTHER = 'hmgw2';
const live = realHerdr(); // 用户正在用的，只读
const bin = live.bin;
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-lab-')));
const inside = (p) => Boolean(p) && path.resolve(p).toLowerCase().startsWith(root.toLowerCase() + path.sep);

const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|AGENT_TASK_ID$|APPDATA$|LOCALAPPDATA$)/i.test(k)));
const iso = { ...clean, APPDATA: path.join(root, 'Roaming'), LOCALAPPDATA: path.join(root, 'Local'), HERDWARDEN_HOME: path.join(root, 'manager') };
for (const dir of [iso.APPDATA, iso.LOCALAPPDATA]) fs.mkdirSync(dir);
const socketOf = (session) => path.join(iso.APPDATA, 'herdr', 'sessions', session, 'herdr.sock');
const real = socketOf(SESSION), at = gatewayFor(real, iso);
const human = { ...iso, HERDR_SOCKET_PATH: real, HERDR_BIN_PATH: bin };
const ai = { ...human, ...managedEnv(human).set };

const exec = (file, args, env, timeout = 20000) => {
  const r = spawnSync(file, args, { env, encoding: 'utf8', windowsHide: true, timeout, input: '' });
  return { code: r.status, out: ((r.stdout ?? '') + (r.stderr ?? '')).trim() };
};
// 人直连、AI 用原版程序经网关、同上但带 --session、AI 用薄命令
const ways = {
  human: { file: bin, pre: [], env: human },
  gateway: { file: bin, pre: [], env: { ...human, HERDR_SOCKET_PATH: at.socket } },
  session: { file: bin, pre: ['--session', SESSION], env: { ...human, HERDR_SOCKET_PATH: at.socket } },
  shim: { file: ai.HERDR_BIN_PATH, pre: [], env: ai },
};
const target = (pre, env) => /socket:\s*(.+)/.exec(exec(bin, [...pre, 'status', 'server'], env).out)?.[1].trim();
function herdr(way, ...args) {
  const { file, pre, env } = ways[way], socket = target(pre, env);
  if (!inside(socket) || !inside(env.APPDATA)) throw new Error(`目标不在隔离目录，停止：${socket}`);
  return exec(file, [...pre, ...args], env);
}
const json = (r) => { try { return JSON.parse(r.out).result; } catch { return null; } };
const logs = () => { try { return fs.readFileSync(at.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
const report = [];
const short = (s) => String(s).replaceAll(root, '<隔离目录>').trim().slice(0, 420);
const note = (name, ok, detail = '') => { report.push(ok); console.log(`${ok ? '通过' : '不符'}  ${name}${detail ? '\n      ' + short(detail) : ''}`); };
const seen = (name, detail) => console.log(`记录  ${name}\n      ${short(detail)}`);

function liveState() {
  const panes = json(exec(bin, ['pane', 'list'], live.env))?.panes.map((p) => p.pane_id).sort() ?? null;
  return { pid: fs.readFileSync(live.socket, 'utf8').split(':')[0], panes };
}
/** 隔离目录里现在有哪些通信管道，谁在上面。 */
const pipes = () => fs.readdirSync('\\\\.\\pipe\\').filter((p) => p.toLowerCase().includes(root.toLowerCase())).map((p) => p.slice(p.toLowerCase().indexOf(root.toLowerCase()) + root.length + 1));
/** 只给隔离目录里的地址发停止。 */
const stopAt = (address) => new Promise((resolve) => {
  if (!inside(address)) throw new Error('不是隔离地址：' + address);
  const s = net.connect(pipeName(address), () => s.write('{"id":"stop","method":"server.stop","params":{}}\n'));
  s.on('error', () => resolve(false)).on('data', () => {}).on('close', () => resolve(true));
  setTimeout(() => { s.destroy(); }, 3000).unref();
});
async function startServer(session) {
  const child = spawn(bin, ['--session', session, 'server'], { env: iso, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  const env = { ...iso, HERDR_SOCKET_PATH: socketOf(session) };
  for (let i = 0; i < 60 && !/status: running/.test(exec(bin, ['status', 'server'], env).out); i++) await delay(250);
  return child;
}

async function run() {
  const before = liveState();
  console.log(`用户默认会话（跑前）：服务进程 ${before.pid}，面板 ${before.panes?.length} 个：${before.panes?.join(' ')}`);
  const children = [];
  try {
    children.push(await startServer(SESSION));
    await ensureGateway({ socket: real, bin }, { env: iso });
    const paneIds = () => json(herdr('human', 'pane', 'list'))?.panes.map((p) => p.pane_id) ?? [];

    const made = json(herdr('human', 'workspace', 'create', '--label', 'lab', '--no-focus'));
    const pane = made?.root_pane?.pane_id, tab = made?.tab?.tab_id;
    note('人直连：建工作区', Boolean(pane && tab), `${pane} ${tab}`);
    if (!pane) throw new Error('建不出面板，后面没法测');
    const split = () => json(herdr('human', 'pane', 'split', pane, '--direction', 'right', '--no-focus'))?.pane?.pane_id;

    // —— 分流
    const a = split();
    let r = herdr('gateway', 'pane', 'close', a);
    note('关窗命令经网关：被拒绝，窗还在', r.code === 1 && /gateway_denied/.test(r.out) && paneIds().includes(a), r.out);
    r = herdr('human', 'pane', 'close', a);
    note('同一条关窗命令人直连：照常关掉', r.code === 0 && !paneIds().includes(a));
    const b = split();
    herdr('session', 'pane', 'close', b);
    note('原版程序带 --session：绕过网关，窗被关（预期会绕过）', !paneIds().includes(b));
    for (const args of [['pane', 'send-text', pane, 'x'], ['pane', 'run', pane, 'echo x'], ['pane', 'split', pane, '--direction', 'right'], ['tab', 'create'], ['server', 'reload-config']]) {
      const count = paneIds().join(' ');
      r = herdr('gateway', ...args);
      const now = paneIds().join(' '), ok = r.code === 1 && /gateway_denied/.test(r.out) && now === count;
      note(`经网关拒绝：${args.slice(0, 2).join(' ')}`, ok, ok ? '' : `退出码 ${r.code}，面板 ${count} → ${now}；${r.out}`);
    }

    let mark = logs().length;
    r = herdr('gateway', 'server', 'stop');
    await delay(1500);
    note('经网关拒绝：server stop，服务还在', logs().slice(mark).some((e) => e.event === 'denied' && e.method === 'server.stop') && paneIds().includes(pane),
      `原版命令行的退出码是 ${r.code}，输出：${r.out || '（空）'}`);

    // —— 状态上报、命名、订阅
    const d = split(); // 上报用单独的面板，用完关掉，免得会话恢复时去续开这个假编号
    r = herdr('gateway', 'pane', 'report-agent-session', d, '--source', 'herdr:claude', '--agent', 'claude', '--seq', String(Date.now()), '--agent-session-id', '00000000-0000-4000-8000-000000000000');
    note('状态上报经网关，直连能看到', r.code === 0 && /00000000-0000-4000-8000-000000000000/.test(herdr('human', 'pane', 'get', d).out), r.out);
    herdr('human', 'pane', 'close', d);
    r = herdr('gateway', 'tab', 'rename', tab, '网关命名');
    note('命名经网关，直连能看到新名字', r.code === 0 && /网关命名/.test(herdr('human', 'tab', 'list').out));
    let feed = '', closed = false;
    const s = net.connect(pipeName(at.socket), () => s.write('{"id":"s","method":"events.subscribe","params":{"subscriptions":[{"type":"tab.renamed"}]}}\n'));
    s.on('data', (d) => { feed += d; }).on('error', () => {}).on('close', () => { closed = true; });
    await delay(30000);
    herdr('human', 'tab', 'rename', tab, '第二次');
    await delay(1000);
    note('真实订阅经网关空闲 30 秒后仍收到事件', !closed && /第二次/.test(feed), feed.split('\n').slice(0, 2).join(' ⏎ '));
    s.destroy();

    // —— 薄命令
    r = herdr('shim', 'pane', 'list');
    note('薄命令放行查询', r.code === 0 && json(r)?.panes.some((p) => p.pane_id === pane));
    for (const args of [['pane', 'list', '--session', SESSION], ['--machine', 'x', 'pane', 'list'], ['--remote', 'x'], ['session', 'stop', SESSION], ['session', 'delete', SESSION], ['update'], ['server', 'stop'], []]) {
      r = herdr('shim', ...args);
      note(`薄命令拦住：herdr ${args.join(' ') || '（不带参数）'}`, r.code === 1 && /manager_denied/.test(r.out), /manager_denied/.test(r.out) ? '' : r.out);
    }
    r = herdr('shim', 'pane', 'close', pane);
    note('薄命令敲关窗：由网关拒绝', r.code === 1 && /gateway_denied/.test(r.out) && paneIds().includes(pane));

    // —— 放行通道：在 AI 环境里跑一个管家脚本，关掉隔离会话里的面板
    const c = split(), script = path.join(root, 'manager-script.mjs');
    fs.writeFileSync(script, `import { spawnSync } from 'node:child_process';
import { realHerdr } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../src/channel.mjs', import.meta.url))).href)};
const h = realHerdr();
if (h.socket !== ${JSON.stringify(real)}) { console.error('地址不对，不执行：' + h.socket); process.exit(3); }
const r = spawnSync(h.bin, ['pane', 'close', process.argv[2]], { env: h.env, encoding: 'utf8', windowsHide: true });
console.log(r.stdout + r.stderr); process.exit(r.status);`);
    r = exec(process.execPath, [script, c], ai);
    note('放行通道：AI 环境里的管家脚本真的关掉面板', r.code === 0 && Boolean(c) && !paneIds().includes(c), r.code ? r.out : '');

    // —— 用原版程序看哪些会绕过网关
    children.push(await startServer(OTHER));
    const listed = JSON.parse(exec(bin, ['session', 'list', '--json'], ways.gateway.env).out || '{}');
    const paths = (listed.sessions ?? listed).map?.((x) => x.socket_path ?? x.socket ?? x.session_dir ?? x.directory) ?? [];
    if (!paths.length || !paths.every(inside)) throw new Error('会话清单不全在隔离目录，停止：' + paths.join(' '));
    mark = logs().length;
    r = exec(bin, ['session', 'stop', OTHER], ways.gateway.env);
    await delay(1500);
    const stopped = !/status: running/.test(exec(bin, ['status', 'server'], { ...iso, HERDR_SOCKET_PATH: socketOf(OTHER) }).out);
    seen('原版 session stop（地址指向网关）', `退出码 ${r.code}，会话${stopped ? '已停' : '没停'}，网关${logs().length === mark ? '没有收到' : '收到了'}；${r.out}`);
    mark = logs().length;
    r = exec(bin, ['session', 'delete', OTHER], ways.gateway.env);
    seen('原版 session delete（地址指向网关）', `退出码 ${r.code}，目录${fs.existsSync(path.dirname(socketOf(OTHER))) ? '还在' : '已删'}，网关${logs().length === mark ? '没有收到' : '收到了'}；${r.out}`);
    mark = logs().length;
    r = exec(bin, ['--machine', 'lab-none', 'pane', 'list'], ways.gateway.env);
    seen('原版 --machine（不存在的机器）', `退出码 ${r.code}，网关${logs().length === mark ? '没有收到' : '收到了'}；${r.out}`);

    // --remote 会调 ssh：放一个只记录参数的假 ssh 在最前面，不真连任何机器
    const ssh = path.join(root, 'fake-ssh'), sshLog = path.join(root, 'ssh.txt');
    fs.mkdirSync(ssh);
    fs.copyFileSync(path.join(ensureShim(), 'herdr.exe'), path.join(ssh, 'ssh.exe'));
    fs.writeFileSync(path.join(root, 'ssh.mjs'), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(sshLog)}, JSON.stringify(process.argv.slice(2)) + '\\n'); process.exit(255);`);
    fs.writeFileSync(path.join(ssh, 'ssh.launch'), `${process.execPath}\r\n${path.join(root, 'ssh.mjs')}\r\n`);
    mark = logs().length;
    r = exec(bin, ['--remote', 'lab.invalid'], { ...ways.gateway.env, PATH: `${ssh};${iso.PATH ?? iso.Path}` }, 10000);
    seen('原版 --remote（假 ssh）', `退出码 ${r.code}，ssh ${fs.existsSync(sshLog) ? '被调用 ' + fs.readFileSync(sshLog, 'utf8').split('\n')[0] : '没被调用'}，网关${logs().length === mark ? '没有收到' : '收到了'}；${r.out}`);
    seen('原版 update 的帮助（没有真执行）', exec(bin, ['update', '--help'], ways.gateway.env).out.split('Are you an AI')[0]);

    // —— 在隔离面板里：注入了什么变量，界面误用网关地址会怎样
    const inPane = async (name, lines, wait) => {
      const file = path.join(root, name + '.cmd');
      fs.writeFileSync(file, ['@echo off', ...lines, ''].join('\r\n'));
      const id = json(herdr('human', 'tab', 'create', '--label', name, '--no-focus'))?.root_pane?.pane_id; // 单独一个标签，画面够宽
      await delay(2500); // 等 shell 出提示符
      herdr('human', 'pane', 'run', id, `cmd /c ${file}`);
      await delay(wait);
      const screen = herdr('human', 'pane', 'read', id, '--source', 'visible').out;
      return { id, screen };
    };
    const envFile = path.join(root, 'pane-env.txt');
    await inPane('env', [`set HERDR_ > "${envFile}"`], 4000);
    const injected = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
    note('Herdr 建面板时注入自己的真地址', injected.toLowerCase().includes('herdr_socket_path=' + real.toLowerCase()), injected.replaceAll('\r\n', '；'));

    const bare = ['set HERDR_ENV=', `set "HERDR_SOCKET_PATH=${at.socket}"`, `"${bin}"`, `echo %ERRORLEVEL% > "${path.join(root, 'ui-exit.txt')}"`];
    const exited = () => { try { return '已退出，退出码 ' + fs.readFileSync(path.join(root, 'ui-exit.txt'), 'utf8').trim(); } catch { return '还开着'; } };
    mark = logs().length;
    let had = pipes();
    let ui = await inPane('ui-gateway-on', bare, 15000);
    seen('网关开着，直接运行 herdr（地址是网关的）', `新出现的管道：${pipes().filter((p) => !had.includes(p)).join('，') || '没有'}；网关收到：${logs().slice(mark).map((e) => `${e.event}:${e.method ?? ''}`).join(' ') || '没有'}；界面${exited()}；屏幕：${ui.screen.replace(/\s+/g, ' ')}`);
    herdr('human', 'pane', 'close', ui.id);
    fs.rmSync(path.join(root, 'ui-exit.txt'), { force: true });
    await delay(1000);

    await stopGateway(real, iso);
    r = herdr('human', 'pane', 'list');
    note('网关停了，人直连不受影响', r.code === 0);
    r = exec(ways.gateway.file, ['pane', 'close', pane], ways.gateway.env);
    note('网关停了，原版程序经网关地址关窗：报错，窗还在', r.code !== 0 && paneIds().includes(pane), r.out);
    r = exec(ai.HERDR_BIN_PATH, ['pane', 'close', pane], ai);
    note('网关停了，薄命令关窗：报错，窗还在', r.code === 1 && /manager_gateway_unavailable/.test(r.out) && paneIds().includes(pane), r.out);
    had = pipes();
    ui = await inPane('ui-gateway-off', bare, 8000);
    const fresh = pipes().filter((p) => !had.includes(p));
    seen('网关停着，直接运行 herdr（地址是网关的）', `新出现的管道：${fresh.join('，') || '没有'}；界面${exited()}；屏幕：${ui.screen.replace(/\s+/g, ' ')}`);
    if (fresh.length) {
      const e = await ensureGateway({ socket: real, bin }, { env: iso, timeout: 4000 }).then(() => '网关还能启动', (x) => '网关启动不了：' + x.message);
      const list = json(exec(bin, ['pane', 'list'], ways.gateway.env))?.panes?.map((p) => p.pane_id);
      seen('这时再拉起网关', `${e}；经网关地址看到的面板：${list?.join(' ') ?? '看不到'}`);
      await stopGateway(real, iso);
      r = exec(ai.HERDR_BIN_PATH, ['pane', 'list'], ai);
      note('地址被另起的服务占着时，薄命令认得出来并拒绝', r.code === 1 && /不是网关/.test(r.out), r.out);
    }
    herdr('human', 'pane', 'close', ui.id);
    await stopAt(at.socket); // 要是另起了一个服务，它就在网关地址上，停掉
  } finally {
    await stopGateway(real, iso).catch(() => {});
    for (const address of [at.socket, socketOf(OTHER), real]) await stopAt(address);
    await delay(2000);
    for (const child of children) if (child.exitCode === null) child.kill(); // 只杀本脚本自己起的进程
    await delay(500);
    note('隔离目录里的管道全部消失', pipes().length === 0, pipes().join('，'));
    const after = liveState();
    const gone = before.panes?.filter((p) => !after.panes?.includes(p)) ?? [], added = after.panes?.filter((p) => !before.panes?.includes(p)) ?? [];
    console.log(`用户默认会话（跑后）：服务进程 ${after.pid}，面板 ${after.panes?.length} 个；少了：${gone.join(' ') || '无'}；多了：${added.join(' ') || '无'}`);
    note('用户的服务进程没变，面板清单没变', before.pid === after.pid && before.panes !== null && !gone.length && !added.length);
  }
}

try {
  if (!bin) throw new Error('找不到原版 herdr');
  note('隔离目录里没有正在跑的会话，也看不到用户的服务', !/running/.test(exec(bin, ['session', 'list'], iso).out));
  note('只设地址变量时用该地址', target([], ways.gateway.env)?.toLowerCase() === at.socket.toLowerCase());
  note('带 --session 时地址变量失效', target(['--session', SESSION], ways.gateway.env)?.toLowerCase() === real.toLowerCase());
  if (report.includes(false)) throw new Error('隔离检查没过，不继续');
  if (process.argv.includes('--run')) await run();
  else console.log('只读检查结束。起隔离服务实测请加 --run');
} catch (e) { report.push(false); console.error('中断：' + e.message); } finally {
  await delay(500);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch (e) { console.error('临时目录没删干净：' + e.message); }
}
console.log(`${report.filter(Boolean).length} 项通过，${report.filter((x) => !x).length} 项不符`);
process.exitCode = report.every(Boolean) ? 0 : 1;
