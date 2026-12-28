// 选号只有一份：额度怎么读、能不能派、同家怎么排、定哪个号。后台、独立窗口、交接换号都用它。
import test from 'node:test';
import assert from 'node:assert/strict';
import { avoided, canAutoPick, chooseAccount, createQuotaBook, judgeAccounts, permitsNeeded, quotaHint, quotaLine, quotaOf, rankAccounts, Rejected, suggested, tieBreak, wasteNote } from '../src/selection.mjs';

const NOW = Date.parse('2026-12-24T09:23:00Z'), MINUTE = 60_000, HOUR = 60 * MINUTE;
const win = (label, remainingPercent, hours = 100) => ({ label, state: 'known', remainingPercent, resetsAt: NOW + hours * HOUR });
const ok = (windows, observedAt = NOW) => ({ status: 'ok', observedAt, windows });
const failed = (kind, text, last) => ({ status: 'error', failure: { kind, text }, windows: [], ...(last ? { last } : {}) });
const read = (row, more) => quotaOf(row, { now: NOW, ...more });
const account = (id, more = {}) => ({ id, client: 'codex', label: id, dispatch: 'auto', launcher: id, ...more });
const judge = (accounts, rows, more = {}) => judgeAccounts(accounts, { now: NOW, data: 'X:/no-such-data', quota: (id) => read(rows[id]), ...more })
  .map((o) => ({ ...o, models: [{ model: 'big', efforts: ['low', 'high'] }] }));
const want = { client: 'codex', model: 'big', effort: 'high' };
const reject = (fn, code, text) => assert.throws(fn, (e) => e instanceof Rejected && e.code === code && text.test(e.message), code);

test('12-24 的「未知」：线路没查成，名单写明为什么、上次读到多少', () => {
  const last = (minutes) => ({ observedAt: NOW - minutes * MINUTE, windows: [win('5 小时', 41, 3), win('周', 62)] });
  // 十分钟内的读数继续算数：能挑、能判跳过，名单标清是几分钟前的
  const recent = read(failed('line_unknown', '线路检查没回音', last(5)));
  assert.deepEqual([recent.state, recent.recent], ['ok', true]);
  assert.equal(quotaLine(recent, NOW), '5 小时剩 41%（3 小时后重置），周剩 62%（4 天后重置）（5 分钟前的读数，这次没读到：线路检查没回音）');
  assert.match(quotaHint(read(failed('line_unknown', '线路检查没回音', { observedAt: NOW - 5 * MINUTE, windows: [win('周', 4)] })), NOW).skip, /只剩 4%/);
  // 更早的只给人看，不参与判断
  const old = read(failed('timeout', '查询超时', last(180)));
  assert.equal(old.state, 'unknown');
  assert.match(quotaLine(old, NOW), /^读不到：查询超时；3 小时前读到 5 小时剩 41%.*只供参考$/);
  assert.deepEqual(quotaHint(old, NOW), {});
  assert.equal(quotaLine(read(failed('timeout', '查询超时')), NOW), '读不到：查询超时');
  assert.equal(quotaLine(read(undefined), NOW), '读不到：没有额度记录');
});

test('结果文件这一下读不开：用上一次读成功的并写明，不说成没有记录', () => {
  let text = JSON.stringify({ accounts: { a: ok([win('周', 50)]) } });
  const book = createQuotaBook('fixture', { read: () => { if (text instanceof Error) throw text; return text; } });
  assert.equal(book(NOW).problem, null);
  text = '{"accounts":{"a"';
  const torn = book(NOW + 3 * MINUTE);
  assert.match(torn.problem, /读不开（.*用的是3 分钟前读到的/);
  const quota = quotaOf(torn.accounts.a, { now: NOW + 3 * MINUTE, problem: torn.problem });
  assert.equal(quota.state, 'ok');
  assert.match(quotaLine(quota, NOW + 3 * MINUTE), /剩 50%.*额度结果文件这一下读不开/);
  text = Object.assign(Error('busy'), { code: 'EBUSY' });
  assert.match(createQuotaBook('fixture', { read: () => { throw text; } })(NOW).problem, /读不开（EBUSY）/);
  text = Object.assign(Error('none'), { code: 'ENOENT' });
  assert.deepEqual(createQuotaBook('fixture', { read: () => { throw text; } })(NOW), { accounts: null, problem: '还没有额度结果文件' });
});

