// 工作台的窗口、任务、筛选和待处理卡片，放进假页面里跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadWorkbench } from './pages.mjs';

function view(hostOver = {}) {
  const elements = {};
  const element = () => {
    const listeners = {};
    return {
      listeners,
      addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
      classList: { add() {}, remove() {}, toggle() {} },
      style: {},
    };
  };
  const context = { URLSearchParams, setTimeout, clearTimeout,
    window: { addEventListener() {} },
    document: { addEventListener() {}, getElementById: (id) => elements[id] ??= element(), querySelector: () => null } };
  loadWorkbench(context, elements, hostOver);
  return { c: context, elements };
}
const EVIL = '<img src=x onerror=alert(1)>"\'<script>';
let n = 0;
const task = (parent, code, x = {}) => ({ id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, name: '任务' + n, parent, parentName: '旧主窗', client: 'claude', account: 'team-claude',
  model: 'haiku', effort: null, cwd: 'C:/x', category: 'dev', sessionId: 's', runs: 1, createdAt: n, unread: 0, status: { code, label: code, since: 1 }, ...x });
function fill(c, tasks, info = {}) {
  Object.assign(c.work.state, { loaded: true, tasks, info: { state: 'up', alerts: [], paused: {}, ...info } });
  c.work.state.byParent = new Map();
  for (const t of tasks) c.work.state.byParent.set(t.parent, [...(c.work.state.byParent.get(t.parent) ?? []), t]);
}
const windows = [{ id: 'w1:p1', role: 'main', name: '主窗甲', status: '运行中', session: 'a' }, { id: 'w1:p2', role: 'child', parent: 'w1:p1', name: '旧子窗', activity: '运行中', session: 'k' },
  { id: 'w1:p3', role: 'standalone', name: '独立乙', status: '空闲', session: 'b' }, { id: 'w1:p4', role: 'standalone', name: '独立丙', status: '空闲', session: 'c' }];
const tree = (c) => c.renderMapTree(c.computeMapVisible());
const unfold = (c) => ['w1:p1', 'w1:p3', 'w1:p4'].forEach((id) => c.state.map.expanded.add(id));

test('one line per window; what it handed out stays folded until opened', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  fill(c, [task('a', 'running', { name: '甲的活' }), task('b', 'done', { name: '乙的活' })]);
  let html = tree(c);
  assert.match(html, /主窗甲/); assert.match(html, /2 个运行中/); assert.match(html, /独立丙/);
  assert.doesNotMatch(html, /甲的活|旧子窗|乙的活/);
  unfold(c);
  html = tree(c);
  for (const name of ['旧子窗', '甲的活', '乙的活']) assert.ok(html.includes(name));
  const names = (role) => { c.state.map.roleFilter = role; return ['主窗甲', '独立乙', '独立丙'].filter((x) => tree(c).includes(x)); };
  assert.deepEqual(names('main'), ['主窗甲', '独立乙']); // it handed out work, so it is a main window
  assert.deepEqual(names('standalone'), ['独立丙']);
  assert.deepEqual(names('all'), ['主窗甲', '独立乙', '独立丙']);
});

test('a closed window only shows up while its work is unfinished or freshly unread', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  const ended = (ago) => ({ code: 'done', label: '做完', since: Date.now() - ago });
  fill(c, [task('gone', 'done', { name: '早做完了' }), task('gone', 'done', { name: '没人看的旧结果', unread: 1, status: ended(2 * 86400000) })]);
  assert.doesNotMatch(tree(c), /窗口关了|旧主窗/);
  c.state.map.search = '早做完';
  assert.match(tree(c), /旧主窗[\s\S]*早做完/);
  c.state.map.search = '';
  fill(c, [task('gone', 'running', { name: '还在跑' }), task('gone', 'done', { name: '刚做完', unread: 1, status: ended(1000) }), task('gone', 'done', { name: '早做完了' })]);
  const html = tree(c);
  assert.match(html, /所属窗口已关闭[\s\S]*data-transfer-from="gone"/); assert.match(html, /还在跑/); assert.match(html, /刚做完/); assert.doesNotMatch(html, /早做完了/);
  // The cached window file has no sessions: the last live ones keep working, nothing is called closed by mistake.
  c.state.map.liveAt = 1; // read once, not lately
  c.state.map.sessions.clear();
  c.normalizeMapPayload({ at: 1, items: windows.map(({ session, ...w }) => w) });
  assert.match(tree(c), /暂未关联窗口的任务/);
  assert.doesNotMatch(tree(c), /所属窗口已关闭/);
});

test('search finds a task with its window and opens it', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  fill(c, [task('a', 'done', { name: '没看', unread: 1 }), task('a', 'done', { name: '看过' }), task('b', 'unclear', { name: '不明' })]);
  c.state.map.search = '看过';
  const html = tree(c);
  assert.match(html, /主窗甲/); assert.match(html, /<mark class="hl">看过/); assert.doesNotMatch(html, /独立乙|没看|旧子窗/);
});

test('hundreds of finished tasks fold away; names, results and process stay plain text', () => {
  const { c, elements } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  unfold(c);
  fill(c, [...Array(300)].map(() => task('a', 'done')));
  assert.equal(tree(c).match(/data-task=/g).length, 5);
  assert.match(tree(c), /展开其余 295 个已结束任务/);
  fill(c, [task('a', 'done', { name: EVIL, model: EVIL, status: { code: 'done', label: EVIL, since: 1 } }), task('gone', 'queued', { name: EVIL, parentName: EVIL, status: { code: 'queued', label: '排队', waitingFor: EVIL, since: 1 } })]);
  const row = c.work.processRows([{ at: 1, kind: 'ai', title: EVIL, text: EVIL + 'x'.repeat(5000), key: EVIL }])[0].html;
  const ask = { id: EVIL, title: EVIL, tool: EVIL, description: EVIL, text: EVIL, questions: [] };
  const question = { ...ask, questions: [{ question: EVIL, options: [{ label: EVIL, description: EVIL }] }] };
  const cards = [{ kind: 'ask', ask }, { kind: 'ask', ask: question }, { kind: 'note' }, { kind: 'paused' }, { kind: 'scheduler' }, { kind: 'login', command: EVIL }, { kind: 'quota' }]
    .map((x) => c.todo.card({ id: EVIL, title: EVIL, text: EVIL, why: EVIL, parentName: EVIL, ...x }));
  for (const html of [tree(c), row, ...cards]) assert.doesNotMatch(html, /<img|<script/i);
  assert.ok(row.length < 5000 && row.includes('展开全部'));
  assert.match(cards[0], /允许后立即执行且无法撤回/); assert.match(cards[1], /提交后立即继续执行，无法撤回/);
});

test('scheduler not running: windows stay usable and the start button is there', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  fill(c, [], { state: 'down', message: '调度程序没启动' });
  assert.match(tree(c), /主窗甲/);
  assert.match(c.work.banner(), /窗口列表可正常查看[\s\S]*data-start-scheduler/);
  c.work.state.info.starting = true;
  assert.match(c.work.banner(), /disabled>正在启动/);
  fill(c, [], { alerts: [{ message: '账本读不到', count: 2, at: 1 }] });
  assert.match(c.work.banner(), /账本读不到（2 次）/);
});

