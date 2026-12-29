// 派活看板：读法要能扛坏文件，挑人要和选号规则一致，到期回全局，没有看板时和现在一样。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { candidates, defaultSteps, DEFAULT_LANES, lanesOf, laneOf, laneSetting, parseBoard, pickModel, readBoard, recommendedClients, relaySettings, toJson, untilFor, weeklyLeft, windowSetting } from '../src/dispatch-board.mjs';
import { judgeAccounts } from '../src/selection.mjs';
import { gradeOf } from '../src/difficulty.mjs';

const NOW = Date.parse('2026-12-26T06:00:00Z'), HOUR = 3600_000;
// 同家几个号要先同意才自动挑，这里放一份同意记录，免得被当成「点名才用」
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), '看板测试-'));
fs.writeFileSync(path.join(DATA, 'switches.json'), JSON.stringify({ multiAccount: { ai: '2026-12-01T00:00:00Z', two: '2026-12-01T00:00:00Z' } }));
process.on('exit', () => fs.rmSync(DATA, { recursive: true, force: true }));
const tiers = { ai: { hard: '^big$', daily: '^mid$', fast: '^small$' }, two: { daily: '^mid$' } };
const win = (key, label, remainingPercent) => ({ key, label, state: 'known', remainingPercent, resetsAt: NOW + 100 * HOUR });
const MODELS = [{ model: 'small', efforts: ['low', 'medium'] }, { model: 'mid', efforts: ['low', 'medium', 'high'] }, { model: 'big', efforts: ['medium', 'high'] }];

// 一行可用名单：照 Accounts.options() 的样子备齐，判断全部走 judgeAccounts
function options(spec) {
  const accounts = spec.map((s) => ({ id: s.id, client: s.client ?? 'ai', label: s.id, dispatch: s.dispatch ?? 'auto', launcher: s.id, ...(s.schedule ? { schedule: s.schedule } : {}) }));
  const quota = Object.fromEntries(spec.map((s) => [s.id, s.quota ?? { state: 'ok', windows: [win('week', '周', 80)] }]));
  return judgeAccounts(accounts, { now: NOW, data: DATA, quota: (id) => quota[id] })
    .map((o, i) => ({ ...o, models: (spec[i].models ?? MODELS).map((m) => ({ ...m, grade: gradeOf(o.client, m.model, { tiers }), ...(spec[i].avoid?.includes(m.model) ? { avoid: true } : {}) })) }));
}
// 第一版的顺序和旧上限
const lane = (order, parallel) => ({ order: order.map((a) => (typeof a === 'string' ? { account: a } : a)), ...(parallel === undefined ? {} : { parallel }) });
const boardOf = (data) => parseBoard({ version: 1, ...data }).board;
const defaults = (...args) => defaultSteps(...args).flatMap(({ ais }) => ais);
const step = (...accounts) => ({ ais: accounts.map((a) => typeof a === 'string' ? { account: a } : a) });
const v2 = (steps, lanes = DEFAULT_LANES) => parseBoard({ version: 2, lanes, global: { lanes: { other: { steps } } } });
const whyOf = (r, account) => r.skipped.find((s) => s.account === account)?.why;

test('没有看板：顺序照 categoryClients，Claude 按排班优先，不另设条件', () => {
  const settings = { categoryClients: { ui: ['two', 'ai'], default: ['ai', 'two'] } };
  const rows = options([{ id: 'a1' }, { id: 'a2' }, { id: 'b1', client: 'two' }]);
  assert.deepEqual(candidates({ category: 'dev', difficulty: 'normal', options: rows, settings, now: NOW }).list.map((x) => x.account), ['a1', 'a2', 'b1']);
  assert.deepEqual(candidates({ category: 'ui', difficulty: 'normal', options: rows, settings, now: NOW }).list.map((x) => x.account), ['b1', 'a1', 'a2']);
  // 同家几个号照额度排：剩得多的在前
  const uneven = options([{ id: 'a1', quota: { state: 'ok', windows: [win('week', '周', 20)] } }, { id: 'a2' }]);
  assert.deepEqual(candidates({ category: 'dev', difficulty: 'normal', options: uneven, settings, now: NOW }).list.map((x) => x.account), ['a2', 'a1']);
  // 没有看板时 hasBoard 是 false，标签还是认得出来
  const plain = candidates({ category: 'dev', difficulty: 'normal', options: rows, settings, now: NOW });
  assert.deepEqual([plain.hasBoard, plain.lane, plain.laneName], [false, 'other', '其余的活']);
  // 排了班的 Claude 排最前，哪家吃这条看适配器
  const withClaude = options([{ id: 'a1' }, { id: 'c1', client: 'claude', schedule: { rules: [], otherwise: 'auto' }, models: [{ model: 'mid', efforts: ['medium'] }] }]);
  const order = { categoryClients: { default: ['ai', 'claude'] } };
  assert.deepEqual(candidates({ category: 'dev', difficulty: 'normal', options: withClaude, settings: order, now: NOW }).list.map((x) => x.client), ['claude', 'ai']);
});

