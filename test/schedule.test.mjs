import assert from 'node:assert/strict';
import test from 'node:test';
import { modeAt, nextChange, scheduleProblems, scheduleText } from '../src/schedule.mjs';

const at = (s) => Date.parse(s.replace(' ', 'T') + ':00+08:00');
const of = (rules, otherwise = 'auto') => ({ dispatch: 'named', schedule: { rules, otherwise } });
// 2026-12-17 是周四

test('白天时段：含开始不含结束，只在写的那几天', () => {
  const a = of([{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00', mode: 'off' }]);
  for (const [when, mode] of [['2026-12-17 08:59', 'auto'], ['2026-12-17 09:00', 'off'], ['2026-12-17 17:59', 'off'], ['2026-12-17 18:00', 'auto'], ['2026-12-19 12:00', 'auto']])
    assert.equal(modeAt(a, at(when)), mode, when);
  assert.equal(nextChange(a, at('2026-12-18 18:30')), at('2026-12-21 09:00'));
});
test('跨夜算开始那天的，周日接到周一', () => {
  const a = of([{ days: [5, 7], from: '22:00', to: '08:00', mode: 'named' }]);
  for (const [when, mode] of [['2026-12-18 21:59', 'auto'], ['2026-12-18 22:00', 'named'], ['2026-12-19 07:59', 'named'], ['2026-12-19 08:00', 'auto'], ['2026-12-19 23:00', 'auto'], ['2026-12-21 07:00', 'named'], ['2026-12-18 07:00', 'auto']])
    assert.equal(modeAt(a, at(when)), mode, when);
});
test('有期限的到点失效；前面的规则先算；到 24:00', () => {
  const a = of([{ end: '2026-12-20 00:00', mode: 'off' }, { from: '20:00', to: '24:00', mode: 'named' }]);
  for (const [when, mode] of [['2026-12-19 23:59', 'off'], ['2026-12-20 00:00', 'auto'], ['2026-12-20 23:59', 'named'], ['2026-12-21 00:00', 'auto']])
    assert.equal(modeAt(a, at(when)), mode, when);
  assert.equal(nextChange(of([{ end: '2027-03-01 00:00', mode: 'off' }]), at('2026-12-17 12:00')), null);
});
test('没设规则就是登记的那一档', () => {
  assert.equal(modeAt({ dispatch: 'named' }), 'named'); assert.equal(modeAt(null), undefined); assert.equal(nextChange({ dispatch: 'auto' }), null);
});
test('说明说人话', () => {
  assert.equal(scheduleText({ rules: [{ days: [5, 6], mode: 'auto' }], otherwise: 'named' }), '周五、周六 自动；其他时间点名才用');
  assert.equal(scheduleText({ rules: [{ from: '22:00', to: '08:00', mode: 'off' }, { end: '2026-12-20 00:00', mode: 'named' }], otherwise: 'auto' }), '每天 22:00–次日 08:00 停用；2026-12-20 00:00 之前 点名才用；其他时间自动');
});
test('写错的都挑出来', () => {
  const ok = { days: [1], mode: 'off' };
  assert.deepEqual(scheduleProblems({ rules: [ok], otherwise: 'auto' }), []);
  for (const bad of [null, [], { rules: [], otherwise: 'auto' }, { rules: [ok] }, { rules: [{ ...ok, days: [0] }], otherwise: 'auto' }, { rules: [{ ...ok, days: [1, 1] }], otherwise: 'auto' },
    { rules: [{ ...ok, from: '09:00' }], otherwise: 'auto' }, { rules: [{ ...ok, from: '9:00', to: '10:00' }], otherwise: 'auto' }, { rules: [{ ...ok, from: '09:00', to: '09:00' }], otherwise: 'auto' },
    { rules: [{ ...ok, from: '09:00', to: '24:30' }], otherwise: 'auto' }, { rules: [{ ...ok, end: '2026-02-30 00:00' }], otherwise: 'auto' }, { rules: [{ ...ok, start: '2026-12-20 00:00', end: '2026-12-19 00:00' }], otherwise: 'auto' },
    { rules: [{ mode: 'off' }], otherwise: 'auto' }, { rules: [{ ...ok, hour: 3 }], otherwise: 'auto' }, { rules: [{ ...ok, mode: 'x' }], otherwise: 'auto' }])
    assert.ok(scheduleProblems(bad).length, JSON.stringify(bad));
});
