// 调度从巡查的 IPC 收一份请求，另起同级进程。Windows 的 taskkill /T 会连 detached 子孙一起杀，
// 所以不能让巡查自己起。独立进程只管一次交接，有自己的时限，调度重启不影响写回。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(import.meta.url);
const handoff = fileURLToPath(new URL('../../window/skills/handoff/scripts/auto_handoff.mjs', import.meta.url));
const LIMIT = 12 * 60_000;
const location = (dir, id) => {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('接力编号不对');
  return path.join(dir, 'openings', id + '.json');
};
function publish(dir, id, entry) {
  const file = location(dir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ ...entry, at: Date.now() }));
  fs.renameSync(tmp, file);
}
export function relayStatus(dir, id) {
  try { return JSON.parse(fs.readFileSync(location(dir, id), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
export function forgetRelay(dir, id) { fs.rmSync(location(dir, id), { force: true }); }

export function startRelayWorker(dir, request, { script = handoff, timeout = LIMIT } = {}) {
  const { id } = request;
  const file = location(dir, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ phase: 'starting', at: Date.now() }), { flag: 'wx' });
  const child = spawn(process.execPath, [worker, dir, id, script, String(timeout)], {
    windowsHide: true, detached: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.once('error', () => { try { publish(dir, id, { phase: 'failed' }); } catch {} });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(request));
  child.unref();
}

async function run(dir, id, script, timeout) {
  const mark = (phase, pid) => publish(dir, id, { phase, pid, worker: process.pid });
  try {
    const request = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (request.id !== id || Date.now() - request.sentAt > 30000) throw Error('接力请求过期');
    const { args, proof, env } = request;
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const ended = new Promise(resolve => {
      child.once('error', () => resolve(false));
      child.once('close', code => resolve(code === 0));
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), Number(timeout));
    try {
      mark('running', child.pid);
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(proof));
      mark(await ended ? 'offered' : 'failed');
    } finally { clearTimeout(timer); }
  } catch {
    try { mark('failed'); } catch {}
    process.exitCode = 1;
  }
}

if (import.meta.main) await run(...process.argv.slice(2));