test('the newest-tasks limit is a grey note at the end of the list, not a warning', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  fill(c, [task('a', 'done'), task('b', 'done')], { limited: true });
  const note = /<p class="tier-hint">仅显示最近 2 个任务。<\/p>$/;
  assert.doesNotMatch(c.work.banner(), /最近/);
  assert.match(tree(c), note);
  c.state.map.search = '哪也搜不到';
  assert.match(tree(c), /无匹配结果/);
  assert.match(tree(c), note);
  c.work.state.info.limited = false;
  assert.doesNotMatch(tree(c), /最近/);
});

test('the tier that really applies is shown', () => {
  const { c } = view();
  c.work.state.detail = { tiers: { now: 'restart', step: 'step', restart: 'restart' } };
  c.work.state.tier = 'now';
  assert.match(c.work.tierPicker(), /不支持「立即」，将按「停下再续」处理/);
  c.work.state.tier = 'step';
  assert.doesNotMatch(c.work.tierPicker(), /将按/);
});

test('process pages join without gaps or repeats', () => {
  const { c } = view();
  const page = (from, to, hasOlder = true) => ({ entries: Array.from({ length: to - from + 1 }, (_, i) => ({ at: from + i })), cursor: { seq: from }, hasOlder });
  const all = (r) => [...r.older, ...r.tail].map((x) => x.at);
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  let r = c.work.mergeRows(null, page(51, 100));
  r = c.work.mergeRows(r, page(60, 109));
  assert.deepEqual(all(r), range(51, 109)); assert.equal(r.cursor.seq, 51);
  r = c.work.mergeRows(r, page(1, 50, false), true);
  r = c.work.mergeRows(r, page(70, 119));
  assert.deepEqual(all(r), range(1, 119)); assert.equal(r.hasOlder, false);
  assert.deepEqual(all(c.work.mergeRows(r, page(300, 349))), range(300, 349)); // too far ahead: start over
});

test('asking for another AI only writes a message for the main window', () => {
  const { c } = view();
  const t = task('a', 'refused', { status: { code: 'refused', label: '拒绝', since: 1 } });
  const text = c.work.redoText(t);
  assert.ok(text.includes(t.id) && text.includes('不要再选已经拒绝过的'));
  assert.doesNotMatch(text, /先停掉它/);
});

test('account view lists only active accounts by registry command and dims context main windows', () => {
  const { c, elements } = view();
  const accounts = [
    { id: 'base-claude', client: 'claude', command: 'cc1', label: 'cc1' },
    { id: 'team-claude', client: 'claude', command: 'cc2', label: 'cc2' },
    { id: 'main-codex', client: 'codex', command: 'cx1', label: 'Codex' },
    { id: 'main-agy', client: 'agy', command: 'ag1', label: 'Antigravity' },
    { id: 'alt-agy', client: 'agy', command: 'ag2', label: 'Antigravity 2 号' },
    { id: 'main-kimi', client: 'kimi', command: 'km1', label: 'Kimi' },
  ];
  c.normalizeMapPayload({
    at: Date.now(),
    accounts,
    items: [
      { id: 'w1:p1', role: 'main', name: '主窗CC1', client: 'claude', account: 'base-claude', status: '空闲', session: 'sa' },
      { id: 'w1:p2', role: 'child', parent: 'w1:p1', name: '子窗AG2', client: 'agy', account: 'alt-agy', activity: '运行中', session: 'sk' },
      { id: 'w1:p3', role: 'standalone', name: '独立AG1', client: 'agy', account: 'main-agy', status: '空闲', session: 'sb' },
      { id: 'w1:p4', role: 'standalone', name: '未知Claude窗', client: 'claude', account: null, status: '空闲', session: 'sc' },
    ],
  });
  fill(c, [
    task('sa', 'running', { name: '派给AG2的活', client: 'agy', account: 'alt-agy' }),
    task('sa', 'done', { name: '派给AG2已做完', client: 'agy', account: 'alt-agy' }),
    task('sa', 'stopped', { name: '派给AG2被停', client: 'agy', account: 'alt-agy' }),
    task('sa', 'done', { name: '派给CCDV的活', client: 'claude', account: 'team-claude' }),
    task('sa', 'failed', { name: '派给CCDV出错', client: 'claude', account: 'team-claude', unread: 1 }),
    task('gone', 'running', { name: '游离AG2活', client: 'agy', account: 'alt-agy', parentName: '已关主窗' }),
    task('gone', 'queued', { name: '排队CCDV活', client: 'claude', account: 'team-claude', parentName: '已关主窗' }),
    // Finished old stray task for km1 must not create a km1 pill.
    task('gone-old', 'done', { name: '很久前KM1活', client: 'kimi', account: 'main-kimi', unread: 0, status: { code: 'done', label: '做完', since: 1 } }),
    // Ended unread stray task must not create a pill either.
    task('gone-unread', 'quota', { name: '没额度KM1活', client: 'kimi', account: 'main-kimi', unread: 1, status: { code: 'quota', label: '没额度', since: Date.now() - 1000 } }),
  ]);

  // Only accounts with something to click through to appear, ordered by registry with unknown last; the number is the cards.
  const entries = c.accountEntries();
  assert.deepEqual(
    Array.from(entries, (e) => [e.id, e.label, e.count]),
    [
      ['base-claude', 'cc1', 1],
      ['team-claude', 'cc2', 1],
      ['main-agy', 'ag1', 1],
      ['alt-agy', 'ag2', 2],
      ['__unknown__', '未知账号', 1],
    ],
  );
  const pillsHtml = c.renderAccountPills(entries);
  assert.match(pillsHtml, /class="role-pill"[^>]*data-account-filter="alt-agy"[\s\S]*><span>ag2<\/span><span class="pill-num">2<\/span>/);
  assert.match(pillsHtml, /title="ag2：自身窗口 0 个，派给该账号的窗口 2 个（含已关窗口 1 个）"/);
  assert.doesNotMatch(pillsHtml, /cx1|km1/);

  // Selecting alt-agy keeps main windows folded by default (even if expanded in normal view), showing only the count button until opened.
  const fireClick = (attrs) => {
    const el = { getAttribute: (k) => attrs[k] ?? null };
    const event = {
      stopPropagation() {},
      target: { closest: (sel) => (sel.startsWith('[') && sel.endsWith(']') && sel.slice(1, -1) in attrs ? el : null) },
    };
    for (const fn of elements['view-map'].listeners.click || []) fn(event);
  };
  c.state.map.expanded.add('w1:p1');
  fireClick({ 'data-account-filter': 'alt-agy' });
  const agdmFolded = tree(c);
  assert.match(agdmFolded, /main-node context-dim[\s\S]*主窗CC1/);
  assert.match(agdmFolded, /2 个运行中/);
  assert.doesNotMatch(agdmFolded, /\d+ 个已结束/);
  assert.match(agdmFolded, /游离AG2活/);
  assert.doesNotMatch(agdmFolded, /子窗AG2|派给AG2的活|派给AG2已做完|派给AG2被停|独立AG1|未知Claude窗|派给CCDV的活/);

  // Clicking the fold button expands only alt-agy's child window and unfinished background tasks under the dimmed cc1 main window.
  fireClick({ 'data-toggle-cluster': 'w1:p1' });
  const agdmHtml = tree(c);
  assert.match(agdmHtml, /main-node context-dim[\s\S]*主窗CC1/);
  assert.match(agdmHtml, /子窗AG2/);
  assert.match(agdmHtml, /派给AG2的活/);
  assert.match(agdmHtml, /游离AG2活/);
  assert.doesNotMatch(agdmHtml, /派给AG2已做完|派给AG2被停|独立AG1|未知Claude窗|派给CCDV的活|还有 .* 个已结束/);

  // Even when searching inside an account view, ended tasks remain hidden.
  c.state.map.search = '派给AG2';
  const agdmSearch = tree(c);
  assert.match(agdmSearch, /派给AG2的活/);
  assert.doesNotMatch(agdmSearch, /派给AG2已做完|派给AG2被停/);
  c.state.map.search = '';

  // Clicking fold again collapses it back.
  fireClick({ 'data-toggle-cluster': 'w1:p1' });
  assert.doesNotMatch(tree(c), /子窗AG2|派给AG2的活/);

  // Selecting team-claude shows only its queued stray task, not the dimmed main window with only ended tasks.
  fireClick({ 'data-account-filter': 'team-claude' });
  const ccdvHtml = tree(c);
  assert.match(ccdvHtml, /排队CCDV活/);
  assert.doesNotMatch(ccdvHtml, /主窗CC1|派给CCDV的活|派给CCDV出错/);

  // Selecting base-claude shows its main window undimmed and hides other accounts' tasks/children.
  fireClick({ 'data-account-filter': 'base-claude' });
  const ccdHtml = tree(c);
  assert.match(ccdHtml, /主窗CC1/);
  assert.doesNotMatch(ccdHtml, /context-dim/);
  assert.doesNotMatch(ccdHtml, /子窗AG2|派给AG2的活|派给CCDV的活|独立AG1|游离AG2活/);

  // Selecting unknown shows only the unrecognized window.
  fireClick({ 'data-account-filter': '__unknown__' });
  const unkHtml = tree(c);
  assert.match(unkHtml, /未知Claude窗/);
  assert.doesNotMatch(unkHtml, /主窗CC1|独立AG1|派给AG2的活/);

  // Clearing filter restores everything (including normal-view expanded state and historical ended tasks).
  fireClick({ 'data-account-filter': '__unknown__' });
  assert.equal(c.state.map.accountFilter, null);
  const allHtml = tree(c);
  assert.match(allHtml, /主窗CC1/);
  assert.match(allHtml, /独立AG1/);
  assert.match(allHtml, /未知Claude窗/);
  assert.match(allHtml, /子窗AG2/);
  assert.match(allHtml, /派给AG2已做完/);

  // Clicking 「全部」 also clears account filter.
  fireClick({ 'data-account-filter': 'base-claude' });
  assert.equal(c.state.map.accountFilter, 'base-claude');
  fireClick({ 'data-role-filter': 'all' });
  assert.equal(c.state.map.roleFilter, 'all');
  assert.equal(c.state.map.accountFilter, null);
});

