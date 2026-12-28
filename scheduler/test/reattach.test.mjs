import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';
import { historySince, replySince } from '../lib/history.mjs';

test('断线完成、权限重放、插话回执丢失、目录占用和通知去重', async t => {
  const e = await makeEnv({ tickMs: 300 }), notifier = new RecordingNotifier();
  let s;
  const start = async () => { s = await new Scheduler(e.settings, { notifier }).start(); };
  t.after(async () => { await s?.stop({ force: true }); e.clean(); });
  await start();
  assert.throws(() => new Scheduler(e.settings), { code: 'BUSY' });
  const go = (prompt, devices = []) => s.dispatch({ requestId: prompt, prompt, cwd: e.work, parent: 'owner',
    parentClient: 'claude', name: prompt, category: 'test', client: 'claude', model: 'haiku',
    account: 'c-one', effort: 'none', chosenBy: 'main', reason: 'test', devices });
  const ask = await go('ASK', ['sim']);
  const perm = await until(() => s.store.pendingPermissions(ask.id)[0]);
  const initial = s.engine;
  initial.socket.destroy();
  await until(() => s.engine !== initial && s.engine.up && !s.health().unverified);
  assert.equal(s.engine.generation, initial.generation);
  assert.equal(s.store.pendingPermissions(ask.id)[0].id, perm.id);
  const waiting = await go('ECHO 后来者', ['sim']);
  const { id } = await go('SLOW 4');
  await until(() => e.calls('c-one').some(x => x.child));
  const original = s.engine.send;
  s.engine.send = async (...args) => { await original(...args); throw new Error('丢应答'); };
  const msg = { task: id, requestId: 'once', text: '只收一次' };
  await assert.rejects(s.message(msg), /丢应答/);
  const gen = s.engine.generation;
  await s.stop({ detach: true });
  await sleep(5000);
  await start();
  assert.equal(s.engine.generation, gen);
  assert.equal(s.detail({ task: waiting.id }).status.code, 'queued');
  assert.equal(s.store.pendingPermissions(ask.id)[0].id, perm.id);
  assert.equal((await s.message(msg)).duplicate, true);
  assert.equal(s.result({ task: id }).reason, 'done');
  assert.match(s.result({ task: id }).text, /只收一次/);
  assert.equal(e.calls('c-one').filter(x => x.user === msg.text).length, 1);
  await until(() => s.store.get("SELECT 1 FROM inbox WHERE task=? AND notified='woke'", id));
  const count = notifier.sent.length;
  await s.stop({ detach: true });
  await start();
  await sleep(500);
  assert.equal(notifier.sent.length, count);
  for (const [task, kind] of [[ask.id, 'permission'], [id, 'done']])
    assert.equal(s.store.get('SELECT COUNT(*) n FROM inbox WHERE task=? AND kind=?', task, kind).n, 1);
  await s.permit({ id: perm.id, decision: 'allow', response: { updatedInput: { answers: { '用哪个方案？': '甲' } } }, by: 'owner' });
  await until(() => s.result({ task: waiting.id }).reason, 10000).catch(() => assert.fail(JSON.stringify([s.health(),s.list()])));
  assert.equal(s.result({ task: waiting.id }).reason, 'done', JSON.stringify(s.result({ task: waiting.id })));
  assert.equal(s.result({ task: ask.id }).reason, 'done');
});

test('向前翻页，重置后回翻，不拿上一轮或同文旧回复充数', async () => {
  const run = { cursor: JSON.stringify({ epoch: 'a', seq: 3 }), message_id: 'm' };
  const user = { item: { type: 'user_message', clientMessageId: 'm' }, seqEnd: 4 };
  const msg = { item: { type: 'assistant_message', text: '答复' }, seqStart: 5, seqEnd: 5 };
  const pages = [{ entries: [user], hasNewer: true, endCursor: { epoch: 'a', seq: 4 } },
    { entries: [msg], endCursor: { epoch: 'a', seq: 5 } }];
  assert.equal(await replySince(() => pages.shift(), run), '答复');
  const reset = [{ reset: true }, { entries: [msg], hasOlder: true, startCursor: { epoch: 'b', seq: 5 } }, { entries: [user] }];
  assert.equal(await replySince(() => reset.shift(), run), '答复');
  assert.equal(await replySince(() => ({ entries: [{ item: { type: 'user_message' } }, msg] }), run), '');
});

test('收尾只采用当前回复区间的工具调用，分页中重复回执只算一次', async () => {
  const run = { cursor: JSON.stringify({ epoch: 'a', seq: 3 }), message_id: 'm' };
  const user = { item: { type: 'user_message', clientMessageId: 'm' }, seqStart: 4, seqEnd: 4 };
  const call = { item: { type: 'tool_call', callId: 'new', status: 'running' }, seqStart: 5, seqEnd: 5 };
  const receipt = { ...call, item: { ...call.item, status: 'completed' }, seqEnd: 6 };
  const msg = { item: { type: 'assistant_message', text: '答复' }, seqStart: 7, seqEnd: 7 };
  const pages = [{ entries: [user, call], hasNewer: true, endCursor: { epoch: 'a', seq: 5 } },
    { entries: [receipt, msg], endCursor: { epoch: 'a', seq: 7 } }];
  assert.deepEqual(await historySince(() => pages.shift(), run), { text: '答复', tools: [receipt.item] });
  const old = { ...receipt, item: { ...receipt.item, callId: 'old' }, seqStart: 2, seqEnd: 3 };
  const reset = [{ reset: true }, { entries: [old, user, msg], endCursor: { epoch: 'b', seq: 7 } }];
  assert.deepEqual(await historySince(() => reset.shift(), run), { text: '答复', tools: [] });
  assert.deepEqual(await historySince(() => ({ entries: [msg] }), { message_id: 'm' }), { text: '', tools: null });
});

test('同一原生轮插话前的回执仍属于这一轮，上一轮回执排除', async () => {
  const row = (seq, turnId, item) => ({ seqStart: seq, seqEnd: seq, turnId, item });
  const done = { type: 'tool_call', callId: 'current', status: 'completed' };
  const pages = [
    { entries: [row(5, 'now', { type: 'user_message' }), row(6, 'now', { type: 'assistant_message', text: '未完成' })], hasOlder: true, startCursor: { epoch: 'a', seq: 5 } },
    { entries: [row(2, 'old', { type: 'tool_call', callId: 'old', status: 'completed' }), row(3, 'now', { type: 'user_message' }), row(4, 'now', done)], hasOlder: false },
  ];
  assert.deepEqual(await historySince(() => pages.shift(), {}, 'now'), { text: '未完成', tools: [done] });
});
