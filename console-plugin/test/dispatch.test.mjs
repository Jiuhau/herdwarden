// 派活页的账号行：调度给了提示就带上，没给时和以前一样。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as selection from '../../src/selection.mjs';
import * as difficulty from '../../src/difficulty.mjs';
import { Dispatch } from '../app/dispatch.mjs';

test('没同意多账号的那个号带一句提示，其余账号行不多出字段', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-page-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'accounts.json');
  fs.writeFileSync(registry, JSON.stringify({ clients: [{ id: 'codex', label: 'Codex', capabilities: { dispatch: true } }],
    accounts: ['one', 'two'].map((id) => ({ id, client: 'codex', label: id, dispatch: 'auto', launcher: 'x' })) }));
  const option = (account, extra) => ({ account, permission: 'auto', available: true, blocked: null, needsCompanyConfirm: false, quota: { state: 'ok', windows: [] }, hint: {}, models: [], ...extra });
  const page = (notice) => new Dispatch({ registry, selection }, { call: async () => [option('one'), option('two', notice && { permission: 'named', notice })] }).choices();
  const before = (await page()).accounts, held = (await page('怎么同意')).accounts;
  assert.ok(before.every((a) => !('notice' in a)));
  assert.deepEqual(held[0], before[0]);
  const { autoPick, ...rest } = before[1];
  assert.equal(autoPick, true);
  assert.deepEqual(held[1], { ...rest, mode: 'named', notice: '怎么同意' });
});

test('低额度、优先、读不到额度：照管家名单标，页面接口不另设下限', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-marks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'accounts.json');
  const ids = ['low', 'soon', 'unread', 'old-daemon', 'stale'];
  fs.writeFileSync(registry, JSON.stringify({ clients: [{ id: 'codex', label: 'Codex', capabilities: { dispatch: true } }],
    accounts: ids.map((id) => ({ id, client: 'codex', label: id, dispatch: 'auto', launcher: 'x' })) }));
  const now = Date.now(), HOUR = 3600_000;
  const window = (remainingPercent, hours) => ({ label: '5 小时', state: 'known', remainingPercent, resetsAt: now + hours * HOUR });
  const option = (account, quota, extra = {}) => ({ account, permission: 'auto', available: true, blocked: null, needsCompanyConfirm: false, quota, hint: selection.quotaHint(quota, now), models: [], ...extra });
  const options = [
    option('low', { state: 'ok', windows: [window(6, 4)] }),
    option('soon', { state: 'ok', windows: [window(6, 1)] }),
    option('unread', { state: 'unknown', reason: '线路没通', windows: [], last: { observedAt: now - HOUR, windows: [window(60, 2)] } }),
    option('old-daemon', { state: 'ok', windows: [window(6, 4)] }, { hint: undefined }),
    option('stale', selection.quotaOf({ status: 'ok', observedAt: now - 3 * HOUR, windows: [window(80, 2)] }, { now })),
  ];
  const dispatch = new Dispatch({ registry, selection }, { call: async () => options });
  const [low, soon, unread, old, stale] = (await dispatch.choices()).accounts;
  assert.match(low.hint.skip, /只剩 6%，同类里跳过/);
  assert.ok(!low.autoPick);
  assert.match(soon.hint.caution, /可能中途用完/); // 不到 10% 但快重置：照派
  assert.equal(soon.autoPick, true);
  assert.match(unread.quotaText, /^读不到：线路没通；.*读到 5 小时剩 60%.*只供参考$/);
  assert.equal(unread.autoPick, true);
  assert.match(stale.quotaText, /^读数太旧，是3 小时前的，按未知算；当时5 小时剩 80%/);
  assert.ok(!('quotaText' in low) && !('hint' in unread));
  assert.deepEqual(old.hint, low.hint); // 调度还没重启、不带 hint 时现算
  assert.ok(!old.autoPick);
  const snapshot = await new Dispatch({ registry, selection, skillSections: [], rulesSection: '派活' }, { call: async (op) => (op === 'options' ? options : []) }).snapshot();
  assert.ok(!('minFiveHour' in snapshot));
});

