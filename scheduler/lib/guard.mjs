// 守护：看着调度程序主进程，意外退出就隔一会儿再拉起。主动停的不拉，连续失败到头就停下报警。
// 用一根本机命名管道占位，同时只会有一个守护；它一死管道自动消失，不留过期的锁。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WindowNotifier } from './notify.mjs';

const CLI = path.join(import.meta.dirname, '..', 'cli.mjs');
const DAY = 86_400_000;
const pipeOf = (s) => `\\\\.\\pipe\\agent-scheduler-guard-${s.instance}`;
const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const write = (file, v) => { const tmp = `${file}.${process.pid}.tmp`; fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(tmp, JSON.stringify(v, null, 2)); fs.renameSync(tmp, file); };
const stateFile = (s) => path.join(s.data, 'guard.json'), switchFile = (s) => path.join(s.data, 'auto-restart.json');
export const SELF_CHECK_EXIT = 78;

// 关机、重启、注销时系统结束进程给的退出码（0x40010004 DBG_TERMINATE_PROCESS）。
// 这不是崩溃：真崩溃是 0xC0000005 这类访问违例，或自己 exit 的非零码。
const SHUTDOWN_EXITS = new Set([1073807364]);
export const isShutdownExit = (code) => SHUTDOWN_EXITS.has(code);

// restarts 是 24 小时内自动拉起的时间，last 最近一次意外退出，gaveUp 停下报警的原因
// last.shutdown 为真表示是关机/重启/注销带走的，不是意外；dismissed 是用户点过「知道了」的那次的时间
export const readState = (s) => ({ restarts: [], last: null, gaveUp: null, dismissed: null, ...read(stateFile(s)) });

/**
 * 「调度断过一次」的提醒，只在真·意外时出：
 * - 关机、重启、注销是系统拿 0x40010004 结束进程，不是崩溃，不提醒（看退出码）；
 * - 旧状态文件没记退出码的，再看这次断线是不是发生在本次开机之前——是的话机器中途重启过，同样不算意外；
 * - 用户点过「知道了」之后不再出，下次又断才重新出现。
 */
export function restartAlert(g, now = Date.now(), bootAt = now - os.uptime() * 1000) {
  const last = g?.last;
  if (!last || !last.at || now - last.at >= DAY) return [];
  if (last.shutdown || isShutdownExit(last.code) || (last.code == null && last.at < bootAt)) return [];
  if (g.dismissed && g.dismissed >= last.at) return [];
  const d = new Date(last.at);
  const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return [{
    kind: 'restarted',
    message: `后台调度程序在 ${clock} 断过一次，已经自动拉起。当时在跑的任务建议看一眼。`,
    detail: `退出原因：${last.reason}`,  // 退出码这类细节只放悬停说明和日志，不写进正文
    dismiss: 'restarted',
    count: (g.restarts || []).length,
    at: last.at,
  }];
}

/** 记下用户点过「知道了」的那一次意外退出，下次再出意外才重新提醒。 */
export function dismissLast(s) {
  const state = readState(s);
  if (!state.last) return { dismissed: state.dismissed ?? null };
  state.dismissed = state.last.at;
  write(stateFile(s), state);
  return { dismissed: state.dismissed };
}
export function autoRestart(s, enabled) {
  if (enabled !== undefined) write(switchFile(s), { enabled });
  return read(switchFile(s))?.enabled ?? s.autoRestart;
}

// 给守护传话：status、retry（别等了马上拉）。守护不在返回 null。
export function ask(s, op) {
  return new Promise((resolve) => {
    const c = net.connect(pipeOf(s)); let text = '';
    const end = (v) => { clearTimeout(t); c.destroy(); resolve(v); }, t = setTimeout(() => end({ state: 'busy' }), 3000);
    c.on('connect', () => c.write(op + '\n')).on('error', () => end(null)).on('data', (d) => { text += d; if (text.includes('\n')) end(JSON.parse(text)); }).on('close', () => end(null));
  });
}

