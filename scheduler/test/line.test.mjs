// 专线没就绪：任务排队等、稳了自动开跑、不算账号故障。线路用本机假端口模拟，账号用假程序。
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { LINE } from './setup.mjs';
import { lineBlocked } from '../lib/line.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';

// up 好、down 回 503、flap 一好一坏来回跳
let e, s, notes, ready, mode = 'up', hits = 0, n = 0;
const CHECK = 80, ALERT = 2500;
const open = () => new Scheduler(e.settings, { notifier: notes }).start();
before(async () => {
  ready = http.createServer((req, res) => { hits++; res.writeHead(mode === 'up' || (mode === 'flap' && hits % 2) ? 204 : 503).end(); });
  await new Promise((ok) => ready.listen(0, '127.0.0.1', ok));
  e = await makeEnv({ tickMs: 200, linePort: ready.address().port, lineCheckMs: CHECK, lineStableCount: 4, lineAlertMs: ALERT, lineRetryMs: [0, 100], releaseMinutes: 0.005 });
  // c-line 走专线；c-one、c-two 是直连的 Claude，x-one 是别家
  const home = path.join(e.root, 'home', 'c-line'); fs.mkdirSync(home, { recursive: true });
  e.registry.accounts.push({ ...e.registry.accounts[0], id: 'c-line', label: 'c-line', command: 'c-line', home, env: { CLAUDE_CONFIG_DIR: home }, route: 'vpn' });
  e.saveRegistry(); e.quota();
  notes = new RecordingNotifier(); s = await open();
}, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); ready?.close(); e?.clean(); });

// 被测的那条专线
const line = () => [...s.lines].find(([spec]) => spec.route === 'vpn')[1];
const flag = () => path.join(e.root, 'home', 'c-line', 'line-down');
// 断线：就绪检查不过，启动器也不放行。blocked 只让启动器拦，检查仍说好
const cut = () => { mode = 'down'; fs.writeFileSync(flag(), '1'); };
const restore = () => { fs.rmSync(flag(), { force: true }); mode = 'up'; };
beforeEach(async () => {
  restore();
  if (!s) return;
  s.unpause({ account: 'c-line' });
  await until(() => !line().down && !s.store.queued().length && !s.store.openRuns().length, 30_000, '上一条收干净');
});