test('难度表和型号的档：都照管家给的，页面接口不另存规则', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-difficulty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'accounts.json');
  fs.writeFileSync(registry, JSON.stringify({ clients: [{ id: 'codex', label: 'Codex', capabilities: { dispatch: true } }],
    accounts: [{ id: 'one', client: 'codex', label: 'one', dispatch: 'auto', launcher: 'x' }] }));
  const models = [{ model: 'big', efforts: ['high'], grade: { grade: 'hard', listed: true } }, { model: 'new', efforts: [], grade: { grade: 'daily', listed: false } }, { model: 'bare', efforts: [] }];
  const options = [{ account: 'one', permission: 'auto', available: true, blocked: null, needsCompanyConfirm: false, quota: { state: 'ok', windows: [] }, hint: {}, models }];
  const page = (rules) => new Dispatch({ registry, selection, difficulty: rules, skillSections: [], rulesSection: '派活' }, { call: async (op) => (op === 'options' ? options : []) }).snapshot();
  const { difficulty: table, accounts } = await page(difficulty);
  assert.deepEqual(accounts[0].models.map((m) => m.grade), ['攻坚', '没定档', undefined]);
  assert.deepEqual(table.levels.map((l) => [l.name, l.allowed]), [
    ['简单', ['日常档型号，不高于 medium', '快手档型号，不高于 medium']],
    ['普通', ['日常档型号，medium 以上']],
    ['难', ['攻坚档型号，medium 以上', '日常档型号，high 以上']],
  ]);
  assert.ok(table.levels.every((l) => l.what && difficulty.DIFFICULTY_HELP.includes(l.what)));
  assert.equal(table.notes.length, 2);
  // 说法从管家取，是给人看的那句，不是给 AI 的参数说明
  assert.equal(table.override, difficulty.MISFIT_PLAIN);
  assert.equal((await page(difficulty)).skipOverride, selection.SKIP_PLAIN);
  for (const text of [table.override, selection.SKIP_PLAIN]) assert.doesNotMatch(text, /allow_|user_quote|chosen_by|填 true/);
  // 管家改了放行，表跟着变
  const changed = await page({ ...difficulty, fittingEfforts: () => null, misfit: () => '不行' });
  assert.ok(changed.difficulty.levels.every((l) => !l.allowed.length));
  assert.deepEqual(changed.difficulty.notes, []);
});

test('没做好的活：每一轮返工和按难度的数都交给页面；返过工的什么原因都列，作废的不列', async () => {
  const sent = [];
  const round = (x) => ({ at: 5, via: 'resume', cause: 'unclear_task', causeLabel: '任务没写清', detail: '范围', ...x });
  const row = (name, x) => ({ name, createdAt: 1, client: 'codex', model: 'sol', effort: 'medium', category: 'dev', difficulty: 'hard', state: 'judged', cause: null, reworks: [], ...x });
  const rows = [row('能力不够没返过', { cause: 'ability' }), row('别的原因返过', { cause: 'unclear_task', reworks: [round(), round({ via: 'retry' })] }), row('返着还没结论', { state: 'pending', reworks: [round()] }),
    row('一次做成', {}), row('作废', { state: 'void', reworks: [round()] })];
  const page = (list) => new Dispatch({}, { call: async (op, args = {}) => { sent.push([op, args]); return op === 'outcomes' ? list : [{ rounds: 3, ...(args.byDifficulty ? { difficulty: 'hard' } : {}) }]; } }).outcomes();
  const out = await page(rows);
  assert.equal(out.state, 'ok');
  assert.deepEqual(out.stats, [{ rounds: 3 }]);
  assert.deepEqual(out.byDifficulty, [{ rounds: 3, difficulty: 'hard' }]);
  assert.deepEqual(sent, [['outcome-stats', {}], ['outcome-stats', { byDifficulty: true }], ['outcomes', { pending: true }]]);
  assert.deepEqual(out.items.map((i) => i.name), ['能力不够没返过', '别的原因返过', '返着还没结论']);
  assert.equal(out.items[1].difficulty, 'hard');
  assert.deepEqual(out.items[1].reworks, [{ at: 5, cause: 'unclear_task', causeLabel: '任务没写清', detail: '范围', retry: false }, { at: 5, cause: 'unclear_task', causeLabel: '任务没写清', detail: '范围', retry: true }]);
  // 旧调度不给每一轮：只列能力不够的，也不带这个字段
  const old = await page(rows.map(({ reworks, ...r }) => r));
  assert.deepEqual(old.items.map((i) => [i.name, 'reworks' in i]), [['能力不够没返过', false]]);
});

test('官方不提供剩余额度的账号在派活页显示统一说法，即使旧调度仍回没有额度记录', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-login-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'accounts.json');
  fs.writeFileSync(registry, JSON.stringify({
    clients: [{ id: 'pi', label: 'Pi', capabilities: { dispatch: true } }],
    accounts: [{ id: 'home-pi', client: 'pi', label: 'Pi', dispatch: 'named', launcher: 'x' }],
  }));
  const dispatch = new Dispatch({ registry, selection }, {
    call: async () => [{
      account: 'home-pi', permission: 'named', available: true, blocked: null, needsCompanyConfirm: false,
      quota: { state: 'unknown', reason: '没有额度记录', windows: [] }, hint: {}, models: [],
    }],
  });
  const [row] = (await dispatch.choices()).accounts;
  assert.equal(row.available, true);
  assert.equal(row.mode, 'named');
  assert.equal(row.quotaText, '官方不提供剩余额度');
});