test('默认推荐和账号顺序都先查类别，再查标签和默认分工', () => {
  const settings = { categoryClients: { ui: ['agy', 'codex', 'kimi'], reverse: ['agy', 'kimi', 'codex'],
    dev: ['kimi', 'codex', 'agy'], default: ['codex', 'kimi', 'agy'], claude: ['claude'] } };
  const lanes = [DEFAULT_LANES[0], { ...DEFAULT_LANES[1], name: '拆解', was: ['逆向', 'Old Name'] },
    { id: 'c-doc', name: '写文档' }, DEFAULT_LANES[2]];
  const board = parseBoard({ version: 2, lanes, global: { lanes: {} } }).board;
  for (const dispatch of ['auto', 'named']) {
    const rows = options(['codex', 'kimi', 'agy', 'claude'].map(client => ({ id: client, client, dispatch: client === 'claude' ? dispatch : 'auto' })));
    for (const current of [null, board]) {
      const cases = [['前端', 'ui'], [' UI ', 'ui'], ['逆向', 'reverse'], ['reverse', 'reverse'],
        ['其余的活', 'default'], ['dev', 'dev'], ['写文档', 'default']];
      if (current) cases.push(['拆解', 'reverse'], [' OLD name ', 'reverse']);
      for (const [category, key] of cases) {
        const expected = [...(dispatch === 'auto' ? ['claude'] : []), ...settings.categoryClients[key]];
        assert.deepEqual(recommendedClients(settings, category, rows, current), expected, category);
        const result = candidates({ category, options: rows, settings, board: current, now: NOW });
        assert.equal(result.scope, 'default');
        assert.deepEqual(result.list.map(x => x.client), expected, category);
      }
    }
    assert.deepEqual(recommendedClients(settings, 'claude', rows).includes('claude'), dispatch === 'auto');
  }
});

test('类别匹配：标签名直接走，配置里和 ui 分到一拨的跟着走，其余归 other', () => {
  const settings = { categoryClients: { ui: ['two'], frontend: ['two'], reverse: ['ai'], dev: ['ai', 'two'], default: ['ai'] } };
  assert.deepEqual(['ui', 'Frontend ', 'reverse', 'dev', '没见过的', undefined].map((c) => laneOf(c, settings)), ['ui', 'ui', 'reverse', 'other', 'other', 'other']);
  assert.equal(laneOf('frontend', null), 'other', '没有配置时只认标签名');
});

test('看板排好的顺序照着走；额度下限、接什么难度、点名才用都在里面判', () => {
  const settings = { categoryClients: { default: ['ai'] } };
  const rows = options([
    { id: 'a1', quota: { state: 'ok', windows: [win('week', '周', 60)] } },
    { id: 'a2', quota: { state: 'ok', windows: [win('week', '周', 12)] } },
    { id: 'a3', dispatch: 'named' },
    { id: 'a4', quota: { state: 'unknown', reason: '线路没通', windows: [] } },
  ]);
  const board = boardOf({ global: { lanes: { other: lane([{ account: 'a2', minWeekly: 30 }, { account: 'a1' }, 'a3', { account: 'a4', minWeekly: 20 }, 'a9']) } } });
  const got = candidates({ category: 'dev', difficulty: 'normal', options: rows, board, settings, now: NOW });
  assert.deepEqual(got.list.map((x) => x.account), ['a1']);
  assert.match(whyOf(got, 'a2'), /只剩 12%，不到你设的 30%/);
  assert.match(whyOf(got, 'a3'), /点名才用/);
  assert.match(whyOf(got, 'a4'), /读不到它的额度/);
  assert.match(whyOf(got, 'a9'), /名单里没有这个号了/);
  // 只接简单活的，难活不找它
  const picky = boardOf({ global: { lanes: { other: lane([{ account: 'a1', levels: ['easy'] }]) } } });
  assert.match(whyOf(candidates({ category: 'dev', difficulty: 'hard', options: rows, board: picky, settings, now: NOW }), 'a1'), /只接简单的活/);
  // 这一轮拒绝过的不再找
  assert.match(whyOf(candidates({ category: 'dev', difficulty: 'normal', exclude: ['a1'], options: rows, board, settings, now: NOW }), 'a1'), /已经拒绝过/);
});

