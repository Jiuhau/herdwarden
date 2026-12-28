// 网关的启动和看护。
//
// 每个 Herdr 地址一个看护进程，看护进程再开网关进程，网关意外退出就重新拉起。
// 看护进程占住控制管道，占得住才算数，所以同一时间只有一个。
// Herdr 重启不用处理：网关每条请求都是新连接，Herdr 回来就能接上。
//
// 看护和网关带着自己启动时那一版的记号。和装着的不一样时，手上没有请求就换成新的，有就先不换、记进日志，
// 下次有 AI 启动时再试。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BUILD } from './build.mjs';
import { INSTALL, gatewayFor } from './channel.mjs';
import { pipeName } from './gateway.mjs';
import { fileLog } from './log.mjs';
import { FLAG, SWITCH } from './write-guard.mjs';

const WORKER = path.join(INSTALL, 'bin', 'herdr-gateway.mjs');
const DAEMON = path.join(INSTALL, 'bin', 'herdr-gatewayd.mjs');

/** 看护在，但权限不够问不到它：它是用管理员身份开的，这边不是。这种错带着系统给的 code。 */
export const denied = (e) => ['EPERM', 'EACCES'].includes(e?.code);

/** 问看护进程一句话。没在运行返回 null，连不上的其他原因抛错：那是有东西在，不能当没有另起一个。 */
function ask(control, word) {
  return new Promise((resolve, reject) => {
    let text = '';
    const s = net.connect(pipeName(control), () => s.write(word + '\n'));
    s.setTimeout(3000, () => s.destroy(new Error('看护进程没有回应')));
    s.on('data', (d) => { text += d; });
    s.on('error', (e) => (e.code === 'ENOENT' ? resolve(null)
      : reject(denied(e) ? Object.assign(new Error('网关在跑，但问不到它：权限不够，它是用管理员身份开的'), { code: e.code }) : e)));
    s.on('close', () => { try { resolve(JSON.parse(text)); } catch { resolve(null); } });
  });
}

export const gatewayStatus = (upstream, env) => ask(gatewayFor(upstream, env).control, 'status');

/** 停掉看护和网关，等它们真的退出。 */
export async function stopGateway(upstream, env) {
  const { control } = gatewayFor(upstream, env);
  const last = await ask(control, 'stop');
  for (let i = 0; last && i < 100 && await ask(control, 'status').catch(() => true); i++) await delay(50);
  return last;
}

