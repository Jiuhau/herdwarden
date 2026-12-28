// 「不知道」不等于「没送到」，「核不准」不等于「死了」：说不清的时候不停任务、不重发、不放开目录，到期收尾也把话说清楚。
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';

const LIMIT = 3000; // 核对期限；插话的是 1.5 秒
let e, s, n = 0;
before(async () => { e = await makeEnv({ tickMs: 200, deliveryTimeoutMs: 1500, verifyTimeoutMs: LIMIT, cleanupRetryMs: 400 }); s = await new Scheduler(e.settings).start(); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const undo = [];
const mock = (on, name, fn) => { const old = on[name], bound = old.bind(on); on[name] = fn(bound); undo.push(() => { on[name] = old; }); };
const unmock = () => { while (undo.length) undo.pop()(); };
afterEach(async () => {
  unmock(); for (const a of ['c-one', 'c-two']) s.unpause({ account: a });
  for (const t of s.store.queued()) await s.stopTask({ task: t.id });
  for (const r of s.store.openRuns()) await s.stopTask({ task: r.task });
});

const go = async (prompt, x = {}) => (await s.dispatch({ requestId: 'u' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...x })).id;
const live = async (id) => { await until(() => s.store.openRun(id)?.phase === 'sent' && s.store.session(id), 20_000, '开跑'); await sleep(600); return s.store.openRun(id); };
const ended = (id, ms = 30_000) => until(() => { const r = s.result({ task: id }); return !s.store.openRun(id) && !s.store.continueWaiting(id) && r.reason && r.reason !== 'continued' && r; }, ms, '任务结束 ' + id);
const msg = (q) => s.store.get('SELECT * FROM messages WHERE request_id=?', q);
const box = (id, kind) => s.inbox({ all: true }).filter((i) => i.task === id && (!kind || i.kind === kind));
const status = (id) => s.view({ id }).status;
const heard = (text) => ['c-one', 'c-two'].flatMap((a) => e.calls(a)).filter((c) => c.user?.includes(text)).length;
const agentOf = (id) => s.store.task(id).agent_id;
// 只让「这句话在不在会话记录里」读不出来，别的读取照常
const blind = () => mock(s.engine, 'timeline', (f) => async (a, o) => { if (o.limit === 200 && o.projection === 'projected') throw new Error('读记录超时'); return f(a, o); });
const gone = (id) => { const agent = agentOf(id); mock(s.engine, 'snapshot', (f) => async (a) => a === agent ? null : f(a)); };
const noReply = (sends) => mock(s.engine, 'send', (f) => (...a) => sends.push(a[1]) > 1 ? f(...a) : Promise.reject(Object.assign(new Error('超时'), { code: 'RUNTIME' })));

test('核不准但任务还在动：不停它，只告诉主窗一次；静下来满期限才收尾，收干净了不乱报', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'), run = await live(id), agent = agentOf(id); let moving = true, stopped = 0;
  gone(id);
  mock(s.engine, 'timeline', (f) => async (a, o) => { const page = await f(a, o); if (a !== agent) return page; if (moving) stopped = Date.now(); return { ...page, entries: [...page.entries, { item: { type: 'tool_call' }, timestamp: new Date(stopped).toISOString() }] }; });
  await sleep(LIMIT * 2.5);
  assert.equal(s.store.openRun(id)?.id, run.id, JSON.stringify(s.result({ task: id }))); assert.ok((await s.engine.host.taskProcesses(id)).length);
  assert.equal(box(id).length, 1); assert.equal(box(id)[0].kind, 'unverified'); assert.match(box(id)[0].summary, /查不到这个会话.*还在动，所以没停它.*等.*插话.*stop/);
  s.store.run('UPDATE runs SET unverified_at=unverified_at-120000 WHERE id=?', run.id); // 列表要核不准满一会儿才显示
  assert.equal(status(id).code, 'unverified'); assert.match(status(id).label, /还有动静，没停它/);
  moving = false; await sleep(LIMIT * 0.6); assert.ok(s.store.openRun(id), '期限从最后一次动静起算');
  const r = await ended(id); assert.equal(r.reason, 'unclear'); assert.ok(Date.now() - stopped >= LIMIT);
  assert.match(r.detail, /没有任何动静.*resume.*已放开/); assert.doesNotMatch(r.detail, /没清|清不掉/); assert.deepEqual(await s.engine.host.taskProcesses(id), []);
  assert.deepEqual(box(id).map((i) => i.kind), ['unverified', 'unclear']);
});

test('进程清不掉：目录和设备先占着，说清是哪些；清干净了自动放开并补一条', { timeout: 60_000 }, async () => {
  const dir = path.join(e.work, 'stuck'), id = await go('SLOW 60', { paths: [dir] }); await live(id);
  const next = await go('ECHO 排在后面', { account: 'c-two', paths: [dir] }), procs = await s.engine.host.taskProcesses(id); let hold = true;
  mock(s.engine.host, 'killTask', (f) => async (t) => t === id && hold ? [] : f(t)); gone(id);
  await until(() => box(id, 'cleanup-stuck').length, 20_000, '说有进程清不掉');
  assert.ok(procs.some((p) => box(id, 'cleanup-stuck')[0].summary.includes(String(p.pid)))); assert.match(box(id, 'cleanup-stuck')[0].summary, /先不放开.*清干净了自动放开.*手动结束进程 \d+.*或者重启电脑，之后会自动放开/);
  await sleep(1500);
  assert.ok(s.store.openRun(id)); assert.equal(s.store.lastRun(next), undefined); assert.equal(status(next).code, 'queued');
  assert.equal(status(id).code, 'unverified'); assert.match(status(id).label, /进程清不掉，先占着/); assert.equal(box(id).length, 1);
  await assert.rejects(s.message({ task: id, text: 'x', requestId: 'closing' }), { code: 'CLOSING' });
  hold = false; const r = await ended(id);
  assert.equal(r.reason, 'unclear'); assert.match(r.detail, /已经清干净.*放开了.*resume/); assert.deepEqual(box(id).map((i) => i.kind), ['cleanup-stuck', 'unclear'].filter((k) => box(id, k).length)); assert.equal(box(id, 'unclear').length, 1);
  assert.equal((await ended(next)).reason, 'done');
});

test('进程清不掉的时候重启核对、再停一次：都不放开目录；停成了记被停', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id); let hold = true;
  mock(s.engine.host, 'killTask', (f) => async (t) => t === id && hold ? s.engine.host.taskProcesses(t) : f(t)); gone(id);
  await until(() => box(id, 'cleanup-stuck').length, 20_000, '说有进程清不掉');
  await s.recover(); assert.ok(s.store.openRun(id)); await assert.rejects(s.stopTask({ task: id }), { code: 'ALIVE' }); assert.ok(s.store.openRun(id));
  hold = false; assert.equal((await ended(id)).reason, 'stopped');
});