test('cache-only window payload does not create a fake unknown account pill, and selectTask expands folded account clusters', () => {
  const { c } = view();
  // Cached windows have no account field at all before live snapshot arrives.
  c.normalizeMapPayload({ at: Date.now(), items: [{ id: 'w1:p1', role: 'standalone', name: '缓存窗', client: 'claude', status: '空闲' }] });
  fill(c, []);
  assert.deepEqual(Array.from(c.accountEntries()), []);

  // Once live data arrives, real accounts and explicit null (unresolved) are tracked; a later cache fallback keeps them.
  const accounts = [
    { id: 'base-claude', client: 'claude', command: 'cc1', label: 'cc1' },
    { id: 'alt-agy', client: 'agy', command: 'ag2', label: 'Antigravity 2 号' },
  ];
  c.normalizeMapPayload({
    at: Date.now(),
    accounts,
    items: [
      { id: 'w1:p1', role: 'main', name: '主窗CC1', client: 'claude', account: 'base-claude', status: '空闲', session: 'sa' },
      { id: 'w1:p2', role: 'standalone', name: '未识别窗', client: 'claude', account: null, status: '空闲', session: 'sb' },
    ],
  });
  c.normalizeMapPayload({
    at: Date.now(),
    items: [
      { id: 'w1:p1', role: 'main', name: '主窗CC1', client: 'claude', status: '空闲' },
      { id: 'w1:p2', role: 'standalone', name: '未识别窗', client: 'claude', status: '空闲' },
    ],
  }, true);
  assert.deepEqual(Array.from(c.accountEntries(), (e) => [e.id, e.own]), [['base-claude', 1], ['__unknown__', 1]]);

  const t1 = task('sa', 'running', { name: 'AG2任务', client: 'agy', account: 'alt-agy' });
  const t2 = task('sa', 'done', { name: 'CC1任务', client: 'claude', account: 'base-claude' });
  fill(c, [t1, t2]);

  // Under matching account filter, cluster starts folded; selectTask must expand it.
  c.work.select = () => {};
  c.state.map.accountFilter = 'alt-agy';
  assert.doesNotMatch(tree(c), /AG2任务/);
  c.selectTask(t1.id);
  assert.equal(c.state.map.accountFilter, 'alt-agy');
  assert.equal(c.state.map.acctExpanded.has('w1:p1'), true);
  assert.match(tree(c), /AG2任务/);

  // Jumping to a task of a different account clears accountFilter and expands normal view.
  c.selectTask(t2.id);
  assert.equal(c.state.map.accountFilter, null);
  assert.match(tree(c), /CC1任务/);

  // Jumping to an ended task of the same account also clears accountFilter so the task is visible.
  const t3 = task('sa', 'done', { name: 'AG2已结束', client: 'agy', account: 'alt-agy' });
  fill(c, [t1, t2, t3]);
  c.state.map.accountFilter = 'alt-agy';
  c.selectTask(t3.id);
  assert.equal(c.state.map.accountFilter, null);
  assert.match(tree(c), /AG2已结束/);
});