export async function guard(s, log, notifier = s.notifyModule ? new WindowNotifier(s.notifyModule) : null) {
  let child = null, wake = null, fails = 0, everReady = false;
  const state = { ...readState(s), gaveUp: null };
  // dismissed 是调度进程写的（用户点「知道了」），这里内存里的是启动时读的旧值，存之前以文件里的为准
  const save = () => { try { state.dismissed = readState(s).dismissed ?? state.dismissed; state.restarts = state.restarts.filter((t) => Date.now() - t < DAY); write(stateFile(s), state); } catch (e) { log('守护状态没存上：' + e.message); } };
  const server = net.createServer((c) => {
    c.on('error', () => {}).once('data', (d) => {
      const op = String(d).trim();
      if (op === 'retry') { fails = 0; wake?.(); }

      c.end(JSON.stringify({ state: child ? 'running' : 'waiting' }) + '\n');
    });
  });
  const mine = await new Promise((r) => server.once('error', () => r(false)).listen(pipeOf(s), () => r(true)));
  if (!mine) { log('已经有一个守护在跑'); return 3; }
  server.on('error', (e) => log('守护管道出错：' + e.message));

  // 跑一次主进程，等它退出
  const once = () => new Promise((resolve) => {
    const r = { readyAt: null, closing: false };
    child = spawn(process.execPath, ['--no-warnings', CLI, 'serve'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true });
    child.on('message', (m) => { if (m?.ready) { r.readyAt = Date.now(); everReady = true; save(); } if (typeof m?.closing === 'boolean') r.closing = m.closing; });
    child.once('error', (e) => { child = null; resolve({ ...r, code: 1, why: e.message }); });
    child.once('exit', (code, signal) => { child = null; resolve({ ...r, code, why: signal ? `被强制结束（${signal}）` : `退出码 ${code}` }); });
  });
  // 停下以后就没人再试了，所以先存盘，再多弹几次直到弹出去
  const giveUp = async (reason, code = 1) => {
    state.gaveUp = { at: Date.now(), reason, notified: false }; save(); log('不再自动拉起：' + reason);
    for (let i = 0; notifier && i < 3 && !state.gaveUp.notified; i++) {
      if (i) await new Promise((r) => setTimeout(r, s.notifyDelayMs * 2));
      try { state.gaveUp.notified = !!await notifier.toast({ title: '后台调度程序停了', text: `${reason}。底座可能仍在运行，处理后请启动调度接回任务`, key: 'scheduler-gave-up-' + state.gaveUp.at }); } catch (e) { log('停下的通知没弹出来：' + e.message); }
    }
    // 仍持有守护管道，等回执落盘后才允许新守护接手。Windows 并发读可能暂时挡住替换。
    for (let i = 0; i < 5; i++) {
      save();
      if (readState(s).gaveUp?.notified === state.gaveUp.notified) break;
      await new Promise(r => setTimeout(r, 100));
    }
    return code;
  };

  try {
    for (;;) {
      const r = await once();
      if (r.code === 75 && r.readyAt) continue; // 计划重启不占崩溃次数
      if (r.closing || r.code === 0) return 0;
      if (!everReady) return r.code || 1; // 一次都没起来过：原因已在日志里，直接告诉启动的人
      // 关机/重启/注销带走的不算意外：不提醒，也不占连续重启次数
      const shutdown = isShutdownExit(r.code);
      state.last = { at: Date.now(), reason: r.why, code: r.code ?? null, shutdown }; save();
      log(shutdown ? `调度程序被系统结束（${r.why}，多半是关机或重启）` : `调度程序意外退出（${r.why}）`);
      if (!autoRestart(s)) return await giveUp('自动拉起是关的');
      if (r.code === SELF_CHECK_EXIT) return await giveUp('启动自检没过，重试也没用，看上面的原因');
      if (r.readyAt && Date.now() - r.readyAt >= s.restartStableMs) fails = 0;
      if (!shutdown && fails >= s.restartDelaysMs.length) return await giveUp(`连续拉起 ${fails} 次都没稳住`);
      if (!shutdown && state.restarts.length >= s.restartMaxPerDay) return await giveUp(`24 小时内已经拉起 ${state.restarts.length} 次`);
      const ms = shutdown ? s.restartDelaysMs[0] : s.restartDelaysMs[fails++];
      log(`${ms / 1000} 秒后自动拉起${shutdown ? '' : `（连续第 ${fails} 次）`}`);
      await new Promise((go) => { const t = setTimeout(go, ms); wake = () => { clearTimeout(t); go(); }; }); wake = null;
      if (!shutdown) { state.restarts.push(Date.now()); save(); }
    }
  } finally { server.close(); }
}