test('停任务时进程还活着、任务组里却列不出它：目录先占着，排队的不开跑；换了底座也接着清，清掉自动放开', { timeout: 60_000 }, async () => {
  const dir = path.join(e.work, 'hidden'), id = await go('SLOW 60', { paths: [dir] }); await live(id);
  const next = await go('ECHO 等目录', { account: 'c-two', paths: [dir] }), by = s.store.task(id).parent; let hold = true;
  mock(s.engine.host, 'killTask', (f) => async (t) => t === id && hold ? [] : f(t));
  await assert.rejects(s.stopTask({ task: id, by }), (err) => err.code === 'ALIVE' && /有进程没停掉：\d+.*先占着.*自动放开/.test(err.message));
  await sleep(1500);
  assert.ok(s.store.openRun(id)); assert.equal(s.store.lastRun(next), undefined); assert.equal(status(next).code, 'queued'); assert.match(status(id).label, /进程清不掉，先占着/);
  assert.equal(box(id, 'cleanup-stuck').length, 1);
  await assert.rejects(s.stopTask({ task: id, by }), { code: 'ALIVE' }); assert.equal(box(id).length, 1); assert.equal(s.store.lastRun(next), undefined);
  s.store.run("UPDATE runs SET generation='重启电脑之前的底座' WHERE task=?", id); await s.recover(); assert.ok(s.store.openRun(id));
  hold = false; const r = await ended(id); assert.equal(r.reason, 'stopped'); assert.match(r.detail, /已经清干净.*放开了/); assert.equal(box(id, 'stopped').length, 1);
  assert.equal((await ended(next)).reason, 'done');
});

test('停下再续没回执、到期拿原话续上：一定告诉主窗', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'), sends = []; await live(id); noReply(sends);
  await assert.rejects(s.message({ task: id, text: 'ECHO 换做法', tier: 'restart', requestId: 'carried' }), (err) => err.code === 'UNCERTAIN' && /拿原话另续一轮/.test(err.message));
  assert.match((await ended(id)).text, /换做法/); assert.equal(sends.length, 2); assert.equal(heard('换做法'), 1); assert.equal(msg('carried').state, 'ok');
  assert.equal(box(id, 'delivery-carried').length, 1); assert.match(box(id, 'delivery-carried')[0].summary, /换做法.*原话另续了一轮.*不用再重说/);
});

