// 调度往底座发的每一步失败之后都要有结局：插话、合并、续接、核对到期。底座「待更新」用改账号启动参数造出来，走的是真的拒绝。
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';

let e, s, n = 0;
const open = () => new Scheduler(e.settings).start();
before(async () => { e = await makeEnv({ tickMs: 200, deliveryTimeoutMs: 1500, verifyTimeoutMs: 2500 }); s = await open(); await go('SLOW 900', { account: 'x-one', client: 'codex', model: 'gpt-fake', effort: 'medium', parent: 'keeper' }); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const real = {};
const mock = (name, fn) => { real[name] ??= s.engine[name]; s.engine[name] = fn(real[name]); };
const unmock = () => { for (const k of Object.keys(real)) { s.engine[k] = real[k]; delete real[k]; } };
// 一直有别的任务在跑，底座不会自己换，「待更新」能保持住
const stale = async (id, on = true) => { e.registry.accounts.find((a) => a.id === id).args = on ? ['--changed'] : []; e.saveRegistry(); if (!on) await until(() => { const o = s.options().find((x) => x.account === id); return s.plan() && o.available; }, 5000, '恢复'); };
afterEach(async () => {
  unmock(); for (const a of ['c-one', 'c-two', 'g-one']) { s.unpause({ account: a }); await stale(a, false); }
  for (const t of s.store.queued()) await s.stopTask({ task: t.id });
  for (const r of s.store.openRuns()) if (s.store.task(r.task).parent !== 'keeper') await s.stopTask({ task: r.task });
});

const AGY = { client: 'agy', account: 'g-one', model: 'gemini-fake', effort: 'high' };
const go = async (prompt, x = {}) => (await s.dispatch({ requestId: 'f' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...x })).id;
const live = async (id) => { await until(() => s.store.openRun(id)?.phase === 'sent' && s.store.session(id), 20_000, '开跑'); await sleep(600); return s.store.openRun(id); };
const ended = (id, ms = 30_000) => until(() => { const r = s.result({ task: id }); return !s.store.openRun(id) && !s.store.continueWaiting(id) && r.reason && r.reason !== 'continued' && r; }, ms, '任务结束 ' + id);
const msg = (q) => s.store.get('SELECT * FROM messages WHERE request_id=?', q);
const box = (id, kind) => s.inbox({ all: true }).filter((i) => i.task === id && (!kind || i.kind === kind));
const status = (id) => s.view({ id }).status;
const heard = (account, text) => e.calls(account).filter((c) => (c.user ?? (c.method === 'session/prompt' ? c.params : ''))?.includes(text)).length;
const denied = () => Object.assign(new Error('入口、线路或运行环境已变，请排空后更新底座'), { code: 'INCOMPATIBLE' });

test('底座待更新时「停下再续」的插话事先拒绝，当前轮照跑；好了同一编号能重试', { timeout: 60_000 }, async () => {
  for (const [x, tier, account] of [[{}, 'restart', 'c-one'], [AGY, 'step', 'g-one']]) {
    const id = await go('SLOW 60', x), run = await live(id), q = 'pre-' + account; let cancels = 0;
    mock('cancel', (f) => (...a) => { cancels++; return f(...a); });
    await stale(account);
    const say = () => s.message({ task: id, text: 'ECHO 改成蓝色', tier, requestId: q, by: s.store.task(id).parent });
    await assert.rejects(say(), (err) => err.code === 'NOT_SENT' && /任务照跑.*底座待更新/.test(err.message));
    await sleep(700);
    assert.equal(cancels, 0); assert.equal(s.store.openRun(id)?.id, run.id); assert.equal(msg(q).state, 'failed');
    assert.match(status(id).label, /在跑（最近一句插话没送到，可以重试）/); assert.equal(status(id).code, 'running');
    assert.equal(box(id, 'delivery-failed').length, 1); assert.match(box(id, 'delivery-failed')[0].summary, /改成蓝色.*没送到.*任务照跑/);
    await stale(account, false);
    const r = await say(); assert.equal(r.duplicate, false); assert.equal(r.effective, 'restart'); assert.equal(cancels, 1);
    assert.equal((await say()).duplicate, true); assert.equal(cancels, 1);
    assert.match((await ended(id)).text, /改成蓝色/); assert.equal(heard(account, '改成蓝色'), 1);
    unmock();
  }
});

test('底座待更新和新登记的账号，名单上各说各的原因；体检能逐个账号看', { timeout: 60_000 }, async () => {
  const why = (id) => s.options().find((o) => o.account === id).blocked, fresh = structuredClone(e.registry.accounts.find((a) => a.id === 'c-two'));
  Object.assign(fresh, { id: 'c-new', label: 'c-new', home: fresh.home + '-new', env: { CLAUDE_CONFIG_DIR: fresh.home + '-new' } });
  e.registry.accounts.push(fresh); await stale('g-one');
  try {
    s.plan();
    assert.match(why('g-one'), /在等底座更新.*不是账号的问题.*底座换好后就能派/); assert.ok(!/登记/.test(why('g-one')));
    assert.match(why('c-new'), /还没接进后台（新登记的/); assert.equal(why('c-one'), null);
    const rows = new Map(s.health({ byAccount: true }).byAccount.map((a) => [a.account, a]));
    assert.deepEqual([rows.get('x-one').available, rows.get('x-one').running, rows.get('g-one').available, rows.get('g-one').reason], [true, 1, false, why('g-one')]);
    assert.match(rows.get('c-one').quota, /剩 80%/); assert.equal(rows.get('c-off').reason, '已停用'); assert.equal(s.health().byAccount, undefined, '没要就不算');
  } finally { e.registry.accounts.pop(); e.saveRegistry(); }
});

test('底座自检没过：名单说实际原因，不说换好就能派；修好后恢复', { timeout: 60_000 }, async () => {
  const row = (id) => s.options().find((o) => o.account === id), file = path.join(e.settings.paseoHome, 'config.json'), saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '坏的');
  try {
    s.plan();
    for (const id of ['c-one', 'g-one']) { assert.match(row(id).blocked, /底座自检没过，不是账号的问题：上次的 Paseo 配置读不懂。修好之前/); assert.ok(!/换好/.test(row(id).blocked)); }
  } finally { fs.writeFileSync(file, saved); }
  s.plan(); assert.equal(row('c-one').blocked, null);
});

// 暂停、按时间停用、额度低是派新活的规矩。Kimi、Antigravity 的插话都是停下再续，拦了就一句话都插不进去
test('账号被暂停不拦给在跑任务的插话，停下再续的也照样送到', { timeout: 60_000 }, async () => {
  for (const [x, tier, account] of [[{}, 'restart', 'c-one'], [AGY, 'step', 'g-one']]) {
    const id = await go('SLOW 60', x); await live(id); s.pause({ account, reason: '停一下' });
    const r = await s.message({ task: id, text: 'ECHO 暂停也要听', tier, requestId: 'paused-' + account });
    assert.equal(r.effective, 'restart'); assert.match((await ended(id)).text, /暂停也要听/); assert.equal(heard(account, '暂停也要听'), 1);
  }
});

test('停了当前轮、话被底座拒：能续的拿原话另续一轮', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id); let first = true;
  mock('send', (f) => (...a) => { if (first) { first = false; return Promise.reject(denied()); } return f(...a); });
  const r = await s.message({ task: id, text: 'ECHO 换个做法', tier: 'restart', requestId: 'carry' });
  assert.equal(r.effective, 'turn'); assert.match(r.note, /原话另续/);
  const out = await ended(id); assert.equal(out.reason, 'done'); assert.match(out.text, /换个做法/);
  assert.deepEqual(s.store.all('SELECT end_reason r FROM runs WHERE task=? ORDER BY n', id).map((x) => x.r), ['stopped', 'done']);
  assert.equal(heard('c-one', '换个做法'), 1); assert.equal(msg('carry').state, 'ok'); assert.deepEqual(box(id).map((i) => i.kind), ['done']);
  assert.equal((await s.message({ task: id, text: 'ECHO 换个做法', tier: 'restart', requestId: 'carry' })).duplicate, true);
});