test('低额度只有一条规则：快用完又不会马上重置的跳过；两小时内重置的照派并写明', () => {
  // 以前 5 小时额度低于 10% 一律拒，名单上却不标
  for (const [windows, skipped] of [[[win('5 小时', 5, 3)], true], [[win('5 小时', 5, 1)], false], [[win('5 小时', 80, 3), win('周', 9)], true],
    [[win('5 小时', 80, 3), win('周', 9, 1.5)], false], [[win('5 小时', 11, 3)], false]]) {
    const quota = read(ok(windows)), hint = quotaHint(quota, NOW), [option] = judge([account('a')], { a: ok(windows) });
    assert.equal(Boolean(hint.skip), skipped, JSON.stringify(windows));
    // 名单上标了跳过，派的时候就不给；没标的就给
    assert.equal(canAutoPick(option), !skipped);
    if (skipped) reject(() => chooseAccount([option], want), 'QUOTA', /低额度，默认不派/);
    else assert.equal(chooseAccount([option], want).account, 'a');
  }
  const [soon] = judge([account('a')], { a: ok([win('5 小时', 5, 1)]) });
  assert.match(soon.hint.caution, /余额低（剩 5%），快重置（1 小时后重置），可能中途用完/);
  assert.match(chooseAccount([soon], want).caution, /^a 5 小时额度余额低/);
  // 过了重置点的旧读数不作数
  assert.deepEqual(quotaHint(read(ok([win('5 小时', 5, -1)])), NOW), {});
});

test('周额度重置前用不完的先派：剩得少也算，盖过低额度跳过；5 小时额度见底照旧跳过', () => {
  const hint = (rows, more) => quotaHint({ windows: rows }, NOW, more);
  // 用户举的那次：本周剩 12%，4 小时后重置，一小时大约用 2%，用不完
  assert.deepEqual(hint([win('本周', 12, 4)]), { use_first: '本周额度剩 12%，4 小时后重置，重置前用不完，先用它' });
  assert.deepEqual(hint([win('本周', 12, 10)]), {}, '10 小时用得完，不标');
  assert.deepEqual(Object.keys(hint([win('本周', 8, 3.5)])), ['use_first'], '剩不到 10% 也不跳过，也不说中途会用完');
  assert.match(hint([win('本周', 8, 5)]).skip, /只剩 8%/);
  assert.deepEqual(Object.keys(hint([win('本周', 3, 1)])), ['use_first']);
  assert.deepEqual(Object.keys(hint([win('本周', 2, 0.5)])), ['caution'], '只剩 3% 以下不算用不完');
  assert.deepEqual(hint([win('本周', 40, 25)]), {}, '一天以外重置的不标');
  assert.ok(hint([win('本周', 30, 23)]).use_first, '原来那条留着');
  // 5 小时额度自己快见底又不会马上重置：跳过；月额度不套新算法
  assert.match(hint([win('5 小时', 5, 3), win('本周', 12, 4)]).skip, /5 小时额度只剩 5%/);
  assert.deepEqual(hint([win('本月', 12, 4)]), {});
  assert.match(hint([win('本月', 8, 3.5)]).skip, /本月额度只剩 8%/);
  // 一小时用多少能改
  assert.deepEqual(hint([win('本周', 12, 4)], { weeklyPerHour: 4 }), {});
  const [slow, fast] = [1, 4].map((weeklyPerHour) => judge([account('a')], { a: ok([win('本周', 8, 3.5)]) }, { weeklyPerHour })[0]);
  assert.deepEqual([canAutoPick(slow), canAutoPick(fast)], [true, false]);
  assert.equal(wasteNote({ account: 'a', hint: hint([win('本周', 12, 4)]) }), 'a 本周额度剩 12%，4 小时后重置，不用就浪费了');
  assert.equal(wasteNote({ account: 'a', hint: {} }), null);
  // 太旧的读数不标先派，低额度照旧跳过；读不到的什么都不标
  assert.deepEqual(quotaHint(read(ok([win('本周', 12, 4)], NOW - 40 * MINUTE)), NOW), {});
  assert.match(quotaHint(read(ok([win('本周', 8, 3.5)], NOW - 40 * MINUTE)), NOW).skip, /只剩 8%/);
  assert.deepEqual(quotaHint(read(undefined), NOW), {});
});

