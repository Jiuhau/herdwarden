import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv, until } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';

let e, s, serial = 0, board, clock;
const job = (prompt, extra = {}) => ({ requestId: 'relay-' + ++serial, parent: 'main', parentClient: 'claude', name: '接力' + serial,
  category: 'general', difficulty: 'normal', prompt, cwd: e.work, chosenBy: 'main', reason: '测试',
  client: 'claude', account: 'c-one', model: 'sonnet', effort: 'medium', ...extra });
const ended = id => until(() => {
  const r = s.result({ task: id });
  return r.reason && r.reason !== 'continued' && !s.store.openRun(id) && r;
}, 45000, '等续接做完');
const flag = id => path.join(e.root, 'home', id, 'no-quota');
const empty = (...ids) => ids.forEach(id => fs.writeFileSync(flag(id), '1'));
const starts = id => e.registry.accounts.filter(a => e.calls(a.id).some(c => c.call === 'start' && c.task?.AGENT_TASK_ID === id)).map(a => a.id);
const setBoard = ids => fs.writeFileSync(board, JSON.stringify({ version: 1, global: { relay: { on: true, waitMinutes: 30 },
  lanes: { other: { order: ids.map(account => ({ account, minWeekly: 0, levels: ['easy','normal','hard'] })), parallel: 0 } } } }));
before(async () => {
  e = await makeEnv({ tickMs: 200, autoSwitch: true });
  board = e.settings.board;
  setBoard(['c-one', 'c-two', 'x-one', 'g-one']);
  clock = () => Date.now();
  s = await new Scheduler(e.settings, { now: () => clock() }).start();
}, { timeout: 90000 });
afterEach(async () => {
  for (const a of e.registry.accounts) fs.rmSync(flag(a.id), { force: true });
  for (const r of s.store.openRuns()) await s.stopTask({ task: r.task });
  e.quota(); setBoard(['c-one', 'c-two', 'x-one', 'g-one']); clock = () => Date.now();
});
after(async () => { await s?.stop({ force: true }); e?.clean(); });

test('后台线独立生效，临界值可派，低于线跳过，回跳不反复派，降到零取消提前交接', async () => {
  const settings = backgroundBelow => fs.writeFileSync(board, JSON.stringify({ version: 1, global: { relay: { startBelow: 50, backgroundBelow } } }));
  const allowed = () => s.boardAdvice({ category: 'general', parent: 'main', difficulty: 'normal' }).order.some(o => o.account === 'c-one');
  settings(25);
  e.quota({ 'c-one': 25 });
  assert.ok(allowed());
  e.quota({ 'c-one': 24 });
  assert.ok(!allowed());
  await assert.rejects(s.dispatch(job('WORK 不分配')), /后台交接线/);
  for (const left of [25, 24, 26]) {
    e.quota({ 'c-one': left });
    assert.ok(!allowed());
  }
  e.quota({ 'c-one': 27 });
  assert.ok(allowed());
  settings(0);
  e.quota({ 'c-one': 24 });
  assert.ok(allowed());
  assert.equal((await ended((await s.dispatch(job('WORK 允许'))).id)).reason, 'done');
});

test('后台剩 4% 在步骤间提醒续接，同一任务只换一次，同家优先', async () => {
  const { id } = await s.dispatch(job('LONG 提前交接'));
  await until(() => s.store.session(id));
  e.quota({ 'c-one': 4 });
  const result = await ended(id);
  assert.equal(result.reason, 'done', JSON.stringify(result));
  assert.deepEqual(result.renewals, ['第 1 轮后换号：c-one → c-two']);
  assert.equal(s.store.all("SELECT task FROM events WHERE task=? AND kind='quota-reminded'", id).length, 1);
  assert.match(JSON.parse(s.store.lastEvent(id, 'continued').data).tail, /后台交接线.*目标甲，还差丙/s);
});

test('后台自定交接线，同家和看板都低先等，别家先恢复就交给它', async () => {
  const doc = JSON.parse(fs.readFileSync(board));
  doc.global.relay.backgroundBelow = 25;
  fs.writeFileSync(board, JSON.stringify(doc));
  const { id } = await s.dispatch(job('LONG 等恢复'));
  await until(() => s.store.session(id));
  const low = { 'c-one': 24, 'c-two': 24, 'x-one': 24, 'g-one': 24 };
  e.quota(low);
  await until(() => s.store.continueWaiting(id));
  e.quota({ ...low, 'x-one': 25 });
  await s.pump();
  assert.ok(!s.store.openRun(id));
  e.quota({ ...low, 'x-one': 80 });
  await s.pump();
  assert.equal((await ended(id)).reason, 'done');
  assert.equal(s.store.task(id).account, 'x-one');
  assert.ok(e.calls('x-one').some(c => c.method === 'turn/start' && c.params.includes('LONG 等恢复')));
});

