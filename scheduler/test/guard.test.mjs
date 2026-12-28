// 守护：意外退出自动拉起并核对，主动停不拉，连续失败停下报警，能关掉。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { makeEnv, until, alive, sleep } from './env.mjs';
import { ask, dismissLast, isShutdownExit, readState, restartAlert } from '../lib/guard.mjs';

const CLI = path.join(import.meta.dirname, '..', 'cli.mjs');
let e, env;
const FAKE_NOTIFY = path.join(import.meta.dirname, 'fake', 'notify.mjs');
const cli = (...args) => new Promise((r) => execFile(process.execPath, ['--no-warnings', CLI, ...args, '--json'], { env, encoding: 'utf8' }, (err, out, stderr) => { let j; try { j = JSON.parse(out); } catch { j = out + stderr; } r({ code: err ? err.code : 0, j }); }));
const health = async () => { const h = await cli('health'); return h.code === 0 ? h.j : null; };
const gone = () => until(async () => !await ask(e.settings, 'status'), 30_000, '守护退出');
const log = () => fs.readFileSync(path.join(e.settings.data, 'logs', 'scheduler.log'), 'utf8');
before(async () => {
  e = await makeEnv(); const file = path.join(e.root, 'settings.json');
  const { data, registry, quota, paseoRoot, paseoPort, apiPort, requireVerified, deviceServer, notifyDelayMs, notifyRetryMs } = e.settings;
  fs.writeFileSync(file, JSON.stringify({ data, registry, quota, paseoRoot, paseoPort, apiPort, requireVerified, deviceServer, notifyModule: FAKE_NOTIFY, notifyDelayMs, notifyRetryMs, restartDelaysMs: [300, 300, 3000] }));
  env = { ...process.env, AGENT_SCHED_SETTINGS: file, CLAUDE_CODE_SESSION_ID: 'main-guard', FAKE_NOTIFY_LOG: path.join(e.root, 'notify.jsonl') };
});
after(async () => { await cli('shutdown', '--force'); await gone().catch(() => {}); e.clean(); });

test('主进程被强杀：自动拉起，同一任务继续，能停能续；health 有记录', { timeout: 120_000 }, async () => {
  assert.equal((await cli('start')).code, 0, log()); const h = await health(); assert.equal(h.guard.attached, true); assert.deepEqual(h.plugins, []); assert.deepEqual(h.alerts, []);
  const d = await cli('dispatch', '--name', '守护任务', '--category', 'general', '--difficulty', 'easy', '--cwd', e.work, '--prompt', 'SLOW 60', '--client', 'claude', '--model', 'haiku', '--effort', 'none', '--by', 'main', '--reason', '测试');
  const id = d.j.id; await until(async () => (await cli('show', id)).j.sessionId, 20_000); const procs = (await cli('show', id)).j.processes.map((p) => p.pid);
  process.kill(h.pid, 'SIGKILL');
  const now = await until(async () => { const x = await health(); return x && x.pid !== h.pid && x; }, 60_000, '自动拉起');
  assert.deepEqual(procs.filter(alive), procs); assert.deepEqual(now.runtime, h.runtime); assert.equal(now.guard.restarts, 1); assert.ok(now.alerts.some((a) => a.kind === 'restarted'));
  const s = (await cli('show', id)).j; assert.equal(s.status.code, 'running'); await cli('stop', id); assert.equal(s.runs, 1);
  assert.equal((await cli('resume', id, '--text', 'ECHO 回来')).code, 0); assert.match((await cli('result', id, '--wait', '30')).j.text, /回来/);
  assert.equal((await cli('start')).j.pid, now.pid, '再 start 不会多起一个');
});

