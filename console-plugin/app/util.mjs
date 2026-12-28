// 几个小工具。文字按字符（码点）截断，和中控台原来的做法一致。
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './settings.mjs';

export { readJson };

/** 给用户看的错误：页面原样显示这句话。 */
export class UserError extends Error {
  constructor(message, code = '') {
    super(message);
    this.code = code;
  }
}

export const cut = (value, limit) => (value.length <= limit ? value : Array.from(value).slice(0, limit).join(''));
/** 空白并成一个空格再截断；不是文字就是空。 */
export const field = (value, limit = 64) => (typeof value === 'string' ? cut(value.split(/[\s\u001c-\u001f\u0085]+/).filter(Boolean).join(' '), limit) : '');
export const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** 先写到旁边再改名，正在读的进程不会读到半个文件。 */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

/** 读一个 JSON 文件，不存在或内容坏了是空对象。文件在却读不开时隔一会儿再试，还不行就抛错，不和「不存在」混在一起。 */
export function readRetry(file, attempts = 3) {
  for (let i = 1; ; i++) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return {};
      if (i >= attempts) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      continue;
    }
    try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return {}; }
  }
}

/** 连同子进程一起停掉。 */
export function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    execFile(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else child.kill();
}

/** 跑一条固定的命令，参数是数组，不经过命令行解释器。回 { code, stdout, stderr }；超时或起不来就抛错。 */
export function run(program, args, { timeout = 15_000, input, env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    let out = '', err = '', done = false;
    const child = spawn(program, args, { env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = (fn, value) => { if (!done) { done = true; clearTimeout(timer); fn(value); } };
    const timer = setTimeout(() => { killTree(child); finish(reject, Object.assign(new Error('超时'), { code: 'TIMEOUT' })); }, timeout);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => finish(resolve, { code, stdout: out, stderr: err }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/** 账号总登记，坏了就用它上一份好的。 */
export function loadRegistry(file, fallback = { clients: [], accounts: [] }) {
  for (const candidate of [file, file + '.last-good']) {
    const value = readJson(candidate);
    if (isObject(value) && Array.isArray(value.clients) && Array.isArray(value.accounts)) return value;
  }
  return fallback;
}

export const BRAND_ORDER = ['codex', 'claude', 'agy', 'kimi'];
export const brandRank = (client) => (BRAND_ORDER.includes(client) ? BRAND_ORDER.indexOf(client) : BRAND_ORDER.length);

export function accountNamer(registry) {
  const vendors = new Map(registry.clients.filter(isObject).map((c) => [c.id, field(c.label) || c.id]));
  return (a) => [...new Set([vendors.get(a.client), field(a.command)].filter(Boolean))].join(' · ');
}