test('难度决定型号和档位：难用攻坚、普通用日常、简单用快手，取够用的最低档', () => {
  const rows = options([{ id: 'a1' }]);
  assert.deepEqual(['easy', 'normal', 'hard'].map((d) => pickModel(rows[0], d)),
    [{ model: 'small', effort: 'low' }, { model: 'mid', effort: 'medium' }, { model: 'big', effort: 'medium' }]);
  // 不派名单里的型号不挑；型号全没了就跳过并写原因
  const avoided = options([{ id: 'a1', avoid: ['big'] }]);
  assert.deepEqual(pickModel(avoided[0], 'hard'), { model: 'mid', effort: 'high' }, '攻坚档被排除就用配得上的日常档');
  const empty = options([{ id: 'a1', models: [{ model: 'small', efforts: ['low'] }] }]);
  const board = boardOf({ global: { lanes: { other: lane(['a1']) } } });
  assert.match(whyOf(candidates({ category: 'dev', difficulty: 'hard', options: empty, board, now: NOW }), 'a1'), /没有配「难」这类活的型号/);
  // 不分档位的写 none
  const fixed = options([{ id: 'a1', models: [{ model: 'mid', efforts: [] }] }]);
  assert.deepEqual(pickModel(fixed[0], 'normal'), { model: 'mid', effort: 'none' });
});

test('某个主窗自己的设置：没过期就用它的，到期自动回全局，续接链跟着走', () => {
  const rows = options([{ id: 'a1' }, { id: 'a2' }]);
  const board = boardOf({
    global: { lanes: { other: lane(['a1']) }, relay: { on: true, startBelow: 5, waitMinutes: 30 } },
    windows: { w1: { name: '主窗一', until: new Date(NOW + HOUR).toISOString(), lanes: { other: lane(['a2'], 1) }, relay: { startBelow: 20, backgroundBelow: 12 } },
      w2: { name: '过期的', until: new Date(NOW - HOUR).toISOString(), lanes: { other: lane(['a2']) } },
      w3: { name: '一直', until: null, lanes: { other: lane(['a2']) } } },
  });
  const at = (parent) => candidates({ category: 'dev', difficulty: 'normal', parent, options: rows, board, now: NOW });
  assert.deepEqual([at('w1').list.map((x) => x.account), at('w1').list[0].step, at('w1').scope], [['a2'], 0, 'window']);
  assert.deepEqual([at('w2').list.map((x) => x.account), at('w2').scope], [['a1'], 'global'], '到期回全局');
  assert.deepEqual(at('w3').list.map((x) => x.account), ['a2']);
  assert.deepEqual(at('没设过的窗').list.map((x) => x.account), ['a1']);
  assert.deepEqual(at(['续窗', 'w1']).list.map((x) => x.account), ['a2'], '续接链里第一个有设置的算数');
  // 接力设置：主窗没写的那几项用全局的
  assert.equal(relaySettings({ parent: 'w1', board, now: NOW, background: true }).startBelow, 12);
  assert.equal(relaySettings({ parent: 'w2', board, now: NOW, background: true }).startBelow, 5);
  assert.deepEqual(relaySettings({ parent: 'w1', board, now: NOW }), { on: true, startBelow: 20, waitMinutes: 30 });
  assert.deepEqual(relaySettings({ parent: 'w2', board, now: NOW }), { on: true, startBelow: 5, waitMinutes: 30 });
  // 返工 3：接力默认开着，没有看板文件时也按这份算
  assert.deepEqual(relaySettings({ board: null, now: NOW }), { on: true, startBelow: 5, waitMinutes: 30 }, '没有看板也默认开着');
  const off = boardOf({ global: { relay: { on: false } } });
  assert.deepEqual(relaySettings({ board: off, now: NOW }), { on: false, startBelow: 5, waitMinutes: 30 }, '用户写了关就是关');
  assert.equal(windowSetting({ parent: 'w2', board, now: NOW }), null);
});