test('停了当前轮、话被拒、又续不了：收尾并告诉主窗，好了用同一编号接着做', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id);
  mock('send', () => async () => { await stale('c-one'); throw denied(); });
  await assert.rejects(s.message({ task: id, text: 'ECHO 晚点再说', tier: 'restart', requestId: 'dead' }), (err) => err.code === 'NOT_SENT' && /停下了当前这一轮.*没送到/.test(err.message));
  const r = await ended(id); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /没送到.*底座待更新.*resume/);
  assert.equal(box(id, 'unclear').length, 1); assert.equal(msg('dead').state, 'failed'); assert.deepEqual(await s.engine.host.taskProcesses(id), []);
  unmock(); await stale('c-one', false);
  await s.message({ task: id, text: 'ECHO 晚点再说', tier: 'restart', requestId: 'dead' });
  assert.match((await ended(id)).text, /晚点再说/);
});

test('停了当前轮、没有回执：核对期间不收尾也不重发，到期拿原话续', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id); let sends = 0;
  mock('send', (f) => (...a) => { if (!sends++) return Promise.reject(Object.assign(new Error('超时'), { code: 'RUNTIME' })); return f(...a); });
  const say = () => s.message({ task: id, text: 'ECHO 没回执的', tier: 'restart', requestId: 'dark' });
  await assert.rejects(say(), { code: 'UNCERTAIN' }); await assert.rejects(say(), { code: 'UNCERTAIN' });
  await sleep(700); assert.ok(s.store.openRun(id)); assert.equal(sends, 1);
  const r = await ended(id); assert.match(r.text, /没回执的/); assert.equal(sends, 2); assert.equal(msg('dark').state, 'ok'); assert.equal(heard('c-one', '没回执的'), 1);
});

