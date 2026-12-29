// 流程图的纯算：挪步骤、落点、箭头上写什么、标签名字能不能用、贴边滚多快。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { LANE_LIMITS } from '../../src/dispatch-board.mjs';
import { readUi } from './pages.mjs';

const context = { window: {} };
for (const name of ['board-steps.js', 'board-drag.js']) runInNewContext(readUi(name), context);
const S = context.window.BoardSteps, { edgeSpeed } = context.window.BoardDrag;
const ALL = ['easy', 'normal', 'hard'];
const ai = (account, extra = {}) => ({ account, minWeekly: 0, levels: ALL, max: 0, ...extra });
/** 'a > b+c' 写成步骤，和反过来。 */
const steps = (text) => text ? text.split(' > ').map((s) => ({ ais: s.split('+').map((a) => ai(a)) })) : [];
const text = (list) => list && [...list].map((s) => [...s.ais].map((a) => a.account).join('+')).join(' > ');
const place = (from, account, to) => text(S.place(steps(from), ai(account), to));

test('放到箭头上单独成一步，放到节点上并行，拖出去就没了', () => {
  assert.equal(place('a > b', 'x', { at: 0 }), 'x > a > b');
  assert.equal(place('a > b', 'x', { at: 1 }), 'a > x > b');
  assert.equal(place('a > b', 'x', { at: 2 }), 'a > b > x');
  assert.equal(place('', 'x', { at: 0 }), 'x');
  assert.equal(place('a > b', 'x', { with: 1 }), 'a > b+x');
  assert.equal(place('a+b > c', 'a', null), 'b > c');
  assert.equal(place('a > b', 'a', null), 'b', '挪空的那一步跟着没了');
});

test('图里已经有它就只是挪位置，位置按挪之前的图数', () => {
  assert.equal(place('a > b > c', 'a', { at: 2 }), 'b > a > c');
  assert.equal(place('a > b > c', 'a', { at: 3 }), 'b > c > a');
  assert.equal(place('a > b > c', 'c', { at: 0 }), 'c > a > b');
  assert.equal(place('a > b > c', 'a', { with: 2 }), 'b > c+a');
  assert.equal(place('a+b > c', 'b', { at: 0 }), 'b > a > c');
  assert.equal(place('a+b > c', 'b', { at: 1 }), 'a > b > c', '从并行里拖出来单独一步');
  assert.equal(place('a+b > c', 'b', { with: 0 }), 'a+b > c');
  for (const at of [1, 2]) assert.equal(place('a > b > c', 'b', { at }), 'a > b > c', '放回自己前后，等于没动');
});

test('设过的条件跟着走，原来那份不被改动', () => {
  const before = [{ ais: [ai('a', { minWeekly: 40, levels: ['hard'], max: 2 })] }, { ais: [ai('b')] }], kept = JSON.stringify(before);
  const after = S.place(before, S.newAi('a'), { with: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(S.aiOf(after, 'a'))), ai('a', { minWeekly: 40, levels: ['hard'], max: 2 }));
  assert.equal(JSON.stringify(before), kept);
});

test('不拖也能做完：往前、往后挪整步，和上一步并行，单独成一步；做不了的回 null', () => {
  const act = (from, account, what) => text(S.act(steps(from), account, what));
  assert.equal(act('a > b > c', 'b', 'fore'), 'b > a > c');
  assert.equal(act('a > b+c > d', 'c', 'back'), 'a > d > b+c', '并行的一起走');
  assert.equal(act('a > b', 'b', 'join'), 'a+b');
  assert.equal(act('a+b > c', 'a', 'split'), 'b > a > c');
  assert.equal(act('a > b', 'a', 'out'), 'b');
  for (const [account, what] of [['a', 'fore'], ['b', 'back'], ['a', 'join'], ['a', 'split'], ['没有', 'out']]) assert.equal(act('a > b', account, what), null, what);
});

test('指着哪：框里是并行，别处就近插成一步；横排看左右，竖排看上下', () => {
  const box = (left, top, width = 100, height = 60) => ({ left, top, right: left + width, bottom: top + height });
  const spot = (rects, x, y, across) => ({ ...S.spotIn(rects, x, y, across) });
  const down = [box(100, 0), box(100, 100), box(100, 200)], across = [box(0, 50), box(200, 0, 100, 160), box(400, 50)];
  assert.deepEqual(spot(down, 150, 130, false), { with: 1 });
  assert.deepEqual(spot(down, 150, 80, false), { at: 1 });
  assert.deepEqual(spot(down, 10, 110, false), { at: 1 }, '框的旁边：在它中间以上就插它前面');
  assert.deepEqual(spot(down, 150, 900, false), { at: 3 });
  assert.deepEqual(spot(across, 250, 150, true), { with: 1 });
  assert.deepEqual(spot(across, 350, 20, true), { at: 2 });
  assert.deepEqual(spot(across, -5, 80, true), { at: 0 });
});