test('只排一个标签，另外两条照默认分工照样能派（返工 1、2）', () => {
  const settings = { categoryClients: { ui: ['two', 'ai'], default: ['ai', 'two'] } };
  const rows = options([{ id: 'a1' }, { id: 'a2' }, { id: 'b1', client: 'two' }]);
  // 用户只排了「其余的活」这一条
  const board = boardOf({ global: { lanes: { other: lane(['a2']) } } });
  const other = candidates({ category: 'dev', difficulty: 'normal', options: rows, board, settings, now: NOW });
  assert.deepEqual([other.list.map((x) => x.account), other.scope, other.emptied], [['a2'], 'global', false]);
  // 没排过的那两条：顺序和没有看板时一模一样，scope 是 default
  const ui = candidates({ category: 'ui', difficulty: 'normal', options: rows, board, settings, now: NOW });
  const plain = candidates({ category: 'ui', difficulty: 'normal', options: rows, settings, now: NOW });
  assert.deepEqual([ui.list.map((x) => x.account), ui.scope], [['b1', 'a1', 'a2'], 'default']);
  assert.deepEqual(ui.list.map((x) => x.account), plain.list.map((x) => x.account));
  // 写明是空的才真的谁都不派
  const emptied = boardOf({ global: { lanes: { ui: lane([]), other: lane(['a2']) } } });
  const none = candidates({ category: 'ui', difficulty: 'normal', options: rows, board: emptied, settings, now: NOW });
  assert.deepEqual([none.list, none.scope, none.emptied], [[], 'global', true]);
});

test('某个主窗只改接力，派活顺序照全局，不算它自己点过名（返工 2）', () => {
  const settings = { categoryClients: { default: ['ai'] } };
  const rows = options([{ id: 'a1' }, { id: 'a3', dispatch: 'named' }]);
  const board = boardOf({ global: { lanes: { other: lane(['a1', 'a3']) } },
    windows: { w1: { name: '只改了接力', until: null, relay: { startBelow: 40 } } } });
  const got = candidates({ category: 'dev', difficulty: 'normal', parent: 'w1', options: rows, board, settings, now: NOW });
  assert.deepEqual([got.list.map((x) => x.account), got.scope], [['a1'], 'global']);
  assert.match(whyOf(got, 'a3'), /点名才用/, '没把三个标签算成它自己的，点名的号不放行');
  assert.deepEqual(relaySettings({ parent: 'w1', board, now: NOW }), { on: true, startBelow: 40, waitMinutes: 30 });
});

test('默认分工：照 categoryClients 换成具体账号，点名才用和停用的不进来（返工 1）', () => {
  const settings = { categoryClients: { ui: ['two', 'ai'], default: ['ai', 'two'] } };
  const rows = options([{ id: 'a1', quota: { state: 'ok', windows: [win('week', '周', 20)] } }, { id: 'a2' },
    { id: 'a3', dispatch: 'named' }, { id: 'a4', dispatch: 'off' }, { id: 'b1', client: 'two' }]);
  assert.deepEqual(defaults('ui', rows, settings).map((x) => x.account), ['b1', 'a2', 'a1']);
  assert.deepEqual(defaults('dev', rows, settings).map((x) => x.account), ['a2', 'a1', 'b1']);
  assert.deepEqual(defaults('dev', rows, settings)[0], { account: 'a2', minWeekly: 0, levels: ['easy', 'normal', 'hard'], max: 0 });
  // 一时额度用完的还留在默认分工里，登记里停掉的才去掉
  const broke = options([{ id: 'a1', quota: { state: 'empty', reason: '额度用完', windows: [] } }, { id: 'a4', dispatch: 'off' }]);
  assert.deepEqual(defaults('dev', broke, settings).map((x) => x.account), ['a1']);
});

