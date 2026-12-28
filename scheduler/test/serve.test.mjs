import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { makeEnv, until, alive, sleep } from './env.mjs';

const CLI = path.join(import.meta.dirname, '..', 'cli.mjs');
let e, env, server;
const cli = (...args) => new Promise((r) => execFile(process.execPath, ['--no-warnings', CLI, ...args, '--json'], { env, encoding: 'utf8' }, (err, out, stderr) => { let j; try { j = JSON.parse(out); } catch { j = out + stderr; } r({ code: err ? err.code : 0, j }); }));
const up = async () => { server = spawn(process.execPath, ['--no-warnings', CLI, 'serve'], { env, stdio: ['ignore', fs.openSync(path.join(e.root, 'serve.log'), 'a'), 'inherit'] });
  await until(async () => server.exitCode !== null || (await cli('health')).code === 0, 60_000, '启动'); assert.equal(server.exitCode, null, fs.readFileSync(path.join(e.root, 'serve.log'), 'utf8') + fs.readFileSync(path.join(e.settings.data, 'logs/runtime.log'), 'utf8')); };
before(async () => {
  e = await makeEnv(); const file = path.join(e.root, 'settings.json');
  const { data, registry, quota, paseoRoot, paseoPort, apiPort, requireVerified, deviceServer, notifyModule, notifyDelayMs, notifyRetryMs } = e.settings;
  fs.writeFileSync(file, JSON.stringify({ data, registry, quota, paseoRoot, paseoPort, apiPort, requireVerified, deviceServer, notifyModule, notifyDelayMs, notifyRetryMs }));
  env = { ...process.env, AGENT_SCHED_SETTINGS: file, CLAUDE_CODE_SESSION_ID: 'main-cli' };
  await up();
}, { timeout: 90_000 });
after(async () => { await cli('shutdown', '--force'); await until(() => server.exitCode !== null, 20_000).catch(() => server.kill()); e.clean(); });
const send = (prompt, ...x) => cli('dispatch', '--name', '命令行任务', '--category', 'general', '--difficulty', 'easy', '--cwd', e.work, '--prompt', prompt, '--client', 'claude', '--model', 'haiku', '--effort', 'none', '--by', 'main', '--reason', '测试', ...x);

test('命令行走通：派发、列表、详情、过程、插话、停止、续跑、取结果、收件箱、转归属、拒绝统计', async () => {
  const d = await send('SLOW 60'); assert.equal(d.code, 0, JSON.stringify(d.j)); const id = d.j.id; assert.equal(d.j.parent, 'main-cli');
  await until(async () => (await cli('show', id)).j.sessionId, 20_000);
  assert.ok((await cli('list', '--mine')).j.some((t) => t.id === id && t.status.code === 'running'));
  assert.equal((await cli('say', id, '--text', '补一句')).j.effective, 'step');
  assert.ok((await cli('process', id)).j.entries.length);
  assert.equal((await cli('stop', id)).j.status.code, 'stopped');
  assert.equal((await cli('resume', id, '--text', 'ECHO 续')).j.effective, 'turn');
  const r = await cli('result', id, '--wait', '30'); assert.equal(r.j.reason, 'done'); assert.match(r.j.text, /续/);
  const box = (await cli('inbox', '--mine')).j; assert.deepEqual(box.map((i) => i.kind), ['stopped', 'done']);
  assert.equal((await cli('transfer', '--from', 'main-cli', '--to', 'main-2')).j.unread, 2);
  assert.equal((await cli('ack', ...box.map((i) => String(i.id)))).j.acked, 2);
  assert.equal((await cli('refusals')).j[0].dispatched, 1);
  assert.equal((await cli('outcome-set', id, '--verdict', 'reworked', '--cause', 'ability')).j.cause, 'ability');
  assert.equal((await cli('outcomes')).j[0].ability, 1); assert.equal((await cli('outcomes', '--list')).j[0].task, id);
  const oc = path.join(e.root, '结论.json'); fs.writeFileSync(oc, '\uFEFF' + JSON.stringify([{ task: id, verdict: 'failed', cause: 'external', source: 'inferred' }]));
  assert.equal((await cli('outcome-import', oc, '--plan')).j.kept, 1);
  assert.equal((await cli('outcome-void', id, '--reason', '试的')).j.state, 'void');
  const t = (await cli('takeover', id)).j; assert.equal(t.stopped, true); assert.ok(t.line.includes('--resume'));
});

test('health 能按账号看：全部、只看一个、没有的账号说清楚', async () => {
  const all = (await cli('health', '--by-account')).j.byAccount; assert.ok(all.some((a) => a.account === 'c-one' && a.available) && all.some((a) => a.account === 'c-off' && a.reason === '已停用'));
  assert.deepEqual((await cli('health', 'c-one')).j.byAccount.map((a) => a.account), ['c-one']); assert.match((await cli('health', 'nobody')).j.error.message, /没有账号 nobody，有的是：c-one/);
  assert.equal((await cli('health')).j.byAccount, undefined);
});