test('计划重启后再杀整个守护树，原进程、创建时间、会话不变，结果只有一份', { timeout: 90000 }, async t => {
  const h = await health();
  const d = await cli('dispatch', '--name', '跨重启', '--category', 'general', '--difficulty', 'easy', '--cwd', e.work, '--prompt', 'SLOW 13', '--client', 'claude', '--account', 'c-one', '--model', 'haiku', '--effort', 'none', '--by', 'main', '--reason', '测试');
  const id = d.j.id, start = () => e.calls('c-one').filter(x => x.task?.AGENT_TASK_ID === id && x.call === 'start');
  const ai = await until(() => start()[0]);
  const birth = () => execFileSync('pwsh.exe', ['-NoProfile', '-Command', '(Get-Process -Id ' + ai.pid + ').StartTime.ToFileTimeUtc()'], { windowsHide: true, encoding: 'utf8' }).trim();
  const created = birth(), before = (await cli('show', id)).j;
  assert.ok(created && before.sessionId);
  const a = e.registry.accounts.find(a => a.id === 'c-one'), route = a.route;
  a.route = 'clash'; e.saveRegistry();
  const change = (await cli('restart', '--plan')).j;
  assert.equal(change.action, 'drain'); assert.ok(change.changed.includes(a.id));
  assert.equal((await cli('restart')).j.error.code, 'INCOMPATIBLE');
  assert.equal((await health()).pid, h.pid);
  a.route = route; e.saveRegistry();
  assert.equal((await cli('restart', '--plan')).j.action, 'restart');
  const next = (await cli('restart')).j;
  assert.notEqual(next.pid, h.pid); assert.deepEqual(next.runtime, h.runtime);
  assert.equal(next.guard.restarts, h.guard.restarts);
  assert.equal(next.guard.pid, h.guard.pid);
  execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(next.guard.pid)], { windowsHide: true });
  await gone();
  const resumed = (await cli('start')).j;
  assert.deepEqual(resumed.runtime, h.runtime);
  assert.equal(birth(), created);
  const now = (await cli('show', id)).j;
  assert.equal(now.sessionId, before.sessionId); assert.equal(now.runs, 1);
  assert.equal((await cli('result', id, '--wait', '30')).j.reason, 'done');
  assert.equal(start().length, 1);
  assert.equal((await cli('inbox', '--all')).j.filter(m => m.task === id && m.kind === 'done').length, 1);
  t.diagnostic(JSON.stringify({ scheduler: [h.pid, next.pid, resumed.pid], generation: h.runtime.generation,
    worker: h.runtime.worker.pid, ai: ai.pid, created, session: before.sessionId, results: 1 }));
});

test('点了「知道了」再计划重启，提醒不回来；之后真崩溃一次才重新出现', { timeout: 120_000 }, async () => {
  const restarted = (h) => h.alerts.some((a) => a.kind === 'restarted');
  let h = await until(health); assert.ok(restarted(h), '前面强杀过一次，提醒还在');
  assert.equal((await fetch(`http://127.0.0.1:${e.settings.apiPort}/v1/dismiss-alert`, { method: 'POST', body: JSON.stringify({ kind: 'restarted' }),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + fs.readFileSync(path.join(e.settings.data, 'api-token'), 'utf8').trim() } })).status, 200);
  assert.equal(restarted(await health()), false);
  const at = readState(e.settings).dismissed; assert.ok(at);
  const next = (await cli('restart')).j; assert.notEqual(next.pid, h.pid); assert.equal(next.guard.pid, h.guard.pid, '守护没换，内存里还是启动时读的那份');
  assert.equal(readState(e.settings).dismissed, at);
  assert.equal(restarted(await health()), false);
  process.kill(next.pid, 'SIGKILL');
  h = await until(async () => { const x = await health(); return x && x.pid !== next.pid && x; }, 60_000, '自动拉起');
  assert.ok(restarted(h));
});

test('主动停：守护一起退，不再拉起', { timeout: 60_000 }, async () => {
  assert.equal((await cli('shutdown')).code, 0); await gone(); await sleep(1500); assert.equal(await health(), null);
});

test('连续起不来：退避几次后停下报警；等待期间主动停也停得住', { timeout: 120_000 }, async (t) => {
  assert.equal((await cli('start')).code, 0); let h = await health();
  const port = http.createServer((q, r) => { r.statusCode = 500; r.end('{"ok":false,"error":{"code":"DOWN","message":"占着"}}'); });
  const closePort = () => new Promise((r) => { port.close(r); port.closeAllConnections(); });
  t.after(closePort);
  const take = async (pid) => { process.kill(pid, 'SIGKILL'); await until(async () => { try { await new Promise((ok, no) => port.once('error', no).listen(e.settings.apiPort, '127.0.0.1', ok)); return true; } catch { return false; } }, 5000, '占住接口'); };
  await take(h.pid); await until(() => readState(e.settings).gaveUp, 60_000, '停下'); await gone();
  await until(() => readState(e.settings).gaveUp.notified, 10_000, '停下要弹通知');
  assert.match(fs.readFileSync(path.join(e.root, 'notify.jsonl'), 'utf8'), /后台调度程序停了.*连续拉起 3 次/);
  assert.match(readState(e.settings).gaveUp.reason, /连续拉起 3 次/); assert.match(log(), /不再自动拉起/);
  await closePort();
  const down = await cli('health'); assert.match(down.j.error.message, /已停止自动拉起/);

  assert.equal((await cli('start')).code, 0); h = await health(); assert.equal(readState(e.settings).gaveUp, null);
  await take(h.pid); await until(() => /3 秒后自动拉起/.test(log().split('已停止').pop().split('起来了').pop()), 40_000, '进入长等待');
  await closePort();
  assert.equal((await cli('shutdown')).code, 0); await sleep(4000); assert.equal(await health(), null); assert.equal(await ask(e.settings, 'status'), null);
});