test('点名或关闭接力，额度低时自然续接不自动换号', async () => {
  for (const named of [true, false]) {
    e.quota();
    fs.writeFileSync(board, JSON.stringify({ version: 1, global: { relay: { on: named } } }));
    const create = s.engine.create;
    s.engine.create = async request => { e.quota({ 'c-one': 4 }); return create(request); };
    try {
      const { id } = await s.dispatch(job('HANDOFF-ONCE', named ? { chosenBy: 'user', userQuote: '就用 c-one' } : {}));
      assert.equal((await ended(id)).reason, 'done');
      assert.equal(s.store.task(id).account, 'c-one');
      assert.ok(!s.store.lastEvent(id, 'quota-reminded'));
    } finally { s.engine.create = create; }
  }
});

test('只设置接力开关，没有排过这类任务时照默认分工跨家接手', async () => {
  fs.writeFileSync(board, JSON.stringify({ version: 1, global: { relay: { on: true } } }));
  empty('c-one', 'c-two');
  const { id } = await s.dispatch(job('WORK 走默认分工'));
  const r = await ended(id);
  assert.equal(r.reason, 'done', JSON.stringify(r));
  assert.equal(s.store.task(id).account, 'x-one');
});
test('同家优先，耗尽后连续跨家，任务编号、主窗、原文不变，型号和档位随难度换，能力不归给最后一家', async () => {
  empty('c-one','c-two','x-one');
  const { id } = await s.dispatch(job('WORK 原任务内容'));
  const r = await ended(id);
  assert.equal(r.reason, 'done', JSON.stringify(r));
  assert.deepEqual(r.renewals, ['第 1 轮后换号：c-one → c-two','第 2 轮后换号：c-two → x-one','第 3 轮后换号：x-one → g-one']);
  const t = s.store.task(id);
  assert.deepEqual([t.parent,t.client,t.model,t.effort], ['main','agy','gemini-fake','high']);
  assert.match(e.calls('g-one').find(c => c.method === 'session/prompt').params, /原任务内容.*先核对现场/s);
  s.result({ task: id, ack: 'main' });
  assert.equal(s.outcomeStats({ client: 'agy' }).length, 0);
});
test('点名不换、曾拒绝的那一家不接，旧账号不循环', async () => {
  empty('c-one','c-two','g-one');
  const first = (await s.dispatch(job('WORK 点名', { chosenBy: 'user', userQuote: '就用 c-one' }))).id;
  assert.equal((await ended(first)).reason, 'quota');
  assert.deepEqual(starts(first), ['c-one']);
  const old = (await s.dispatch(job('REFUSE', { account: 'x-one', client: 'codex', model: 'gpt-fake', chosenBy: 'user', userQuote: '用 x-one' }))).id;
  assert.equal((await ended(old)).reason, 'refused');
  const id = (await s.dispatch(job('WORK 换一家', { retryOf: old }))).id;
  const r = await ended(id);
  assert.equal(r.reason, 'quota');
  assert.deepEqual(r.renewals, ['第 1 轮后换号：c-one → c-two', '第 2 轮后换号：c-two → g-one']);
  assert.equal(s.store.task(id).account, 'g-one');
});
test('接力也认「同时最多几个」：满了的跳过，都满了就等它空出来', async () => {
  const steps = (...ais) => fs.writeFileSync(board, JSON.stringify({ version: 2, lanes: [{ id: 'other', name: '其余的活', note: '' }],
    global: { relay: { on: true, waitMinutes: 30 }, lanes: { other: { steps: ais.map(a => ({ ais: [a] })) } } } }));
  const codex = { client: 'codex', account: 'x-one', model: 'gpt-fake', chosenBy: 'user', userQuote: '用 x-one' };
  steps({ account: 'c-one' }, { account: 'x-one', max: 1 }, { account: 'g-one' });
  empty('c-one', 'c-two');
  const busy = (await s.dispatch(job('SLOW 60', codex))).id;
  await until(() => s.store.openRun(busy), 20000, '占住 x-one');
  const past = (await s.dispatch(job('WORK 跳过满的'))).id;
  assert.equal((await ended(past)).reason, 'done');
  assert.equal(s.store.task(past).account, 'g-one');
  steps({ account: 'c-one' }, { account: 'x-one', max: 1 });
  const id = (await s.dispatch(job('WORK 等空出来'))).id;
  const wait = await until(() => s.store.continueWaiting(id), 35000, '等空出来');
  assert.match(wait.why, /x-one 都满了，在等空出来/);
  await s.stopTask({ task: busy });
  assert.equal((await ended(id)).reason, 'done');
  assert.equal(s.store.task(id).account, 'x-one');
});
test('看板开着，点名到客户端或型号不换家，同家同型号仍能换号', async () => {
  e.quota({ 'c-one': 95, 'c-two': 70 });
  empty('c-one');
  const spec = { account: null, chosenBy: 'user', userQuote: '用这家的 sonnet' };
  const first = await s.dispatch(job('WORK 只点客户端', spec));
  assert.equal((await ended(first.id)).reason,'done');
  assert.deepEqual(starts(first.id), ['c-one','c-two']);
  assert.equal(s.store.task(first.id).model,'sonnet');
  empty('c-two');
  const second = await s.dispatch(job('WORK 不跨家', spec));
  const r = await ended(second.id);
  assert.equal(r.reason,'quota');
  assert.match(r.detail,/不能换家/);
  assert.deepEqual(r.renewals, ['第 1 轮后换号：c-one → c-two']);
});