test('没回执但其实到了：核出来算送到；没到的到期按没送到，只说一次', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id);
  mock('send', (f) => async (...a) => { await f(...a); throw new Error('丢应答'); });
  await assert.rejects(s.message({ task: id, text: '到了的', requestId: 'came' }), { code: 'UNCERTAIN' });
  await until(() => msg('came').state === 'ok', 5000, '核出来'); assert.equal(box(id).length, 0);
  mock('send', () => async () => { throw new Error('没了'); });
  await assert.rejects(s.message({ task: id, text: '没到的', requestId: 'gone' }), { code: 'UNCERTAIN' });
  await until(() => msg('gone').state === 'lost', 8000, '到期'); await sleep(500);
  assert.equal(box(id, 'delivery').length, 1); assert.match(status(id).label, /没核到送达/); assert.ok(s.store.openRun(id));
  await assert.rejects(s.message({ task: id, text: '没到的', requestId: 'gone' }), { code: 'LOST' });
});

test('没发到底座和等超时：跟主窗说的是两回事，都不当没送到、不收尾', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id);
  const say = (code, why, requestId) => {
    mock('send', () => async () => { throw Object.assign(new Error(why), { code }); });
    return s.message({ task: id, text: '话 ' + requestId, requestId });
  };
  await assert.rejects(say('UNREACHED', '底座未连接，这次没发出去', 'far'), (err) => err.code === 'UNCERTAIN' && /没发到底座.*接回来会接着处理/.test(err.message) && !/正在核对|超时/.test(err.message));
  await assert.rejects(say('TIMEOUT', '底座 90 秒没有回应', 'late'), (err) => err.code === 'UNCERTAIN' && /等超时了（底座 90 秒没有回应）.*送没送到正在核对/.test(err.message) && !/没发到/.test(err.message));
  assert.ok(s.store.openRun(id));
});

test('续跑被底座拒：没开新一轮，结果还是原来的，同一编号能重试', { timeout: 60_000 }, async () => {
  const id = await go('ECHO 头一轮'); await ended(id); mock('send', () => async () => { throw denied(); });
  await assert.rejects(s.resume({ task: id, text: 'ECHO 第二轮', requestId: 'again' }), { code: 'NOT_SENT' });
  assert.equal(s.result({ task: id }).reason, 'done'); assert.match(s.result({ task: id }).text, /头一轮/); assert.equal(s.store.lastRun(id).n, 1);
  unmock(); await s.resume({ task: id, text: 'ECHO 第二轮', requestId: 'again' }); assert.match((await ended(id)).text, /第二轮/);
});

