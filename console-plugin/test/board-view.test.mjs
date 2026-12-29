// 看板页面：标签和流程图画出来的和接口对得上，不靠拖也能排，内容一律当文字不当标记。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readUi } from './pages.mjs';

const EVIL = '<img src=x onerror=alert(1)>"\'<script>';
const ALL = ['easy', 'normal', 'hard'], now = Date.now(), HOUR = 3600_000;
const ai = (account, extra = {}) => ({ account, minWeekly: 0, levels: ALL, max: 0, ...extra });
/** 'a > b+c' 写成一张图。 */
const flow = (text) => ({ steps: text ? text.split(' > ').map((s) => ({ ais: s.split('+').map((a) => ai(a)) })) : [] });
const read = (lane) => lane && [...lane.steps].map((s) => [...s.ais].map((a) => a.account).join('+')).join(' > ');
const pool = (account, extra = {}) => ({ account, client: 'codex', vendor: 'Codex', label: account, mode: 'auto', modeText: '自动',
  available: true, blocked: '', running: 0, useFirst: false, observedAt: now - 120_000, quotaText: '',
  windows: [{ key: 'five_hour', label: '5 小时', state: 'known', left: 47, unlimited: false, resetsAt: now + 2 * HOUR },
    { key: 'week', label: '本周', state: 'known', left: 62, unlimited: false, resetsAt: now + 4 * 24 * HOUR }], ...extra });
const advice = (list = [], skipped = []) => Object.fromEntries(ALL.map((l) => [l, { list, skipped }]));
const LANES = [{ id: 'ui', name: '前端', note: '页面、按钮、样式' }, { id: 'c-1', name: '写文档', note: '教程' }, { id: 'other', name: '其余的活', note: '杂的' }];
function data(x = {}) {
  return structuredClone({ ok: true, error: '', rev: 'r1', problems: [], broken: false, hasBoard: true, lanes: LANES,
    global: { lanes: { ui: flow('a > b+c') }, relay: null }, windows: {},
    windowList: [{ id: 'w1', name: '主窗一', live: true, own: false, until: null }],
    defaults: { ui: flow('a').steps, 'c-1': flow('c > a').steps, other: flow('c').steps },
    live: { ui: { running: [{ id: 't1', name: '在跑的', account: 'b', statusText: '在跑' }], queued: [{ id: 't2', name: '排队的', account: 'b', statusText: '排队', waitingFor: '等「在跑的」结束' }] } },
    advice: { ui: advice([{ account: 'b', step: 1, model: 'mid', effort: 'medium' }], [{ account: 'a', step: 0, why: '只剩 12%，不到你设的 50%' }]), 'c-1': advice([{ account: 'c', step: 0 }]), other: advice() },
    pool: [pool('a'), pool('b', { running: 1 }), pool('c')], ...x });
}
/** saved 收下每次存的那一份；保存以后照它再读一份回来，和真的接口一样。 */
function view(x, deps = {}) {
  const saved = [], context = { window: {}, document: {}, console };
  for (const name of ['board-steps.js', 'board-drag.js', 'board.js']) runInNewContext(readUi(name), context);
  let current = data(x);
  const v = context.window.createBoardView({ esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), showToast() {}, dialog() {}, scroller() {},
    apiGet: async () => structuredClone(current),
    apiPost: async (_, body) => { const board = JSON.parse(JSON.stringify(body.board)); saved.push(board); current = { ...current, ...board, rev: 'r' + (saved.length + 1) }; return { rev: current.rev }; }, ...deps });
  v.set(data(x));
  return { v, saved, html: () => v.html(), act: v.act, now: () => saved.at(-1), change: (fn) => { current = fn(current); } };
}

test('一次只画一类，别的只在标签上写现状', () => {
  const { v, html } = view();
  assert.match(html(), /前端任务进入/);
  assert.doesNotMatch(html(), /写文档任务进入/);
  assert.match(html(), /data-tab="ui"[^>]*aria-selected="true"[\s\S]*?<b>前端<\/b><small>给 Codex b · 运行中 1 · 排队 1</);
  assert.match(html(), /<b>写文档<\/b><small>给 Codex c</);
  assert.match(html(), /<b>其余的活<\/b><small><span class="warn">无人可用，排队</);
  v.state.tab = 'c-1';
  assert.match(html(), /写文档任务进入/);
  assert.match(html(), /未配置，按默认分工/);
});