test('默认分工：固定自动也算优先，额度低照样在顺序里，没写进配置的自动号排后面（返工二 2）', () => {
  const settings = { categoryClients: { ui: ['two', 'ai'], default: ['ai', 'two'] } };
  // claude 吃「权限是自动就排最前」那条；这里没有排班，是固定自动
  const fixed = options([{ id: 'a1' }, { id: 'b1', client: 'two' }, { id: 'c1', client: 'claude', models: [{ model: 'mid', efforts: ['medium'] }] }]);
  assert.deepEqual(recommendedClients(settings, 'dev', fixed), ['claude', 'ai', 'two'], '固定自动和排班到今天自动一样对待');
  assert.deepEqual(defaults('dev', fixed, settings).map((x) => x.account), ['c1', 'a1', 'b1']);
  // 排班到今天自动的照旧排最前
  const scheduled = options([{ id: 'a1' }, { id: 'c1', client: 'claude', schedule: { rules: [], otherwise: 'auto' }, models: [{ model: 'mid', efforts: ['medium'] }] }]);
  assert.deepEqual(recommendedClients({ categoryClients: { default: ['ai', 'claude'] } }, 'dev', scheduled), ['claude', 'ai']);
  // 这会儿额度低、读不到的，顺序里要在，派不派由选人那一步定
  const broke = options([{ id: 'a1' }, { id: 'c1', client: 'claude', quota: { state: 'empty', reason: '额度用完', windows: [] }, models: [{ model: 'mid', efforts: ['medium'] }] }]);
  assert.deepEqual(recommendedClients(settings, 'dev', broke), ['claude', 'ai', 'two']);
  assert.deepEqual(defaults('dev', broke, settings).map((x) => x.account), ['c1', 'a1']);
  // 点名才用、停用的不算优先，也不进默认分工
  const named = options([{ id: 'a1' }, { id: 'c1', client: 'claude', dispatch: 'named', models: [{ model: 'mid', efforts: ['medium'] }] }]);
  assert.deepEqual(recommendedClients(settings, 'dev', named), ['ai', 'two'], '配置里写了的照旧留着，只是 claude 不再排最前');
  // 没写进 categoryClients 的自动号（以后新接的）排在后面，不漏掉
  const extra = options([{ id: 'a1' }, { id: 'n1', client: 'kimi', models: [{ model: 'mid', efforts: ['medium'] }] }]);
  const only = { categoryClients: { default: ['ai'] } };
  assert.deepEqual(recommendedClients(only, 'dev', extra), ['ai', 'kimi']);
  assert.deepEqual(defaults('dev', extra, only).map((x) => x.account), ['a1', 'n1']);
  // 只有点名才用的那家不往后排
  const extraNamed = options([{ id: 'a1' }, { id: 'n1', client: 'kimi', dispatch: 'named', models: [{ model: 'mid', efforts: ['medium'] }] }]);
  assert.deepEqual(recommendedClients(only, 'dev', extraNamed), ['ai']);
});

test('旧看板每个号单独一步，丢掉原来的并发上限，保存成第二版', () => {
  const { board, problems } = parseBoard({ version: 1, global: { lanes: { other: lane(['a1', 'a2'], 2) } },
    windows: { w1: { name: '一个窗', until: null, lanes: { ui: lane([]), other: { parallel: 1 } }, relay: { on: false } } } });
  assert.deepEqual(problems, []);
  const json = toJson(board);
  assert.equal(json.version, 2);
  assert.deepEqual(json.lanes, DEFAULT_LANES);
  assert.deepEqual(Object.keys(json.global.lanes), ['other']);
  assert.deepEqual(json.global.lanes.other.steps.map(({ ais }) => ais.map((a) => [a.account, a.max])), [[['a1', 0]], [['a2', 0]]]);
  assert.equal(json.global.relay, undefined);
  assert.deepEqual(json.windows.w1.lanes, { ui: { steps: [] } });
  assert.deepEqual(json.windows.w1.relay, { on: false });
  assert.equal(JSON.stringify(json).includes('parallel'), false);
  const again = parseBoard(json);
  assert.deepEqual(again.problems, []);
  assert.deepEqual(toJson(again.board), json);
  assert.equal(laneSetting({ board, lane: 'ui' }).steps, null);
  assert.equal(laneSetting({ board, parent: 'w1', lane: 'ui' }).emptied, true);
  assert.equal(laneSetting({ board, parent: 'w1', lane: 'other' }).scope, 'global');
});