const job = (prompt, extra = {}) => ({ requestId: 'r' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', account: 'c-line', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...extra });
const codex = { client: 'codex', account: 'x-one', model: 'gpt-fake', effort: 'medium' };
const status = (id) => s.view({ id }).status;
const ended = (id, ms) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const waiting = (id) => until(() => status(id).label === '等专线恢复' && !s.store.openRun(id), 30_000, '进入等待 ' + id);
const calls = (id, call = 'start') => e.calls('c-line').filter((c) => c.call === call && c.task?.AGENT_TASK_ID === id);
const said = () => e.calls('c-line').filter((c) => c.user).map((c) => c.user);
const inbox = (id, kind) => s.inbox({ all: true }).filter((m) => m.task === id && (!kind || m.kind === kind));

test('只认启动器线路检查那句原话', () => {
  const tail = ' 已阻止启动，不走别的线路。';
  assert.ok(lineBlocked(LINE, 'Claude Code process exited with code 1\n[claude] 专线没连上，请查看专线窗口。' + tail));
  assert.ok(lineBlocked(LINE, '[claude] 专线通道没好。请检查专线窗口。' + tail + '\r\n'));
  for (const other of ['[claude] 线路锁失效，已阻止启动：Windows 防火墙服务（mpssvc）没在运行。', '专线没连上', 'connect ECONNREFUSED 127.0.0.1:1', '[claude] 没有启动：后台任务没写明用哪个 Claude 账号', null]) assert.ok(!lineBlocked(LINE, other), String(other));
});

test('启动前线路没好：排队等，不占在跑名额、不挡别的账号和同一目录；稳了自动开跑', async () => {
  cut();
  const dir = path.join(e.work, 'shared');
  const r = await s.dispatch(job('ECHO 原正文甲', { paths: [dir] }));
  assert.equal(r.status.code, 'queued'); assert.equal(r.status.label, '等专线恢复'); assert.equal(r.runs, 0);
  assert.equal(s.health().running, 0); assert.equal(s.health().queued, 1);
  // 同一目录的别家任务、直连 Claude 任务照常跑
  const other = await s.dispatch(job('ECHO 别家', { ...codex, paths: [dir] })), direct = await s.dispatch(job('ECHO 直连', { account: 'c-one' }));
  assert.equal((await ended(other.id)).reason, 'done'); assert.equal((await ended(direct.id)).reason, 'done');
  assert.equal(calls(r.id).length + calls(r.id, 'blocked').length, 0, '没就绪时不启动');
  assert.equal(s.result({ task: r.id }).reason, null);
  await assert.rejects(s.message({ task: r.id, text: '插话', requestId: 'wait-say' }), { code: 'QUEUED' });
  restore();
  assert.equal((await ended(r.id)).reason, 'done');
  assert.match(said().join('\n'), /原正文甲/);
  assert.equal(s.view(r).runs, 1); assert.equal(inbox(r.id, 'crashed').length, 0);
});

test('启动时才被拦：不标崩溃、不停账号；同一编号按原顺序重开', async () => {
  fs.writeFileSync(flag(), '1'); // 检查还说好，启动器已经拦了
  const a = await s.dispatch(job('ECHO 先派的')), b = await s.dispatch(job('ECHO 后派的'));
  await until(() => calls(a.id, 'blocked').length + e.calls('c-line').filter((c) => c.call === 'blocked').length, 30_000, '被拦');
  mode = 'down';
  await waiting(a.id); await waiting(b.id);
  assert.deepEqual(s.store.paused(), {});
  assert.equal(inbox(a.id, 'crashed').length + inbox(b.id, 'crashed').length, 0);
  assert.deepEqual(s.store.queued().map((t) => t.id), [a.id, b.id]);
  assert.equal(s.detail({ task: a.id }).runList[0].reasonLabel, '线路没就绪');
  restore();
  for (const t of [a, b]) { const r = await ended(t.id); assert.equal(r.reason, 'done', JSON.stringify(r)); assert.equal(s.view(t).status.label, '做完'); }
  assert.match(said().join('\n'), /先派的/);
});

test('好坏来回跳不启动，连续就绪才启动', async () => {
  cut();
  const r = await s.dispatch(job('ECHO 跳'));
  fs.rmSync(flag()); mode = 'flap';
  const from = hits; await until(() => hits - from >= 14, 20_000, '查了很多次');
  assert.equal(s.store.lastRun(r.id), undefined); assert.equal(status(r.id).label, '等专线恢复');
  mode = 'up';
  const at = hits;
  assert.equal((await ended(r.id)).reason, 'done');
  assert.ok(hits - at >= 3); // 切换那一刻最多已经攒了 1 次
});

test('等太久只提醒主窗一次，任务接着等', async () => {
  cut();
  const r = await s.dispatch(job('ECHO 久等'));
  await until(() => inbox(r.id, 'line-wait').length, 20_000, '提醒');
  await until(() => notes.sent.some((m) => m.sessionId === s.store.task(r.id).parent), 10_000, '叫主窗');
  await sleep(ALERT + 800);
  assert.equal(inbox(r.id, 'line-wait').length, 1);
  assert.match(notes.sent.find((m) => m.sessionId === s.store.task(r.id).parent).text, /等专线恢复.*专线窗口/);
  assert.equal(status(r.id).code, 'queued');
  restore();
  assert.equal((await ended(r.id)).reason, 'done');
});

test('等待中能停、能改派', async () => {
  cut();
  const stop = await s.dispatch(job('ECHO 停掉的')), move = await s.dispatch(job('ECHO 改派的'));
  assert.equal((await s.stopTask({ task: stop.id })).status.code, 'stopped');
  await s.reassign({ task: move.id, ...codex, chosenBy: 'main', reason: '等不及' });
  assert.equal((await ended(move.id)).reason, 'done'); assert.equal(s.view(move).account, 'x-one');
  restore(); await sleep(CHECK * 10);
  assert.equal(status(stop.id).code, 'stopped'); assert.equal(s.store.lastRun(stop.id), undefined);
});

test('重启调度后接着等，线路好了照样开跑', async () => {
  fs.writeFileSync(flag(), '1');
  const r = await s.dispatch(job('ECHO 重启前派的'));
  mode = 'down'; await waiting(r.id);
  await s.stop(); s = null; // 等线路的任务不算在跑，正常停得下来
  s = await open();
  assert.equal(status(r.id).label, '等专线恢复');
  await sleep(CHECK * 6); assert.equal(s.store.openRun(r.id), undefined);
  restore();
  assert.equal((await ended(r.id)).reason, 'done');
}, { timeout: 90_000 });

test('真的启动失败连续两次照旧暂停，中间夹一次线路拦截也不打断', async () => {
  const { engine } = s, real = engine.create;
  const fail = async (message) => {
    engine.create = async () => { throw new Error(message); };
    try { return await s.dispatch(job('ECHO x')); } finally { engine.create = real; }
  };
  const one = await fail('客户端不兼容'); assert.equal((await ended(one.id)).reason, 'crashed');
  const blocked = await fail('[claude] 专线没连上。 已阻止启动，不走别的线路。');
  assert.equal(status(blocked.id).code, 'queued');
  assert.equal((await ended(blocked.id)).reason, 'done'); // 线路好的，稍后自己重开
  assert.deepEqual(s.store.paused(), {});
  // 上面那个做成了，重新数两次
  for (let i = 0; i < 2; i++) assert.equal((await ended((await fail('找不到程序')).id)).reason, 'crashed');
  assert.match(s.store.paused()['c-line'], /连续两次没启动起来/);
});

test('不走专线的账号看到同样的话照旧算崩溃', async () => {
  const other = path.join(e.root, 'home', 'c-two', 'line-down'); fs.writeFileSync(other, '1');
  try {
    cut(); // 专线断着也不影响它
    for (let i = 0; i < 2; i++) assert.equal((await ended((await s.dispatch(job('ECHO x', { account: 'c-two' }))).id)).reason, 'crashed');
    assert.ok(s.store.paused()['c-two']);
  } finally { fs.rmSync(other); s.unpause({ account: 'c-two' }); }
});

test('续跑时线路断了：话留着，好了自动接着跑', async () => {
  const r = await s.dispatch(job('ECHO 第一轮'));
  await ended(r.id);
  await until(() => s.store.lastEvent(r.id, 'processes-cleared'), 20_000, '进程收掉');
  fs.writeFileSync(flag(), '1');
  await s.resume({ task: r.id, text: 'ECHO 续跑这句', requestId: 'resume-line' });
  mode = 'down'; await waiting(r.id);
  restore();
  const out = await until(() => { const x = s.result({ task: r.id }); return x.reason === 'done' && /续跑这句/.test(x.text) && x; }, 30_000, '续跑完');
  assert.ok(out); assert.equal(s.view(r).runs, 3); assert.equal(s.store.all('SELECT * FROM messages WHERE task=?', r.id).length, 1);
});

test('自动续接时线路断了：好了带着续接说明重开', async () => {
  const r = await s.dispatch(job('HANDOFF-ONCE DROPLINE 原任务正文乙'));
  await waiting(r.id);
  mode = 'down'; await sleep(CHECK * 3); mode = 'up'; fs.rmSync(flag());
  const out = await ended(r.id);
  assert.equal(out.reason, 'done', JSON.stringify(out));
  const last = said().at(-1); assert.match(last, /原任务正文乙/); assert.match(last, /续接说明：/); assert.match(last, /还差丙/);
  assert.equal(s.view(r).handoffs, 1);
});

test('启动器拦下前插进来的话不丢', async () => {
  fs.writeFileSync(flag(), '4000');
  const r = await s.dispatch(job('ECHO 正文丙'));
  await until(() => s.store.openRun(r.id)?.phase === 'sent', 20_000, '已发出');
  await s.message({ task: r.id, text: '补一句丁', requestId: 'late-say' });
  mode = 'down'; await waiting(r.id);
  restore();
  assert.equal((await ended(r.id)).reason, 'done');
  const last = said().at(-1); assert.match(last, /正文丙/); assert.match(last, /补一句丁/);
});

test('续接后在等线路的任务并进别的任务，续接说明跟过去', async () => {
  const src = await s.dispatch(job('HANDOFF-ONCE DROPLINE 原任务戊'));
  await waiting(src.id); mode = 'down';
  const dir = path.join(e.work, 'merge'), hold = await s.dispatch(job('SLOW 3', { ...codex, account: 'c-one', client: 'claude', model: 'haiku', effort: 'none', paths: [dir] }));
  const dst = await s.dispatch(job('ECHO 目标', { account: 'c-one', paths: [dir] }));
  await s.merge({ from: src.id, into: dst.id });
  assert.equal(status(src.id).code, 'merged');
  assert.match(s.store.task(dst.id).prompt, /原任务戊[\s\S]*续接说明[\s\S]*还差丙/);
  await s.stopTask({ task: dst.id }); await s.stopTask({ task: hold.id });
});

test('线路稳了只是目录被占：不再说等专线，也不提醒；续跑时的意外错误不判失败', async () => {
  const first = await s.dispatch(job('ECHO 先做完')); await ended(first.id);
  await until(() => s.store.lastEvent(first.id, 'processes-cleared'), 20_000, '进程收掉');
  fs.writeFileSync(flag(), '1');
  await s.resume({ task: first.id, text: 'ECHO 再续', requestId: 'resume-flaky' });
  mode = 'down'; await waiting(first.id);
  const { engine } = s, real = engine.watch;
  let thrown = 0;
  engine.watch = async (...a) => { if (!thrown++) throw new Error('超时'); return real.apply(engine, a); };
  try {
    restore();
    const out = await until(() => { const x = s.result({ task: first.id }); return x.reason === 'done' && /再续/.test(x.text) && x; }, 30_000, '续跑完');
    assert.ok(thrown >= 2); assert.ok(out);
  } finally { engine.watch = real; }
  cut();
  const dir = path.join(e.work, 'held');
  const waiter = await s.dispatch(job('ECHO 被占', { paths: [dir] }));
  const holder = await s.dispatch(job('SLOW 8', { ...codex, account: 'c-one', client: 'claude', model: 'haiku', effort: 'none', paths: [dir] }));
  restore();
  await until(() => status(waiter.id).label === '排队' && status(waiter.id).waitingFor, 10_000, '只剩目录');
  await sleep(ALERT + 500);
  assert.equal(inbox(waiter.id, 'line-wait').length, 0);
  await s.stopTask({ task: holder.id });
  assert.equal((await ended(waiter.id)).reason, 'done');
});

test('重启后老的等待任务排在新派的前面', async () => {
  cut();
  const old = await s.dispatch(job('ECHO 老任务'));
  await s.stop(); s = null;
  restore(); s = await open();
  const young = await s.dispatch(job('ECHO 新任务'));
  assert.equal(young.status.code, 'queued');
  await ended(old.id); await ended(young.id);
  const at = (id) => s.store.lastRun(id).id;
  assert.ok(at(old.id) < at(young.id));
}, { timeout: 90_000 });

test('排队途中被停掉的任务，不会因为线路没好又记成在等', async () => {
  const d1 = path.join(e.work, 'd1'), d2 = path.join(e.work, 'd2');
  const holder = await s.dispatch(job('SLOW 30', { ...codex, paths: [d1, d2] }));
  cut();
  const first = await s.dispatch(job('ECHO 先开', { ...codex, paths: [d1] })), later = await s.dispatch(job('ECHO 被停', { paths: [d2] }));
  line().block();
  const { engine } = s, real = engine.create;
  engine.create = async (spec) => { if (spec.taskId === first.id) await s.stopTask({ task: later.id }); return real.call(engine, spec); };
  try { await s.stopTask({ task: holder.id }); await s.pump(); await ended(first.id); } finally { engine.create = real; }
  assert.equal(status(later.id).code, 'stopped'); assert.ok(!s.store.queued().some((t) => t.id === later.id));
});
