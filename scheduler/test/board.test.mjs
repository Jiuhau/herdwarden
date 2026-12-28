// 派活看板：调度照它推荐、把关和排队。没有看板时和原来一样。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';

let e, s, n = 0;
before(async () => { e = await makeEnv({ tickMs: 300 }); s = await new Scheduler(e.settings).start(); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const job = (extra = {}) => ({ requestId: 'b' + ++n, parent: 'main-1', parentClient: 'claude', name: '任务' + n, category: 'dev', difficulty: 'easy',
  prompt: 'ECHO 看板', cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...extra });
// 第二版：每一步写几个号，一个号可以带条件。lane('a', ['b', 'c']) 是第一步 a，第二步 b 和 c 并行
const ai = (a) => (typeof a === 'string' ? { account: a } : a);
const lane = (...steps) => ({ steps: steps.map((x) => ({ ais: [x].flat().map(ai) })) });
const LABELS = [{ id: 'ui', name: '前端', note: '页面' }, { id: 'reverse', name: '逆向', note: '查游戏' }, { id: 'other', name: '其余的活', note: '' }];
const write = (data) => fs.writeFileSync(e.settings.board, typeof data === 'string' ? data : JSON.stringify(data));
const clear = () => fs.rmSync(e.settings.board, { force: true });
const ended = (id, ms) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const board = (lanes, more = {}) => ({ version: 2, lanes: LABELS, global: { lanes, relay: { on: true, startBelow: 8, waitMinutes: 20 } }, ...more });
// 周额度写 { 账号: [剩百分之几, 几小时后重置] }；5 小时额度离重置还远，不沾先派
const weekly = (spec) => {
  const file = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')), now = Date.now();
  for (const [id, a] of Object.entries(file.accounts)) for (const w of a.windows) {
    const [left, hours] = spec[id] ?? [80, 100];
    Object.assign(w, w.key === 'week' ? { remainingPercent: left, resetsAt: now + hours * 3600_000 } : { remainingPercent: 80, resetsAt: now + 4 * 3600_000 });
  }
  fs.writeFileSync(e.settings.quota, JSON.stringify(file));
};
const seen = (id) => s.list({}).find((t) => t.id === id);
const codex = { client: 'codex', model: 'gpt-fake', effort: 'medium', difficulty: 'normal' };

test('没有看板：推荐和退回都和原来一样', async () => {
  clear();
  const a = s.boardAdvice({ category: 'ui', difficulty: 'easy' });
  assert.equal(a.hasBoard, false);
  assert.deepEqual(a.recommended, ['claude', 'agy', 'codex', 'kimi'], 'claude 现在是自动，排最前；其余照 categoryClients');
  assert.equal(a.note, e.settings.categoryClientNote);
  const r = await s.dispatch(job());
  assert.equal(r.account, 'c-one');
  await ended(r.id);
});

test('未排过的标签沿用默认分工，旧代号和标签名共用拒绝与能力记录', async () => {
  write(board({ reverse: lane('x-one') }, { lanes: [{ ...LABELS[0], name: '界面', was: ['前端'] }, ...LABELS.slice(1)] }));
  try {
    const advice = s.boardAdvice({ category: '前端', difficulty: 'easy' });
    assert.equal(advice.scope, 'default');
    assert.deepEqual(advice.recommended, ['claude', 'agy', 'codex', 'kimi']);
    assert.deepEqual(advice.order, s.boardAdvice({ category: 'ui', difficulty: 'easy' }).order);
    const tasks = [];
    for (const category of ['ui', '界面']) {
      const task = await s.dispatch(job({ category }));
      await ended(task.id);
      tasks.push(task.id);
      s.addRefusal({ task: task.id, scope: 'partial', part: '一部分', reason: '测试', by: 'main-1' });
    }
    for (const category of ['ui', '前端', '界面']) {
      assert.equal(s.refusals({ category }).length, 2);
      assert.equal(s.refusalStats({ category })[0].partial, 2);
      assert.equal(s.outcomeStats({ category })[0].dispatched, 2);
      assert.deepEqual(s.outcomes({ category, pending: true }).map(r => r.task).sort(), tasks.sort());
    }
  } finally { clear(); }
});

test('有看板：推荐顺序来自看板，派给图外的退回并说清该给谁', async () => {
  write(board({ ui: lane('g-one'), reverse: lane(), other: lane('x-one', 'c-one') }));
  const a = s.boardAdvice({ category: 'dev', difficulty: 'easy' });
  assert.deepEqual([a.hasBoard, a.lane, a.laneLabel, a.scope], [true, 'other', '其余的活', 'global']);
  assert.deepEqual(a.order.map((x) => x.account), ['x-one', 'c-one']);
  assert.match(a.note, /其余的活/);
  // 前端只排了 g-one，派给 c-one 要退回
  await assert.rejects(s.dispatch(job({ category: 'ui' })), (err) => {
    assert.equal(err.code, 'BOARD');
    assert.match(err.message, /「前端」这类活现在不用 c-one/);
    assert.match(err.message, /现在该给 g-one/);
    assert.match(err.message, /把它拖进来/);
    return true;
  });
  // 用户当次点名的照旧放行，回执里说一句
  const named = await s.dispatch(job({ category: 'ui', chosenBy: 'user', userQuote: '这次就用 c-one' }));
  assert.match(named.warning, /按用户当次点名放行/);
  await ended(named.id);
  // 前面的步骤还能用，派给后面的：退回，写明该给谁
  await assert.rejects(s.dispatch(job({ account: 'c-one' })), (err) => {
    assert.equal(err.code, 'BOARD');
    assert.match(err.message, /还轮不到 c-one，前面有能用的。现在该给 x-one/);
    assert.deepEqual(err.options.map((o) => o.account), ['x-one']);
    return true;
  });
  // 用户点名用后面的：放行并提醒
  const second = await s.dispatch(job({ account: 'c-one', chosenBy: 'user', userQuote: '用 c-one 做' }));
  assert.match(second.warning, /现在该先给 x-one.*按用户当次点名用 c-one/);
  assert.equal(second.account, 'c-one');
  await ended(second.id);
  // 排第一的不提醒
  const first = await s.dispatch(job({ client: 'codex', model: 'gpt-fake', effort: 'medium', difficulty: 'normal' }));
  assert.doesNotMatch(first.warning ?? '', /看板|排第一|默认分工/);
  await ended(first.id);
});

test('只排了一类：没排过的照默认分工，照样派得出去（返工 1、2）', async () => {
  write(board({ other: lane('c-one') })); // 只写了「其余的活」，前端和逆向都没排
  const ui = s.boardAdvice({ category: 'ui', difficulty: 'easy' });
  assert.equal(ui.scope, 'default');
  assert.deepEqual(ui.recommended, ['claude', 'agy', 'codex', 'kimi'], '没排过的照原来的客户端分工');
  assert.equal(ui.note, e.settings.categoryClientNote);
  const r = await s.dispatch(job({ category: 'ui' })); 
  assert.equal(r.account, 'c-one');
  assert.doesNotMatch(r.warning ?? '', /派活看板/);
  await ended(r.id);
  // 排过的那条照样把关
  await assert.rejects(s.dispatch(job({ account: 'c-two' })), { code: 'BOARD' });
  // 写明是空的才真的谁都不派
  write(board({ ui: lane(), other: lane('c-one') }));
  const empty = s.boardAdvice({ category: 'ui', difficulty: 'easy' });
  assert.deepEqual([empty.scope, empty.emptied, empty.order], ['global', true, []]);
  assert.match(empty.note, /把「前端」清空了/);
  await assert.rejects(s.dispatch(job({ category: 'ui' })), (err) => {
    assert.equal(err.code, 'BOARD');
    assert.match(err.message, /你在看板上把这类活清空了/);
    return true;
  });
  clear();
});

test('某个主窗只改了接力：派活顺序照全局，不算它自己点过名（返工 2）', async () => {
  write(board({ other: lane('c-one') }, { windows: { 'main-1': { name: '主窗一', until: null, relay: { startBelow: 40 } } } }));
  const a = s.boardAdvice({ category: 'dev', difficulty: 'easy', parent: 'main-1' });
  assert.deepEqual([a.scope, a.order.map((x) => x.account)], ['global', ['c-one']]);
  await assert.rejects(s.dispatch(job({ account: 'c-named' })), { code: 'NAMED' }, '点名才用的号不因为它改过接力就放行');
  clear();
});

test('看板里设的条件：额度不够、难度不接的号不推荐，派了也退回', async () => {
  e.quota({ 'x-one': 12 });
  write(board({ ui: lane(), reverse: lane(), other: lane({ account: 'x-one', minWeekly: 50 }, { account: 'c-one', levels: ['hard'] }, 'c-two') }));
  const a = s.boardAdvice({ category: 'dev', difficulty: 'easy' });
  assert.deepEqual(a.order.map((x) => x.account), ['c-two']);
  assert.match(a.skipped.find((x) => x.account === 'x-one').why, /只剩 12%，不到你设的 50%/);
  assert.match(a.skipped.find((x) => x.account === 'c-one').why, /只接难的活/);
  await assert.rejects(s.dispatch(job({ account: 'c-one' })), (err) => assert.match(err.message, /只接难的活/) ?? true);
  e.quota();
});

test('点名才用的号：全局里不自动用，主窗自己的设置里拖进来就算这个窗口点过名', async () => {
  write(board({ ui: lane(), reverse: lane(), other: lane('c-named') }));
  await assert.rejects(s.dispatch(job({ account: 'c-named' })), { code: 'NAMED' });
  write(board({ ui: lane(), reverse: lane(), other: lane() },
    { windows: { 'main-1': { name: '主窗一', until: null, lanes: { other: lane('c-named') } } } }));
  const r = await s.dispatch(job({ account: 'c-named' }));
  assert.match(r.warning, /按派活看板里这个主窗自己的设置放行/);
  assert.equal(JSON.parse(s.store.lastEvent(r.id, 'dispatched').data).board.named, true);
  await ended(r.id);
  // 别的主窗不沾光
  await assert.rejects(s.dispatch(job({ parent: 'main-2', account: 'c-named' })), { code: 'NAMED' });
});

test('主窗自己的设置到期自动回全局；换窗续接跟着走', async () => {
  const until2 = new Date(Date.now() + 3600_000).toISOString(), past = new Date(Date.now() - 1000).toISOString();
  write(board({ ui: lane(), reverse: lane(), other: lane('c-one') },
    { windows: { 'main-1': { until: until2, lanes: { other: lane('x-one') } }, 'main-9': { until: past, lanes: { other: lane('x-one') } } } }));
  assert.deepEqual(s.boardAdvice({ category: 'dev', difficulty: 'easy', parent: 'main-1' }).order.map((x) => x.account), ['x-one']);
  assert.deepEqual(s.boardAdvice({ category: 'dev', difficulty: 'easy', parent: 'main-9' }).order.map((x) => x.account), ['c-one'], '到期回全局');
  // 换窗：新窗接手了旧窗的任务，看板跟着旧窗的设置走
  const r = await s.dispatch(job({ client: 'codex', model: 'gpt-fake', effort: 'medium' }));
  s.transfer({ from: 'main-1', to: 'main-new' });
  assert.deepEqual(s.boardAdvice({ category: 'dev', difficulty: 'easy', parent: 'main-new' }).order.map((x) => x.account), ['x-one']);
  await ended(r.id);
});

test('这个号接满了：派给它退回并写明该给谁；都满了就排队，谁先空出来给谁，别的主窗在跑的也算', async () => {
  write(board({ other: lane({ account: 'c-one', max: 1 }, { account: 'c-two', max: 1 }) }));
  const a = await s.dispatch(job({ prompt: 'SLOW 8', parent: 'main-2' }));
  assert.equal(a.account, 'c-one');
  await until(() => s.store.openRun(a.id), 20_000, '第一个跑起来');
  await assert.rejects(s.dispatch(job({ account: 'c-one' })), (err) => {
    assert.equal(err.code, 'BOARD');
    assert.match(err.message, /现在不用 c-one：这类活已接满 1 个。现在该给 c-two/);
    return true;
  });
  // 没写账号：同家照看板的先后挑，自动落到没满的那个
  const b = await s.dispatch(job({ prompt: 'SLOW 3' }));
  assert.equal(b.account, 'c-two');
  await until(() => s.store.openRun(b.id), 20_000, '第二个跑起来');
  // 都满了：收下排队，写明在等什么
  const c = await s.dispatch(job({ account: 'c-one' }));
  assert.match(c.warning, /能接的都满了，先排队，谁先空出来就给谁做/);
  await sleep(600);
  const view = seen(c.id);
  assert.deepEqual([view.status.code, view.status.label], ['queued', '排队（都满了）']);
  assert.match(view.status.held, /「其余的活」这类活能接的都满了（c-one、c-two），谁先空出来就给谁做/);
  // 不满足条件的，全满时也不能塞进来排队
  await assert.rejects(s.dispatch(job({ ...codex })), (err) => assert.match(err.message, /不在这张图里.*派给 c-one 或 c-two 会排队/) ?? true);
  // c-two 先空出来：换给它开跑
  assert.equal((await ended(b.id, 60_000)).reason, 'done');
  assert.equal((await ended(c.id, 60_000)).reason, 'done');
  assert.ok(s.store.openRun(a.id), '第一个还没完，不是等它');
  assert.equal(s.store.task(c.id).account, 'c-two');
  assert.match(s.store.lastEvent(c.id, 'board-moved').data, /c-one\/haiku.*c-two\/haiku/);
  assert.equal((await ended(a.id, 60_000)).reason, 'done');
  clear();
});

test('用户点名的不换号，只等那个号空出来', async () => {
  write(board({ other: lane({ account: 'c-one', max: 1 }, 'c-two') }));
  const a = await s.dispatch(job({ prompt: 'SLOW 3' }));
  await until(() => s.store.openRun(a.id), 20_000, '第一个跑起来');
  const b = await s.dispatch(job({ account: 'c-one', chosenBy: 'user', userQuote: '用 c-one 做' }));
  assert.match(b.warning, /按用户点名等它空出来/);
  await sleep(600);
  assert.deepEqual([seen(b.id).status.code, seen(b.id).status.label], ['queued', '排队（满了）']);
  assert.equal((await ended(b.id, 60_000)).reason, 'done');
  assert.equal(s.store.task(b.id).account, 'c-one');
  await ended(a.id);
  clear();
});

test('排着的活照用户新改的看板走：换步骤、清空了先等着、加了人自动开跑', async () => {
  write(board({ other: lane({ account: 'c-one', max: 1 }) }));
  const a = await s.dispatch(job({ prompt: 'SLOW 6' }));
  await until(() => s.store.openRun(a.id), 20_000, '第一个跑起来');
  const b = await s.dispatch(job({ difficulty: 'normal', model: 'sonnet', effort: 'medium' }));
  assert.equal(seen(b.id).status.code, 'queued');
  write(board({ other: lane() }));
  await sleep(600);
  assert.equal(seen(b.id).status.label, '排队（没有能用的号）');
  assert.match(seen(b.id).status.held, /清空了，排上人就自动开跑/);
  // 换成别家：型号和档位跟着难度换
  write(board({ other: lane('x-one') }));
  assert.equal((await ended(b.id, 60_000)).reason, 'done');
  const t = s.store.task(b.id);
  assert.deepEqual([t.client, t.account, t.model, t.effort], ['codex', 'x-one', 'gpt-fake', 'medium']);
  assert.ok(s.store.openRun(a.id), '在跑的不受影响');
  assert.equal((await ended(a.id, 60_000)).reason, 'done');
  clear();
});

test('并行一步按剩余额度分：连派四个是 C、C、D、C；没挑该先给的那个放行并提醒', async () => {
  weekly({ 'c-two': [36, 100] });
  write(board({ other: lane(['c-one', 'c-two']) }));
  const ids = [], got = [];
  for (let i = 0; i < 4; i++) {
    const t = await s.dispatch(job({ prompt: 'SLOW 20' }));
    await until(() => s.store.openRun(t.id), 30_000, '跑起来');
    ids.push(t.id); got.push(t.account);
  }
  assert.deepEqual(got, ['c-one', 'c-one', 'c-two', 'c-one']);
  for (const id of ids) await s.stopTask({ task: id });
  const other = await s.dispatch(job({ account: 'c-two' }));
  assert.match(other.warning, /这一步里该先给 c-one/);
  await ended(other.id);
  e.quota();
  clear();
});

test('标了先派的号没选上：提醒不用就浪费了；接不了这种活的不提醒', async () => {
  weekly({ 'c-two': [12, 4] });
  write(board({ other: lane(['c-one', 'c-two']) }));
  const r = await s.dispatch(job({ account: 'c-one' }));
  assert.match(r.warning, /c-two 本周额度剩 12%，4 小时后重置，不用就浪费了/);
  await ended(r.id);
  assert.equal(s.boardAdvice({ category: 'dev', difficulty: 'easy' }).order[0].account, 'c-two');
  // 排在后面的步骤不因为快重置就催
  write(board({ other: lane('c-one', 'c-two') }));
  const later = await s.dispatch(job({ account: 'c-one' }));
  assert.equal(later.warning, undefined);
  await ended(later.id);
  write(board({ other: lane(['c-one', { account: 'c-two', levels: ['hard'] }]) }));
  const unfit = await s.dispatch(job({ account: 'c-one' }));
  assert.equal(unfit.warning, undefined);
  await ended(unfit.id);
  // 没排过看板：偏离默认分工的提醒之外，也写明浪费
  clear();
  const plain = await s.dispatch(job({ ...codex }));
  assert.match(plain.warning, /c-two 本周额度剩 12%.*不用就浪费了/);
  assert.match(plain.warning, /默认给 claude/);
  await ended(plain.id);
  e.quota();
});

test('自己建的标签：照名字和旧名字归类；对不上时提醒有哪些类，改派能改类别', async () => {
  const lanes = [LABELS[0], { id: 'c-doc', name: '写文档', note: '教程', was: ['文档'] }, LABELS[2]];
  write({ ...board({ 'c-doc': lane('c-two'), other: lane({ account: 'c-one', max: 1 }) }), lanes });
  assert.deepEqual(s.boardAdvice({}).lanes, [{ name: '前端', note: '页面' }, { name: '写文档', note: '教程' }, { name: '其余的活', note: '' }]);
  const first = await s.dispatch(job({ category: '文档', prompt: 'SLOW 3' }));
  assert.deepEqual([first.account, first.warning], ['c-two', undefined]);
  await ended(first.id);
  const busy = await s.dispatch(job({ category: '其余的活', prompt: 'SLOW 5' }));
  assert.equal(busy.warning, undefined, '写明是其余的活就不提醒');
  await until(() => s.store.openRun(busy.id), 20_000, '占满');
  const lost = await s.dispatch(job({ category: 'docs' }));
  assert.match(lost.warning, /「docs」对不上看板上的任何一类，归到了「其余的活」。有这些类：前端（页面）、写文档（教程）、其余的活/);
  assert.equal(seen(lost.id).status.code, 'queued');
  const again = await s.reassign({ task: lost.id, by: 'main-1', category: '写文档', difficulty: 'easy', client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '是写文档的活' });
  assert.deepEqual([again.account, again.category, again.warning], ['c-two', '写文档', undefined]);
  assert.equal((await ended(lost.id, 40_000)).reason, 'done');
  assert.deepEqual(JSON.parse(s.store.lastEvent(lost.id, 'reassigned').data).category, ['docs', '写文档']);
  await ended(busy.id, 40_000);
  // 标签删了：活归其余的活，不提醒
  write(board({ other: lane('c-one') }));
  assert.equal(s.boardAdvice({ category: '写文档' }).laneLabel, '其余的活');
  clear();
});

test('换人重派：派过的号不再挡着后面的，没派过的照样要先给', async () => {
  write(board({ other: lane('c-one', 'c-two', 'x-one') }));
  const first = await s.dispatch(job());
  await ended(first.id);
  await assert.rejects(s.dispatch(job({ ...codex, retryOf: first.id, why: 'ability' })), (err) => assert.match(err.message, /还轮不到 x-one.*现在该给 c-two/) ?? true);
  const next = await s.dispatch(job({ retryOf: first.id, account: 'c-two', why: 'ability' }));
  assert.equal((await ended(next.id)).reason, 'done');
  assert.equal(s.store.task(next.id).account, 'c-two', '开跑前不会又换回派过的那个');
  clear();
});

test('看板读坏了不停派：退回原来的做法，体检里说清楚', async () => {
  write('{"version":1,"glo');
  const a = s.boardAdvice({ category: 'ui', difficulty: 'easy' });
  assert.equal(a.hasBoard, false);
  assert.deepEqual(a.recommended, ['claude', 'agy', 'codex', 'kimi']);
  assert.match(a.problems[0], /不是合法的 JSON/);
  assert.match(s.health().alerts.find((x) => x.kind === 'board').message, /派活看板：.*不是合法的 JSON/);
  const r = await s.dispatch(job());
  assert.equal(r.account, 'c-one');
  await ended(r.id);
  // 只坏了一部分：能用的照用，问题照样报
  write({ version: 1, global: { lanes: { other: { order: [{ account: 'x-one' }, 7, { account: 'x-one' }], parallel: 1 } } } });
  const half = s.boardAdvice({ category: 'dev', difficulty: 'easy' });
  assert.deepEqual([half.hasBoard, half.order.map((x) => x.account)], [true, ['x-one']]);
  assert.ok(half.problems.length >= 2, half.problems.join('；'));
  clear();
});

test('拒绝后换同一个号的别的型号重派：看板不拿「拒绝过」拦它，别的条件照常把关', async () => {
  write(board({ other: lane('c-one', 'c-two') }));
  const first = await s.dispatch(job({ prompt: 'REFUSE' }));
  assert.equal(first.account, 'c-one');
  await ended(first.id, 60_000);
  // 推荐顺序里照旧跳过拒绝过的号
  const after = s.boardAdvice({ category: 'dev', difficulty: 'easy' });
  assert.deepEqual(after.order.map((x) => x.account), ['c-one', 'c-two'], '没带 retry_of 的照旧');
  // 换型号重派：同一个号、换成别的型号，放行
  const swap = await s.dispatch(job({ retryOf: first.id, account: 'c-one', model: 'sonnet', effort: 'medium', difficulty: 'normal', reason: '换同家更强的型号再试' }));
  assert.deepEqual([swap.account, swap.model], ['c-one', 'sonnet']);
  assert.match(swap.warning, /原来那个型号拒绝过/);
  await ended(swap.id, 60_000);
  // 同一个号、同一个型号：照旧退回
  await assert.rejects(s.dispatch(job({ retryOf: first.id, account: 'c-one', model: 'haiku', effort: 'none' })), (err) => {
    assert.equal(err.code, 'BOARD');
    assert.match(err.message, /已经拒绝过/);
    return true;
  });
  // 换了型号但不满足看板上设的额度下限：照旧退回
  e.quota({ 'c-one': 12 });
  write(board({ other: lane({ account: 'c-one', minWeekly: 50 }, 'c-two') }));
  await assert.rejects(s.dispatch(job({ retryOf: first.id, account: 'c-one', model: 'sonnet', effort: 'medium', difficulty: 'normal' })), (err) => {
    assert.equal(err.code, 'BOARD');
    assert.match(err.message, /只剩 12%，不到你设的 50%/);
    return true;
  });
  e.quota();
  clear();
});