test('标签的现名、旧名和编号都能认，删除后旧任务和配置别名都归其余的活', () => {
  const settings = { categoryClients: { ui: ['ai'], frontend: ['ai'] } };
  const label = { id: 'c-abc', name: 'Docs', note: '教程', was: ['写文档'] };
  const { board, problems } = v2([], [DEFAULT_LANES[2], label, { id: 'ui', name: '做页面', was: ['前端'] }]);
  assert.deepEqual(problems, []);
  assert.deepEqual(lanesOf(null), DEFAULT_LANES);
  assert.deepEqual(lanesOf(board).map((l) => l.id), ['c-abc', 'ui', 'other']);
  const cats = ['c-abc', ' DOCs ', '写 文档', '前端', 'frontend', 'ui', '做页面'];
  assert.deepEqual(cats.map((c) => laneOf(c, settings, board)), ['c-abc', 'c-abc', 'c-abc', 'ui', 'ui', 'ui', 'ui']);
  const gone = v2([], [DEFAULT_LANES[2]]).board;
  for (const c of cats) assert.equal(laneOf(c, settings, gone), 'other');
  assert.deepEqual(toJson(board).lanes[0], label);
});

test('标签和流程局部写坏能修复，不会重名、超限、漏掉兜底或让同一个号排两次', () => {
  const { board, problems } = v2([step(), step('a', 'a'), step('a', { account: 'b', max: -1 })], [
    { id: 'ui', name: 'abc', was: ['旧名', 'X', 'Y', 'Z', 'W', 'V'], note: '长'.repeat(61) },
    { id: 'reverse', name: 'ABC', was: ['旧名'] },
    ...Array.from({ length: 13 }, (_, i) => ({ id: 'c-' + i, name: '字'.repeat(13) })),
  ]);
  assert.ok(problems.length > 0);
  const labels = lanesOf(board);
  assert.equal(labels.length, 12);
  assert.equal(labels.at(-1).id, 'other');
  assert.equal(labels[0].was.length, 5);
  assert.ok(labels.every((l) => l.name.length <= 12 && l.note.length <= 60));
  const all = labels.flatMap((l) => [l.name, ...l.was ?? []]).map((s) => s.toLowerCase());
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(board.global.lanes.other.steps.map(({ ais }) => ais.map((a) => [a.account, a.max])), [[['a', 0]], [['b', 0]]]);
  assert.deepEqual(parseBoard(toJson(board)).problems, []);
});

test('A → B → C 和 D，逐步跳过没额度、不到线、满额、拒绝过的号，按剩余额度分活', () => {
  const first = (account) => step({ account, minWeekly: 30, max: 1 });
  const { board } = v2([first('A'), first('B'), step('C', 'D')]);
  const pick = (a, b, running = {}, exclude = []) => candidates({ board, running, exclude, difficulty: 'normal',
    options: options([a, b, 80, 36].map((n, i) => ({ id: 'ABCD'[i], quota: n ? { state: 'ok', windows: [win('week', '周', n)] }
      : { state: 'empty', windows: [], reason: '没额度' } }))) });
  assert.deepEqual(pick(31, 32).list.map((o) => [o.account, o.step]), [['A', 0], ['B', 1], ['C', 2], ['D', 2]]);
  for (const args of [[0, 50], [29, 50], [50, 50, { A: 1 }], [50, 50, {}, ['A']]]) assert.equal(pick(...args).list[0].account, 'B');
  for (const args of [[0, 0], [0, 29], [0, 50, { B: 1 }], [0, 50, {}, ['B']]]) assert.equal(pick(...args).list[0].account, 'C');
  assert.deepEqual(pick(0, 50, { A: 1, B: 1 }).skipped.map((s) => s.full), [undefined, true]);
  const running = { C: 0, D: 0 };
  // 80 > 36，80/2 > 36，80/3 < 36，80/3 > 36/2。
  for (const expected of ['C', 'C', 'D', 'C']) {
    const got = pick(0, 0, running).list[0];
    assert.equal(got.account, expected);
    running[got.account]++;
  }
});