test('缺项退回并附可用名单', async () => {
  const r = await cli('dispatch', '--name', 'x', '--category', 'general', '--difficulty', 'easy', '--cwd', e.work, '--prompt', 'x', '--client', 'claude', '--by', 'main', '--reason', 'x');
  assert.equal(r.code, 1); assert.equal(r.j.error.code, 'MISSING'); assert.match(r.j.error.message, /模型、档位/); assert.ok(r.j.error.options.some((o) => o.account === 'c-one'));
});

test('导出、导入旧拒绝记录、声明模拟器；带任务变量的不能派', async () => {
  const d = await send('ECHO 导出我', '--device', 'ld9'); assert.deepEqual(d.j.devices, ['ld9']); assert.equal(d.j.parentClient, 'claude'); await cli('result', d.j.id, '--wait', '30');
  const out = path.join(e.root, '记录.md'); assert.equal((await cli('export', d.j.id, '--out', out, '--process')).code, 0); assert.match(fs.readFileSync(out, 'utf8'), /## 任务正文[\s\S]*ECHO 导出我[\s\S]*## 过程/);
  const f = path.join(e.root, '旧.json'); fs.writeFileSync(f, JSON.stringify([{ client: 'claude', model: 'haiku', category: 'old', at: '2026-12-01T00:00:00Z', externalId: 'x1', reason: '原文', scope: 'whole' }]));
  assert.equal((await cli('refusal-import', f)).j.added, 1); assert.equal((await cli('refusal-import', f)).j.duplicate, 1);
  env.AGENT_TASK_ID = 't'; try { assert.equal((await send('ECHO x')).j.error.code, 'NESTED'); } finally { delete env.AGENT_TASK_ID; }
});

test('接口：没令牌、带来源、主机名不对都不收；有事件流', async () => {
  const base = `http://127.0.0.1:${e.settings.apiPort}/v1/`, token = fs.readFileSync(e.settings.tokenFile, 'utf8').trim(), auth = { authorization: 'Bearer ' + token };
  assert.equal((await fetch(base + 'health', { method: 'POST' })).status, 401);
  assert.equal((await fetch(base + 'health', { method: 'POST', headers: { ...auth, origin: 'http://evil.example' } })).status, 403);
  assert.equal((await fetch(base + 'constructor', { method: 'POST', headers: auth })).status, 404);
  const c = new AbortController(), r = await fetch(base + 'events?after=0', { headers: auth, signal: c.signal });
  const { value } = await r.body.getReader().read(); assert.ok(value.length); c.abort();
});

test('调度程序自己被强杀：同一 AI 保持运行，接回后能停能续', async () => {
  const d = await send('SLOW 60', '--account', 'c-one'); const id = d.j.id;
  await until(async () => (await cli('show', id)).j.sessionId, 20_000);
  const child = await until(() => { const c = e.calls('c-one'); return c.slice(c.findLastIndex((x) => x.call === 'start')).find((x) => x.child)?.child; }, 20_000);
  const procs = (await cli('show', id)).j.processes.map((p) => p.pid);
  const before = (await cli('show', id)).j, health = (await cli('health')).j;
  server.kill('SIGKILL');
  await until(() => server.exitCode !== null || server.signalCode !== null);
  await up();
  const now = (await cli('health')).j, current = (await cli('show', id)).j;
  assert.notEqual(health.pid, now.pid);
  assert.deepEqual(now.runtime, health.runtime);
  assert.equal(current.sessionId, before.sessionId);
  assert.deepEqual(current.processes, before.processes);
  assert.ok([...procs, child].every(alive));
  assert.equal(current.status.code, 'running');
  assert.equal((await cli('stop', id)).j.status.code, 'stopped');
  await sleep(1500); const s = (await cli('show', id)).j; assert.equal(s.runs, 1); assert.ok(s.sessionId);
  assert.equal((await cli('resume', id, '--text', 'ECHO 回来')).code, 0);
  assert.match((await cli('result', id, '--wait', '30')).j.text, /回来/);
});

test('正常关闭：有任务在跑要 force；关完没有残留；日志里没有令牌和对话', async () => {
  const d = await send('SLOW 60 机密内容甲乙丙'); const id = d.j.id; await until(async () => (await cli('show', id)).j.sessionId, 20_000);
  const procs = (await cli('show', id)).j.processes.map((p) => p.pid);
  assert.equal((await cli('shutdown')).j.error.code, 'BUSY');
  assert.equal((await cli('shutdown', '--force')).code, 0);
  await until(() => server.exitCode !== null && !procs.some(alive), 15_000);
  const token = fs.readFileSync(e.settings.tokenFile, 'utf8').trim();
  for (const f of [path.join(e.root, 'serve.log'), path.join(e.settings.data, 'logs', 'paseo-output.log'), path.join(e.settings.data, 'paseo', 'daemon.log')]) { const t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; assert.ok(!t.includes(token), f + ' 里有令牌'); assert.ok(!t.includes('机密内容甲乙丙'), f + ' 里有对话'); }
  await up(); assert.equal((await cli('result', id)).j.reason, 'stopped');
});

test('不带 --json 的可用名单能打出来', async () => {
  const r = await new Promise((done) => execFile(process.execPath, ['--no-warnings', CLI, 'options'], { env, encoding: 'utf8' }, (err, out, stderr) => done({ code: err ? err.code : 0, out, stderr })));
  assert.equal(r.code, 0, r.stderr); assert.match(r.out, /可用  claude\/c-one/);
});