test('合并被底座明确拒绝：当场放回排队，照常开跑；也能换编号再合', { timeout: 60_000 }, async () => {
  const dst = await go('SLOW 60'); await live(dst);
  const dir = path.join(e.work, 'm1'), hold = await go('SLOW 60', { account: 'c-two', paths: [dir] }); await live(hold);
  const src = await go('ECHO 被并甲', { account: 'c-two', paths: [dir] }), other = await go('ECHO 被并乙', { account: 'c-two', paths: [dir] });
  await stale('c-one');
  for (const id of [src, other]) await assert.rejects(s.merge({ from: id, into: dst, by: s.store.task(id).parent === s.store.task(dst).parent ? 'x' : undefined }), (err) => err.code === 'NOT_SENT' && /放回排队/.test(err.message));
  assert.equal(msg('merge-' + src).state, 'failed'); assert.match(box(src, 'delivery-failed')[0].summary, /没并进.*放回排队/);
  await stale('c-one', false);
  assert.equal((await s.merge({ from: other, into: dst })).from.status.code, 'merged'); assert.equal(msg('merge-' + other + '-1').state, 'ok');
  await s.stopTask({ task: hold }); assert.equal((await ended(src)).reason, 'done');
});

test('合并没回执：目标那一轮结束前一直等着，不看期限；结束后核不到就放回排队', { timeout: 60_000 }, async () => {
  const dst = await go('SLOW 6'); await live(dst); mock('send', () => async () => { throw new Error('没回执'); });
  const dir = path.join(e.work, 'm2'), hold = await go('SLOW 60', { account: 'c-two', paths: [dir] }).catch(() => null);
  const src = await go('ECHO 等结论', { account: 'c-two', paths: hold ? [dir] : [] });
  await assert.rejects(s.merge({ from: src, into: dst }), { code: 'UNCERTAIN' }); unmock();
  await s.stopTask({ task: hold }); await sleep(2500); // 早过了 1.5 秒的核对期限，目录也空了
  assert.ok(s.store.openRun(dst)); assert.equal(s.store.lastRun(src), undefined); assert.match(status(src).held, /在核对有没有并进/);
  assert.equal(box(dst, 'delivery').length, 1); await assert.rejects(s.merge({ from: src, into: dst }), { code: 'UNCERTAIN' });
  await ended(dst); assert.equal((await ended(src)).reason, 'done'); assert.equal(msg('merge-' + src).state, 'lost'); assert.equal(box(src, 'delivery-failed').length, 1);
});

test('两个方向同时合并不死等', { timeout: 60_000 }, async () => {
  const dir = path.join(e.work, 'm3'), hold = await go('SLOW 60', { paths: [dir] }); await live(hold);
  const a = await go('ECHO 甲', { paths: [dir] }), b = await go('ECHO 乙', { paths: [dir] });
  const r = await Promise.race([Promise.allSettled([s.merge({ from: a, into: b }), s.merge({ from: b, into: a })]), sleep(5000)]);
  assert.ok(r, '卡死了'); assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual([status(a).code, status(b).code].sort(), ['merged', 'queued']);
});

// 收尾清进程那一刻出状况：续接文件这时已经写好了
const whenCleared = async (prompt, act, x) => { const kill = s.engine.host.killTask; let id = null; const early = []; s.engine.host.killTask = async (t) => { if (id === null) early.push(t); else if (t === id) await act(); return kill(t); }; try { id = await go(prompt, x); assert.ok(!early.includes(id)); await until(() => s.store.continueWaiting(id), 30_000, '等着续接'); return id; } finally { s.engine.host.killTask = kill; } };