test('重启核对时停下再续的不说「没有自动重发」，到期续上了再说', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'), sends = []; await live(id); noReply(sends);
  mock(s.engine, 'receipt', (f) => async (k) => k === 'send:after' ? { state: 'pending' } : f(k));
  await assert.rejects(s.message({ task: id, text: 'SLOW 61', tier: 'restart', requestId: 'after' }), { code: 'UNCERTAIN' });
  await s.recover(); assert.equal(box(id, 'delivery').length, 0);
  await until(() => msg('after').state === 'ok', 10_000, '续上'); assert.equal(box(id, 'delivery-carried').length, 1);
});

test('主窗已经听到「没有自动重发」的：到期也真不重发，收尾说清楚', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'), sends = []; await live(id); noReply(sends);
  await assert.rejects(s.message({ task: id, text: 'ECHO 说过不发', tier: 'restart', requestId: 'told' }), { code: 'UNCERTAIN' });
  s.store.event(id, 'delivery-unverified', { message: msg('told').id });
  const r = await ended(id); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /说过不发.*没有自动重发.*resume/); assert.equal(sends.length, 1); assert.equal(msg('told').state, 'lost'); assert.equal(heard('说过不发'), 0);
});

test('会话记录读不出来：期限内不判没送到；读得出了照实定，一直读不出就说不知道', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id);
  mock(s.engine, 'send', (f) => async (...a) => { await f(...a); throw new Error('丢应答'); });
  mock(s.engine, 'receipt', (f) => async (k) => /^send:blind/.test(k) ? { state: 'pending' } : f(k)); blind();
  await assert.rejects(s.message({ task: id, text: '其实到了', requestId: 'blind-1' }), { code: 'UNCERTAIN' });
  await sleep(2200); await s.recover(); assert.equal(msg('blind-1').state, 'pending'); assert.equal(box(id).length, 0);
  undo.pop()(); await until(() => msg('blind-1').state === 'ok', 5000, '核出来'); assert.equal(box(id).length, 0);
  blind(); await assert.rejects(s.message({ task: id, text: '到了读不出', requestId: 'blind-2' }), { code: 'UNCERTAIN' });
  await until(() => msg('blind-2').state === 'lost', 10_000, '到期'); assert.ok(s.store.openRun(id));
  assert.equal(box(id, 'delivery').length, 1); assert.match(box(id, 'delivery')[0].summary, /不知道.*到了读不出.*送没送到.*重说之前先看任务的回复里有没有照这句做/);
});

test('停下再续、会话记录读不出来：不重发，到期收尾写明不知道', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'), sends = []; await live(id); noReply(sends); blind();
  await assert.rejects(s.message({ task: id, text: 'ECHO 说不准', tier: 'restart', requestId: 'dim' }), { code: 'UNCERTAIN' });
  await sleep(2200); assert.equal(msg('dim').state, 'pending'); assert.ok(s.store.openRun(id));
  const r = await ended(id); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /不知道这句话送没送到.*没有自动重发.*有没有照这句做/); assert.equal(sends.length, 1); assert.equal(box(id).length, 1);
});

test('合并的话、会话记录读不出来：期限内不放被并的任务，到期放回并说清怎么避免做两遍', { timeout: 60_000 }, async () => {
  const dst = await go('SLOW 4'); await live(dst); const dir = path.join(e.work, 'dim'), hold = await go('SLOW 60', { account: 'c-two', paths: [dir] }); await live(hold);
  const src = await go('ECHO 被并的', { account: 'c-two', paths: [dir] });
  mock(s.engine, 'send', () => async () => { throw new Error('没回执'); }); blind();
  await assert.rejects(s.merge({ from: src, into: dst }), { code: 'UNCERTAIN' }); await s.stopTask({ task: hold });
  await ended(dst); await sleep(1200); assert.equal(msg('merge-' + src).state, 'pending'); assert.equal(s.store.lastRun(src), undefined);
  await until(() => msg('merge-' + src).state === 'lost', 10_000, '到期'); unmock();
  assert.match(box(src, 'delivery-failed')[0].summary, /不知道.*送没送到.*放回排队.*已经有这份活.*stop 掉/); assert.equal((await ended(src)).reason, 'done');
});