test('先派的在同一步里排最前，几个都先派再按剩余额度分；排好的步骤先后不因为它变', () => {
  const left = (n, hours = 100) => ({ state: 'ok', windows: [{ ...win('week', '本周', n), resetsAt: NOW + hours * HOUR }] });
  const rows = options([{ id: 'A', quota: left(90) }, { id: 'B', quota: left(12, 4) }, { id: 'C', quota: left(8, 3.5) }, { id: 'D', quota: left(20, 5) }]);
  const order = (steps, running) => candidates({ board: v2(steps).board, options: rows, running, now: NOW }).list.map((x) => x.account);
  assert.deepEqual(order([step('A', 'B', 'C', 'D')]), ['D', 'B', 'C', 'A']);
  assert.deepEqual(order([step('A', 'B', 'C', 'D')], { D: 1 }), ['B', 'D', 'C', 'A'], '手上有活的往后让，还是排在没标先派的前面');
  assert.deepEqual(order([step('A'), step('B')]), ['A', 'B']);
  assert.deepEqual(candidates({ options: rows, now: NOW }).list.map((x) => x.account), ['D', 'B', 'C', 'A'], '没排过、同一家几个号也一样');
});

test('旧页面存的第一版：不报问题，没排过的还是没排过；标签改名又改回来也不报', () => {
  const { board, problems } = v2([], [{ id: 'ui', name: '前端', was: ['做页面', '前端'] }, DEFAULT_LANES[2]]);
  assert.deepEqual(problems, []);
  assert.deepEqual(lanesOf(board)[0].was, ['做页面']);
  assert.deepEqual(['做页面', '前端'].map((c) => laneOf(c, null, board)), ['ui', 'ui']);
  // 现名优先：别的标签用了这个旧名字，活归现在叫这个名字的
  const taken = v2([], [{ id: 'ui', name: '做页面', was: ['前端'] }, { id: 'c-new', name: '前端' }, DEFAULT_LANES[2]]);
  assert.equal(laneOf('前端', null, taken.board), 'c-new');
  assert.equal(laneOf('ui', null, taken.board), 'ui');
});

test('不同主窗各走各的图：自己有图的只管那一类，别的类和别的主窗照全局', () => {
  const { board } = parseBoard({ version: 2, lanes: DEFAULT_LANES,
    global: { lanes: { ui: { steps: [step('A')] }, other: { steps: [step('A'), step('B')] } } },
    windows: { w1: { until: null, lanes: { ui: { steps: [step('C'), step('B')] } } }, w2: { until: null, lanes: { ui: { steps: [] } } } } });
  const rows = options([{ id: 'A' }, { id: 'B' }, { id: 'C', dispatch: 'named' }]);
  const pick = (parent, category) => { const r = candidates({ parent, category, board, options: rows, now: NOW }); return [r.scope, ...r.list.map((x) => x.account)]; };
  assert.deepEqual(pick('w1', 'ui'), ['window', 'C', 'B']);
  assert.deepEqual(pick('w1', 'dev'), ['global', 'A', 'B']);
  assert.deepEqual(pick('w2', 'ui'), ['window'], '写明谁都不用');
  assert.deepEqual(pick('w3', 'ui'), ['global', 'A']);
});

test('默认同家并排，未知额度在同一步最后，不限量按 100 算', () => {
  const rows = options([{ id: 'a', quota: { state: 'unknown', windows: [] } }, { id: 'b' },
    { id: 'c', quota: { state: 'ok', windows: [{ state: 'unlimited' }] } }, { id: 'd', client: 'two' }]);
  assert.deepEqual(candidates({ options: rows }).list.map((o) => [o.account, o.step]), [['c', 0], ['b', 0], ['a', 0], ['d', 1]]);
});

test('点名才用的号：全局里不自动派，主窗自己拖进来就算这个窗口点过名', () => {
  const rows = options([{ id: 'a3', dispatch: 'named' }]);
  const board = boardOf({ global: { lanes: { other: lane(['a3']) } }, windows: { w1: { until: null, lanes: { other: lane(['a3']) } } } });
  assert.deepEqual(candidates({ category: 'dev', difficulty: 'normal', options: rows, board, now: NOW }).list, []);
  const own = candidates({ category: 'dev', difficulty: 'normal', parent: 'w1', options: rows, board, now: NOW });
  assert.deepEqual(own.list.map((x) => [x.account, x.namedByBoard]), [['a3', true]]);
  // 停用的一律不派，连主窗自己的设置也放不了行
  const off = options([{ id: 'a3', dispatch: 'off' }]);
  assert.match(whyOf(candidates({ category: 'dev', difficulty: 'normal', parent: 'w1', options: off, board, now: NOW }), 'a3'), /停用/);
});