for (const reuse of [false, true]) test('所有账号额度耗尽，排队中重选，' + (reuse ? '已用过的号有重置后的新读数才能回来' : '别家先恢复就交给它'), async () => {
  const first = reuse ? 'c-one' : 'x-one', now = Date.now(), hour = 3600000, at = now + 2 * hour;
  const update = (changes, when) => {
    const book = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8'));
    for (const [account, remainingPercent] of Object.entries(changes)) {
      book.accounts[account] = { status: 'ok', observedAt: when, windows: [{ key: 'week', label: '周', state: 'known', remainingPercent,
        resetsAt: account === first && !remainingPercent ? at : now + 7 * 24 * hour }] };
    }
    fs.writeFileSync(e.settings.quota, JSON.stringify(book));
  };
  const create = s.engine.create;
  empty('c-one'); if (reuse) empty('c-two');
  s.engine.create = async request => {
    if (request.account === 'c-one') update({ 'c-one': 0, 'c-two': reuse ? 70 : 0, 'x-one': 0, 'g-one': 0 }, now);
    if (request.account === 'c-two') update({ 'c-two': 0 }, now);
    return create(request);
  };
  let id;
  try {
    id = (await s.dispatch(job('WORK 全部用完'))).id;
    await until(() => s.store.continueWaiting(id), 35000, '排队等可用账号');
  } finally { s.engine.create = create; }
  const msg = s.inbox({ parent: 'main' }).find(m => m.task === id && m.kind === 'continue-wait');
  assert.ok(msg.summary.includes(first), msg.summary);
  assert.match(msg.summary, /最早.*\d\d:[0-9]\d.*改派/);
  clock = () => Date.now() + 2 * hour + 5000;
  update({ [first]: 90 }, at - 1);
  if (reuse) { await s.pump(); assert.ok(!s.store.openRun(id)); }
  if (reuse) fs.rmSync(flag('c-one'));
  update({ [first]: 90 }, clock());
  await s.pump();
  const r = await ended(id);
  assert.equal(r.reason, 'done', JSON.stringify(r));
  assert.equal(s.store.task(id).account, first);
  assert.equal(r.renewals.length, reuse ? 2 : 1);
});