test('续跑时底座报说不清的错：不当没送到，同一编号不重发，AI 接着干', { timeout: 60_000 }, async () => {
  const id = await go('ECHO 头一轮'); await ended(id); let sends = 0;
  mock(s.engine, 'send', (f) => async (...a) => { sends++; await f(...a); throw Object.assign(new Error('Timeout waiting for message'), { code: 'RUNTIME' }); });
  const again = () => s.resume({ task: id, text: 'SLOW 2 第二轮活', requestId: 'again' });
  await assert.rejects(again(), (err) => err.code === 'UNCERTAIN' && /正在核对，先别重说/.test(err.message));
  assert.notEqual(msg('again').state, 'failed'); assert.ok(s.store.openRun(id)); await assert.rejects(again());
  const r = await ended(id); assert.equal(r.reason, 'done'); assert.match(r.text, /SLOW-DONE/); assert.equal(sends, 1); assert.equal(heard('第二轮活'), 1); assert.equal(msg('again').state, 'ok');
});

test('客户端收得慢：正在起新一轮时不重发；期限从报错那一刻算', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'), sends = []; await live(id); const agent = agentOf(id); let starting = true;
  noReply(sends); mock(s.engine, 'snapshot', (f) => async (a) => { const v = await f(a); return a === agent && starting ? { ...v, activeTurn: null, nextTurnPending: false, status: 'running' } : v; });
  await assert.rejects(s.message({ task: id, text: 'ECHO 慢慢收', tier: 'restart', requestId: 'slow-1' }), { code: 'UNCERTAIN' });
  await sleep(2300); assert.equal(sends.length, 1); assert.equal(msg('slow-1').state, 'pending'); assert.ok(s.store.openRun(id));
  starting = false; const r = await ended(id); assert.match(r.text, /慢慢收/); assert.equal(sends.length, 2); unmock();
  // 底座自己等了 1.6 秒才报错，这时插话的期限不能已经用完
  const b = await go('SLOW 60'); await live(b); mock(s.engine, 'send', () => async () => { await sleep(1600); throw new Error('等太久'); });
  await assert.rejects(s.message({ task: b, text: '等久了', requestId: 'slow-2' }), { code: 'UNCERTAIN' });
  await sleep(700); assert.equal(msg('slow-2').state, 'pending'); await until(() => msg('slow-2').state === 'lost', 5000, '到期');
});

// 收尾清进程那一刻暂停账号：续接文件已经写好，只能等着
const waiting = async (x, ms = 8000) => { const kill = s.engine.host.killTask, box = {}; s.engine.host.killTask = async (t) => { if (t === box.id) s.pause({ account: 'c-one', reason: '停一下' }); return kill.call(s.engine.host, t); }; try { box.id = await go('HANDOFF-ONCE SLOW-NOT 正文', x); await until(() => s.store.continueWaiting(box.id), ms, '等着续接'); return box.id; } finally { s.engine.host.killTask = kill; } };

test('等着续接时停掉、并走：最后一轮落成被停，只看轮次的程序不会以为还在跑', { timeout: 60_000 }, async () => {
  const a = await waiting(); assert.equal(s.store.lastRun(a).end_reason, 'continued'); await s.stopTask({ task: a });
  assert.equal(s.store.lastRun(a).end_reason, 'stopped'); assert.match(s.store.lastRun(a).detail, /停了.*续接文件在/); assert.equal(status(a).code, 'stopped'); assert.ok(s.store.session(a)); s.unpause({ account: 'c-one' });
  const b = await waiting(), dst = await go('SLOW 60', { account: 'c-two' }); await live(dst); await s.merge({ from: b, into: dst });
  assert.equal(s.store.lastRun(b).end_reason, 'stopped'); assert.equal(status(b).code, 'merged'); assert.equal(status(b).mergedInto, dst);
});

test('记「接着等」时写库失败：整笔撤回，任务不会卡在半截没人管', { timeout: 60_000 }, async () => {
  let bad = 0, hit = 0;
  mock(s.store, 'event', (f) => (task, kind, data) => { if (kind === 'continue-wait' && bad) { bad--; hit++; throw new Error('写库失败'); } return f(task, kind, data); });
  // 底座没收续接的新会话（#unstart）：撤掉那一轮和「接着等」一起撤回，巡检再来一遍
  const a = await waiting(); let deny = true;
  mock(s.engine, 'create', (f) => (x) => deny && x.taskId === a ? Promise.reject(Object.assign(new Error('入口已变'), { code: 'INCOMPATIBLE' })) : f(x));
  bad = 1; s.unpause({ account: 'c-one' }); await until(() => hit === 1, 10_000, '写库失败过');
  await until(() => s.store.continueWaiting(a)?.why.includes('底座收下'), 10_000, '还在等着续接'); deny = false; assert.equal((await ended(a)).reason, 'done');
  // 写好续接文件、暂时续不了（#renew）：没记成就不算续接过，任务有结果、主窗收得到
  bad = 1; let b = null; await waiting().catch(() => {}); b = s.store.get('SELECT id FROM tasks ORDER BY rowid DESC LIMIT 1').id; assert.equal(hit, 2);
  assert.ok(s.store.continueWaiting(b) || !['continued', null].includes(s.store.lastRun(b).end_reason), JSON.stringify(s.store.lastRun(b))); assert.ok(box(b).length);
});

