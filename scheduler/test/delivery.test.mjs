// 没回执的插话：过去的记丢失、在跑的告诉主窗，都不再进报警
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';

let e, s, notes, n = 0;
const start = async () => { notes = new RecordingNotifier(); s = await new Scheduler(e.settings, { notifier: notes }).start(); };
before(async () => { e = await makeEnv({ tickMs: 400 }); await start(); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const job = (prompt, extra = {}) => ({ requestId: 'r' + ++n, parent: 'main-1', parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...extra });
const go = async (prompt, extra) => (await s.dispatch(job(prompt, extra))).id;
const ended = (id) => until(() => !s.store.openRun(id) && s.result({ task: id }).reason, 30_000, '任务结束');
const sent = (id) => until(() => s.store.openRun(id)?.phase === 'sent' && s.store.openRun(id), 30_000, '开跑');
// 造一条停在「投递中」的插话
const pend = (task, run, requestId, extra = {}) => s.store.insert('messages', { task, run: run.id, request_id: requestId, text: '把结论\n写进回报', wanted: 'step', effective: 'step', state: 'pending', at: Date.now(), ...extra });
const state = (requestId) => s.store.get('SELECT state FROM messages WHERE request_id=?', requestId).state;
const count = (table, task, kind) => s.store.get(`SELECT COUNT(*) n FROM ${table} WHERE task=? AND kind=?`, task, kind).n;
const delivery = () => s.health().alerts.filter((a) => a.kind === 'delivery' || /插话/.test(a.message));

test('那一轮已经结束又没回执：记成丢失，重启也不重提，同一请求编号不算送到', async () => {
  const id = await go('ECHO 一'); await ended(id);
  const run = s.store.lastRun(id);
  pend(id, run, 'gone-step');
  await s.stop({ detach: true }); await start();
  assert.equal(state('gone-step'), 'lost');
  assert.deepEqual(delivery(), []);
  assert.equal(count('events', id, 'delivery-lost'), 1);
  assert.equal(count('inbox', id, 'delivery'), 0);
  await s.stop({ detach: true }); await start();
  assert.equal(count('events', id, 'delivery-lost'), 1);
  assert.deepEqual(delivery(), []);
  await assert.rejects(s.message({ task: id, text: '把结论\n写进回报', requestId: 'gone-step' }), { code: 'LOST' });
});

test('那一轮还在跑、核不准：只告诉主窗一次，不重发，不进报警', async () => {
  const id = await go('SLOW 60', { name: '查日志' }), run = await sent(id);
  pend(id, run, 'live-step');
  const { receipt, send } = s.engine; let sends = 0;
  s.engine.receipt = async (key) => key === 'send:live-step' ? { state: 'pending' } : receipt(key);
  s.engine.send = async (...args) => { sends++; return send.apply(s.engine, args); };
  try { await s.recover(); await s.recover(); }
  finally { s.engine.receipt = receipt; s.engine.send = send; }
  assert.equal(sends, 0);
  assert.equal(state('live-step'), 'pending');
  assert.deepEqual(delivery(), []);
  const rows = s.inbox({ parent: 'main-1' }).filter((i) => i.task === id && i.kind === 'delivery');
  assert.equal(rows.length, 1);
  assert.match(rows[0].summary, /查日志.*把结论 写进回报.*没核到送达.*由你决定/);
  await until(() => notes.sent.some((m) => /「查日志」插话没核到送达/.test(m.text)), 10_000, '叫主窗');
  await s.stopTask({ task: id });
  await s.recover();
  assert.equal(state('live-step'), 'lost');
});

test('合并的话丢了：被并的任务不算合并、照常开跑，再合并不被旧编号卡住', async () => {
  const dir = path.join(e.work, 'merge'), dst = await go('SLOW 60', { paths: [dir] }), run = await sent(dst);
  const src = await go('ECHO 被并的', { paths: [dir] });
  const { receipt, send } = s.engine;
  s.engine.send = async () => { throw new Error('没回执'); };
  try {
    await assert.rejects(s.merge({ from: src, into: dst }), /没回执/);
    s.engine.send = send;
    s.engine.receipt = async (key) => key === 'send:merge-' + src ? { state: 'pending' } : receipt(key);
    await s.recover();
    await assert.rejects(s.merge({ from: src, into: dst }), { code: 'UNCERTAIN' });
    s.pump(); await sleep(500);
    assert.equal(s.store.lastRun(src), undefined);
    await s.stopTask({ task: dst });
    await s.recover();
  } finally { s.engine.receipt = receipt; s.engine.send = send; }
  assert.equal(state('merge-' + src), 'lost');
  s.pump(); await ended(src);
  assert.equal(s.result({ task: src }).reason, 'done');

  const other = await go('SLOW 60', { paths: [dir] }); await sent(other);
  const again = await go('ECHO 又一个', { paths: [dir] });
  pend(other, { id: -1 }, 'merge-' + again, { merging: again, state: 'lost' });
  assert.equal((await s.merge({ from: again, into: other })).from.status.code, 'merged');
  await s.stopTask({ task: other });
});

test('续跑的话被线路挡下：留着等线路的不记丢失；换编号补发过的认补发那次', async () => {
  const id = await go('ECHO 二'); await ended(id);
  const held = s.store.startRun(id, { generation: s.engine.generation, message_id: 'held', prompt: '接着做' });
  s.store.endRun(held, 'line', {}); s.store.event(id, 'line-wait', {});
  pend(id, held, 'held', { wanted: 'turn', effective: 'turn' });
  await s.recover();
  assert.equal(state('held'), 'ok');
  s.store.event(id, 'cancelled', {});

  const later = s.store.startRun(id, { generation: s.engine.generation, message_id: 'moved', prompt: '接着做' });
  s.store.endRun(later, 'line', {});
  s.store.endRun(s.store.startRun(id, { generation: s.engine.generation, message_id: 'moved-line' + later.n, prompt: '接着做' }), 'done', {});
  pend(id, later, 'moved', { wanted: 'turn', effective: 'turn' });
  const { receipt } = s.engine;
  s.engine.receipt = async (key) => key === 'send:moved-line' + later.n ? { state: 'ok' } : receipt(key);
  try { await s.recover(); } finally { s.engine.receipt = receipt; }
  assert.equal(state('moved'), 'ok');
});

test('会话对不上的报警带任务名', async () => {
  const id = await go('SLOW 60', { name: '整理文档' }); await sent(id);
  const { snapshot } = s.engine;
  s.engine.snapshot = async (agent) => ({ ...await snapshot.call(s.engine, agent), labels: { task: '别的' } });
  try { await s.recover(); } finally { s.engine.snapshot = snapshot; }
  const alert = s.health().alerts.find((a) => a.kind === 'identity' && a.message.includes(id.slice(0, 8))); // 机器慢时上一条的任务可能还没收完，也会报一条
  assert.match(alert.message, /「整理文档」/);
  assert.ok(alert.message.includes(id.slice(0, 8)) && !alert.message.includes(id));
  await s.stopTask({ task: id });
});