test('即将重置不换，排队重启后仍等新读数，再从原号接着跑', async () => {
  empty('c-one');
  const now = Date.now(), at = now + 90000;
  const update = (left, when) => {
    const book = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8'));
    Object.assign(book.accounts['c-one'], { observedAt: when, windows: [{ key: 'week', label: '周', state: 'known', remainingPercent: left, resetsAt: left ? at + 900000 : at }] });
    fs.writeFileSync(e.settings.quota, JSON.stringify(book));
  };
  const create = s.engine.create;
  s.engine.create = async (...args) => { update(0, now); return create.apply(s.engine, args); };
  let id;
  try { id = (await s.dispatch(job('WORK 等重置'))).id; } finally { s.engine.create = create; }
  await until(() => s.store.continueWaiting(id), 30000, '等额度');
  await s.stop({ detach: true });
  s = await new Scheduler(e.settings, { now: () => clock() }).start();
  assert.ok(s.store.continueWaiting(id));
  clock = () => Date.now() + 95000;
  await s.pump(); assert.ok(!s.store.openRun(id));
  fs.rmSync(flag('c-one')); update(90, clock());
  await s.pump();
  assert.equal((await ended(id)).reason, 'done');
  assert.deepEqual(starts(id), ['c-one']);
});
test('跨家启动失败，完整退回上一家的模型、档位、账号和会话', async () => {
  empty('c-one','c-two');
  const real = s.engine.create;
  s.engine.create = x => x.account === 'x-one' ? Promise.reject(Error('假装新会话起不来')) : real(x);
  try {
    const { id } = await s.dispatch(job('WORK 故障'));
    const r = await ended(id);
    assert.equal(r.reason, 'crashed');
    const t = s.store.task(id);
    assert.deepEqual([t.client, t.account, t.model, t.effort], ['claude','c-two','sonnet','medium']);
    assert.ok(s.store.session(id));
  } finally { s.engine.create = real; s.unpause({ account: 'c-two' }); }
});
test('任务移交后按前任设置续接，过期回全局，过旧读数不能接', async () => {
  const { id } = await s.dispatch(job('HANG', { parent: 'old' }));
  await until(() => s.store.session(id));
  s.pause({ account: 'c-two', reason: '测试不走同家' });
  try {
    const data = JSON.parse(fs.readFileSync(board, 'utf8'));
    data.windows = { old: { until: null, lanes: { other: { order: [{ account: 'g-one' }] } } } };
    fs.writeFileSync(board, JSON.stringify(data));
    s.transfer({ task: id, to: 'successor' });
    const preview = () => s.quotaRelay({ task: id });
    assert.equal((await preview()).target.account, 'g-one');
    data.windows.old.until = new Date(Date.now() - 10000).toISOString();
    fs.writeFileSync(board, JSON.stringify(data));
    assert.equal((await preview()).target.account, 'x-one');
    const book = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8'));
    book.accounts['x-one'].observedAt -= 45 * 60000;
    fs.writeFileSync(e.settings.quota, JSON.stringify(book));
    assert.equal((await preview()).target.account, 'g-one');
    assert.equal(s.store.task(id).parent, 'successor');
    assert.equal(s.store.task(id).account, 'c-one');
  } finally { s.unpause({ account: 'c-two' }); }
});
test('旧进程没退不能接力，即使其他账号可用', async () => {
  empty('c-one');
  const kill = s.engine.host.killTask;
  let first = true;
  s.engine.host.killTask = async id => {
    const left = await kill(id);
    if (!first) return left;
    first = false; return [{ pid: 123 }];
  };
  try {
    const { id } = await s.dispatch(job('WORK 旧进程'));
    assert.equal((await ended(id)).reason, 'quota');
    assert.deepEqual(starts(id), ['c-one']);
  } finally { s.engine.host.killTask = kill; }
});
test('模拟只允许最初标记的测试任务，预览不动任务，插话带入新会话', async () => {
  const a = (await s.dispatch(job('HANG'))).id;
  await assert.rejects(s.quotaRelay({ task: a, simulate: true }), /测试标记/);
  await s.stopTask({ task: a });
  const id = (await s.dispatch(job('HANG 原任务', { relayTest: true }))).id;
  await until(() => s.store.session(id));
  const before = s.store.openRun(id);
  const plan = await s.quotaRelay({ task: id });
  assert.match(plan.body, /原任务/);
  assert.equal(s.store.openRun(id).id, before.id);
  assert.equal(plan.target.account, 'c-two');
  s.store.run("INSERT INTO messages(task,run,text,wanted,effective,state,request_id,at) VALUES(?,?,?,'now','now','ok',?,?)", id, before.id, '中途修改', 'say', Date.now());
  await s.quotaRelay({ task: id, simulate: true });
  assert.equal(s.store.task(id).account, 'c-two');
  assert.match(JSON.parse(s.store.lastEvent(id, 'continued').data).tail, /中途修改/);
});