test('合并的话说不准、目标又清不掉进程：真收完尾之前，被并的任务不许开跑', { timeout: 60_000 }, async () => {
  const dst = await go('SLOW 60', { client: 'agy', account: 'g-one', model: 'gemini-fake', effort: 'high' }), sends = []; await live(dst);
  const dir = path.join(e.work, 'pair'), wait = await go('SLOW 60', { account: 'c-two', paths: [dir] }); await live(wait);
  const src = await go('ECHO 两边都做', { account: 'c-two', paths: [dir] }); let hold = true;
  mock(s.engine.host, 'killTask', (f) => async (t) => t === dst && hold ? [] : f(t)); noReply(sends); blind();
  await assert.rejects(s.merge({ from: src, into: dst }), { code: 'UNCERTAIN' }); await s.stopTask({ task: wait });
  await until(() => box(dst, 'cleanup-stuck').length, 20_000, '说有进程清不掉'); await sleep(1000);
  assert.ok(s.store.openRun(dst)); assert.equal(s.store.lastRun(src), undefined); assert.equal(msg('merge-' + src).state, 'pending');
  hold = false; assert.equal((await ended(dst)).reason, 'unclear'); await until(() => msg('merge-' + src).state === 'lost', 10_000, '定下来');
  assert.match(box(src, 'delivery-failed')[0].summary, /不知道.*stop 掉/); assert.equal((await ended(src)).reason, 'done'); assert.equal(sends.length, 1);
});

test('拿原话另续的那一轮也没回执：照样告诉主窗在核对', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id); let sends = 0; mock(s.engine, 'send', () => async () => { sends++; throw new Error('又超时'); });
  mock(s.engine, 'receipt', (f) => async (k) => k.startsWith('send:twice') ? { state: 'pending' } : f(k));
  await assert.rejects(s.message({ task: id, text: 'ECHO 两回都没回执', tier: 'restart', requestId: 'twice' }), { code: 'UNCERTAIN' });
  await until(() => box(id, 'delivery-carried').length, 10_000, '告诉主窗'); assert.match(box(id, 'delivery-carried')[0].summary, /另续了一轮，但这一轮也还没收到回执.*没核到会再告诉你/);
  assert.equal((await ended(id)).reason, 'unclear'); await until(() => msg('twice').state === 'lost', 10_000, '定下来'); assert.equal(sends, 2); assert.equal(box(id, 'delivery').length, 1);
});

test('换新会话时还有没核清的话：写进续接说明，不会丢；新会话没开成就告诉主窗', { timeout: 60_000 }, async () => {
  const kill = s.engine.host.killTask; let id = null, text = '', pause = false, seen = false;
  mock(s.engine.host, 'killTask', () => async (t) => {
    if (t === id && text) { if (!seen) { seen = true; blind(); } s.store.insert('messages', { task: id, run: s.store.openRun(id).id, request_id: text, sent_as: text, text, wanted: 'step', effective: 'step', state: 'pending', at: Date.now() }); text = ''; if (pause) s.pause({ account: 'c-one', reason: '停一下' }); }
    return kill.call(s.engine.host, t);
  });
  text = '顺手改掉丁'; id = await go('HANDOFF-ONCE SLOW-NOT 正文'); assert.equal((await ended(id)).reason, 'done');
  const said = e.calls('c-one').filter((c) => c.user?.includes('顺手改掉丁')); assert.equal(said.length, 1); assert.match(said[0].user, /不确定前一个会话收没收到.*没照做就补上/s);
  assert.equal(msg('顺手改掉丁').state, 'ok'); assert.equal(box(id, 'delivery').length, 0);
  text = '顺手改掉戊'; pause = true; id = await go('HANDOFF-ONCE SLOW-NOT 正文'); await until(() => s.store.continueWaiting(id), 10_000, '等着续接'); assert.equal(box(id, 'delivery').length, 0);
  await s.stopTask({ task: id }); assert.equal(msg('顺手改掉戊').state, 'lost'); assert.equal(box(id, 'delivery').length, 1); assert.match(box(id, 'delivery')[0].summary, /不知道.*顺手改掉戊.*新会话也没开成.*resume 时带上/);
});