test('不能派的说出哪一条：停用、暂停、用完、线路没通；后台照样能排队等线路', () => {
  const rows = { a: ok([win('周', 0)]), b: failed('line', '线路没通') };
  const state = (accounts, more) => judge(accounts, rows, more).map((o) => o.blocked);
  assert.deepEqual(state([account('a'), account('x', { dispatch: 'off' }), account('b')]), ['周额度用完', '已停用', null]);
  assert.deepEqual(state([account('b')], { needLine: true }), ['线路没通：线路没通']);
  assert.deepEqual(state([account('b')], { paused: { b: '登录掉了' } }), ['暂停派活：登录掉了']);
  assert.deepEqual(state([account('b'), account('x', { dispatch: 'off' })], { unloaded: () => '底座没换好' }), ['底座没换好', '已停用']);
  reject(() => chooseAccount(judge([account('a')], rows), want), 'UNAVAILABLE', /a：周额度用完/);
});

test('点名才用的要原话，公司号要确认，低额度的要单次放行；放行只认那个号和型号', () => {
  const rows = { a: ok([win('周', 50)]), n: ok([win('周', 50)]), c: ok([win('周', 50)]), low: ok([win('周', 4)]) };
  const options = judge([account('a'), account('n', { dispatch: 'named' }), account('c', { dispatch: 'named', confirmRule: 'x' }), account('low')], rows);
  const go = (more, deps) => chooseAccount(options, { ...want, ...more }, deps).account;
  reject(() => go({ account: 'n' }), 'NAMED', /用户原话/);
  assert.equal(go({ account: 'n', userQuote: '用 n' }), 'n');
  reject(() => go({ account: 'c', userQuote: '用 c' }), 'CONFIRM', /company_confirmed:true/);
  assert.equal(go({ account: 'c', userQuote: '用 c', companyConfirmed: true }), 'c');
  assert.equal(go({ account: 'c', userQuote: '用 c' }, { companyFallback: () => true }), 'c', '拒绝后换人，公司号免确认');
  const named = { account: 'low', chosenBy: 'user', allowSkip: true, userQuote: '用 low' }, permit = { account: 'low', model: 'big', quote: '用 low' };
  reject(() => go({ account: 'low', userQuote: '用 low' }), 'QUOTA', /allow_skip:true/);
  assert.equal(go(named, { permit }), 'low');
  for (const [more, given] of [[{}, null], [{ chosenBy: 'main' }, permit], [{ allowSkip: false }, permit], [{}, { ...permit, model: 'other' }], [{}, { ...permit, account: 'a' }]])
    reject(() => go({ ...named, ...more }, { permit: given }), 'QUOTA', /低额度/);
  // 用完的放行也没用
  reject(() => chooseAccount(judge([account('low')], { low: ok([win('周', 0)]) }), { ...want, ...named }, { permit }), 'UNAVAILABLE', /用完/);
});

test('同家几个号：最紧的周期剩得多的在前，读不到的排最后', () => {
  const rows = { a: ok([win('5 小时', 90, 3), win('周', 20)]), b: ok([win('5 小时', 40, 3), win('周', 45)]), c: failed('timeout', '超时'), d: ok([win('周', 70)]) };
  assert.deepEqual(rankAccounts(judge(['c', 'a', 'b', 'd'].map((id) => account(id)), rows)).map((o) => o.account), ['d', 'b', 'a', 'c']);
});

