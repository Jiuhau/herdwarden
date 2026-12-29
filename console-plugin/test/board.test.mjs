// 派活看板的接口：怎么存、两个页面同时开着不互相盖、坏文件照样打得开、实际情况怎么算。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as selection from '../../src/selection.mjs';
import * as dispatchBoard from '../../src/dispatch-board.mjs';
import { Board } from '../app/board.mjs';
import { UserError } from '../app/util.mjs';

function make(t, { options = [], tasks = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-page-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'accounts.json');
  fs.writeFileSync(registry, JSON.stringify({ clients: [{ id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude' }], accounts: [] }));
  const settings = { registry, selection, dispatchBoard, board: path.join(dir, 'board.json'),
    scheduler: { categoryClients: { ui: ['claude'], frontend: ['claude'], reverse: ['codex'], default: ['codex'] } } };
  const tasksApi = { call: async (op) => (op === 'options' ? options : op === 'list' ? tasks : []) };
  return { dir, settings, board: new Board(settings, tasksApi) };
}
const option = (account, extra = {}) => ({ account, client: 'codex', label: account, permission: 'auto', available: true, blocked: null,
  needsUserQuote: false, needsCompanyConfirm: false, quota: { state: 'ok', observedAt: Date.now(), windows: [{ key: 'week', label: '本周', state: 'known', remainingPercent: 70, resetsAt: Date.now() + 3600_000 }] },
  hint: {}, models: [{ model: 'mid', efforts: ['low', 'medium', 'high'], grade: { grade: 'daily', listed: true } }], ...extra });
/** 'a > b+c' 写成一张图；没写的标签就是没排过，steps: [] 是写明谁都不派。 */
const flow = (text) => ({ steps: text ? text.split(' > ').map((s) => ({ ais: s.split('+').map((account) => ({ account })) })) : [] });
const names = (steps) => steps.map((s) => s.ais.map((a) => a.account).join('+')).join(' > ');
const LANES = dispatchBoard.DEFAULT_LANES;
const doc = (lanes, more = {}) => ({ lanes: LANES, global: { lanes, relay: null }, windows: {}, ...more });
const picked = (got, lane, level = 'normal') => got.advice[lane][level].list.map((x) => x.account);

test('没有看板时照常打得开，存一次就有了；没排过的标签不写进文件', async (t) => {
  const { settings, board } = make(t, { options: [option('a'), option('b')] });
  const first = await board.snapshot();
  assert.equal(first.hasBoard, false);
  assert.deepEqual(first.problems, []);
  assert.deepEqual(first.lanes.map((l) => l.id), ['ui', 'reverse', 'other']);
  assert.deepEqual(first.global, { lanes: {}, relay: null }, '没有文件就是「还没排过」，不是「空的」');
  assert.equal(names(first.defaults.other), 'a+b', '页面第一次打开要看得到现在实际生效的分工');
  const done = board.save({ rev: first.rev, board: doc({ other: flow('b > a') }) });
  const saved = JSON.parse(fs.readFileSync(settings.board, 'utf8'));
  assert.equal(saved.version, 2);
  assert.deepEqual(Object.keys(saved.global.lanes), ['other']);
  const next = await board.snapshot();
  assert.deepEqual([next.problems, next.hasBoard, next.rev], [[], true, done.rev]);
  assert.deepEqual(picked(next, 'other'), ['b', 'a']);
  assert.deepEqual(picked(next, 'reverse'), picked(first, 'reverse'), '没排过的照默认分工，和没有看板时一样');
});

test('自己建的标签：存得下、读得回，活按名字和旧名字归过去', async (t) => {
  const task = (id, category) => ({ id, name: id, account: 'a', client: 'codex', category, status: { code: 'running', label: '在跑' } });
  const { board } = make(t, { options: [option('a'), option('b')], tasks: [task('t1', '写教程'), task('t2', '文档'), task('t3', '没见过的')] });
  const first = await board.snapshot(), mine = { id: 'c-3f9a1c', name: '写教程', note: '知识库', was: ['文档'] };
  board.save({ rev: first.rev, board: { ...doc({ 'c-3f9a1c': flow('b > a') }), lanes: [LANES[0], mine, LANES[2]] } });
  const got = await board.snapshot();
  assert.deepEqual(got.problems, []);
  assert.deepEqual(got.lanes[1], mine);
  assert.deepEqual(got.live['c-3f9a1c'].running.map((r) => r.name), ['t1', 't2']);
  assert.deepEqual(got.live.other.running.map((r) => r.name), ['t3']);
  assert.deepEqual(picked(got, 'c-3f9a1c'), ['b', 'a']);
});

test('同时最多几个按这一类在跑的算，满了就给下一步，不管别的类', async (t) => {
  const running = (id, category) => ({ id, name: id, account: 'a', client: 'codex', category, status: { code: 'running', label: '在跑' } });
  const { board } = make(t, { options: [option('a'), option('b')], tasks: [running('t1', 'ui')] });
  const first = await board.snapshot(), one = { steps: [{ ais: [{ account: 'a', max: 1 }] }, { ais: [{ account: 'b' }] }] };
  board.save({ rev: first.rev, board: doc({ ui: one, other: one }) });
  const got = await board.snapshot();
  assert.deepEqual(picked(got, 'ui'), ['b']);
  assert.deepEqual(got.advice.ui.normal.skipped.map((s) => [s.account, s.step, s.full]), [['a', 0, true]]);
  assert.deepEqual(picked(got, 'other'), ['a', 'b']);
});

test('第 1 版的看板照样打得开，每个号单独一步；下次存就是第 2 版', async (t) => {
  const { settings, board } = make(t, { options: [option('a'), option('b')] });
  fs.writeFileSync(settings.board, JSON.stringify({ version: 1, global: { lanes: { other: { order: [{ account: 'a', minWeekly: 30, levels: ['hard'] }, { account: 'b' }], parallel: 1 } } }, windows: {} }));
  const got = await board.snapshot();
  assert.deepEqual(got.problems, []);
  assert.equal(names(got.global.lanes.other.steps), 'a > b');
  assert.deepEqual(Object.keys(got.global.lanes.other), ['steps'], '页面拿到的只有新的写法');
  board.save({ rev: got.rev, board: { lanes: got.lanes, global: got.global, windows: got.windows } });
  const saved = JSON.parse(fs.readFileSync(settings.board, 'utf8'));
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.global.lanes.other.steps[0].ais[0], { account: 'a', minWeekly: 30, levels: ['hard'], max: 0 });
});

test('把一张图清空：存得下、读得回，这类活谁都不派', async (t) => {
  const { board } = make(t, { options: [option('a')] });
  const first = await board.snapshot();
  board.save({ rev: first.rev, board: doc({ ui: flow('') }) });
  const next = await board.snapshot();
  assert.deepEqual(next.global.lanes.ui, { steps: [] }, '写明空的要留着，不能变回「没排过」');
  assert.deepEqual(picked(next, 'ui'), []);
  assert.equal(next.global.lanes.reverse, undefined);
});

test('两个页面同时开着：后存的拿的是旧版本，退回去让他重改，不悄悄盖掉', async (t) => {
  const { board } = make(t);
  const first = await board.snapshot();
  board.save({ rev: first.rev, board: doc({ other: flow('a') }) });
  assert.throws(() => board.save({ rev: first.rev, board: doc({ other: flow('b') }) }),
    (e) => e instanceof UserError && /已被其他页面修改/.test(e.message));
  assert.throws(() => board.save({ board: doc({}) }), (e) => e instanceof UserError && /缺少版本信息/.test(e.message));
  const now = await board.snapshot();
  assert.equal(names(now.global.lanes.other.steps), 'a', '先存的那份还在');
});

test('看板读坏了照样打得开：说清楚哪里坏了，别的照常显示', async (t) => {
  const { settings, board } = make(t, { options: [option('a')] });
  fs.writeFileSync(settings.board, '{"version":1,"glo');
  const got = await board.snapshot();
  assert.equal(got.broken, true);
  assert.equal(got.hasBoard, false);
  assert.match(got.problems[0], /不是合法的 JSON/);
  assert.equal(got.pool.length, 1);
  // 坏了之后还能存一份好的盖过去
  assert.equal(board.save({ rev: got.rev, board: doc({ other: flow('a') }) }).ok, true);
  assert.equal((await board.snapshot()).broken, false);
});

test('每个号的额度各周期都给，读不到就写读不到，不显示 0；还标出在跑几个', async (t) => {
  const now = Date.now();
  const unread = option('x', { quota: { state: 'unknown', reason: '线路没通', windows: [] }, available: false, blocked: '线路没通' });
  const rich = option('a', { hint: { use_first: '快重置' }, quota: { state: 'ok', observedAt: now - 120_000, windows: [
    { key: 'five_hour', label: '5 小时', state: 'known', remainingPercent: 47.6, resetsAt: now + 3600_000 },
    { key: 'week', label: '本周', state: 'known', remainingPercent: 62, resetsAt: now + 4 * 86400_000 },
    { key: 'month', label: '本月', state: 'unlimited' }] } });
  const tasks = [{ id: 't1', name: '在跑的', account: 'a', client: 'codex', category: 'dev', parent: 'w1', parentName: '主窗一', createdAt: now, status: { code: 'running', label: '在跑' } },
    { id: 't2', name: '排队的', account: 'a', client: 'codex', category: 'ui', parent: 'w1', parentName: '主窗一', createdAt: now, status: { code: 'queued', label: '排队', held: '同一个目录有活在跑，在等「在跑的」结束' } }];
  const { board } = make(t, { options: [rich, unread], tasks });
  const got = await board.snapshot();
  const a = got.pool.find((p) => p.account === 'a');
  assert.deepEqual(a.windows.map((w) => [w.label, w.left, w.unlimited]), [['5 小时', 47, false], ['本周', 62, false], ['本月', null, true]]);
  assert.equal(a.running, 1);
  assert.equal(a.useFirst, true);
  const x = got.pool.find((p) => p.account === 'x');
  assert.deepEqual(x.windows, []);
  assert.match(x.quotaText, /读不到：线路没通/);
  assert.equal(x.available, false);
  // 实际情况按标签分开：dev 归其余，ui 归前端；排队的写明在等谁
  const { other, ui } = got.live;
  assert.deepEqual(other.running.map((r) => r.name), ['在跑的']);
  assert.deepEqual(ui.queued.map((r) => r.waitingFor), ['同一个目录有活在跑，在等「在跑的」结束']);
  // 主窗清单带上现在有活的那个
  assert.deepEqual(got.windowList.map((w) => [w.id, w.name, w.own]), [['w1', '主窗一', false]]);
});

test('某个主窗自己的设置：存得下、读得回，现在会派给谁跟着它走；到期回全局', async (t) => {
  const { board } = make(t, { options: [option('a'), option('b')] });
  const first = await board.snapshot();
  const until = new Date(Date.now() + 3600_000).toISOString();
  board.save({ rev: first.rev, board: doc({ other: flow('a') }, { windows: { w1: { name: '主窗一', until, lanes: { other: flow('b') }, relay: { startBelow: 20, backgroundBelow: 0 } },
    w9: { name: '过期的', until: new Date(Date.now() - 1000).toISOString(), lanes: { other: flow('b') } } } }) });
  const w1 = await board.snapshot({ window: 'w1' });
  assert.deepEqual(picked(w1, 'other'), ['b']);
  assert.deepEqual(w1.windows.w1, { name: '主窗一', until, lanes: { other: { steps: [{ ais: [{ account: 'b', minWeekly: 0, levels: ['easy', 'normal', 'hard'], max: 0 }] }] } }, relay: { startBelow: 20, backgroundBelow: 0 } });
  assert.deepEqual(picked(await board.snapshot({ window: 'w9' }), 'other'), ['a'], '到期回全局');
  assert.deepEqual(w1.windowList.map((w) => [w.id, w.own]), [['w1', true]], '设置过期的那个不再列，它已经跟全局了');
});

test('「谁来派」只列开着的窗口，加上设置没过期的；读不到窗口清单就照原来的列（返工二 5）', async (t) => {
  const { board } = make(t);
  const now = Date.now();
  const tasks = [{ parent: 'open-1', parentName: '开着的', createdAt: now }, { parent: 'closed-1', parentName: '已经关了的', createdAt: now - 1000 }];
  const saved = { 'own-1': { name: '有设置没过期', until: new Date(now + 3600_000).toISOString() },
    'own-9': { name: '设置过期了', until: new Date(now - 1000).toISOString() } };
  const ids = (live) => board.windowList(tasks, saved, live, now).map((w) => w.id).sort();
  assert.deepEqual(ids(new Set(['open-1'])), ['open-1', 'own-1']);
  assert.deepEqual(ids(null), ['closed-1', 'open-1', 'own-1'], '读不到窗口清单时照原来的做法，别变成空的');
  // 一直有效的那种照样列
  assert.deepEqual(board.windowList([], { 'own-x': { name: '一直', until: null } }, new Set(), now).map((w) => w.id), ['own-x']);
});

test('跳过的号写为什么：条件、点名才用、停用都用调度那一份的说法', async (t) => {
  const low = option('low', { quota: { state: 'ok', observedAt: Date.now(), windows: [{ key: 'week', label: '本周', state: 'known', remainingPercent: 12, resetsAt: Date.now() + 86400_000 }] } });
  const named = option('named', { permission: 'named', needsUserQuote: true });
  const off = option('off', { permission: 'off', available: false, blocked: '已停用' });
  const { board } = make(t, { options: [low, named, off, option('ok')] });
  const first = await board.snapshot();
  board.save({ rev: first.rev, board: doc({ other: { steps: [[{ account: 'low', minWeekly: 50 }], [{ account: 'named' }, { account: 'off' }], [{ account: 'ok', levels: ['hard'] }]].map((ais) => ({ ais })) } }) });
  const got = await board.snapshot();
  const why = (id) => got.advice.other.normal.skipped.find((s) => s.account === id).why;
  assert.match(why('low'), /只剩 12%，不到你设的 50%/);
  assert.match(why('named'), /点名才用/);
  assert.match(why('off'), /停用/);
  assert.match(why('ok'), /只接难的活/);
  assert.deepEqual(got.advice.other.hard.list.map((x) => x.account), ['ok'], '难的活它接');
});