test('续接文件写好了，底座待更新或账号暂停：不记失败，说清在等什么，好了自动续上', { timeout: 90_000 }, async () => {
  for (const [act, undo, why] of [[() => stale('c-one'), () => stale('c-one', false), /底座更新/], [() => s.pause({ account: 'c-one', reason: '停一下' }), () => s.unpause({ account: 'c-one' }), /账号 c-one 恢复.*停一下/]]) {
    const dir = path.join(e.work, 'c'), id = await whenCleared('HANDOFF-ONCE SLOW-NOT 原正文', act, { paths: [dir] });
    assert.equal(status(id).code, 'queued'); assert.match(status(id).label, why); assert.equal(s.store.openRun(id), undefined);
    assert.equal(box(id, 'continue-wait').length, 1); assert.match(box(id, 'continue-wait')[0].summary, /续接文件已经写好.*自动接着做/);
    await assert.rejects(s.message({ task: id, text: 'x', requestId: 'cw' + n }), { code: 'QUEUED' });
    assert.equal((await ended(await go('ECHO 同目录', { account: 'c-two', paths: [dir] }))).reason, 'done', '不占着目录');
    await sleep(700); assert.equal(status(id).code, 'queued'); assert.equal(box(id, 'continue-wait').length, 1);
    await undo(); const r = await ended(id); assert.equal(r.reason, 'done', JSON.stringify(r)); assert.equal(s.view({ id }).handoffs, 1);
    assert.deepEqual(box(id).map((i) => i.kind), ['continue-wait', 'done']);
  }
});

test('总登记读坏了：要续接的、排队的、正开着就被拒的都只等，不算连拒；真改了内容的照旧等底座更新，修好自动续上', { timeout: 90_000 }, async () => {
  const good = fs.readFileSync(e.settings.registry, 'utf8'), drops = (id) => s.store.all("SELECT data FROM events WHERE task=? AND kind='run-dropped'", id).map((r) => JSON.parse(r.data));
  let id, plain, raced;
  try {
    id = await whenCleared('HANDOFF-ONCE SLOW-NOT 登记坏了', () => fs.writeFileSync(e.settings.registry, '{半截'));
    plain = await go('ECHO 新派的', { account: 'c-two' });
    // 够撞满连拒次数的时间
    await sleep(2500);
    for (const x of [id, plain]) { assert.equal(status(x).code, 'queued'); assert.equal(status(x).held, '账号总登记读坏了，修好自动接着做'); assert.deepEqual(drops(x), []); }
    assert.match(status(id).label, /账号总登记修好/);
    assert.equal(box(id, 'continue-wait').length, 1); assert.match(box(id, 'continue-wait')[0].summary, /在等账号总登记修好（现在读坏了）.*自动接着做/);
    assert.equal(s.health().alerts.filter((a) => /登记/.test(a.message)).length, 1, '提示只有一条');
    // 登记读得出了、但这个号真的改过：换成等底座更新，不放行
    const changed = JSON.parse(good); changed.accounts.find((a) => a.id === 'c-one').args = ['--changed']; fs.writeFileSync(e.settings.registry, JSON.stringify(changed));
    assert.equal((await ended(plain)).reason, 'done', '没改的那个号放行');
    await until(() => /底座更新/.test(status(id).label), 5000, '等底座'); await sleep(600); assert.equal(status(id).code, 'queued'); assert.match(status(id).held, /底座更新/);
  } finally { fs.writeFileSync(e.settings.registry, good); }
  const r = await ended(id); assert.equal(r.reason, 'done', JSON.stringify(r)); assert.deepEqual(drops(id), []); assert.deepEqual(box(id).map((i) => i.kind), ['continue-wait', 'done']);
  // 开到一半登记才坏：被拒的那次不算数
  try {
    mock('create', (f) => (x) => { if (!raced) { raced = true; fs.writeFileSync(e.settings.registry, '{半截'); } return f(x); });
    id = await go('ECHO 开到一半'); await sleep(1500);
    assert.equal(status(id).code, 'queued'); assert.deepEqual(drops(id).map((d) => d.registry), [true]);
  } finally { fs.writeFileSync(e.settings.registry, good); }
  assert.equal((await ended(id)).reason, 'done');
});

test('等着续接的能停、能改派；停掉以后还能在原会话里续', { timeout: 90_000 }, async () => {
  const pause = () => s.pause({ account: 'c-one', reason: '停一下' });
  const a = await whenCleared('HANDOFF-ONCE SLOW-NOT 停掉的', pause); await s.stopTask({ task: a });
  assert.equal(status(a).code, 'stopped'); assert.ok(s.store.session(a)); assert.ok(!s.store.queued().some((t) => t.id === a));
  s.unpause({ account: 'c-one' }); await s.resume({ task: a, text: 'ECHO 原会话', requestId: 'back-a' }); assert.match((await ended(a)).text, /原会话/);
  const b = await whenCleared('HANDOFF-ONCE SLOW-NOT 改派的', pause);
  await s.reassign({ task: b, client: 'claude', account: 'c-two', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '等不及' });
  assert.equal((await ended(b)).reason, 'done'); assert.equal(s.store.task(b).account, 'c-two'); assert.equal(heard('c-two', '还差丙'), 1);
});