test('selected account resets to all automatically when its last task finishes', () => {
  const { c, elements } = view();
  const makeEl = () => ({ innerHTML: '', style: {}, scrollTop: 0, classList: { toggle() {} } });
  for (const id of ['mapBanner', 'mapFilterPills', 'mapAccountPills', 'mapContentArea', 'mapMatchHint', 'mapInspector', 'mapDrawerBackdrop']) {
    elements[id] = makeEl();
  }
  c.window.matchMedia = () => ({ matches: false });
  c.normalizeMapPayload({
    at: Date.now(),
    accounts: [{ id: 'base-claude', client: 'claude', command: 'cc1', label: 'cc1' }, { id: 'alt-agy', client: 'agy', command: 'ag2', label: 'ag2' }],
    items: [{ id: 'w1:p1', role: 'main', name: '主窗AG2', client: 'agy', account: 'alt-agy', status: '空闲', session: 'sa' }],
  });
  fill(c, [task('sa', 'running', { name: 'CC1在跑', client: 'claude', account: 'base-claude' })]);
  c.state.map.accountFilter = 'base-claude';
  c.state.map.acctExpanded.add('w1:p1');
  c.origRenderMapAll();
  assert.equal(c.state.map.accountFilter, 'base-claude');
  assert.match(elements.mapAccountPills.innerHTML, /data-account-filter="base-claude"/);

  // Task finishes: cc1 pill disappears and selection returns to null (「全部」).
  fill(c, [task('sa', 'done', { name: 'CC1做完', client: 'claude', account: 'base-claude' })]);
  c.origRenderMapAll();
  assert.equal(c.state.map.accountFilter, null);
  assert.equal(c.state.map.acctExpanded.size, 0);
  assert.doesNotMatch(elements.mapAccountPills.innerHTML, /base-claude/);
  assert.match(elements.mapFilterPills.innerHTML, /data-role-filter="all"[^>]*aria-pressed="true"/);
});

test('main windows, background tasks, and details show model and thinking effort when known', () => {
  const { c, elements } = view();
  const accounts = [
    { id: 'base-claude', client: 'claude', command: 'cc1', label: 'cc1' },
    { id: 'alt-agy', client: 'agy', command: 'ag2', label: 'Antigravity 2 号' },
  ];
  c.normalizeMapPayload({
    at: Date.now(),
    accounts,
    items: [
      { id: 'w1:p1', role: 'main', name: '主窗A', client: 'claude', account: 'base-claude', workspace: '临时', model: 'claude-opus-5-5', effort: 'high', status: '空闲', session: 'sa' },
      { id: 'w1:p2', role: 'standalone', name: '无档位窗', client: 'claude', account: 'base-claude', workspace: '临时', model: 'claude-haiku-5-5', effort: null, status: '空闲', session: 'sb' },
      { id: 'w1:p3', role: 'standalone', name: '无模型窗', client: 'claude', account: 'base-claude', workspace: '临时', model: null, effort: null, status: '空闲', session: 'sc' },
      { id: 'w1:p4', role: 'child', parent: 'w1:p1', name: '子窗A', client: 'agy', account: 'alt-agy', model: 'gemini-4-neon', effort: 'medium', activity: '运行中', session: 'sk' },
    ],
  });
  const tWithEffort = task('sa', 'running', { name: '带档位任务', client: 'agy', account: 'alt-agy', model: 'gemini-4-neon', effort: 'high' });
  const tNoEffort = task('sa', 'done', { name: '无档位任务', client: 'claude', account: 'base-claude', model: 'haiku', effort: null });
  const tEvil = task('sa', 'done', { name: '转义任务', client: 'agy', account: 'alt-agy', model: 'gemini-4-neon', effort: EVIL });
  fill(c, [tWithEffort, tNoEffort, tEvil]);
  c.state.map.expanded.add('w1:p1');

  const html = tree(c);
  // 第一行窗口名紧跟账号代号；第二行仅状态、型号、思考强度；卡片上不再写项目名（悬停窗口名可见）；不显示「主窗」「独立」
  assert.match(html, /<div class="node-name" title="临时">主窗A<span class="meta-chip account" title="账号：cc1">cc1<\/span><\/div>/);
  assert.match(html, /<span class="meta-chip model" title="claude-opus-5-5">opus-5-5<\/span><span class="meta-chip effort" title="思考强度：high">high<\/span>/);
  assert.match(html, /<span class="meta-chip model" title="claude-haiku-5-5">haiku-5-5<\/span>/);
  assert.doesNotMatch(html, /class="meta-chip role">主窗|class="meta-chip role">独立|主窗 ·|独立 ·/);
  assert.doesNotMatch(html, /class="meta-chip project"/);
  assert.match(html, /<div class="node-name">子窗A<span class="meta-chip account" title="账号：ag2">ag2<\/span><\/div>[\s\S]*?<span class="meta-chip role">子窗<\/span><span class="meta-chip model" title="gemini-4-neon">gemini-4-neon<\/span><span class="meta-chip effort" title="思考强度：medium">medium<\/span>/);
  assert.match(html, /<div class="node-name">带档位任务<span class="meta-chip account" title="账号：ag2">ag2<\/span><\/div>[\s\S]*?<span class="meta-chip model" title="gemini-4-neon">gemini-4-neon<\/span><span class="meta-chip effort" title="思考强度：high">high<\/span><span class="meta-time">已 /);
  assert.match(html, /<div class="node-name">无档位任务<span class="meta-chip account" title="账号：cc1">cc1<\/span><\/div>[\s\S]*?<span class="meta-chip model" title="haiku">haiku<\/span>/);
  assert.doesNotMatch(html, /<img|<script/i);

  // 未分组的单个窗口也不写项目名，悬停窗口名可见；有异常说明时单独占一行
  const soloHtml = c.renderWindow({ id: 'w9:p1', role: 'standalone', hasWorkspace: true, workspace: 'solo-ws', client: 'claude', account: 'base-claude', model: 'claude-opus-5-6', effort: 'xhigh', name: '单窗', status: '空闲', session: 'sx' }, [], '', { grouped: false });
  assert.doesNotMatch(soloHtml, /class="meta-chip project"/);
  assert.match(soloHtml, /<div class="node-name" title="solo-ws">单窗<span class="meta-chip account" title="账号：cc1">cc1<\/span><\/div>/);
  assert.doesNotMatch(soloHtml, /node-note/);
  const orphanHtml = c.renderWindow({ id: 'w9:p2', role: 'orphan', hasWorkspace: true, workspace: 'solo-ws', client: 'claude', account: 'base-claude', lastParentName: '已关主窗', name: '孤儿窗', status: '空闲', session: 'sy' }, [], '', { grouped: false });
  assert.match(orphanHtml, /<div class="node-note" title="所属窗口已关闭：已关主窗">所属窗口已关闭：已关主窗<\/div>/);
  // 卡片右侧：第一行多久前回复过，第二行上下文多大；没有数就空着，没有展开按钮的留出它的位置
  assert.match(soloHtml, /<\/div><span class="node-side"><\/span><button type="button" class="go-btn"/);
  assert.match(soloHtml, /<div class="node-foot no-fold">[\s\S]*<span class="node-side"><\/span><\/div>/);
  const side = (over) => c.renderWindow({ id: 'w9:p3', role: 'standalone', client: 'claude', account: 'base-claude', name: '有数的窗', status: '运行中', session: 'sz', ...over }, [], '', {})
    .match(/<span class="node-side">.*?<\/span>(?=<button|<\/div>)/g).map((x) => x.replace(/<[^>]*>/g, ''));
  assert.deepEqual(side({ last: { at: Date.now() - 20_000 }, context: 323_680 }), ['刚刚', '上下文 324K']);
  assert.deepEqual(side({ last: { at: Date.now() - 5.5 * 60_000 }, context: 1_240_000 }), ['5分钟前', '上下文 1.2M']);
  assert.deepEqual(side({ last: { at: Date.now() - 3.5 * 3600_000 }, context: null }), ['3小时前', '']);
  // 按项目名搜索依然能搜到
  c.state.map.search = '临时';
  assert.match(tree(c), /主窗A/);
  c.state.map.search = '';

  // 展开按钮：有运行中只写「N 个运行中」，没有运行中只留箭头（class=icon-only），明细只在悬停 title 中
  const endedOnly = tree(c).match(/data-toggle-cluster="w1:p1"[\s\S]*?<\/button>/)[0];
  assert.match(endedOnly, /<span class="live-sub">2 个运行中<\/span>/);
  assert.doesNotMatch(endedOnly, /<span[^>]*>[^<]*已结束/);
  assert.match(endedOnly, /title="收起（2 个运行中 · 2 个已结束）"/);
  const savedKids = c.state.map.childrenByMain.get('w1:p1');
  c.state.map.childrenByMain.set('w1:p1', []);
  fill(c, [tNoEffort]);
  const onlyDone = tree(c).match(/<button[^>]*data-toggle-cluster="w1:p1"[\s\S]*?<\/button>/)[0];
  assert.match(onlyDone, /class="fold-btn icon-only"/);
  assert.match(onlyDone, /><svg width="13"/);
  assert.match(onlyDone, /title="收起（1 个已结束）"/);
  c.state.map.childrenByMain.set('w1:p1', savedKids);
  fill(c, [tWithEffort, tNoEffort, tEvil]);

  // Cache fallback keeps live model and effort.
  c.normalizeMapPayload({
    at: Date.now(),
    items: [
      { id: 'w1:p1', role: 'main', name: '主窗A', client: 'claude', workspace: '临时', status: '空闲' },
    ],
  }, true);
  assert.equal(c.state.map.byId.get('w1:p1').model, 'claude-opus-5-5');
  assert.equal(c.state.map.byId.get('w1:p1').effort, 'high');

  // Window detail header puts account chip right after name and still shows project name below.
  const winDetailHtml = c.detail.html(c.state.map.byId.get('w1:p1'), { turns: [] });
  assert.match(winDetailHtml, /<h2>主窗A<span class="meta-chip account" title="账号：cc1">cc1<\/span><\/h2>/);
  assert.match(winDetailHtml, /<div class="talk-meta-row">[\s\S]*?<span class="meta-chip model" title="claude-opus-5-5">opus-5-5<\/span><span class="meta-chip effort" title="思考强度：high">high<\/span><span class="meta-chip project" title="项目：临时">临时<\/span>/);
  assert.doesNotMatch(winDetailHtml, /主窗 ·|独立 ·/);

  // Task detail ("更多" panel) and redo prompt include effort alongside model.
  elements['mapInspector'] = { innerHTML: '', querySelectorAll: () => [], classList: { toggle() {} }, style: {} };
  elements['taskHead'] = { innerHTML: '', querySelectorAll: () => [] };
  elements['taskTabs'] = { innerHTML: '', querySelectorAll: () => [], style: {} };
  elements['taskBody'] = { scrollHeight: 0, scrollTop: 0, clientHeight: 0 };
  elements['taskTop'] = { innerHTML: '', querySelectorAll: () => [] };
  elements['taskRows'] = { children: [], insertBefore() {} };
  elements['taskCompose'] = { style: {} };
  c.work.state.selected = tWithEffort.id;
  c.work.state.open.add('more');
  c.work.renderDetail();
  assert.match(elements['taskHead'].innerHTML, /gemini-4-neon · high/);
  assert.match(c.work.redoText(tWithEffort), /gemini-4-neon（high）/);
  assert.doesNotMatch(c.work.redoText(tNoEffort), /haiku（/);

  // Searching by effort finds both matching window and matching task.
  c.state.map.search = 'high';
  const searchHtml = tree(c);
  assert.match(searchHtml, /主窗A/);
  assert.match(searchHtml, /带档位任务/);
});