/** 看护进程本体。已经有一个在看护时返回 null。 */
export async function supervise(upstream, { env = process.env, minDelay = 200, maxDelay = 30_000, stable = 60_000, onStop = () => {} } = {}) {
  const at = gatewayFor(upstream, env), log = fileLog(at.log);
  const state = { pid: process.pid, build: BUILD?.id ?? null, worker: null, ready: false, restarts: 0, problem: null, upstream, gateway: at.socket };
  let worker = null, timer = null, stopping = false, wait = minDelay, asking = null;

  const control = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', (d) => {
      const word = d.toString().trim();
      if (word === 'retire') { retire(() => s.destroyed || s.readableEnded).then((active) => s.end(JSON.stringify({ ...state, active }) + '\n')); return; }
      s.end(JSON.stringify(state) + '\n');
      if (word === 'stop') stop();
    });
  });
  try {
    await new Promise((resolve, reject) => control.once('error', reject).listen(pipeName(at.control), resolve));
  } catch (e) { if (e.code === 'EADDRINUSE') return null; throw e; }

  function start() {
    const begun = Date.now();
    worker = spawn(process.execPath, [WORKER, '--listen', at.socket, '--upstream', upstream, '--log', at.log],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    state.worker = worker.pid ?? null;
    const self = worker;
    worker.on('message', (m) => {
      if (self !== worker) return;
      if (m === 'ready') Object.assign(state, { ready: true, problem: null });
      if (m && typeof m === 'object' && 'retire' in m) retired(m.retire);
    });
    let ended = false; // 起不来只有 error，正常退出只有 exit；主动断开过通道后 close 不一定来
    const onEnd = (code) => {
      if (ended) return;
      ended = true;
      Object.assign(state, { ready: false, worker: null, problem: code === 3 ? '网关地址被别的程序占着，多半是有人直接运行 herdr 另起了一个服务，要先把它停掉' : `网关进程退出了（${code}）` });
      if (stopping) return finish();
      if (Date.now() - begun > stable) wait = minDelay;
      state.restarts++;
      log({ event: 'worker_exited', code, retry_ms: wait });
      timer = setTimeout(start, wait);
      wait = Math.min(wait * 2, maxDelay);
    };
    worker.once('exit', onEnd);
    worker.on('error', (e) => { if (worker.pid === undefined) onEnd(e.code); });
  }
  function finish() { control.close(); log({ event: 'supervisor_stopped' }); onStop(); }
  function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    if (state.worker) worker.disconnect(); else finish(); // 网关发现看护断开就自己退
  }
  /** 网关已经不接请求了，却没人来接替：重新拉起一个，不能让它占着位置不干活。 */
  function revive() {
    if (stopping) return;
    Object.assign(state, { ready: false, problem: '网关让位没让成，正在重新拉起' });
    log({ event: 'retire_abandoned' });
    worker.disconnect();
  }
  /** 网关答了手上还有几个请求。答 0 的已经不接请求了，来晚了没人等也得处理。 */
  function retired(active) {
    state.problem = null;
    if (asking) asking(active); else if (active === 0) revive();
  }
  /** 问网关能不能让位。0 是已经不接请求了，null 是 2 秒没答（晚到的回话由 retired 处理）。 */
  const askWorker = () => new Promise((resolve) => {
    const done = (value) => { clearTimeout(limit); asking = null; resolve(value); };
    const limit = setTimeout(() => { state.problem = '网关 2 秒没回话，可能卡住了'; done(null); }, 2000);
    asking = done;
    try { worker.send('retire'); } catch { done(null); }
  });
  let retiring = null;
  /** 让位给新版，返回手上还有几个请求。gone 说来换新的那一方还在不在：走了就没人起新的，不能停。 */
  async function retire(gone) {
    if (stopping) return 0;
    if (!state.ready) { if (!gone()) stop(); return 0; } // 没在接请求
    const active = await (retiring ??= askWorker().finally(() => { retiring = null; }));
    if (active === 0 && !stopping) { if (gone()) revive(); else stop(); }
    return active;
  }
  start();
  return { state, stop };
}

/**
 * 在当前进程组之外启动看护进程。
 * 后台任务和 Herdr 面板都会在结束时清掉整组进程，网关是大家共用的，不能跟着没，所以请系统的 WMI 代为启动。
 */
function launchDaemon(upstream, env, daemon = DAEMON) {
  const quote = (s) => `"${s}"`;
  const command = [process.execPath, daemon, 'supervise', '--upstream', upstream, '--home', path.dirname(path.dirname(gatewayFor(upstream, env).dir)),
    ...(process.env[SWITCH] ? [FLAG] : [])].map(quote).join(' ');
  const script = `$ErrorActionPreference='Stop'
$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0;CreateFlags=[uint32]8}
exit (Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:HM_COMMAND;ProcessStartupInformation=$s}).ReturnValue`;
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env, PSModulePath: undefined, HM_COMMAND: command },
    });
    let text = '';
    child.stderr.on('data', (d) => { text += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`系统没能启动网关看护（${code}）${text.trim().slice(0, 200)}`))));
  });
}

// 这几种查询本来就会等很久，别的查询一答就完
const WAITS = /subscribe|wait/;
/**
 * 早先的看护不会报手上有几个请求，从它的日志里数：转出去了、还没有下文的。日志读不了返回 null。
 * 早先的网关在对方先断开时会漏记下文，所以一分钟前的查询不算，它们早就不在路上了。写操作和要等的那几种一直算。
 */
export function openRequests(log, now = Date.now()) {
  let text;
  try { text = fs.readFileSync(log, 'utf8'); } catch { return null; }
  try { text = fs.readFileSync(log + '.1', 'utf8') + text; } catch {} // 满 5 MB 换下来的那份
  const open = new Map();
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.event === 'started') open.clear(); // 编号从头计
    else if (row.event === 'forwarded') open.set(row.conn, row);
    else if (['finished', 'failed', 'client_closed'].includes(row.event)) open.delete(row.conn);
  }
  return [...open.values()].filter((row) => !(row.category === 'query' && !WAITS.test(row.method) && now - Date.parse(row.time) > 60_000)).length;
}