test('读成功过但太旧的读数按未知算：排最后、不能换过去；用完和低额度认到重置为止', () => {
  const at = (minutes) => NOW - minutes * MINUTE, wide = [win('5 小时', 90, 3), win('周', 80)];
  const fresh = read(ok(wide, at(29)));
  assert.deepEqual([fresh.state, fresh.stale], ['ok', undefined]);
  assert.match(quotaLine(fresh, NOW), /周剩 80%（4 天后重置）（29 分钟前的读数）$/, '每个号都写是多久前读的');
  const old = read(ok(wide, at(180)));
  assert.deepEqual([old.state, old.stale, old.windows], ['unknown', true, []]);
  assert.match(quotaLine(old, NOW), /^读数太旧，是3 小时前的，按未知算；当时5 小时剩 90%.*只供参考$/);
  assert.equal(read(ok(wide, at(29)), { staleMs: 20 * MINUTE }).state, 'unknown', '多久算旧能改');
  // 旧读数再高也排在新读数后面，但照样能派
  const options = judge([account('old'), account('new')], { old: ok(wide, at(180)), new: ok([win('周', 30)]) });
  assert.deepEqual(rankAccounts(options).map((o) => o.account), ['new', 'old']);
  assert.equal(chooseAccount(options.slice(0, 1), want).account, 'old');
  assert.deepEqual(quotaHint(old, NOW), {}, '旧读数不说「先派」');
  // 没重置之前额度只会更少：旧读数说不够就是不够，过了重置点才放开
  const [low] = judge([account('a')], { a: ok([win('周', 4)], at(180)) });
  assert.match(low.hint.skip, /周额度只剩 4%（3 小时前的读数），同类里跳过/);
  reject(() => chooseAccount([low], want), 'QUOTA', /低额度/);
  const [empty] = judge([account('a')], { a: ok([win('周', 0)], at(180)) });
  assert.match(empty.blocked, /周额度用完（3 小时前的读数）/);
  assert.equal(judge([account('a')], { a: ok([win('周', 0, -1)], at(180)) })[0].blocked, null);
});

test('低额度单次放行：号本来就能派时不要授权，回执说没占用', () => {
  const options = judge([account('a'), account('low')], { a: ok([win('周', 50)]), low: ok([win('周', 4)]) }).map((o) => ({ ...o, models: [{ model: 'big', efforts: ['low', 'high'], grade: { grade: 'hard', listed: true } }] }));
  const need = (more) => { const w = { ...want, difficulty: 'hard', chosenBy: 'user', userQuote: '用它', allowSkip: true, ...more }; return permitsNeeded((permit) => chooseAccount(options, w, { permit }), w); };
  assert.deepEqual(need({ account: 'a' }), { misfit: false, skip: false });
  assert.deepEqual(need({ account: 'low' }), { misfit: false, skip: true });
  assert.deepEqual(need({ account: 'low', allowSkip: undefined }), { misfit: false, skip: false });
  // 两样都卡住的，两样都要；只卡难度的不算用了低额度那份
  assert.deepEqual(need({ account: 'low', difficulty: 'normal', allowMisfit: true }), { misfit: true, skip: true });
  assert.deepEqual(need({ account: 'a', difficulty: 'normal', allowMisfit: true }), { misfit: true, skip: false });
  const done = chooseAccount(options, { ...want, account: 'a', chosenBy: 'user', allowSkip: true, userQuote: '用 a' });
  assert.equal(done.skipAuthorization, null);
  assert.match(done.unused, /本来就能派，allow_skip 没用上，没占用那句原话/);
});

