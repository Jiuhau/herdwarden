// 底座与调度分别持有进程级锁，退出后由系统释放。只有持有控制连接才可提交命令。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanEnv } from './engine.mjs';
import { PYTHON } from './host.mjs';

// 底座加载完配置后，不让任务继承调度的临时数据目录。写入保护仍由子进程继承。
if (process.env.AGENT_SCHED_RUNTIME) delete process.env.HERDWARDEN_HOME;

function runtimeEnv(env) {
  return Object.fromEntries(Object.entries(cleanEnv(env)).filter(([key]) => !/^HERDWARDEN_(?!HOME$|WRITE_GUARD$)/i.test(key)));
}

export const PROTOCOL = 1;
export const runtimeDir = s => path.join(s.data, 'runtime');
export const descriptor = s => path.join(runtimeDir(s), 'connection.json');
export function lock(s, role) {
  fs.mkdirSync(s.data, { recursive: true });
  const db = new DatabaseSync(path.join(s.data, role + '.lock'));
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch { db.close(); throw Object.assign(new Error(role + ' 已运行'), { code: 'BUSY' }); }
  return () => db.close();
}
// 三种断法分开报：UNREACHED 这次调用根本没发出去；TIMEOUT 发出去了，底座一直没回应；DISCONNECTED 等回应时连接断了。
// 后两种说不准底座收没收到
const failure = (message, code = 'DISCONNECTED') => Object.assign(new Error(message), { code });

export class RuntimeClient extends EventEmitter {
  pending = new Map();
  seq = 0;
  up = false;
  // 等底座回应的期限，毫秒
  patience = { attach: 10_000, call: 90_000 };
  constructor(settings, { env = process.env } = {}) {
    super();
    Object.assign(this, { settings, env });
  }

  async start({ launch = true } = {}) {
    const s = this.settings;
    let child, last;
    for (const end = Date.now() + 85_000; Date.now() < end; await sleep(100)) {
      try {
        const endpoint = JSON.parse(fs.readFileSync(descriptor(s), 'utf8'));
        await this.connect(endpoint);
        return;
      } catch (e) {
        last = e;
        if (!['ENOENT', 'ECONNREFUSED', 'STARTING'].includes(e.code)) throw e;
        if (!launch) throw e;
        if (child) {
          try { process.kill(child, 0); }
          catch { throw failure('底座启动失败，查看 logs/runtime.log', 'SELF_CHECK'); }
        }
        if (child || e.code === 'STARTING') continue;
        fs.mkdirSync(path.join(s.data, 'logs'), { recursive: true });
        const out = fs.openSync(path.join(s.data, 'logs/runtime.log'), 'a');
        try {
          child = Number(execFileSync(process.execPath, [path.join(import.meta.dirname, 'launch.mjs')], {
            cwd: s.data, windowsHide: true, stdio: ['ignore', 'pipe', out], timeout: 10000,
            // 底座要和调度读同一份管家配置、用同一个 Python；这两个变量它不会往任务里传
            env: { ...runtimeEnv(this.env), AGENT_SCHED_PYTHON: PYTHON, AGENT_SCHED_RUNTIME: JSON.stringify(s) },
          }));
          if (!child) throw failure('底座启动器没有给出进程号', 'START');
        } finally { fs.closeSync(out); }
      }
    }
    throw failure('底座未就绪：' + last?.message);
  }

  async connect({ pipe, token, instance, generation, protocol }) {
    if (instance !== this.settings.instance || protocol !== PROTOCOL || !pipe.startsWith('\\\\.\\pipe\\agent-runtime-' + instance + '-'))
      throw failure('底座实例或协议不匹配', 'PROTOCOL');
    const socket = this.socket = net.connect(pipe);
    socket.on('error', e => this.lost(socket, e));
    socket.on('close', () => this.lost(socket, failure('与底座断开')));
    readline.createInterface({ input: socket }).on('error', () => {}).on('line', line => {
      if (this.socket !== socket) return;
      let m;
      try { m = JSON.parse(line); } catch { socket.destroy(); return; }
      if (m.stream) return this.emit('stream', m.agent, m.stream);
      const w = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) w?.reject(failure(m.error, m.code || 'RUNTIME'));
      else w?.resolve(m.value);
    });
    try {
      const info = await this.call('attach', token, generation);
      if (socket.destroyed || info.generation !== generation) throw failure('底座已换代');
      Object.assign(this, info);
      this.host = {
        ...info.host,
        list: () => this.call('list'),
        taskProcesses: task => this.call('taskProcesses', task),
        killTask: task => this.call('killTask', task),
        alive: processes => this.call('alive', processes),
      };
      this.up = true;
    } catch (e) { socket.destroy(); throw e; }
  }

  lost(socket, error) {
    if (socket !== this.socket) return;
    for (const w of this.pending.values()) w.reject(error);
    this.pending.clear();
    if (this.up) { this.up = false; this.emit('down', error.message); }
  }
  call(op, ...args) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) return reject(failure('底座未连接，这次没发出去', 'UNREACHED'));
      const id = ++this.seq, socket = this.socket, ms = op === 'attach' ? this.patience.attach : this.patience.call;
      const timer = setTimeout(() => {
        const late = this.pending.get(id), why = `底座 ${Math.round(ms / 1000)} 秒没有回应`;
        this.pending.delete(id);
        late?.reject(failure(why, 'TIMEOUT'));
        // 先记断开再关连接：等着的调用醒来时要看得到底座已经不在线
        this.lost(socket, failure('与底座断开：' + why));
        socket.destroy();
      }, ms);
      const end = fn => v => { clearTimeout(timer); fn(v); };
      this.pending.set(id, { resolve: end(resolve), reject: end(reject) });
      socket.write(JSON.stringify({ id, op, args }) + '\n');
    });
  }
  watch = id => this.call('watch', id);
  snapshot = id => this.call('snapshot', id);
  timeline = (...args) => this.call('timeline', ...args);
  create = spec => this.call('create', spec);
  send = (...args) => this.call('send', ...args);
  cancel = (...args) => this.call('cancel', ...args);
  reopen = (...args) => this.call('reopen', ...args);
  permit = (...args) => this.call('permit', ...args);
  events = (id, after) => this.call('events', id, after);
  receipt = key => this.call('receipt', key);
  detach() { this.up = false; this.socket?.destroy(); }
  async stop() {
    if (!this.up) return;
    await this.call('shutdown');
    this.detach();
    for (let i = 0; i < 100; i++) {
      try { process.kill(this.pid, 0); } catch { return; }
      await sleep(50);
    }
    throw failure('底座退出超时', 'TIMEOUT');
  }
}