test('箭头上写这一步实际的条件', () => {
  const when = (...ais) => S.nextWhen({ ais }, 'normal');
  assert.equal(when(ai('a')), '无额度时跳过');
  assert.equal(when(ai('a', { minWeekly: 20 })), '周额度低于 20% 时跳过');
  assert.equal(when(ai('a', { max: 2 })), '无额度或运行满 2 个任务时跳过');
  assert.equal(when(ai('a'), ai('b')), '都无额度时跳过');
  assert.equal(when(ai('a', { minWeekly: 20 }), ai('b')), '均不可用时跳过');
  assert.equal(when(ai('a', { levels: ['hard'] })), '不接普通，跳过');
  assert.equal(when(ai('a', { levels: ['hard'], minWeekly: 50 }), ai('b')), '无额度时跳过', '这种难度本来就不接的不算');
  assert.equal(S.limits(ai('a')), '');
  assert.equal(S.limits(ai('a', { minWeekly: 20, levels: ['hard'], max: 2 })), '剩 20% 以上 · 只接难 · 最多 2 个');
});

test('标签的名字：上限和管家一样，重名、撞旧名字、撞编号都先挡住', () => {
  assert.deepEqual([S.NAME_MAX, S.NOTE_MAX, S.WAS_MAX, S.LANES_MAX], [LANE_LIMITS.name, LANE_LIMITS.note, LANE_LIMITS.was, LANE_LIMITS.lanes]);
  const lanes = [{ id: 'ui', name: '前端', note: '' }, { id: 'c-1', name: '写文档', note: '', was: ['文档'] }, { id: 'other', name: '其余的活', note: '' }];
  assert.equal(S.badLane(lanes, '出图', '封面'), '');
  assert.match(S.badLane(lanes, '  ', ''), /请输入名称/);
  assert.match(S.badLane(lanes, '一二三四五六七八九十一二三', ''), /12 字/);
  assert.match(S.badLane(lanes, '出图', '字'.repeat(61)), /60 字/);
  assert.match(S.badLane(lanes, ' 前 端 ', ''), /已存在同名类别「前端」/);
  assert.match(S.badLane(lanes, '文档', ''), /曾用过此名称/);
  // 内置编号不许别人用：标签删了、写成大写或带空格也一样；改的就是它自己可以
  for (const name of ['UI', ' reverse ', 'Other', 'o t h e r']) {
    assert.match(S.badLane(lanes, name, ''), /内置代号/, name);
    assert.match(S.badLane(lanes, name, '', 'c-1'), /内置代号/, name);
  }
  assert.equal(S.badLane(lanes, 'UI', '', 'ui'), '');
  assert.equal(S.badLane(lanes, '文档', '', 'c-1'), '', '改回自己的旧名字可以');
  assert.match(S.badLane(Array.from({ length: 12 }, (_, i) => ({ id: 'c-' + i, name: '类' + i })), '再来', ''), /最多 12 个/);
});

test('新建排在「其余的活」前面；改名留下旧名字，最多五个，改回去就不算旧名字', () => {
  const lanes = [{ id: 'ui', name: '前端', note: '' }, { id: 'other', name: '其余的活', note: '杂的' }];
  let next = S.addLane(lanes, 'c-1', ' 写文档 ', ' 教程 ');
  assert.deepEqual([...next].map((l) => l.id), ['ui', 'c-1', 'other']);
  assert.deepEqual({ ...next[1] }, { id: 'c-1', name: '写文档', note: '教程' });
  next = S.editLane(next, 'c-1', '文档', '教程');
  assert.deepEqual([...next[1].was], ['写文档']);
  next = S.editLane(next, 'c-1', '写文档', '教程');
  assert.deepEqual([...next[1].was], ['文档']);
  for (const name of ['甲', '乙', '丙', '丁', '戊', '己']) next = S.editLane(next, 'c-1', name, '');
  assert.deepEqual([...next[1].was], ['甲', '乙', '丙', '丁', '戊']);
  const other = S.editLane(lanes, 'other', '改名', '说明能改')[1];
  assert.deepEqual([other.name, other.note, other.was], ['其余的活', '说明能改', undefined]);
});

test('贴边滚：中间不滚，越贴边越快，出了边按最快；看得见的地方很矮时边缘跟着变窄', () => {
  assert.equal(edgeSpeed(400, 100, 700), 0);
  assert.ok(edgeSpeed(650, 100, 700) > 0 && edgeSpeed(150, 100, 700) < 0);
  assert.ok(edgeSpeed(690, 100, 700) > edgeSpeed(660, 100, 700));
  assert.equal(edgeSpeed(900, 100, 700), edgeSpeed(700, 100, 700));
  assert.equal(edgeSpeed(0, 100, 700), -edgeSpeed(900, 100, 700));
  assert.equal(edgeSpeed(150, 100, 200), 0, '只有 100 高，正中间不滚');
});
