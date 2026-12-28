// 上下文续接、通知、转归属、模拟器排队、旧拒绝记录导入、导出。
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { makeEnv, until, sleep, alive } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { RecordingNotifier, WindowNotifier } from '../lib/notify.mjs';

let e, s, notes, n = 0;
before(async () => { e = await makeEnv({ tickMs: 200, autoSwitch: false }); notes = new RecordingNotifier(); s = await new Scheduler(e.settings, { notifier: notes }).start(); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });
beforeEach(() => { notes.reply = () => ({ how: 'woke' }); notes.toastOk = true; });

const job = (prompt, extra = {}) => ({ requestId: 'r' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...extra });
const go = async (prompt, extra) => (await s.dispatch(job(prompt, extra))).id;
const ended = (id, ms) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const starts = (id) => e.calls('c-one').filter((c) => c.call === 'start' && c.task?.AGENT_TASK_ID === id);
const about = (id) => { const { parent } = s.store.task(id); return notes.sent.filter((m) => m.sessionId === parent); };

test('后台任务带三个变量，续接文件开跑时不存在，没有窗口变量', async () => {
  const id = await go('ECHO 变量'); await ended(id);
  const [c] = starts(id); assert.equal(c.task.AGENT_TASK_PARENT, s.store.task(id).parent); assert.ok(path.isAbsolute(c.task.AGENT_TASK_HANDOFF)); assert.ok(!fs.existsSync(c.task.AGENT_TASK_HANDOFF));
  assert.deepEqual(c.env.filter((k) => /^(?:HERDR_|HERDWARDEN_(?!WRITE_GUARD$))/.test(k)), []);
});

test('续接：旧进程死了才开新会话，任务编号不变，原任务、续接说明、中途补充都带过去', async () => {
  const id = await go('HANDOFF-ONCE SLOW-NOT 原任务正文'), r = await ended(id), v = s.view({ id });
  assert.equal(r.reason, 'done', JSON.stringify(r)); assert.equal(v.handoffs, 1); assert.equal(v.runs, 2);
  const [a, b] = starts(id); assert.equal(starts(id).length, 2); assert.ok(!alive(a.pid)); assert.notEqual(a.task.AGENT_TASK_HANDOFF, b.task.AGENT_TASK_HANDOFF); assert.equal(b.resume, undefined); assert.equal(a.model, b.model);
  const said = e.calls('c-one').find((c) => c.pid === b.pid && c.user).user; assert.match(said, /原任务正文/); assert.match(said, /还差丙/); assert.ok(!said.includes('【续接】'));
  assert.deepEqual(s.detail({ task: id }).runList.map((x) => x.reasonLabel), ['续接', '做完']);
  assert.deepEqual(s.inbox({ parent: v.parent }).map((i) => i.kind), ['done'], '续接本身不打扰主窗');
  assert.ok((await s.process({ task: id, segment: 1 })).entries.some((x) => /写好了续接文件/.test(x.text ?? ''))); await assert.rejects(s.process({ task: id, segment: 3 }), { code: 'SEGMENT' });
  // 续接后还能照常续跑新会话；旧的续接文件不会再触发
  await s.resume({ task: id, text: 'ECHO 再来', requestId: 'again' }); assert.match((await ended(id)).text, /再来/); assert.equal(s.view({ id }).handoffs, 1);
});

test('续接文件没写完整：不续接，报结果不明', async () => {
  const r = await ended(await go('HANDOFF-BAD')); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /没写完整/);
});

test('连续续接超过 5 次：停下交主窗，进程清掉', { timeout: 90_000 }, async () => {
  const id = await go('HANDOFF'), r = await ended(id, 80_000); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /连续续接 5 次/); assert.equal(s.view({ id }).handoffs, 5);
  assert.deepEqual(await s.engine.host.taskProcesses(id), []); assert.equal(starts(id).length, 6);
});

test('旧进程没死干净：不开新会话', async () => {
  const real = s.engine.host.killTask; s.engine.host.killTask = async (...a) => { await real(...a); return [{ pid: 1 }]; };
  try { const id = await go('HANDOFF-ONCE'), r = await ended(id); assert.equal(r.reason, 'crashed'); assert.match(r.detail, /没死干净/); assert.equal(starts(id).length, 1); } finally { s.engine.host.killTask = real; }
});