test('开会话时底座明确没收：回去排队，不算崩溃；一直拒就交主窗', { timeout: 60_000 }, async () => {
  let k = 0; mock('create', (f) => (x) => ++k < 3 ? Promise.reject(denied()) : f(x));
  const id = await go('ECHO 第三次才收'), r = await ended(id); assert.equal(r.reason, 'done'); assert.equal(s.store.lastRun(id).n, 1); assert.deepEqual(s.store.paused(), {});
  mock('create', () => () => Promise.reject(denied()));
  const bad = await go('ECHO 一直不收'), out = await ended(bad); assert.equal(out.reason, 'failed'); assert.match(out.detail, /连着 6 次没收/);
});

test('建会话没下文：到期收尾、放开目录、告诉主窗', { timeout: 60_000 }, async () => {
  const dir = path.join(e.work, 'v'); let key = null;
  mock('create', (f) => (x) => { if (x.account !== 'c-one') return f(x); key = 'create:' + x.taskId + ':' + x.run; return Promise.reject(Object.assign(new Error('回执没写成'), { code: 'UNCERTAIN' })); });
  mock('receipt', (f) => async (k) => k === key ? { state: 'pending' } : f(k));
  const id = await go('ECHO 建一半', { paths: [dir] }), next = await go('ECHO 后面的', { account: 'c-two', paths: [dir] });
  await sleep(600); assert.equal(status(next).code, 'queued'); assert.ok(s.health().unverified >= 1);
  const r = await ended(id); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /还没结论.*没有任何动静.*重新派.*已放开/); assert.equal(box(id, 'unclear').length, 1);
  assert.equal((await ended(next)).reason, 'done'); assert.deepEqual(s.store.paused(), {});
});

test('漏了结束消息、又没有回复：对账不会没完没了；真在跑的核回来就不收', { timeout: 60_000 }, async () => {
  const lost = await go('SLOW 60'), fine = await go('SLOW 60', { account: 'c-two' }); await live(lost); await live(fine);
  const agent = (id) => s.store.task(id).agent_id, a = agent(lost), b = agent(fine); let flaky = true;
  mock('snapshot', (f) => async (x) => { const v = await f(x); return x === a ? { ...v, activeTurn: null, nextTurnPending: false, status: 'idle' } : x === b && flaky ? null : v; });
  mock('timeline', (f) => async (x, o) => x === a ? { entries: [], hasOlder: false } : f(x, o));
  await sleep(1200); flaky = false;
  const r = await ended(lost); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /没收到结束消息.*resume/); assert.deepEqual(await s.engine.host.taskProcesses(lost), []);
  await sleep(2000); assert.equal(status(fine).code, 'running'); assert.equal(s.store.openRun(fine).unverified_at, null);
});

test('重启调度：等着续接、核对期限都接得上；收过进程的不再收一遍', { timeout: 90_000 }, async () => {
  const id = await whenCleared('HANDOFF-ONCE SLOW-NOT 跨重启', () => s.pause({ account: 'c-one', reason: '停一下' }));
  const cleared = () => s.store.get("SELECT COUNT(*) n FROM events WHERE kind='processes-cleared'").n;
  await s.stop({ detach: true }); s = await open(); s.settings.releaseMinutes = 0.001; await until(() => cleared() > 0); await sleep(500);
  await s.stop({ detach: true }); s = await open(); await sleep(1500); const once = cleared();
  await s.stop({ detach: true }); s = await open(); await sleep(1500); assert.equal(cleared(), once);
  assert.match(status(id).label, /等着续接/); assert.equal(box(id, 'continue-wait').length, 1);
  s.unpause({ account: 'c-one' }); assert.equal((await ended(id)).reason, 'done');
});