test('开关关掉：意外退出不拉起，只记下来', { timeout: 60_000 }, async () => {
  assert.equal((await cli('auto-restart', 'off')).j.autoRestart, false); assert.equal((await cli('start')).code, 0);
  const h = await health(); assert.equal(h.guard.autoRestart, false); process.kill(h.pid, 'SIGKILL'); await gone(); await sleep(800);
  assert.equal(await health(), null); assert.match(readState(e.settings).gaveUp.reason, /关的/); await cli('auto-restart', 'on'); await cli('start'); await cli('shutdown');
});

test('启动自检没过：直接报失败，不反复拉', { timeout: 60_000 }, async () => {
  const f = path.join(e.settings.paseoHome, 'config.json'), good = fs.readFileSync(f, 'utf8'), c = JSON.parse(good); c.pluginsEnabled = true; fs.writeFileSync(f, JSON.stringify(c));
  const before = readState(e.settings).restarts.length; assert.equal((await cli('start')).code, 1); await gone(); assert.equal(readState(e.settings).restarts.length, before); fs.writeFileSync(f, good);
});

test('关机重启带走的不算意外：不提醒、不占重启次数；真崩溃才提醒，点过「知道了」就不再出', () => {
  const now = Date.UTC(2026, 11, 25, 14, 30) + 0; // 具体时刻不重要，只看相对关系
  const boot = now - 3600_000;
  const crash = { restarts: [1, 2], last: { at: now - 60_000, reason: '退出码 3221225477', code: 3221225477, shutdown: false } };

  // 真崩溃：出提醒，正文不含退出码，退出码在悬停说明里，带关闭钮
  const [a] = restartAlert(crash, now, boot);
  assert.equal(a.kind, 'restarted');
  assert.equal(a.dismiss, 'restarted');
  assert.doesNotMatch(a.message, /3221225477|退出码/);
  assert.match(a.message, /断过一次.*已经自动拉起/);
  assert.match(a.detail, /3221225477/);

  // 关机/重启/注销（0x40010004）：不提醒
  assert.ok(isShutdownExit(1073807364));
  assert.ok(!isShutdownExit(3221225477));
  assert.deepEqual(restartAlert({ ...crash, last: { ...crash.last, code: 1073807364, shutdown: true } }, now, boot), []);
  assert.deepEqual(restartAlert({ ...crash, last: { at: now - 60_000, reason: '退出码 1073807364', code: 1073807364 } }, now, boot), []);

  // 旧状态文件没记退出码，但断线发生在本次开机之前 → 机器中途重启过，不提醒
  assert.deepEqual(restartAlert({ ...crash, last: { at: boot - 5_000, reason: '退出码 1073807364', code: null } }, now, boot), []);
  assert.equal(restartAlert({ ...crash, last: { at: boot + 5_000, reason: '不知道', code: null } }, now, boot).length, 1);

  // 点过「知道了」：同一次不再出，下次又断就重新出
  assert.deepEqual(restartAlert({ ...crash, dismissed: crash.last.at }, now, boot), []);
  assert.equal(restartAlert({ ...crash, dismissed: crash.last.at - 1 }, now, boot).length, 1);
  assert.deepEqual(restartAlert({ restarts: [], last: null }, now, boot), []);
  assert.deepEqual(restartAlert(crash, crash.last.at + 86_400_000, boot), []); // 超过 24 小时自然消失
});

test('「知道了」存进守护状态文件，重开中控台仍然有效', () => {
  const s2 = { ...e.settings, data: fs.mkdtempSync(path.join(e.root, 'guard-')) };
  assert.equal(readState(s2).dismissed, null);
  fs.writeFileSync(path.join(s2.data, 'guard.json'), JSON.stringify({ restarts: [1], last: { at: 1700, reason: '退出码 1', code: 1 }, dismissed: null }));
  assert.equal(dismissLast(s2).dismissed, 1700);
  assert.equal(readState(s2).dismissed, 1700, '写进了盘，不是只存在内存里');
  assert.deepEqual(restartAlert(readState(s2), 1700 + 1000, 0), []);
});