test('新会话没启动起来：退回旧会话，主窗还能续', async () => {
  const real = s.engine.create; let k = 0; s.engine.create = (x) => ++k > 1 ? Promise.reject(new Error('起不来')) : real.call(s.engine, x);
  const id = await go('HANDOFF-ONCE'); const first = await until(() => s.store.session(id), 20_000, '会话');
  const r = await ended(id); s.engine.create = real;
  assert.equal(r.reason, 'crashed'); assert.equal(s.store.session(id), first);
  await s.resume({ task: id, text: 'ECHO 接着', requestId: 'back' }); assert.match((await ended(id)).text, /接着/); assert.match((await s.export({ task: id, process: true })).markdown, /## 过程/);
});

test('续接时有部分拒绝：记下来、通知主窗，其余接着做', async () => {
  const id = await go('HANDOFF-ONCE HANDOFF-PART', { category: 'part' }), r = await ended(id); assert.equal(r.reason, 'done');
  assert.equal(s.refusals({ category: 'part' }).length, 1); assert.deepEqual(s.inbox({ parent: s.store.task(id).parent }).map((i) => i.kind), ['partial-refusal', 'done']);
});

test('通知：先落库再送；说清哪个任务什么结果去哪取，不贴全文', async () => {
  let stored = null; notes.reply = (m) => { stored = s.inbox({ parent: m.sessionId }).length; return { how: 'woke' }; };
  const id = await go('ECHO 很长的结果正文'); await ended(id); const [m] = await until(() => about(id).length && about(id), 5000, '通知');
  assert.equal(stored, 1); assert.equal(m.client, 'claude'); assert.match(m.text, /「任务\d+」做完.*inbox.*result/); assert.ok(!m.text.includes('很长的结果正文'));
  await sleep(1200); assert.equal(about(id).length, 1, '叫醒过就不再叫');
});

test('通知失败或主窗忙：消息不丢，用同一编号隔一会儿再试，收走就停', async () => {
  let k = 0; notes.reply = () => { k++; if (k === 1) throw new Error('断了'); return k === 2 ? { how: null } : { how: 'toast' }; };
  const id = await go('ECHO 重试'); await ended(id); await until(() => k >= 4, 10_000, '重试');
  assert.equal(new Set(about(id).map((m) => m.key)).size, 1); const { parent } = s.store.task(id), [i] = s.inbox({ parent });
  assert.equal(s.store.get('SELECT notified FROM inbox WHERE id=?', i.id).notified, 'toast');
  s.ack({ ids: [i.id], parent }); await sleep(300); const seen = k; await sleep(1500); assert.equal(k, seen);
});

test('同一主窗几乎同时来几条：并成一次', async () => {
  e.settings.notifyDelayMs; s.outbox.delay = 1500;
  try { const a = await go('ECHO 甲', { parent: 'batch' }), b = await go('ECHO 乙', { parent: 'batch' }); await ended(a); await ended(b);
    await until(() => notes.sent.some((m) => m.sessionId === 'batch'), 6000); await sleep(800); const got = notes.sent.filter((m) => m.sessionId === 'batch'); assert.equal(got.length, 1, JSON.stringify(got)); assert.equal(got[0].text.match(/做完/g).length, 2); } finally { s.outbox.delay = 50; }
});

test('主窗已续窗：送的时候发现，任务和未读自动归到新窗，之后直接送新窗', async () => {
  notes.reply = (m) => m.sessionId === 'old-win' ? { how: 'woke', sessionId: 'new-win', name: '续1·主窗', client: 'codex' } : { how: 'woke' };
  const id = await go('ECHO 搬家', { parent: 'old-win' }); await ended(id); await until(() => s.store.task(id).parent === 'new-win', 5000, '改归属');
  const t = s.store.task(id); assert.equal(t.parent_name, '续1·主窗'); assert.equal(t.parent_client, 'codex'); assert.equal(s.inbox({ parent: 'new-win' }).length, 1);
  await s.resume({ task: id, text: 'ECHO 又一条', requestId: 'moved' }); await ended(id); await until(() => notes.sent.some((m) => m.sessionId === 'new-win' && m.client === 'codex'), 5000, '送新窗');
});

test('移交：新主窗马上知道，哪怕旧主窗已经叫过；自动续窗的不重复叫', async () => {
  const id = await go('ECHO 移交', { parent: 'give' }); await ended(id); await until(() => s.store.get('SELECT notified FROM inbox WHERE task=?', id).notified === 'woke', 5000); s.transfer({ from: 'give', to: 'take', toClient: 'agy' });
  await until(() => notes.sent.some((m) => m.sessionId === 'take' && m.client === 'agy'), 5000, '叫新主窗'); await sleep(800); assert.equal(notes.sent.filter((m) => m.sessionId === 'take').length, 1);
  notes.reply = (m) => ({ how: 'woke', ...(m.sessionId === 'auto-old' ? { sessionId: 'auto-new' } : {}) }); const b = await go('ECHO 自动', { parent: 'auto-old' }); await ended(b); await until(() => s.store.task(b).parent === 'auto-new', 5000); await sleep(1000); assert.equal(notes.sent.filter((m) => m.sessionId === 'auto-new').length, 0);
});

test('没写主窗是哪家：按会话记录认出来；认不出就弹桌面通知，不会悄悄没了', async () => {
  const sid = '11111111-2222-4333-8444-555555555555', f = path.join(e.root, 'home', 'c-two', 'projects', 'p', sid + '.jsonl'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}\n');
  const a = await go('ECHO 认得', { parent: sid, parentClient: undefined }); assert.equal(s.store.task(a).parent_client, 'claude'); await ended(a); await until(() => notes.sent.some((m) => m.sessionId === sid && m.client === 'claude'), 5000);
  const b = await go('ECHO 不认得', { parent: 'nobody', parentClient: undefined }); await ended(b); await until(() => notes.toasts.some((t) => /「任务\d+」做完/.test(t.text)), 5000, '桌面通知'); assert.ok(!notes.sent.some((m) => m.sessionId === 'nobody')); assert.equal(s.store.get('SELECT notified FROM inbox WHERE task=?', b).notified, 'toast');
});

test('主窗自己停的不叫它；别人停的要叫；别人的任务不能动', async () => {
  const a = await go('SLOW 60'), p = s.store.task(a).parent; await until(() => s.store.session(a), 20_000);
  await assert.rejects(s.stopTask({ task: a, by: 'someone' }), { code: 'OWNER' }); await assert.rejects(s.message({ task: a, text: 'x', requestId: 'own', by: 'someone' }), { code: 'OWNER' });
  await s.stopTask({ task: a, by: p }); await sleep(600); assert.equal(about(a).length, 0); assert.equal(s.inbox({ parent: p }).length, 1);
  const b = await go('SLOW 60'); await until(() => s.store.session(b), 20_000); await s.stopTask({ task: b }); await until(() => about(b).length, 5000, '通知被停');
});

test('必须用户定的：弹桌面通知；没弹出去会再试，弹过不重复；系统报警也弹', async () => {
  const id = await go('ASK'); await until(() => s.store.pendingPermissions(id)[0], 20_000); await until(() => about(id).length, 5000, '先叫主窗');
  const i = s.inbox({ parent: s.store.task(id).parent }).find((x) => x.kind === 'permission'), mine = () => notes.toasts.filter((t) => t.key === 'user-' + i.id).length;
  notes.toastOk = false; s.escalate({ id: i.id }); await until(() => mine() >= 2, 5000, '再试'); notes.toastOk = true; await sleep(1500); const k = mine(); await sleep(1200); assert.equal(mine(), k);
  s.outbox.alert('sys-1', '执行后台停了'); await until(() => notes.toasts.some((t) => t.key === 'sys-1'), 5000); await s.stopTask({ task: id });
  assert.ok(!s.inbox({ parent: s.store.task(id).parent }).some((x) => x.kind === 'permission'), '过时的授权提醒不留着'); assert.ok(!s.inbox({ forUser: true }).some((x) => x.id === i.id));
});

test('真通知走单独进程：正常、抛错、卡死都不拖累调度程序', async () => {
  const log = path.join(e.root, 'n.jsonl'), w = new WindowNotifier(path.join(import.meta.dirname, 'fake', 'notify.mjs'), { timeoutMs: 1500, env: { ...process.env, FAKE_NOTIFY_LOG: log } });
  assert.equal((await w.window({ client: 'claude', sessionId: 'x', text: '引号"和\n换行', key: 'k' })).how, 'woke'); assert.match(fs.readFileSync(log, 'utf8'), /引号/); assert.equal(await w.toast({ title: 'a', text: 'b', key: 'c' }), true);
  await assert.rejects(w.window({ text: '炸' }), /没给结果/); await assert.rejects(w.window({ text: '卡' }), /没回/);
});

test('声明同一台模拟器的排队，不同的不等；只记录不领用', async () => {
  const a = await go('SLOW 3', { devices: ['LD3'] }), b = await s.dispatch(job('ECHO 轮到了', { devices: ['ld3'] })); assert.equal(b.status.code, 'queued'); assert.ok(b.status.waitingFor); assert.deepEqual(b.devices, ['ld3']);
  assert.equal((await ended(await go('ECHO 别的', { devices: ['ld4'] }))).reason, 'done'); assert.ok(s.store.openRun(a)); await ended(a); assert.match((await ended(b.id)).text, /轮到了/);
});

test('后台任务的会话编号不能当主窗再派活；认得出进程属于哪个任务', async () => {
  const id = await go('SLOW 60'), sid = await until(() => s.store.session(id), 20_000); await assert.rejects(s.dispatch(job('ECHO x', { parent: sid })), { code: 'NESTED' });
  const [p] = await until(async () => { const l = await s.engine.host.taskProcesses(id); return l.length > 2 && l; }, 10_000); assert.equal((await s.whose({ pid: p.pid })).task, id); assert.equal((await s.whose({ pid: process.pid })).task, null); await s.stopTask({ task: id });
});

test('旧拒绝记录：整批导入，重复不重记，坏的列出来，Codex 12-12 起标中转', () => {
  const row = (externalId, client, at, x = {}) => ({ client, model: 'm1', category: 'old', at, externalId, reason: '安全限制', scope: 'whole', ...x });
  const rows = [row('a', 'codex', '2026-12-11T15:59:00Z'), row('b', 'codex', '2026-12-11T16:00:00Z'), row('c', 'claude', Date.parse('2026-12-14'), { scope: '部分', part: '丁' }), row('d', 'claude', '不是时间'), row(undefined, 'claude', 1)];
  const r = s.importRefusals({ rows }); assert.deepEqual([r.added, r.duplicate, r.bad.map((b) => b.index)], [3, 0, [3, 4]]);
  assert.deepEqual(s.importRefusals({ rows: rows.slice(0, 3) }), { added: 0, duplicate: 3, bad: [] });
  const got = Object.fromEntries(s.refusals({ category: 'old' }).map((x) => [x.external_id, x])); assert.deepEqual(got.a.tags, []); assert.deepEqual(got.b.tags, ['可能经过加提示词的中转']); assert.equal(got.c.scope, 'partial'); assert.equal(got.c.source, 'imported');
});

test('公司号：拒绝后换人免确认，只认真拒绝过的；同一条链里公司号拒绝过就不免；其他情况照旧要确认', async () => {
  const c = e.registry.accounts.find((a) => a.id === 'c-two'), real = s.accounts.now, company = (retryOf, x = {}) => s.dispatch(job('ECHO 后备', { account: 'c-two', userQuote: '用第二个号', retryOf, ...x })), no = { code: 'CONFIRM' };
  const before = process.env.AGENTS_REGISTRY_FILE; process.env.AGENTS_REGISTRY_FILE = e.settings.registry; // 要不要确认按账号名单算，指到测试名单
  c.confirmRule = 'beijing-fri-sat-or-confirmed'; c.dispatch = 'named'; e.saveRegistry(); s.accounts.now = () => Date.parse('2026-12-16T12:00:00+08:00');
  try {
    const whole = await go('REFUSE'), part = await go('REFUSE-PART'), quota = await go('QUOTA'), fine = await go('ECHO 好'); for (const id of [whole, part, quota, fine]) await ended(id);
    await assert.rejects(company(), no); await assert.rejects(company(quota), no); await assert.rejects(company(fine), no);
    const a = await company(whole); assert.match(s.detail({ task: a.id }).pickHow, /免确认/); assert.equal(JSON.parse(s.store.lastEvent(a.id, 'dispatched').data).companyFallback, true); assert.equal((await ended(a.id)).reason, 'done'); await ended((await company(part)).id);
    // 甲拒 → 公司拒 → 丙拒：不管从链上哪一环再换，公司号都不再免
    const x = await go('REFUSE'); await ended(x); const y = await s.dispatch(job('REFUSE', { account: 'c-two', userQuote: '用第二个号', retryOf: x })); await ended(y.id); const z = await go('REFUSE', { retryOf: y.id }); await ended(z);
    for (const id of [x, y.id, z]) await assert.rejects(company(id), no); assert.ok((await company(z, { companyConfirmed: true })).id);
    // 判错作废的不算拒绝
    const v = await go('REFUSE'); await ended(v); s.updateRefusal({ id: s.refusals().find((r) => r.task === v).id, voidReason: '误判' }); await assert.rejects(company(v), no);
    c.dispatch = 'auto'; e.saveRegistry(); assert.ok((await company()).id, '设成自动，哪天都不用确认');
  } finally { s.accounts.now = real; c.confirmRule = null; c.dispatch = 'auto'; e.saveRegistry(); if (before === undefined) delete process.env.AGENTS_REGISTRY_FILE; else process.env.AGENTS_REGISTRY_FILE = before; }
});

test('导出：一份 Markdown 里有任务、每轮、续接、插话、拒绝、消息，正文里的代码块不破版', async () => {
  const id = await go('HANDOFF-ONCE HANDOFF-PART 正文 | 竖线\n```js\n1\n```', { category: 'exp' }); await ended(id); await s.resume({ task: id, text: 'ECHO 导出前补一句', requestId: 'exp' }); await ended(id);
  const { markdown: m } = await s.export({ task: id, process: true });
  for (const want of ['# 任务', '````text\nHANDOFF-ONCE', '## 每轮经过', '| 1 |', '续接 | 1 次', '第 1 轮后换新会话', '导出前补一句', '## 拒绝', '## 给主窗的消息', '第 1 个会话的过程', '第 2 个会话的过程']) assert.ok(m.includes(want), want + '\n' + m);
});

test('老库打开时补列，原有记录还在', async () => {
  const { DatabaseSync } = await import('node:sqlite'), { Store } = await import('../lib/store.mjs'), f = path.join(e.root, 'old.sqlite'), db = new DatabaseSync(f);
  db.exec("CREATE TABLE inbox(id INTEGER PRIMARY KEY, task TEXT NOT NULL, run INTEGER, kind TEXT NOT NULL, summary TEXT NOT NULL, at INTEGER NOT NULL, read_at INTEGER, for_user INTEGER NOT NULL DEFAULT 0, notified TEXT); INSERT INTO inbox(task,kind,summary,at) VALUES('t','done','旧',1)"); db.close();
  const a = new Store(f); assert.equal(a.get('SELECT tries FROM inbox').tries, 0); a.close(); const b = new Store(f); assert.equal(b.get('SELECT summary FROM inbox').summary, '旧'); b.close();
});

test('派发次数算上旧系统的；窗口里的拒绝单独数，不进比例', () => {
  const old = (externalId, x = {}) => ({ externalId, at: 1, client: 'claude', model: 'm9', category: 'stat', ...x });
  assert.deepEqual(s.importOldTasks({ rows: [old('o1'), old('o2'), old('o3'), old('o4')] }), { added: 4, duplicate: 0 });
  assert.equal(s.importOldTasks({ rows: [old('o1')] }).duplicate, 1);
  const no = (externalId, x = {}) => ({ externalId, at: 1, client: 'claude', model: 'm9', category: 'stat', scope: 'whole', reason: '不做', ...x });
  s.importRefusals({ rows: [no('r1'), no('r2', { origin: 'window' }), no('r3', { model: 'm8' })] });
  const by = Object.fromEntries(s.refusalStats({ category: 'stat' }).map((r) => [r.model, r]));
  assert.deepEqual([by.m9.dispatched, by.m9.refused, by.m9.inWindow, by.m9.rate], [4, 1, 1, 25]);
  assert.equal(by.m8.dispatched, 1); // 有拒绝就至少派过一次
});

test('官方拦截：半小时内连着的算一次，模型名和派活名单一致', async () => {
  const { blocksIn } = await import('../scan-blocks.mjs');
  const c = (at, model = 'claude-opus-5-5') => JSON.stringify({ type: 'assistant', timestamp: at, message: { model, stop_reason: 'refusal' } });
  const got = blocksIn('claude', [c('2026-12-10T15:27:00Z'), c('2026-12-10T15:29:00Z'), c('2026-12-10T16:30:00Z'), c('2026-12-10T15:29:30Z', 'claude-opus-5'), JSON.stringify({ type: 'user', message: { content: '"refusal"' } }), '坏行 "refusal"'].join('\n'));
  assert.deepEqual(got.map((x) => x.model), ['opus', 'opus', 'claude-opus-5']);
  assert.deepEqual(blocksIn('agy', JSON.stringify({ created_at: '2026-12-03T02:47:12Z', model: 'gemini-4-neon-medium', error: 'response was blocked by content safety filters: x' })).map((x) => x.model), ['gemini-4-neon']);
});
