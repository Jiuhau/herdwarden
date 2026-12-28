// 额度用完同家换号，和账号被人暂停时继续排队。全用假程序：账号目录里有 no-quota 文件，WORK 就报没额度。
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { switchOn } from '../lib/switches.mjs';
import { agree, revoke } from '../../src/multi-account.mjs';

let e, s, n = 0;
const open = () => new Scheduler(e.settings).start();
before(async () => {
  e = await makeEnv({ tickMs: 200 });
  const g = e.registry.accounts.find((a) => a.id === 'g-one'), home = path.join(e.root, 'home', 'g-two'); fs.mkdirSync(home, { recursive: true });
  e.registry.accounts.push({ ...g, id: 'g-two', label: 'g-two', command: 'g-two', home, env: { FAKE_HOME: home }, route: 'other' });
  // 这一组专测关闭跨家接力后的原有换号规则。
  fs.writeFileSync(e.settings.board, JSON.stringify({ version: 1, global: { relay: { on: false } } }));
  e.saveRegistry(); e.quota(); s = await open();
}, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });
const flag = (id) => path.join(e.root, 'home', id, 'no-quota'), out = (...ids) => ids.forEach((id) => fs.writeFileSync(flag(id), '1'));
afterEach(async () => {
  for (const a of e.registry.accounts) { fs.rmSync(flag(a.id), { force: true }); s.unpause({ account: a.id }); }
  for (const r of s.store.openRuns()) await s.stopTask({ task: r.task });
  switchOn(e.settings, 'auto-switch', true); e.quota();
});
const AGY = { client: 'agy', account: 'g-one', model: 'gemini-fake', effort: 'high' }, CLAUDE = { client: 'claude', account: 'c-one', model: 'haiku', effort: 'none' };
const job = (prompt, extra) => ({ requestId: 'r' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, chosenBy: 'main', reason: '测试', ...CLAUDE, ...extra });
const go = async (prompt, extra) => (await s.dispatch(job(prompt, extra))).id;
const ended = (id, ms) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const starts = (id) => e.registry.accounts.flatMap((a) => e.calls(a.id).filter((c) => c.call === 'start' && c.task?.AGENT_TASK_ID === id).map(() => a.id));
const kinds = (id) => s.inbox({ parent: s.store.task(id).parent, all: true }).map((i) => i.kind);
const accountRow = (id, patch) => { const q = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')); Object.assign(q.accounts[id], patch); fs.writeFileSync(e.settings.quota, JSON.stringify(q)); };

test('Antigravity 额度用完：换到另一个自动号做完，编号不变，正文带原任务和先核对现场', { timeout: 60_000 }, async () => {
  out('g-one');
  const id = await go('WORK 原任务正文', AGY), r = await ended(id);
  assert.equal(r.reason, 'done', JSON.stringify(r)); assert.match(r.text, /WORK-DONE/);
  assert.deepEqual(r.renewals, ['第 1 轮后换号：g-one → g-two']);
  const t = s.store.task(id); assert.deepEqual([t.account, t.route, t.model, t.effort], ['g-two', 'other', 'gemini-fake', 'high']);
  const [first] = s.detail({ task: id }).runList; assert.equal(first.reason, 'continued'); assert.match(first.detail, /额度用完，换号：g-one → g-two/);
  const said = e.calls('g-two').find((c) => c.method === 'session/prompt').params; assert.match(said, /原任务正文/); assert.match(said, /先核对现场/);
  assert.deepEqual(kinds(id), ['done'], '换号本身不打扰主窗');
  assert.match((await s.export({ task: id })).markdown, /额度用完，从 g-one 换到 g-two/);
  // 换完还能照常续跑，留在新号上
  await s.resume({ task: id, text: 'ECHO 再来', requestId: 'more' }); assert.equal((await ended(id)).reason, 'done'); assert.equal(s.store.task(id).account, 'g-two');
});

test('Claude 换号：点名才用、停用的号不换进去；每个号只用一次', { timeout: 60_000 }, async () => {
  out('c-one', 'c-two');
  const id = await go('WORK 甲'), r = await ended(id);
  assert.equal(r.reason, 'quota'); assert.match(r.detail, /没换号：同一家没有别的可以自动用的账号/); assert.deepEqual(starts(id), ['c-one', 'c-two']);
  assert.deepEqual(r.renewals, ['第 1 轮后换号：c-one → c-two']); assert.deepEqual(kinds(id), ['quota']);
  fs.rmSync(flag('c-two')); fs.rmSync(flag('c-one'));
  assert.equal((await ended(await go('WORK 乙'))).renewals.length, 0);
});

test('没有可换的照旧通知主窗：没有同型号、没额度、额度读不到、被暂停、用户点名的号、开关关掉', { timeout: 90_000 }, async () => {
  out('c-one');
  const stays = async (why, extra) => { const id = await go('WORK 丙', extra), r = await ended(id); assert.equal(r.reason, 'quota'); assert.deepEqual(starts(id), ['c-one']); assert.match(r.detail, why); assert.deepEqual(kinds(id), ['quota']); };
  e.quota({ 'c-two': 0 }); await stays(/没换号：.*额度用完/);
  e.quota(); accountRow('c-two', { status: 'error', reason: '读不到' }); await stays(/没换号：.*额度读不到/);
  e.quota(); s.pause({ account: 'c-two', reason: '先别用' }); await stays(/没换号：.*先别用/); s.unpause({ account: 'c-two' });
  await stays(/没换号：账号 c-one 是用户点名的/, { chosenBy: 'user', userQuote: '用 c-one' });
  const real = s.accounts.models; s.accounts.models = (item, data) => real.call(s.accounts, item, data).filter((m) => item.id !== 'c-two' || m.model !== 'haiku');
  try { await stays(/没换号：.*没有模型 haiku/); } finally { delete s.accounts.models; }
  switchOn(e.settings, 'auto-switch', false); await stays(/^(?!.*没换号)/); switchOn(e.settings, 'auto-switch', true);
});

test('备用号的读数只是旧了：照样换过去做完；旧读数里是用完、低额度的不换', { timeout: 90_000 }, async () => {
  out('c-one');
  const old = (left) => { e.quota({ 'c-two': left }); accountRow('c-two', { observedAt: Date.now() - 45 * 60_000 }); };
  try {
    old(80); const id = await go('WORK 旧读数'), r = await ended(id);
    assert.equal(r.reason, 'done', JSON.stringify(r)); assert.deepEqual(r.renewals, ['第 1 轮后换号：c-one → c-two']);
    for (const [left, why] of [[5, /没换号：.*低额度/], [0, /没换号：.*额度用完/]]) { old(left); const x = await ended(await go('WORK 不够')); assert.equal(x.reason, 'quota'); assert.match(x.detail, why); }
    // 不派的型号只管新派活：在跑的任务换号不被它拦住
    old(80); const id2 = await go('WORK 不派的'); s.settings.avoidModels = { claude: '^haiku$' }; assert.equal((await ended(id2)).reason, 'done');
  } finally { s.settings.avoidModels = {}; e.quota(); }
});

test('换号时主窗中途补充的话带过去', { timeout: 60_000 }, async () => {
  const id = await go('ECHO 起头'); await ended(id); out('c-one'); await s.resume({ task: id, text: 'WORK 主窗补充的要求', requestId: 'extra' });
  const r = await ended(id); assert.equal(r.reason, 'done'); assert.equal(s.store.task(id).account, 'c-two'); assert.match(e.calls('c-two').findLast((c) => c.user).user, /ECHO 起头[\s\S]*主窗中途补充过：\n- WORK 主窗补充的要求/);
});

test('旧进程没退干净：不开新会话，记没额度', { timeout: 60_000 }, async () => {
  out('c-one'); const real = s.engine.host.killTask; s.engine.host.killTask = async (id) => { await real(id); return [{ pid: 4242 }]; };
  try { const id = await go('WORK 戊'), r = await ended(id); assert.equal(r.reason, 'quota'); assert.match(r.detail, /还有 1 个进程没清掉，没换号/); assert.deepEqual(starts(id), ['c-one']); assert.equal(s.store.task(id).account, 'c-one'); } finally { s.engine.host.killTask = real; }
});

test('新号上没启动起来：退回原号原会话，主窗还能续', { timeout: 60_000 }, async () => {
  out('c-one'); const real = s.engine.create; s.engine.create = (x) => x.account === 'c-two' ? Promise.reject(new Error('假装起不来')) : real(x);
  try {
    const id = await go('WORK 己'), r = await ended(id); assert.equal(r.reason, 'crashed'); assert.match(r.detail, /换号 c-one → c-two 后新会话没启动起来/);
    const t = s.store.task(id); assert.equal(t.account, 'c-one'); assert.ok(s.store.session(id)); assert.equal(s.store.lastEvent(id, 'continued') !== undefined, true);
  } finally { s.engine.create = real; s.unpause({ account: 'c-one' }); }
});

test('换号途中调度重启：接回来只开一个新会话，在新号上做完', { timeout: 90_000 }, async () => {
  out('c-one'); let hit; const reached = new Promise((ok) => { hit = ok; }), real = s.engine.create;
  // 记账已经换到新号、还没交给底座，调度就没了
  s.engine.create = (x) => { if (x.account !== 'c-two') return real(x); hit(); s.engine.up = false; return Promise.reject(new Error('断了')); };
  const id = await go('WORK 庚'); await reached;
  await s.stop({ detach: true }); s = await open();
  const r = await ended(id); assert.equal(r.reason, 'done', JSON.stringify(r)); assert.deepEqual(starts(id), ['c-one', 'c-two']); assert.equal(s.store.task(id).account, 'c-two'); assert.equal(r.renewals.length, 1);
});

test('续接时额度正好用完：带着续接说明换号', { timeout: 60_000 }, async () => {
  const real = s.engine.create, id = await go('HANDOFF-ONCE SLOW-NOT 辛'); e.quota({ 'c-one': 0 });
  const r = await ended(id); assert.equal(r.reason, 'done', JSON.stringify(r)); assert.equal(s.engine.create, real);
  assert.deepEqual(r.renewals, ['第 1 轮后换号：c-one → c-two']);
  assert.match(e.calls('c-two').findLast((c) => c.user).user, /先核对现场[\s\S]*还差丙/);
});

test('账号被人暂停：排队的继续排队，不占目录；恢复后照常开跑', { timeout: 60_000 }, async () => {
  const dir = path.join(e.work, 'hold'), front = await go('SLOW 2', { paths: [dir] });
  const id = await go('ECHO 等恢复', { paths: [dir] }); assert.equal(s.view({ id }).status.code, 'queued');
  s.pause({ account: 'c-one', reason: '临时停一下' }); await ended(front); await sleep(800);
  const v = s.view({ id }); assert.deepEqual([v.status.code, v.status.label, v.runs], ['queued', '排队', 0]); assert.match(v.status.held, /c-one 暂停派活/); assert.deepEqual(kinds(id), []);
  assert.equal((await ended(await go('ECHO 后来的', { paths: [dir], account: 'c-two' }))).reason, 'done', '不挡同目录的别的任务');
  // 重启调度也接着等
  await s.stop({ detach: true }); s = await open(); await sleep(500); assert.equal(s.view({ id }).status.code, 'queued');
  s.unpause({ account: 'c-one' }); const r = await ended(id); assert.equal(r.reason, 'done'); assert.match(r.text, /等恢复/); assert.equal(s.view({ id }).status.held, undefined);
});

test('暂停时还能撤和改派；停用、没额度、调度自己暂停的照旧退回主窗', { timeout: 90_000 }, async () => {
  const dir = path.join(e.work, 'other'), queue = async (extra) => { const a = await go('SLOW 60', { account: 'c-two', paths: [dir] }), b = await go('ECHO 排着', { paths: [dir], ...extra }); return [b, () => s.stopTask({ task: a })]; };
  let [id, free] = await queue(); s.pause({ account: 'c-one', reason: '停' }); await free(); await s.stopTask({ task: id }); assert.equal(s.view({ id }).status.code, 'stopped'); s.unpause({ account: 'c-one' });
  [id, free] = await queue(); s.pause({ account: 'c-one', reason: '停' }); await free(); await s.reassign({ task: id, by: s.store.task(id).parent, ...CLAUDE, account: 'c-two', chosenBy: 'main', reason: '换' }); assert.equal((await ended(id)).reason, 'done'); s.unpause({ account: 'c-one' });
  [id, free] = await queue(); s.pause({ account: 'c-one', reason: '停' }); e.quota({ 'c-one': 0 }); await free(); assert.equal((await ended(id)).reason, 'quota'); e.quota(); s.unpause({ account: 'c-one' });
  [id, free] = await queue(); s.pause({ account: 'c-one', reason: '连续两次没启动起来', auto: true }); await free(); let r = await ended(id); assert.equal(r.reason, 'failed'); assert.match(r.detail, /连续两次没启动起来/); s.unpause({ account: 'c-one' });
  const one = e.registry.accounts.find((a) => a.id === 'c-one'); [id, free] = await queue(); s.pause({ account: 'c-one', reason: '停' }); one.dispatch = 'off'; e.saveRegistry();
  try { await free(); r = await ended(id); assert.equal(r.reason, 'failed'); assert.match(r.detail, /已停用/); } finally { one.dispatch = 'auto'; e.saveRegistry(); }
});

test('同家多个自动号：没同意不换号并说明怎么同意，同意后换，撤销又不换；点名的号照跑', { timeout: 90_000 }, async () => {
  out('c-one');
  const { data } = e.settings;
  const stays = async () => { const id = await go('WORK 丁'), r = await ended(id); assert.equal(r.reason, 'quota'); assert.deepEqual(starts(id), ['c-one']); assert.match(r.detail, /没换号：.*还没同意自动换号.*herdr-setup\.mjs" agree claude/); };
  try {
    revoke('claude', data); await stays();
    // 点名的第二个号照跑；它没额度时也不换回第一个
    const named = await go('ECHO 点名', { account: 'c-two', chosenBy: 'user', userQuote: '用第二个号' });
    assert.equal((await ended(named)).reason, 'done'); assert.deepEqual(starts(named), ['c-two']);
    fs.rmSync(flag('c-one')); out('c-two');
    const back = await go('WORK 戊', { account: 'c-two', userQuote: '用第二个号' });
    assert.equal((await ended(back)).reason, 'quota'); assert.deepEqual(starts(back), ['c-two']);
    fs.rmSync(flag('c-two')); out('c-one');
    agree('claude', data);
    const id = await go('WORK 己'); assert.equal((await ended(id)).reason, 'done'); assert.deepEqual(starts(id), ['c-one', 'c-two']);
    revoke('claude', data); await stays();
  } finally { agree('claude', data); }
});