test('读坏了不停派：整份坏的退回原来的做法，局部坏的跳过并写原因', () => {
  const missing = Object.assign(new Error('no'), { code: 'ENOENT' });
  assert.deepEqual(readBoard('X:/没有这个文件', { read: () => { throw missing; } }), { board: null, problems: [], broken: false });
  const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
  const locked = readBoard('X:/占着', { read: () => { throw busy; } });
  assert.deepEqual([locked.board, locked.broken], [null, true]);
  assert.match(locked.problems[0], /读不开（EBUSY）/);
  const torn = readBoard('X:/半份', { read: () => '{"version":1,"glo' });
  assert.deepEqual([torn.board, torn.broken], [null, true]);
  assert.match(torn.problems[0], /看板内容读不懂/);
  assert.equal(readBoard('X:/不是对象', { read: () => '"字"' }).broken, true);
  // 没设过的那几项写成 null 是正常的，不当成坏
  const blank = parseBoard({ version: 1, global: { lanes: { ui: null, reverse: null, other: lane(['a1']) }, relay: null }, windows: { w1: { until: null, lanes: null, relay: null } } });
  assert.deepEqual(blank.problems, []);
  assert.equal(blank.board.global.relay, null);

  const messy = parseBoard({ version: 9, global: { lanes: { other: { order: [{ account: 'a1' }, { account: 'a1' }, { account: 'a2', minWeekly: 300, levels: ['飞'] }, 7], parallel: -1 }, 没见过: {} }, relay: { on: '是' } },
    windows: { w1: { until: '不是时间' }, w2: 7, w3: { until: null, lanes: 5 } } });
  assert.equal(messy.broken, false);
  assert.deepEqual(messy.board.global.lanes.other.steps.map(({ ais }) => ais[0].account), ['a1', 'a2']);
  assert.deepEqual(Object.keys(messy.board.windows), ['w3']);
  assert.equal(messy.board.global.relay, null);
  const all = messy.problems.join('\n');
  for (const text of [/第 9 版/, /排了不止一次/, /额度下限写坏/, /接什么难度写坏/, /没写清是哪个号/, /不认识的标签/, /接力开关/, /有效期写坏/, /设置写坏/]) assert.match(all, text);
  // 坏成这样照样挑得出人
  const rows = options([{ id: 'a1' }, { id: 'a2' }]);
  assert.deepEqual(candidates({ category: 'dev', difficulty: 'normal', options: rows, board: messy.board, now: NOW }).list.map((x) => x.account), ['a1', 'a2']);
});

test('额度看最长的那个周期；没有周额度看月，不限量算满', () => {
  assert.equal(weeklyLeft({ windows: [win('five_hour', '5 小时', 10), win('week', '周', 55)] }), 55);
  assert.equal(weeklyLeft({ windows: [win('five_hour', '5 小时', 10), win('month', '月', 33)] }), 33);
  assert.equal(weeklyLeft({ windows: [{ key: 'week', label: '周', state: 'unlimited' }] }), 100);
  assert.equal(weeklyLeft({ windows: [] }), null);
});

test('「今天」按北京时间当天结束算，「三天」再加两天，「一直」不写时间', () => {
  const noon = Date.parse('2026-12-26T04:00:00Z'); // 北京时间 12 月 26 日中午
  assert.equal(untilFor('today', noon), '2026-12-26T16:00:00.000Z');
  assert.equal(untilFor('days3', noon), '2026-12-28T16:00:00.000Z');
  assert.equal(untilFor('forever', noon), null);
  const lateNight = Date.parse('2026-12-26T15:30:00Z'); // 北京时间 26 日 23:30，还算今天
  assert.equal(untilFor('today', lateNight), '2026-12-26T16:00:00.000Z');
  assert.equal(untilFor('today', Date.parse('2026-12-26T16:30:00Z')), '2026-12-27T16:00:00.000Z', '过了零点就是第二天');
});