test('opening takeover can be released and a stopped session can resume without expanding more', () => {
  const { c, elements } = view();
  const opening = task('a', 'taken-over', { takeover: { state: 'opening', paneId: 'w1:p9', line: 'resume s' } });
  assert.doesNotMatch(c.work.takeoverBox(opening), /复制续接命令|resume s/);
  assert.match(c.work.takeoverBox(opening), /data-act="release"[^>]*>放回后台/);
  c.work.renderCompose(opening);
  assert.equal(elements.taskCompose.style.display, 'none');
  c.work.renderCompose(task('a', 'stopped'));
  assert.equal(elements.taskCompose.style.display, '');
  assert.equal(elements.taskSend.textContent, '续跑');
});

// Names are in the opposite order to the sidebar, so sorting by name cannot pass by luck.
const sidebar = [{ id: 'w4:p1', role: 'main', workspace: 'z-temp', name: '丙窗', status: '空闲', session: 'a', order: 0 },
  { id: 'w1:p1', role: 'standalone', workspace: 'm-game', name: '乙窗', status: '空闲', session: 'b', order: 1 },
  { id: 'wC:p1', role: 'standalone', workspace: 'a-tools', name: '甲窗', status: '空闲', session: 'c', order: 2 }];
const listed = (c) => [...tree(c).matchAll(/data-window="([^"]+)"/g)].map((m) => m[1]);
const sideways = ['w4:p1', 'w1:p1', 'wC:p1'], byName = ['wC:p1', 'w1:p1', 'w4:p1'];

test('windows are listed as in the Herdr sidebar, through filters, search and state changes', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: [...sidebar].reverse() });
  fill(c, []);
  assert.deepEqual(listed(c), sideways);
  c.state.map.roleFilter = 'standalone';
  assert.deepEqual(listed(c), ['w1:p1', 'wC:p1']);
  c.state.map.roleFilter = 'all';
  c.state.map.search = '窗';
  assert.deepEqual(listed(c), sideways);
  c.state.map.search = '';
  c.normalizeMapPayload({ at: Date.now(), items: sidebar.map((x, i) => ({ ...x, status: i === 2 ? '运行中' : i ? '等输入' : '空闲' })) });
  assert.deepEqual(listed(c), sideways);
  // dragged in Herdr: the next snapshot says so
  c.normalizeMapPayload({ at: Date.now(), items: sidebar.map((x) => ({ ...x, order: 2 - x.order })) });
  assert.deepEqual(listed(c), [...sideways].reverse());
});

test('a snapshot without places falls back to the order by name', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: sidebar.map(({ order, ...x }) => x) });
  fill(c, []);
  assert.deepEqual(listed(c), byName);
});

