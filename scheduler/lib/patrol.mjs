// 定时开一个小进程跑窗口巡查（window/patrol.mjs）。它卡死、出错、超时都只记一行日志，不影响派活：
// 这里不等它、不读它的结果决定任何事，同时只跑一个，超时连它起的进程一起结束。
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { startRelayWorker } from './relay-worker.mjs';
import { switchOn } from './switches.mjs';

const QUIET_MS = 3_600_000; // 同样的毛病一小时只记一次

export function killTree(child) {
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {});
  else child.kill('SIGKILL');
}

export function startPatrol(settings, log, { launch = spawn, workerOptions } = {}) {
  let child = null, timer = null, stopped = false;
  const said = new Map();
  const say = (what) => { if (Date.now() - (said.get(what) ?? -Infinity) < QUIET_MS) return; said.set(what, Date.now()); log('窗口巡查：' + what); };
  const tick = () => {
    if (stopped || child || !switchOn(settings, 'patrol')) return;
    let err = '', late = false;
    try { child = launch(process.execPath, ['--no-warnings', settings.patrolScript, 'run', '--data', settings.data], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }); }
    catch (e) { say('起不来：' + e.message); return; }
    const own = child, limit = setTimeout(() => { late = true; say('超时，已结束这一次'); killTree(own); }, settings.patrolTimeoutMs);
    own.once('message', message => {
      if (stopped || late || message?.kind !== 'quota-relay' || !switchOn(settings, 'patrol-send')) return;
      try { startRelayWorker(path.join(settings.data, 'patrol'), message, workerOptions); }
      catch { say('没能启动接力，下一遍核对'); }
    });
    const done = () => { clearTimeout(limit); if (child === own) child = null; };
    own.stderr?.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-400); });
    own.on('error', (e) => { done(); say('起不来：' + e.message); });
    own.on('close', (code) => { done(); if (code && !late && !stopped) say(`退出码 ${code}：${err.trim().split('\n').at(-1) ?? ''}`); });
  };
  timer = setInterval(tick, settings.patrolMs);
  timer.unref?.();
  return {
    tick,
    get running() { return !!child; },
    stop() { stopped = true; clearInterval(timer); if (child) killTree(child); },
  };
}