/** 让正在跑的那份停下。返回 0 是停了，否则是还有几个请求（null 是数不出来）。 */
async function retireGateway(upstream, env) {
  const at = gatewayFor(upstream, env), answer = await ask(at.control, 'retire');
  if (!answer) return 0; // 刚好自己退了
  let active = answer.active;
  if (active === undefined) { // 早先的看护不认识这个词，只回了状态
    active = openRequests(at.log);
    if (active === 0) await stopGateway(upstream, env);
    return active;
  }
  for (let i = 0; active === 0 && i < 100 && await ask(at.control, 'status').catch(() => true); i++) await delay(50);
  return active;
}

async function waitReady(upstream, env, timeout, status = null) {
  const at = gatewayFor(upstream, env);
  for (const end = Date.now() + timeout; !status?.ready; status = await ask(at.control, 'status')) {
    if (Date.now() > end) throw new Error(`网关没有在限定时间内启动。${status?.problem ? status.problem + '。' : ''}日志：${at.log}`);
    await delay(50);
  }
  return status;
}

/**
 * 在跑的网关不是 build 这一版就换掉。返回 { state, active }：
 * none 没在跑，current 已经是，renewed 换了，busy 手上有请求没换。
 * 旧的停了、新的没起来，抛出的错带 stopped：这时一个网关都没有，要马上补一个。
 */
export async function renewGateway(upstream, { env = process.env, build = BUILD, install = INSTALL, timeout = 15_000 } = {}) {
  const at = gatewayFor(upstream, env), status = await ask(at.control, 'status');
  if (!status) return { state: 'none' };
  if (!build || status.build === build.id) return { state: 'current' };
  const active = await retireGateway(upstream, env);
  if (active !== 0) {
    fileLog(at.log)({ event: 'renew_deferred', running: status.build ?? null, installed: build.id, active });
    return { state: 'busy', active };
  }
  const daemon = path.join(install, 'bin', 'herdr-gatewayd.mjs');
  try {
    await launchDaemon(upstream, env, daemon);
    await waitReady(upstream, env, timeout);
  } catch (e) {
    throw Object.assign(new Error(`旧的网关已经停了，新的没起来：${e.message}。现在没有网关，经网关开的 AI 里 Herdr 命令都会报错。马上跑这条补上：node "${daemon}" start --upstream "${upstream}"`), { stopped: true });
  }
  return { state: 'renewed' };
}

/** 数据目录里记过的每个 Herdr 地址。 */
export function knownUpstreams(home) {
  const root = path.join(home, 'gateways');
  const names = fs.existsSync(root) ? fs.readdirSync(root) : [];
  return names.flatMap((name) => { try { return [JSON.parse(fs.readFileSync(path.join(root, name, 'gateway.json'), 'utf8')).upstream]; } catch { return []; } })
    .filter((upstream) => typeof upstream === 'string');
}

/** 保证网关在运行。没有就拉起，有就直接返回；可以重复、同时调用。 */
export async function ensureGateway(real, { env = process.env, timeout = 15_000 } = {}) {
  const at = gatewayFor(real.socket, env);
  fs.mkdirSync(at.dir, { recursive: true });
  // 旁边留一份真地址，只拿到网关地址的管家脚本靠它找回去
  let bin = real.bin;
  if (!bin) try { bin = JSON.parse(fs.readFileSync(at.sidecar, 'utf8')).bin; } catch {} // 从普通终端补网关时可能找不到程序，别把原来记的冲掉
  const record = JSON.stringify({ upstream: real.socket, bin });
  if (!fs.existsSync(at.sidecar) || fs.readFileSync(at.sidecar, 'utf8') !== record) {
    fs.writeFileSync(`${at.sidecar}.${process.pid}`, record);
    fs.renameSync(`${at.sidecar}.${process.pid}`, at.sidecar);
  }
  let status = await ask(at.control, 'status');
  // 换不成就接着用旧的，AI 不能因此没有网关
  if (status && BUILD && status.build !== BUILD.id && (await renewGateway(real.socket, { env, timeout }).catch(() => null))?.state !== 'busy') status = await ask(at.control, 'status');
  if (!status) await launchDaemon(real.socket, env);
  return waitReady(real.socket, env, timeout, status);
}