test('a task merged into another is over, and says where it went', () => {
  const { c, elements } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  unfold(c);
  const into = task('a', 'running', { name: '接手的活' });
  const merged = (parent, x = {}) => task(parent, 'merged', { name: '被并的活', status: { code: 'merged', label: '已合并', since: Date.now(), mergedInto: into.id }, ...x });
  fill(c, [into, merged('gone'), merged('gone', { unread: 1 })]);
  assert.doesNotMatch(tree(c), /窗口关了|被并的活/);
  assert.equal(c.work.bucket(merged('gone', { unread: 1 })), 'ended');
  assert.deepEqual(Array.from(c.accountEntries(), (e) => e.count), [1]);
  const mine = merged('a');
  fill(c, [into, mine]);
  assert.match(tree(c), /2 个运行中[\s\S]*1 个已结束/);
  elements.mapInspector = { innerHTML: '', querySelectorAll: () => [], classList: { toggle() {} }, style: {} };
  for (const id of ['taskHead', 'taskTop']) elements[id] = { innerHTML: '', querySelectorAll: () => [] };
  elements.taskTabs = { innerHTML: '', querySelectorAll: () => [], style: {} };
  elements.taskBody = { scrollHeight: 0, scrollTop: 0, clientHeight: 0 };
  elements.taskRows = { children: [], insertBefore() {} };
  elements.taskCompose = { style: {} };
  c.work.state.selected = mine.id;
  c.work.renderDetail();
  assert.match(elements.taskHead.innerHTML, new RegExp(`已并入：[\\s\\S]*data-task="${into.id}"[^>]*>接手的活`));
  fill(c, [mine]);
  c.work.renderDetail();
  assert.match(elements.taskHead.innerHTML, new RegExp('已并入：任务 ' + into.id.slice(0, 8)));
});