test('会派给谁那个节点点亮，被跳过的写原因，走到它的箭头也亮；没人能接就一路亮到排队', () => {
  const { html } = view();
  assert.match(html(), /class="flow-node picked"[^>]*data-node="b"[\s\S]*?现在给它/);
  assert.match(html(), /class="flow-node skipped"[^>]*data-node="a"[\s\S]*?只剩 12%，不到你设的 50%/);
  const lit = (text) => [...text.matchAll(/class="flow-arrow( lit)?" data-slot="(\d)"/g)].map((m) => Boolean(m[1]));
  assert.deepEqual(lit(html()), [true, true, false]);
  assert.deepEqual(lit(view({ advice: { ui: advice([], [{ account: 'a', step: 0, why: '满了' }]) } }).html()), [true, true, true]);
  assert.deepEqual(lit(view({ error: '调度没启动' }).html()), [false, false, false], '名单读不到就什么都不点亮');
});

test('并行的画成一框；箭头上写这一步的条件；设过的条件和快重置写在节点上', () => {
  const { v, html } = view({ pool: [pool('a'), pool('b', { useFirst: true }), pool('c')] });
  v.state.doc.global.lanes.ui.steps[0].ais[0].minWeekly = 50;
  v.state.doc.global.lanes.ui.steps[1].ais[1].max = 2;
  assert.match(html(), /flow-stage many" data-step="1"><small class="flow-many">并行，按额度分/);
  assert.match(html(), /data-slot="1"[\s\S]*?<small>周额度低于 50% 时跳过<\/small>/);
  assert.match(html(), /剩 50% 以上/);
  assert.match(html(), /最多 2 个/);
  assert.match(html(), /快重置，优先使用/);
});

test('额度：剩多少画出来，快用完变色，多久重置放悬停；读数太旧才摆出来；读不到不写成 0', () => {
  assert.match(view().html(), /<span class="q-name">5 小时<\/span><span class="q-bar"><i style="width:47%"><\/i><\/span><span class="q-left">47%/);
  assert.match(view().html(), /title="5 小时 2 小时后重置\n本周 4 天后重置\n2 分钟前读的"/);
  assert.doesNotMatch(view().html(), /class="n-line warn">2 分钟前/);
  const week = (left) => [{ key: 'week', label: '本周', state: 'known', left, unlimited: false, resetsAt: now + HOUR }];
  assert.match(view({ pool: [pool('a', { windows: week(7), observedAt: now - 45 * 60_000 })] }).html(), /q-row low[\s\S]*45 分钟前读的/);
  assert.match(view({ pool: [pool('a', { windows: week(18) })] }).html(), /q-row tight/);
  const none = view({ advice: {}, pool: [pool('a', { windows: [], quotaText: '读不到：线路没通', available: false, blocked: '线路没通' })] }).html();
  assert.match(none, /读不到：线路没通/);
  assert.doesNotMatch(none, /q-left">0%/);
});

test('谁都不派和还没排过，说法不一样', () => {
  const emptied = view({ global: { lanes: { ui: flow('') }, relay: null } }).html();
  assert.match(emptied, /此类任务将被退回，用户当次点名除外/);
  assert.match(emptied, /<b>前端<\/b><small><span class="bad">不自动派活/);
  assert.match(view({ global: { lanes: {}, relay: null }, defaults: { ui: [] } }).html(), /无可用自动派活账号/);
});

test('只动该动的标签：在前端里改，别的没排过还是没排过（交代的硬规矩）', async () => {
  const { act, now } = view({ global: { lanes: { ui: flow('a > b+c'), other: flow('c > a') }, relay: null } });
  await act.drop('c', 'ui', 'ui', { at: 0 });
  assert.equal(read(now().global.lanes.ui), 'c > a > b');
  assert.equal(read(now().global.lanes.other), 'c > a');
  assert.deepEqual(Object.keys(now().global.lanes), ['ui', 'other'], '写文档没排过，不替他写');
});

test('拖到别的标签是挪过去，条件跟着走；那边已经有它就用那边的条件；从可用区来的只加那一份', async () => {
  const one = view({ global: { lanes: { ui: { steps: [{ ais: [ai('a', { minWeekly: 40 })] }, { ais: [ai('b')] }] } }, relay: null } });
  await one.act.drop('a', 'ui', 'c-1', { at: 1 });
  assert.equal(read(one.now().global.lanes.ui), 'b');
  assert.equal(read(one.now().global.lanes['c-1']), 'c > a', '从默认分工那份上接着排');
  assert.equal(one.now().global.lanes['c-1'].steps[1].ais[0].minWeekly, 0, '那边本来就有它，用那边的');
  const two = view({ global: { lanes: { ui: { steps: [{ ais: [ai('a', { minWeekly: 40 })] }] }, other: flow('c') }, relay: null } });
  await two.act.drop('a', 'ui', 'other', { with: 0 });
  assert.equal(read(two.now().global.lanes.other), 'c+a');
  assert.equal(two.now().global.lanes.other.steps[0].ais[1].minWeekly, 40);
  assert.equal(read(two.now().global.lanes.ui), '', '挪空了就是写明谁都不派');
  await two.act.drop('b', null, 'other', { at: 0 });
  assert.equal(read(two.now().global.lanes.other), 'b > c+a');
  await two.act.drop('b', 'other', null);
  assert.equal(read(two.now().global.lanes.other), 'c+a');
});

test('不拖也能排：点可用的 AI 加到最后，菜单挪位置、改条件；难度至少留一种', async () => {
  const { v, act, now, html } = view({ pool: [pool('a'), pool('b'), pool('c'), pool('d')] });
  await act.addToEnd('d');
  assert.equal(read(now().global.lanes.ui), 'a > b+c > d');
  await act.act('d', 'join');
  assert.equal(read(now().global.lanes.ui), 'a > b+c+d');
  await act.setAi('d', 'max', 3, '');
  await act.toggleLevel('d', 'easy');
  await act.toggleLevel('d', 'hard');
  await act.toggleLevel('d', 'normal');
  assert.deepEqual({ ...now().global.lanes.ui.steps[1].ais[2] }, ai('d', { max: 3, levels: ['normal'] }));
  v.state.panel = 'd';
  const rendered = html();
  for (const what of ['fore', 'join', 'split', 'out']) assert.match(rendered, new RegExp(`data-act="${what}"[^>]*[^d]>`));
  assert.match(rendered, /data-act="back"[^>]* disabled>/, '已经是最后一步');
  assert.match(rendered, /class="p-levels" role="group" aria-label="承接难度"/);
  assert.doesNotMatch(rendered, /承接难度<\/span><span class="segmented">/);
  assert.match(rendered, /class="level-toggle" data-takes="easy" data-k="takes-easy" aria-pressed="false"><span class="level-check" aria-hidden="true"><\/span><span>简单<\/span>/);
  assert.match(rendered, /class="level-toggle active" data-takes="normal" data-k="takes-normal" aria-pressed="true"><span class="level-check" aria-hidden="true"><\/span><span>普通<\/span>/);
  assert.match(rendered, /class="level-toggle" data-takes="hard" data-k="takes-hard" aria-pressed="false"><span class="level-check" aria-hidden="true"><\/span><span>难<\/span>/);
  assert.match(rendered, /aria-label="看哪种难度的活"><button type="button" class="seg-btn/);
  assert.match(rendered, /data-act="out" data-k="act-out">删除<\/button>/);
  assert.doesNotMatch(rendered, /data-act="out"[^>]*>去掉<\/button>/);
  assert.match(rendered, /<option value="3" selected>3 个/);
  await act.toggleLevel('d', 'hard');
  assert.match(html(), /class="level-toggle active" data-takes="hard" data-k="takes-hard" aria-pressed="true"/);
  await act.act('d', 'out');
  assert.equal(v.state.panel, null);
  assert.equal(read(now().global.lanes.ui), 'a > b+c');
});

test('新建、改名、删标签：新的没写步骤，跟默认分工；删了连主窗自己那份一起去掉，撤销全回来', async () => {
  const own = { w1: { name: '主窗一', until: null, lanes: { ui: flow('b') }, relay: null } };
  const { v, act, now, html } = view({ windows: own });
  await act.saveLane('', ' 出图 ', '封面');
  const made = now().lanes.at(-2);
  assert.match(made.id, /^c-[0-9a-f]{6}$/);
  assert.deepEqual([made.name, made.note, now().lanes.at(-1).id, now().global.lanes[made.id], v.state.tab], ['出图', '封面', 'other', undefined, made.id]);
  assert.match(html(), /出图任务进入/);
  await act.saveLane(made.id, '画图', '封面');
  assert.deepEqual([now().lanes.at(-2).name, now().lanes.at(-2).was], ['画图', ['出图']]);
  assert.throws(() => act.saveLane('', '前端', ''), /已存在同名类别「前端」/);
  await act.removeLane('ui');
  assert.deepEqual([now().lanes.some((l) => l.id === 'ui'), now().global.lanes.ui, now().windows.w1.lanes.ui], [false, undefined, undefined]);
  await act.undo();
  assert.deepEqual([now().lanes[0].name, read(now().global.lanes.ui), read(now().windows.w1.lanes.ui)], ['前端', 'a > b+c', 'b']);
  const times = v.state.rev;
  act.removeLane('other');
  assert.equal(v.state.rev, times, '其余的活删不掉');
  v.state.tab = 'other';
  assert.doesNotMatch(html(), /data-lane-del/);
});

test('主窗：没单独设置时只能看；设了以后只写动过的那一类，恢复就是跟全局', async () => {
  const { v, act, now, html } = view();
  v.state.who = 'w1';
  assert.doesNotMatch(html(), /data-drag=/);
  assert.match(html(), /跟全局/);
  await act.setOwn(true);
  assert.deepEqual([now().windows.w1.name, now().windows.w1.lanes], ['主窗一', {}]);
  assert.match(html(), /data-until="today"[^>]*aria-pressed="true"/);
  await act.drop('a', 'ui', 'ui', { at: 2 });
  assert.deepEqual(Object.keys(now().windows.w1.lanes), ['ui']);
  assert.equal(read(now().windows.w1.lanes.ui), 'b+c > a');
  assert.equal(read(now().global.lanes.ui), 'a > b+c', '全局的不动');
  await act.setRelay('backgroundBelow', 9, '');
  await act.setRelay('startBelow', 20, '');
  assert.deepEqual(now().windows.w1.relay, { backgroundBelow: 9, startBelow: 20 }, '只写改过的那一项，别的跟全局');
  await act.restoreDefault();
  assert.deepEqual(now().windows.w1.lanes, {});
  await act.setOwn(false);
  assert.deepEqual(now().windows, {});
});

test('没存上：不留着假的，画面回到文件里那一份', async () => {
  const { act, html } = view({}, { apiPost: async () => { throw new Error('另一个页面刚改过看板'); } });
  await act.drop('a', 'ui', null);
  assert.match(html(), /data-node="a"/);
});

test('存之前就发出去的读数，存完才回来：不要它，免得把刚改的盖回去', async () => {
  let release;
  const old = data(), v = view({}, { apiGet: (() => { let n = 0; return () => n++ ? Promise.resolve({ ...data(), global: { lanes: { ui: flow('b+c > a') }, relay: null }, rev: 'r2' }) : new Promise((r) => { release = () => r(old); }); })() });
  const slow = v.v.load();
  await v.act.drop('a', 'ui', 'ui', { at: 2 });
  release();
  await slow;
  assert.equal(read(v.v.state.doc.global.lanes.ui), 'b+c > a');
  assert.equal(v.v.state.rev, 'r2');
});

test('名字已经带了客户端名就不再加前缀；各家颜色按名单次序取', () => {
  const html = view({ pool: [pool('a', { vendor: 'Antigravity', label: 'Antigravity 2 号' }), pool('b', { label: 'bd-codex' }), pool('c', { client: 'kimi', vendor: 'Kimi', label: 'Kimi' })] }).html();
  assert.match(html, /<b>Antigravity 2 号<\/b>/);
  assert.match(html, /<b>Codex bd-codex<\/b>/);
  assert.match(html, /<b>Kimi<\/b>/);
  assert.equal(new Set([...html.matchAll(/--c:(#[0-9a-f]{6})/g)].map((m) => m[1])).size, 2);
});

test('在跑和排队的收成一行，展开看明细；接力三项都在；读不到、坏文件说清楚', () => {
  const html = view({ problems: ['看板是第 9 版'], error: '调度程序没在跑' }).html();
  assert.match(html, /<summary[^>]*>运行中 1 个，排队 1 个<\/summary>[\s\S]*在跑的[\s\S]*等「在跑的」结束/);
  assert.match(html, /data-relay="on"[^>]*checked>额度快用完时自动换 AI 接着做/);
  assert.match(html, /交互窗口剩余低于 <input[^>]*value="5" data-relay="startBelow"[^>]*>% 时交接/);
  assert.match(html, /后台任务剩余低于 <input[^>]*value="5" data-relay="backgroundBelow"[^>]*>% 时交接/);
  assert.match(html, /value="30" data-relay="waitMinutes"[^>]*> 分钟内重置则等原账号/);
  assert.match(html, /第 9 版/);
  assert.match(html, /无法读取调度数据：调度程序没在跑。顺序修改仍可保存/);
});

test('名字、说明、原因里的尖括号一律当文字', () => {
  const { v, html } = view({ lanes: [{ id: 'ui', name: EVIL, note: EVIL }, { id: 'other', name: EVIL, note: EVIL }], problems: [EVIL], error: '',
    pool: [pool('a', { vendor: EVIL, label: EVIL, quotaText: EVIL, blocked: EVIL, available: false, windows: [] }), pool(EVIL, { modeText: EVIL, mode: 'named' })],
    windowList: [{ id: EVIL, name: EVIL, own: false, until: null }], global: { lanes: { ui: { steps: [{ ais: [ai('a'), ai(EVIL)] }] } }, relay: null },
    live: { ui: { running: [{ name: EVIL, account: EVIL }], queued: [{ name: EVIL, account: 'a', waitingFor: EVIL }] } }, advice: { ui: advice([], [{ account: 'a', why: EVIL }]) } });
  v.state.panel = EVIL;
  assert.match(html(), /flow-panel/);
  assert.doesNotMatch(html(), /<img|<script/i);
});