test('断线时停了当前轮、话还没交：接回来先看发不发得进去', { timeout: 90_000 }, async () => {
  // 发不进去、当前轮还在：不停它
  const a = await go('SLOW 60'), run = await live(a); await live(a);
  const pend = (task, r, q) => s.store.insert('messages', { task, run: r.id, request_id: q, sent_as: q, text: 'ECHO 补送的', wanted: 'restart', effective: 'restart', state: 'pending', at: Date.now() });
  pend(a, run, 'cut-a'); await stale('c-one'); await s.recover();
  assert.equal(msg('cut-a').state, 'failed'); assert.equal(s.store.openRun(a).id, run.id); assert.ok((await s.engine.snapshot(s.store.task(a).agent_id)).activeTurn);
  // 发得进去：照常补送
  await stale('c-one', false); pend(a, s.store.openRun(a), 'cut-b'); await s.recover();
  assert.equal(msg('cut-b').state, 'ok'); assert.match((await ended(a)).text, /补送的/);
});

test('在等子代理时查询偶然失手一次：不接着计时，不误杀', { timeout: 60_000 }, async () => {
  const id = await go('SUB-STUCK 等子代理'); await until(() => /在等子代理/.test(status(id).label), 20_000, '等子代理');
  const host = s.engine.host.taskProcesses; let bad = 1; s.engine.host.taskProcesses = async (t) => { if (t === id && bad) { bad--; throw new Error('查超时'); } return host(t); };
  await until(() => !bad, 5000); s.engine.host.taskProcesses = host;
  await sleep(4000); assert.ok(s.store.openRun(id), JSON.stringify(s.result({ task: id }))); assert.equal(s.store.openRun(id).unverified_at, null); assert.match(status(id).label, /在等子代理/);
});

test('正在核对有没有并走的任务，不许别的任务再并进它', { timeout: 60_000 }, async () => {
  const dst = await go('SLOW 60'); await live(dst); const dir = path.join(e.work, 'm4'), hold = await go('SLOW 60', { account: 'c-two', paths: [dir] }); await live(hold);
  const b = await go('ECHO 乙', { paths: [dir] }), a = await go('ECHO 甲', { paths: [dir] });
  mock('send', () => async () => { throw new Error('没回执'); }); await assert.rejects(s.merge({ from: b, into: dst }), { code: 'UNCERTAIN' }); unmock();
  await assert.rejects(s.merge({ from: a, into: b }), (err) => err.code === 'UNCERTAIN' && /还在核对/.test(err.message));
  assert.equal(status(a).code, 'queued'); assert.ok(!s.store.task(b).prompt.includes('ECHO 甲'));
});

test('停了当前轮、没有回执、会话又查不到：到期收尾，不会一直占着', { timeout: 60_000 }, async () => {
  const id = await go('SLOW 60'); await live(id); const agent = s.store.task(id).agent_id;
  mock('send', () => async () => { throw new Error('没回执'); });
  await assert.rejects(s.message({ task: id, text: '看不见', tier: 'restart', requestId: 'blind' }), { code: 'UNCERTAIN' });
  mock('snapshot', (f) => async (x) => x === agent ? null : f(x));
  const r = await ended(id); assert.equal(r.reason, 'unclear'); assert.match(r.detail, /查不到这个会话/); await until(() => msg('blind').state === 'lost', 5000);
});

test('安排了自动再续又撤掉：没回执的话照样定下来', { timeout: 60_000 }, async () => {
  const id = await go('ECHO 起头'); await ended(id); const last = s.store.lastRun(id);
  const run = s.store.startRun(id, { generation: s.engine.generation, message_id: 'left', prompt: 'x' }); s.store.endRun(run, 'unclear', {});
  s.store.run('UPDATE runs SET retry_at=? WHERE id=?', Date.now() + 60_000, run.id);
  s.store.insert('messages', { task: id, run: run.id, request_id: 'left', sent_as: 'left', text: 'x', wanted: 'turn', effective: 'turn', state: 'pending', at: Date.now() });
  await sleep(800); assert.equal(msg('left').state, 'pending'); await s.stopTask({ task: id });
  await until(() => msg('left').state === 'lost', 5000, '定下来'); assert.ok(last.id < run.id);
});