// The page as the user clicks it: the buttons, the cards under them, the number in the sidebar.
function page(items, tasks, accounts) {
  const { c, elements } = view();
  for (const id of ['mapBanner', 'mapFilterPills', 'mapAccountPills', 'mapContentArea', 'mapMatchHint', 'mapInspector', 'mapDrawerBackdrop']) {
    elements[id] = { innerHTML: '', style: {}, scrollTop: 0, classList: { toggle() {} } };
  }
  c.window.matchMedia = () => ({ matches: false });
  c.normalizeMapPayload({ at: Date.now(), accounts, items });
  fill(c, tasks);
  const paint = () => c.origRenderMapAll();
  const click = (attr, value) => {
    const el = { getAttribute: (k) => (k === attr ? value : null) };
    const event = { stopPropagation() {}, target: { closest: (sel) => (sel === `[${attr}]` ? el : null) } };
    for (const fn of elements['view-map'].listeners.click) fn(event);
    paint();
  };
  const buttons = () => [...(elements.mapFilterPills.innerHTML + elements.mapAccountPills.innerHTML)
    .matchAll(/data-(role|account)-filter="([^"]+)"[^>]*aria-pressed="(true|false)"[\s\S]*?pill-num">(\d+)</g)]
    .map(([, kind, id, on, num]) => ({ attr: `data-${kind}-filter`, id, on: on === 'true', num: Number(num) }));
  const cards = () => (elements.mapContentArea.innerHTML.match(/<article class="cluster/g) ?? []).length;
  const pressed = () => buttons().filter((b) => b.on).map((b) => b.id);
  paint();
  return { c, elements, paint, click, buttons, cards, pressed };
}

const accounts = ['base-claude', 'alt-agy', 'main-codex', 'main-kimi'].map((id) => ({ id, command: id }));
const mixed = () => page([
  { id: 'w1:p1', role: 'main', name: '主窗甲', account: 'base-claude', status: '空闲', session: 'a' },
  { id: 'w1:p2', role: 'standalone', name: '独立乙', account: 'base-claude', status: '空闲', session: 'b' },
  { id: 'w1:p3', role: 'standalone', name: '独立丙', account: 'base-claude', status: '空闲', session: 'c' },
], [
  task('a', 'running', { name: '给agy的活', account: 'alt-agy' }),
  task('a', 'running', { name: '又一件', account: 'alt-agy' }),
  task('a', 'done', { name: '做完的', account: 'main-kimi' }),
  task('gone', 'running', { name: '关窗一', account: 'main-codex' }),
  task('gone', 'queued', { name: '关窗二', account: 'main-codex' }),
], accounts);

test('the whole row of filters is one choice, and clicking it again goes back to all', () => {
  const p = mixed();
  assert.deepEqual(p.pressed(), ['all']);
  for (const [attr, id] of [['data-role-filter', 'main'], ['data-account-filter', 'alt-agy'], ['data-role-filter', 'standalone'], ['data-account-filter', 'base-claude']]) {
    p.click(attr, id);
    assert.deepEqual(p.pressed(), [id]);
  }
  p.click('data-account-filter', 'base-claude');
  assert.deepEqual(p.pressed(), ['all']);
  p.click('data-role-filter', 'main');
  p.click('data-role-filter', 'main');
  assert.deepEqual(p.pressed(), ['all']);
});

test('every number is how many cards that button lists, also after searching', () => {
  const p = mixed();
  const numbers = p.buttons().map((b) => [b.id, b.num]);
  // alt-agy has only work, main-codex only a closed window's work, main-kimi nothing left to show.
  assert.deepEqual(numbers, [['all', 4], ['main', 1], ['standalone', 2], ['base-claude', 3], ['alt-agy', 1], ['main-codex', 1]]);
  for (const b of p.buttons()) {
    if (b.id !== 'all') p.click(b.attr, b.id);
    assert.equal(p.cards(), b.num, b.id);
    if (b.id !== 'all') p.click(b.attr, b.id);
  }
  assert.equal(p.c.plugin.pages.map.nav().badge, 4);
  p.c.state.map.search = '独立乙';
  p.paint();
  assert.equal(p.cards(), 1);
  assert.deepEqual(p.buttons().map((b) => [b.id, b.num]), numbers);
  // The hit count is for the chosen range, not for every window.
  assert.match(p.elements.mapMatchHint.textContent, /命中 1 个/);
  p.click('data-role-filter', 'main');
  assert.equal(p.cards(), 0);
  assert.match(p.elements.mapMatchHint.textContent, /命中 0 个/);
});

test('a jump to a task the filter hides goes back to all; one it shows keeps the filter', () => {
  const p = mixed();
  p.c.work.select = () => {};
  const id = (name) => p.c.work.state.tasks.find((t) => t.name === name).id;
  const after = (attr, filter, name) => {
    p.c.state.map.roleFilter = 'all';
    p.c.state.map.accountFilter = null;
    p.click(attr, filter);
    p.c.selectTask(id(name));
    p.paint();
    return p.pressed();
  };
  assert.deepEqual(after('data-role-filter', 'main', '给agy的活'), ['main']);
  assert.deepEqual(after('data-role-filter', 'standalone', '给agy的活'), ['all']);
  assert.deepEqual(after('data-role-filter', 'main', '关窗一'), ['all']);
  assert.deepEqual(after('data-role-filter', 'standalone', '关窗一'), ['all']);
  assert.deepEqual(after('data-account-filter', 'main-codex', '关窗一'), ['main-codex']);
  assert.deepEqual(after('data-account-filter', 'alt-agy', '关窗一'), ['all']);
});

test('before the first live answer the page does not guess who handed out what', () => {
  const p = mixed();
  const { map } = p.c.state;
  const sent = map.items.map(({ id, name, role }) => ({ id, name, role }));
  Object.assign(map, { sessions: new Map(), accounts: new Map(), liveAt: 0, liveFailed: false });
  p.c.normalizeMapPayload({ at: Date.now(), items: sent }); // the cached list: no sessions, no accounts
  p.paint();
  assert.equal(p.cards(), 3);
  assert.doesNotMatch(p.elements.mapContentArea.innerHTML, /关窗一/);
  assert.deepEqual(p.elements.mapFilterPills.innerHTML.match(/pill-num">[^<]*/g).map((x) => x.slice(10)), ['3', '…', '…']);
  assert.equal(p.elements.mapAccountPills.innerHTML, '');
  assert.equal(p.c.plugin.pages.map.nav().badge, 3);
  // It could not be read at all: the unfinished work still has to be somewhere.
  map.liveFailed = true;
  p.paint();
  assert.match(p.elements.mapContentArea.innerHTML, /关窗一/);
});

test('窗口告知的卡片：原文照显，有面板才给跳转，两个按钮各发各的请求', () => {
  const { c } = view();
  const item = { id: 'window:abc', kind: 'window', notice: 'abc', title: EVIL, text: EVIL, pane: 'w1:p2' };
  const html = c.todo.card(item);
  assert.match(html, /^窗口<h2>/);
  assert.match(html, /data-todo="jump"[^>]*>跳到窗口<\/button>[\s\S]*data-todo="dismiss"[^>]*>知道了<\/button>/);
  assert.doesNotMatch(html, /<img|<script/i);
  assert.doesNotMatch(c.todo.card({ ...item, pane: null }), /跳到窗口/);
});

test('a task shows how hard it was marked, and older ones without it say so', () => {
  const { c, elements } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  const marked = task('a', 'done', { difficulty: 'hard', difficultyText: '难' }), old = task('a', 'done');
  fill(c, [marked, old]);
  for (const id of ['mapInspector', 'taskHead', 'taskTabs']) elements[id] = { innerHTML: '', querySelectorAll: () => [], classList: { toggle() {} }, style: {} };
  Object.assign(elements, { taskBody: { scrollHeight: 0, scrollTop: 0, clientHeight: 0 }, taskTop: { innerHTML: '', querySelectorAll: () => [] },
    taskRows: { children: [], insertBefore() {} }, taskCompose: { style: {} } });
  c.work.state.open.add('more');
  for (const [t, text] of [[marked, '难'], [old, '没填']]) {
    c.work.state.selected = t.id;
    c.work.renderDetail();
    assert.ok(elements.taskHead.innerHTML.includes(`<div class="kv-key">难度</div><div class="kv-val">${text}</div>`));
    assert.match(c.work.redoText(t), new RegExp(`原来填的难度：${text}，重派时要写难度`));
  }
});

test('a task waiting for memory shows the label and escaped reason tooltip', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  unfold(c);
  fill(c, [task('a', 'queued', { name: '等内存任务', status: { code: 'queued', label: '在等内存', held: '可用内存 1500 MB，低于 2048 MB 门槛，恢复后自动开跑', since: 1 } })]);
  const html = tree(c);
  assert.match(html, /class="status-pill transition" title="可用内存 1500 MB，低于 2048 MB 门槛，恢复后自动开跑"/);
  assert.match(html, /<span class="pill-text">在等内存<\/span>/);
  fill(c, [task('a', 'queued', { name: '转义', status: { code: 'queued', label: '在等内存', held: EVIL, since: 1 } })]);
  assert.doesNotMatch(tree(c), /<img|<script/i);
});

test('the "scheduler dropped out" banner has a dismiss button; plain alerts do not', () => {
  const { c } = view();
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  const alert = { kind: 'restarted', message: '后台调度程序在 21:02 断过一次，已经自动拉起。当时在跑的任务建议看一眼。',
    detail: '退出原因：退出码 3221225477', dismiss: 'restarted', count: 1, at: 1 };
  fill(c, [], { alerts: [alert] });
  const html = c.work.banner();
  assert.match(html, /断过一次/);
  assert.doesNotMatch(html, /3221225477(?![^<]*")/); // 退出码只在悬停说明里
  assert.match(html, /data-dismiss-alert="restarted"[\s\S]*title="退出原因：退出码 3221225477"/);

  // 普通提醒照旧，没有关闭钮
  fill(c, [], { alerts: [{ kind: 'quota', message: '账本读不到', count: 2, at: 1 }] });
  assert.doesNotMatch(c.work.banner(), /data-dismiss-alert/);

  // 转义
  fill(c, [], { alerts: [{ ...alert, detail: EVIL }] });
  assert.doesNotMatch(c.work.banner(), /<img|<script/i);
});

test('stray groups and detail drawer show "知道了" ack buttons under the right conditions and call /api/tasks/ack', async () => {
  const posts = [];
  const toasts = [];
  const { c, elements } = view({
    apiPost: async (url, body) => {
      if (url === '/api/tasks/ack') { posts.push([url, body]); return { ok: true, count: 1 }; }
      return { ok: true, task: null, entries: [], files: [], hasOlder: false, cursor: null };
    },
    apiGet: async () => ({ ok: true, state: 'up', tasks: [], alerts: [], paused: {} }),
    showToast: (msg) => toasts.push(msg),
  });
  const endedFresh = (code = 'done') => ({ code, label: code, since: Date.now() - 1000 });
  c.normalizeMapPayload({ at: Date.now(), items: windows });

  // 全部已结束且有 review：文案为「知道了」，说明含新提示
  fill(c, [task('gone', 'done', { name: '已完待看', unread: 1, status: endedFresh() })]);
  let html = tree(c);
  assert.match(html, /可移交任务。整组签收会将该窗口所有已结束任务的提醒标为已读。/);
  assert.match(html, /data-ack-from="gone"[^>]*>知道了<\/button>/);

  // 混合组（有 running 又有已结束未读）：文案为「签收已结束任务」
  fill(c, [
    task('gone', 'running', { name: '还在跑' }),
    task('gone', 'done', { name: '已完待看', unread: 1, status: endedFresh() }),
  ]);
  html = tree(c);
  assert.match(html, /data-ack-from="gone"[^>]*>签收已结束任务<\/button>/);

  // 全在跑：不显示 ack 按钮
  fill(c, [task('gone', 'running', { name: '还在跑' })]);
  assert.doesNotMatch(tree(c), /data-ack-from=/);

  // live 为假（暂时对不上窗口）：不显示 ack 按钮
  c.state.map.liveAt = 1;
  c.state.map.sessions.clear();
  c.normalizeMapPayload({ at: 1, items: windows.map(({ session, ...w }) => w) });
  fill(c, [task('gone', 'done', { name: '已完待看', unread: 1, status: endedFresh() })]);
  assert.doesNotMatch(tree(c), /data-ack-from=/);

  // 恢复 live 状态，测右侧详情抽屉按钮显隐
  c.normalizeMapPayload({ at: Date.now(), items: windows });
  for (const id of ['mapInspector', 'taskHead', 'taskTabs']) elements[id] = { innerHTML: '', querySelectorAll: () => [], classList: { toggle() {} }, style: {} };
  Object.assign(elements, { taskBody: { scrollHeight: 0, scrollTop: 0, clientHeight: 0 }, taskTop: { innerHTML: '', querySelectorAll: () => [] },
    taskRows: { children: [], insertBefore() {} }, taskCompose: { style: {} } });

  const closedReview = task('gone', 'done', { name: '已关待收', unread: 1, status: endedFresh() });
  const closedRead = task('gone', 'done', { name: '已关已读', unread: 0, status: endedFresh() });
  const closedRunning = task('gone', 'running', { name: '已关在跑' });
  const liveReview = task('a', 'done', { name: '活窗待收', unread: 1, status: endedFresh() });
  fill(c, [closedReview, closedRead, closedRunning, liveReview]);

  const headFor = (t) => { c.work.state.selected = t.id; c.work.renderDetail(); return elements.taskHead.innerHTML; };
  assert.match(headFor(closedReview), /data-act="ack"[^>]*>知道了<\/button>/);
  assert.doesNotMatch(headFor(closedRead), /data-act="ack"/);
  assert.doesNotMatch(headFor(closedRunning), /data-act="ack"/);
  assert.doesNotMatch(headFor(liveReview), /data-act="ack"/);

  // 非 live 时详情抽屉不显示 ack 按钮
  c.state.map.liveAt = 0;
  assert.doesNotMatch(headFor(closedReview), /data-act="ack"/);
  c.state.map.liveAt = Date.now();
  assert.match(headFor(closedReview), /data-act="ack"[^>]*>知道了<\/button>/);

  // 点击详情「知道了」按钮调用 /api/tasks/ack { task }
  const fireClick = (attrs) => {
    const el = { getAttribute: (k) => attrs[k] ?? null };
    const event = {
      stopPropagation() {},
      target: { closest: (sel) => (sel.startsWith('[') && sel.endsWith(']') && sel.slice(1, -1) in attrs ? el : null) },
    };
    for (const fn of elements['view-map'].listeners.click || []) fn(event);
  };
  c.work.state.selected = closedReview.id;
  fireClick({ 'data-act': 'ack' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(posts[0])), ['/api/tasks/ack', { task: closedReview.id }]);
  assert.match(toasts[0], /已签收/);

  // 点击整组「知道了」按钮调用 /api/tasks/ack { from }
  fireClick({ 'data-ack-from': 'gone' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(posts[1])), ['/api/tasks/ack', { from: 'gone' }]);
  assert.match(toasts[1], /已签收 1 条提醒/);
});

test('entering workbench with stale data or no data stays quiet until first refresh responds; refresh failure and idle expiry still alert', async () => {
  const { runInNewContext } = await import('node:vm');
  const { fakeHost, readUi } = await import('./pages.mjs');
  const elements = {};
  const element = () => ({ innerHTML: '', textContent: '', className: '', style: {}, scrollTop: 0, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
  const document = { hidden: false, addEventListener() {}, querySelector: () => null, getElementById: (id) => elements[id] ??= element() };
  let resolveMap, resolveTasks;
  let nextMapOk = true;
  const seen = { page: 'status' };
  const host = fakeHost({
    view: (id) => document.getElementById('view-' + id),
    apiGet: (url) => {
      if (url.startsWith('/api/window-map')) {
        return new Promise((r) => { resolveMap = () => r(nextMapOk ? { ok: true, source: 'live', payload: { at: Date.now(), items: windows } } : { ok: false, error: 'down', message: '接口不可用' }); });
      }
      if (url === '/api/tasks') {
        return new Promise((r) => { resolveTasks = () => r({ ok: true, state: 'up', tasks: [], alerts: [], paused: {} }); });
      }
      return Promise.resolve({ ok: true });
    },
  }, seen);
  const context = { console, document, URLSearchParams, setTimeout, clearTimeout, window: { addEventListener() {}, matchMedia: () => ({ matches: false }) } };
  runInNewContext(readUi('quota.js'), context);
  runInNewContext(readUi('window-detail.js'), context);
  runInNewContext(readUi('work.js'), context);
  runInNewContext(readUi('workbench.js').replace('  return plugin;', '  Object.assign(globalThis, { state, work, updateMapPill, normalizeMapPayload });\n  return plugin;'), context);
  const wb = context.window.HerdrPages.workbench(host);
  wb.init();

  // 1. 首次进入且无数据时：不出现「正在读取数据…」气泡和「正在读取窗口…」占位
  seen.page = 'map';
  wb.pages.map.enter();
  wb.pages.map.topbar();
  assert.equal(seen.topbar.pill, null);
  assert.doesNotMatch(elements.mapAlertBox.className, /visible/);
  assert.doesNotMatch(elements.mapContentArea.innerHTML, /正在读取窗口/);

  // 2. 超过 2 分钟的旧数据进页面时：刷新返回前不出现「数据已过期」气泡和黄色横幅
  context.state.map.raw = { at: Date.now() - 5 * 60_000, items: windows };
  context.work.state.loaded = true;
  context.work.state.info = { state: 'down', message: '调度程序未启动', alerts: [] };
  seen.topbar = {};
  wb.pages.map.enter();
  wb.pages.map.topbar();
  assert.equal(seen.topbar.pill, null);
  assert.doesNotMatch(elements.mapAlertBox.className, /visible/);
  // work.banner 也不在首次刷新返回前闪出旧的「调度程序未启动」横幅
  assert.equal(context.work.banner(), '');

  // 3. 刷新失败后：正常弹出告警气泡和横幅
  nextMapOk = false;
  resolveMap();
  resolveTasks();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen.topbar.pill?.tone, 'stale');
  assert.match(seen.topbar.pill?.text, /数据已过期/);
  assert.match(elements.mapAlertBox.className, /visible/);
  assert.match(elements.mapAlertText.textContent, /刷新失败/);

  // 4. 在页面上停留且确实超过 2 分钟未更新：仍正常提示过期
  nextMapOk = true;
  context.state.map.loadError = null;
  context.state.map.enterPending = false;
  context.state.map.raw = { at: Date.now() - 3 * 60_000, items: windows };
  context.updateMapPill();
  assert.equal(seen.topbar.pill?.tone, 'stale');
  assert.match(elements.mapAlertBox.className, /alert-box visible warn/);
});
