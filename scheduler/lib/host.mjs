// 管 jobhost.py：启动后台外壳、查进程、整组停。它和我们之间只有一根管道，我们一死它就清场。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import { loadConfig } from '../../src/config.mjs';

export const NATIVE = path.join(import.meta.dirname, '..', 'native');
// 后台自己的 PATH 是缩减过的，所以要绝对路径。商店那个占位的 python.exe 不能用
const onPath = () => (process.env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir) && !/[\\/]WindowsApps[\\/]?$/i.test(dir))
  .map((dir) => path.join(dir, 'python.exe')).find((file) => fs.existsSync(file));
export const PYTHON = process.env.AGENT_SCHED_PYTHON || loadConfig().scheduler.python || onPath() || 'python.exe';

export class JobHost extends EventEmitter {
  #child; #seq = 0; #waiting = new Map(); started = null; exited = false;

  static async start({ instance, log, command, env, cwd }) {
    const host = new JobHost();
    await host.#start(instance, log, command, env, cwd);
    return host;
  }

  #start(instance, log, command, env, cwd) {
    return new Promise((resolve, reject) => {
      const child = this.#child = spawn(PYTHON, ['-I', '-B', path.join(NATIVE, 'jobhost.py'), instance, log, '--', ...command],
        { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let err = '';
      child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
      child.stdin.on('error', () => {});
      child.on('error', reject);
      child.on('exit', (code) => {
        this.exited = true;
        for (const w of this.#waiting.values()) w.reject(new Error('后台外壳已退出'));
        this.#waiting.clear();
        reject(new Error(`后台外壳没起来（${code}）：${err.trim()}`));
        this.emit('gone', code);
      });
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let m; try { m = JSON.parse(line); } catch { return; }
        if (m.event === 'started') { this.started = m; resolve(); }
        else if (m.event === 'busy') reject(Object.assign(new Error('上一个后台还没退干净'), { code: 'BUSY', processes: m.processes }));
        else if (m.event === 'exit') this.emit('daemon-exit', m.code);
        else { const w = this.#waiting.get(m.id); this.#waiting.delete(m.id); if (w) m.error ? w.reject(new Error(m.error)) : w.resolve(m); }
      });
    });
  }

  call(op, args = {}, timeoutMs = 20_000) {
    if (this.exited) return Promise.reject(new Error('后台外壳已退出'));
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.#waiting.delete(id); reject(new Error(`后台外壳 ${op} 超时`)); }, timeoutMs);
      const end = (fn) => (v) => { clearTimeout(t); fn(v); };
      this.#waiting.set(id, { resolve: end(resolve), reject: end(reject) });
      this.#child.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
    });
  }

  list = async () => (await this.call('list')).processes;
  taskProcesses = async (task) => (await this.call('task-list', { task })).processes;
  // 返回没死掉的进程，空数组才算停干净
  killTask = async (task, seconds = 10) => (await this.call('task-kill', { task, seconds }, seconds * 1000 + 10_000)).left;
  alive = async (processes) => (await this.call('alive', { processes })).alive;

  // 关管道，外壳自己整组清场并退出
  stop(timeoutMs = 15_000) {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.#child.kill(); reject(new Error('后台外壳没有按时退出，已强制结束')); }, timeoutMs);
      this.#child.once('exit', () => { clearTimeout(t); resolve(); });
      this.#child.stdin.end();
    });
  }
  get pid() { return this.#child.pid; }
  // 只给测试用：模拟外壳被强杀
  crash() { this.#child.kill('SIGKILL'); }
}