test('配置里写了不派的型号：建议选谁的地方不列，主窗自己写的退回，点名要用的才派', () => {
  assert.deepEqual([avoided('codex', 'Old-1', { codex: '^old-' }), avoided('codex', 'big', { codex: '^old-' }), avoided('kimi', 'old-1', { codex: '^old-' }), avoided('codex', 'old-1')], [true, false, false, false]);
  const fast = { grade: 'fast', listed: true }, options = judge([account('a'), account('b')], { a: ok([win('周', 50)]), b: ok([win('周', 50)]) })
    .map((o) => ({ ...o, models: [{ model: 'old', efforts: ['low'], grade: fast, avoid: true }, ...(o.account === 'a' ? [{ model: 'new', efforts: ['low'], grade: fast }, { model: 'top', efforts: ['high'], grade: { grade: 'hard', listed: true } }] : [])] }));
  const listed = (rows) => rows.map((o) => [o.account, o.models.map((m) => m.model)]);
  // 型号全不派的号留一行说明原因
  assert.deepEqual(listed(suggested(options)), [['a', ['new', 'top']], ['b', []]]);
  assert.deepEqual(suggested(options).map((o) => o.blocked), [null, '它的型号都在不派名单里，用户点名才用']);
  assert.equal(suggested(options.map((o) => ({ ...o, available: false, blocked: '周额度用完' })))[1].blocked, '周额度用完', '本来就不能派的说原来的原因');
  const given = (more) => { try { chooseAccount(options, { ...want, ...more }); } catch (e) { return [e.code, listed(e.options)]; } return assert.fail('应当被拒'); };
  assert.deepEqual(given({ model: '没有' }), ['MODEL', [['a', ['new', 'top']]]]);
  assert.deepEqual(given({ model: 'top', difficulty: 'easy' }), ['MISFIT', [['a', ['new']]]]);
  // 主窗自己写的退回，用户点名、原话核过的才派；自动换号不带 chosenBy，不重新判
  const old = { ...want, model: 'old', effort: 'low' };
  for (const more of [{ chosenBy: 'main' }, { chosenBy: 'user', userQuote: '用 old' }]) reject(() => chooseAccount(options, { ...old, ...more }), 'AVOID', /old 在不派的型号名单里.*user_quote.*chosen_by:user/);
  assert.match(chooseAccount(options, { ...old, chosenBy: 'user', userQuote: '用 old' }, { named: true }).avoided, /这次按用户点名派/);
  const auto = chooseAccount(options, old); assert.deepEqual([auto.model, auto.avoided], ['old', undefined]);
});

test('一家的型号全在不派名单里：比额度不回它，全都这样就说没有', () => {
  const options = judge([account('a'), account('k', { client: 'kimi' })], { a: ok([win('周', 90)]), k: ok([win('周', 30)]) });
  const avoid = (...ids) => options.map((o) => ids.includes(o.account) ? { ...o, models: o.models.map((m) => ({ ...m, avoid: true })) } : o);
  assert.equal(tieBreak(options, ['codex', 'kimi']).account, 'a');
  assert.equal(tieBreak(avoid('a'), ['codex', 'kimi']).account, 'k');
  assert.equal(tieBreak(avoid('a', 'k'), ['codex', 'kimi']).account, null);
});

test('没读到重置时间的旧读数：低额度、用完只认满这个周期的长度，过了按未知算', () => {
  const one = (key, label, left, hours) => judge([account('a')], { a: ok([{ key, label, state: 'known', remainingPercent: left, resetsAt: null }], NOW - hours * HOUR) })[0];
  for (const [key, label, period] of [['five_hour', '5 小时', 5], ['week', '本周', 168], ['month', '本月', 744]]) {
    assert.match(one(key, label, 4, period - 1).hint.skip, /只剩 4%/, key); assert.match(one(key, label, 0, period - 1).blocked, /额度用完/, key);
    const low = one(key, label, 4, period), empty = one(key, label, 0, period);
    assert.deepEqual([low.hint, low.quota.state, empty.blocked, empty.quota.state], [{}, 'unknown', null, 'unknown'], key);
  }
});

test('几家同等合适：能自动挑、读得到额度的里面剩得最多的；都没有就说没有', () => {
  const rows = { a: ok([win('周', 20)]), k: ok([win('周', 45)]), z: ok([win('周', 99)]), old: ok([win('周', 98)], NOW - 3 * HOUR) };
  const options = judge([account('a'), account('k', { client: 'kimi' }), account('z', { client: 'agy' }), account('old', { client: 'kimi' })], rows);
  assert.equal(tieBreak(options, ['codex', 'kimi']).account, 'k');
  assert.equal(tieBreak(judge([account('a')], { a: failed('timeout', '超时') }), ['codex']).account, null);
});
