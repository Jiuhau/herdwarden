import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { Quota, cardsFor, formatForecast, formatResetRemaining, pendingAccounts, quotaNote, quotaView, readAccounts, statusCards } from '../app/quota.mjs';
import { loadSettings } from '../app/settings.mjs';
import { sandbox } from './helpers.mjs';
import { fakeHost, readUi } from './pages.mjs';
import { mergeQuotaAccounts } from '../../quota/lib/accounts.mjs';
import { readingKey } from '../../quota/lib/evidence.mjs';
import { dataPaths } from '../../quota/lib/state.mjs';
import { collectQuotas, refreshQuotas } from '../../quota/lib/quota.mjs';
import { createStoredQuotaReader } from '../../quota/lib/stored.mjs';

const now = new Date(2026, 11, 23, 12, 0);
const at = new Date(2026, 11, 23, 11, 5).getTime();
const agent = { key: 'a', account: 'a', tool: 'claude', source: 'claude-oauth-usage' };
const window = (label, resetsAt, remainingPercent = 40) => ({ label, state: 'known', remainingPercent, resetsAt });
const failed = (windows, extra = {}) => ({ quota: { status: 'unavailable', reason: '额度获取失败', windows: [],
  failure: { kind: 'rate_limit', text: '限流' }, ...(windows ? { last: { observedAt: at, windows } } : {}), ...extra } });

test('读不到时照画上次的百分比，小字写时间和原因', () => {
  const row = failed([window('5 小时', now.getTime() + 3600_000), window('本周', now.getTime() + 86400_000, 70)]);
  assert.deepEqual(quotaView(agent, row, null, now).cycles.map(c => c.percentText), ['剩余 40%', '剩余 70%']);
  assert.equal(quotaNote(agent, row, now), '上次 11:05 · 限流');
  assert.equal(statusCards([agent], { a: row }, { now })[0].quotaNote, '上次 11:05 · 限流');
});

test('过了重置时间的周期不显示旧值；全过了就只剩原因', () => {
  const one = failed([window('5 小时', now.getTime() - 1), window('本周', now.getTime() + 86400_000)]);
  assert.deepEqual(quotaView(agent, one, null, now).cycles.map(c => c.percentValue), [null, 40]);
  const all = failed([window('5 小时', now.getTime() - 1)]);
  assert.deepEqual(quotaView(agent, all, null, now), { kind: 'message', text: '暂不可获取' });
  assert.equal(quotaNote(agent, all, now), '限流');
});

test('没有旧读数时原因也看得到，不和上面的话重复', () => {
  assert.equal(quotaNote(agent, failed(null), now), '限流');
  const line = failed(null, { reason: '网络断开', failure: { kind: 'line', text: '网络断开' } });
  assert.equal(quotaNote(agent, line, now), '');
});

test('正常读数不显示更新来源提示', () => {
  const sources = ['claude-statusline', 'codex-statusline', 'agy-statusline', 'codex-rollout', 'claude-cli-usage'];
  for (const source of sources) {
    const row = { quota: { status: 'ok', source, observedAt: at,
      windows: [window('5 小时', now.getTime() + 3600_000)] } };
    assert.equal(quotaNote(agent, row, now), '', source);
    assert.equal(statusCards([agent], { a: row }, { now })[0].quotaNote, '', source);
  }
});

test('agy 两组各用自己的旧读数', () => {
  const group = (label, percent) => ({ label, windows: [window('本周', null, percent)] });
  const row = failed([], { last: { observedAt: at, windows: [], groups: [group('Gemini', 11), group('Claude / GPT', 22)] } });
  const agy = { ...agent, tool: 'agy' };
  assert.equal(quotaView(agy, row, null, now).cycles[0].percentValue, 11);
  assert.equal(quotaView(agy, row, 'Claude / GPT', now).cycles[0].percentValue, 22);
});

async function panel(t) {
  const { home, env } = await sandbox(t);
  delete env.AI_POOL_DIR;
  const settings = await loadSettings(env);
  // 已存的结果、账号和子进程入口全在临时目录。
  const directory = path.join(home, 'quota');
  fs.mkdirSync(directory);
  const registry = {
    clients: [{ id: 'kimi', label: 'Kimi' }],
    accounts: ['a', 'b'].map(id => ({ id, client: 'kimi', home: path.join(home, id), route: 'direct',
      quotaSource: 'kimi-usages', command: 'fake' }))
  };
  fs.writeFileSync(settings.registry, JSON.stringify(registry));
  const states = path.join(directory, 'quota-state.json');
  const accounts = mergeQuotaAccounts([], registry, directory);
  fs.writeFileSync(states, JSON.stringify({ accounts: Object.fromEntries(accounts.map(account =>
    [account.id, { key: readingKey({}, account, []) }])) }));
  const file = path.join(directory, 'quota-latest.json');
  const reading = percent => ({
    status: 'ok', source: 'kimi-usages', observedAt: Date.now(), reason: null,
    windows: [{ label: '5 小时', state: 'known', remainingPercent: percent, resetsAt: Date.now() + 60_000 }]
  });
  const seed = { schema: 1, accounts: { a: reading(30), b: reading(41) } };
  fs.writeFileSync(file, JSON.stringify(seed));
  return { settings, file, seed, reading, home, accounts, states, registry };
}
const percentages = q => q.snapshot().agents.map(card => card.quota.cycles?.[0]?.percentValue);

test('启动先显示存量，采集同步抛错时保留两行', async t => {
  const { settings, home } = await panel(t);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ unknownName: true }));
  const q = new Quota(settings, { collector: () => { throw Error('fake'); } });
  t.after(() => q.close());
  assert.deepEqual(percentages(q), [30, 41]);
  const done = q.refresh();
  assert.deepEqual(percentages(q), [30, 41]);
  assert.ok(q.snapshot().agents.every(card => card.refreshing));
  await done;
  assert.deepEqual(percentages(q), [30, 41]);
  assert.match(q.statusText(), /部分状态暂不可用.*unknownName/);
  assert.ok(q.snapshot().agents.every(card => !card.refreshing));
});

for (const stop of ['killed', 'partial']) {
  test('采集子进程 ' + stop + ' 时保留未更新的账号', async t => {
    const { settings, file, seed, reading } = await panel(t);
    const updated = reading(70);
    fs.writeFileSync(settings.quotaCli, `
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify({ ...seed, accounts: { ...seed.accounts, a: updated } }))});
      process.stdout.write(${JSON.stringify(JSON.stringify({ id: 'a', quota: updated }) + '\n')}, () => {
        if (${JSON.stringify(stop)} === 'killed') process.kill(process.pid, 'SIGKILL');
      });
    `);
    const q = new Quota(settings);
    t.after(() => q.close());
    await q.refresh();
    assert.deepEqual(percentages(q), [70, 41]);
    assert.match(q.statusText(), /部分状态暂不可用/);
  });
}

test('定时采集期间多次手点，结束后补一次强制采集', async t => {
  const { settings, file, seed, reading } = await panel(t);
  const calls = [], finish = [];
  const q = new Quota(settings, { collector: (_settings, _accounts, fresh, onRow) => {
    calls.push(fresh);
    fs.writeFileSync(file, JSON.stringify({ ...seed, accounts: { ...seed.accounts, a: reading(72) } }));
    // 显示读磁盘，采集消息只通知账号进度。
    onRow('a', { id: 'a', quota: reading(99) });
    return new Promise(resolve => finish.push(resolve));
  } });
  t.after(() => q.close());
  const done = q.refresh();
  assert.equal(q.refresh(true), done);
  assert.equal(q.refresh(true), done);
  assert.match(q.statusText(), /已排上/);
  await nextTurn();
  assert.deepEqual(calls, [false]);
  assert.deepEqual(percentages(q), [72, 41]);
  assert.deepEqual(q.snapshot().agents.map(card => Boolean(card.refreshing)), [false, true]);
  finish[0]();
  await nextTurn();
  assert.deepEqual(calls, [false, true]);
  q.refresh(true);
  finish[1]();
  await done;
  assert.deepEqual(calls, [false, true]);
});

test('结果损坏沿用上次读数，文件不存在才清空', async t => {
  const { settings, file, states, seed } = await panel(t);
  const q = new Quota(settings);
  t.after(() => q.close());
  assert.deepEqual(percentages(q), [30, 41]);
  fs.writeFileSync(file, '{broken');
  fs.writeFileSync(states, '{broken');
  assert.deepEqual(percentages(q), [30, 41]);
  assert.equal(q.snapshot().agents[0].quotaNote, '');
  fs.writeFileSync(file, JSON.stringify({ ...seed, accounts: { b: seed.accounts.b } }));
  assert.deepEqual(percentages(q), [undefined, 41]);
  fs.rmSync(file);
  assert.deepEqual(percentages(q), [undefined, undefined]);
});

test('换凭据和过期的额度保留旧数并标上次时间', async t => {
  const { settings, file, seed, accounts } = await panel(t);
  const q = new Quota(settings);
  t.after(() => q.close());
  assert.deepEqual(q.snapshot().agents.map(card => card.quotaNote), ['', '']);
  const credentials = accounts[0].quota.credentials;
  fs.mkdirSync(path.dirname(credentials), { recursive: true });
  fs.writeFileSync(credentials, '{}');
  const content = JSON.stringify({ ...seed, accounts: { ...seed.accounts,
    b: { ...seed.accounts.b, observedAt: Date.now() - 6 * 60_000 } } });
  fs.writeFileSync(file, content);
  assert.deepEqual(percentages(q), [30, 41]);
  assert.match(q.snapshot().agents[0].quotaNote, /^上次 .+ · 读数需更新$/);
  assert.match(q.snapshot().agents[1].quotaNote, /^上次 .+ · 读数已过期$/);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});

test('Codex 换登录后页面立即隐藏旧账号读数，包括读失败时保留的上次读数', async t => {
  const { file, home, registry, seed } = await panel(t);
  const account = registry.accounts[1];
  account.client = 'codex';
  const paths = dataPaths({ AI_POOL_DIR: path.join(home, 'quota') });
  const read = createStoredQuotaReader();
  const load = () => read(paths, { registry, refresh: {} }).b.quota;
  const old = seed.accounts.b;
  old.observedAt -= 60_000;
  fs.writeFileSync(file, JSON.stringify(seed));
  fs.mkdirSync(account.home, { recursive: true });
  fs.writeFileSync(path.join(account.home, 'auth.json'), '{}');
  assert.equal(load().status, 'unavailable');
  assert.equal(load().last, undefined);
  seed.accounts.b = { ...failed(null).quota, last: old };
  fs.writeFileSync(file, JSON.stringify(seed));
  assert.equal(load().last, undefined);
});

test('轻重读数到重查期限后继续正常显示一分钟', async t => {
  const { file, home, registry, seed, states } = await panel(t);
  registry.accounts[1].client = 'codex';
  const paths = dataPaths({ AI_POOL_DIR: path.join(home, 'quota') });
  const [light, heavy] = mergeQuotaAccounts([], registry, paths.directory);
  const observedAt = seed.accounts.a.observedAt;
  for (const quota of Object.values(seed.accounts)) quota.observedAt = observedAt;
  fs.writeFileSync(file, JSON.stringify(seed));
  fs.writeFileSync(states, JSON.stringify({ accounts: {
    a: { key: readingKey({}, light, []) }, b: { key: readingKey({}, heavy, []) }
  } }));
  const read = createStoredQuotaReader();
  const at = ms => read(paths, { registry, refresh: {}, now: observedAt + ms });
  assert.equal(at(360_000 - 1).a.quota.status, 'ok');
  assert.equal(at(360_000).a.quota.failure.text, '读数已过期');
  assert.equal(at(660_000 - 1).b.quota.status, 'ok');
  assert.equal(at(660_000).b.quota.failure.text, '读数已过期');
});

/** 一轻一重两个号，时钟是假的，采集走真的额度模块：每轮开始 10 秒后读数才写入。 */
async function timed(t) {
  const { settings, home, registry, file, states } = await panel(t);
  registry.accounts[1].client = 'codex';
  fs.writeFileSync(settings.registry, JSON.stringify(registry));
  fs.rmSync(file);
  fs.rmSync(states);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const paths = dataPaths({ AI_POOL_DIR: path.join(home, 'quota') });
  const accounts = mergeQuotaAccounts([], registry, paths.directory);
  const asked = { a: [], b: [] };
  const reads = began => ({ accounts, paths, clock: Date.now, readQuota: (_context, account) => {
    t.mock.timers.setTime(began + 10_000);
    asked[account.id].push(Date.now());
    return { source: 'fixture', observedAt: Date.now(),
      windows: [{ key: 'five_hour', label: '5 小时', state: 'known', remainingPercent: 40, resetsAt: null }] };
  } });
  const q = new Quota(settings, {
    providerStatus: { snapshot: () => [], refresh: async () => [] },
    collector: (_settings, _ids, fresh) => refreshQuotas({}, [], { ...reads(Date.now()), fresh }),
  });
  t.after(() => q.close());
  const advance = ms => t.mock.timers.setTime(Date.now() + ms);
  const poll = async () => { q.wake(); await q.running; };
  const notes = () => q.snapshot().agents.map(card => card.quotaNote);
  return { asked, reads, poll, notes, advance };
}

test('页面开着连续查几轮：重的约 10 分钟、轻的约 5 分钟一次，中途不标过期', async t => {
  const { asked, poll, notes, advance } = await timed(t);
  for (let i = 0; i < 1000; i++) {
    await poll();
    assert.deepEqual(notes(), ['', ''], `第 ${i * 2} 秒`);
    advance(2000);
  }
  for (const [id, min, max] of [['a', 290_000, 320_000], ['b', 590_000, 630_000]]) {
    const gaps = asked[id].slice(1).map((at, i) => at - asked[id][i]);
    assert.ok(gaps.length >= 2 && gaps.every(gap => gap >= min && gap <= max), `${id}: ${gaps}`);
  }
});

test('派活选号的缓存时限不跟着页面提前', async t => {
  const { asked, reads, advance } = await timed(t);
  const dispatch = () => collectQuotas({}, [], reads(Date.now()));
  await dispatch();
  advance(299_000);
  await dispatch();
  assert.deepEqual([asked.a.length, asked.b.length], [1, 1]);
  advance(2000);
  await dispatch();
  assert.deepEqual([asked.a.length, asked.b.length], [2, 2]);
});

test('中控台关了一阵再打开，先标过期，补查后消失', async t => {
  const { asked, poll, notes, advance } = await timed(t);
  await poll();
  advance(3600_000);
  assert.ok(notes().every(note => /读数已过期$/.test(note)), String(notes()));
  await poll();
  assert.deepEqual(notes(), ['', '']);
  assert.deepEqual([asked.a.length, asked.b.length], [2, 2]);
});

test('号池、台账或名单暂时读失败，沿用各自上次结果', async t => {
  const { settings, home, accounts, registry, states } = await panel(t);
  const paths = dataPaths({ AI_POOL_DIR: path.join(home, 'quota') });
  const history = [{ accountId: accounts[0].id, result: 'quota_exhausted', endedAt: '2026-12-23T00:00:00Z' }];
  const tuning = { accounts: [{ id: accounts[0].id, capacity: 1.5, quota: { group: 'fixture' } }] };
  fs.writeFileSync(paths.ledger, JSON.stringify(history[0]) + '\n');
  fs.writeFileSync(paths.pool, JSON.stringify(tuning));
  const tuned = mergeQuotaAccounts(tuning.accounts, registry, paths.directory);
  fs.writeFileSync(states, JSON.stringify({ accounts: Object.fromEntries(tuned.map(account =>
    [account.id, { key: readingKey(tuning, account, history) }])) }));
  const q = new Quota(settings);
  t.after(() => q.close());
  const check = () => {
    assert.deepEqual(percentages(q), [30, 41]);
    assert.deepEqual(q.snapshot().agents.map(card => card.quotaNote), ['', '']);
  };
  check();
  fs.writeFileSync(paths.pool, '{broken');
  check();
  fs.renameSync(paths.ledger, paths.ledger + '.fixture');
  fs.mkdirSync(paths.ledger);
  check();
  fs.writeFileSync(settings.registry, '{broken');
  check();
  fs.writeFileSync(settings.registry, JSON.stringify({ ...registry, accounts: registry.accounts.slice(1) }));
  assert.deepEqual(percentages(q), [41]);
});

test('补跑失败时保留存量并清除排队状态', async t => {
  const { settings } = await panel(t);
  let finish;
  const q = new Quota(settings, { collector: (_settings, _accounts, fresh) => {
    if (fresh) throw Error('fake');
    return new Promise(resolve => { finish = resolve; });
  } });
  t.after(() => q.close());
  const done = q.refresh();
  q.refresh(true);
  await nextTurn();
  finish();
  await done;
  assert.deepEqual(percentages(q), [30, 41]);
  assert.equal(q.statusText(), '部分状态暂不可用');
  assert.equal(q.snapshot().pending, false);
});

test('关闭接口时取消排队的刷新', async t => {
  const { settings } = await panel(t);
  const calls = [];
  const q = new Quota(settings, { collector: (_settings, _accounts, fresh, _onRow, { signal }) => {
    calls.push(fresh);
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } });
  t.after(() => q.close());
  const done = q.refresh();
  q.refresh(true);
  await nextTurn();
  q.close();
  await done;
  assert.deepEqual(calls, [false]);
  assert.doesNotMatch(q.statusText(), /已排上/);
  assert.equal(q.timer, null);
});

test('刷新中在登录列显示 refresh-badge、进度条列不再出现正在刷新且保留百分比', async t => {
  const { settings } = await panel(t);
  let finish;
  const q = new Quota(settings, { collector: () => new Promise(resolve => { finish = resolve; }) });
  t.after(() => q.close());
  const view = { addEventListener() {}, innerHTML: '' };
  const browser = {};
  runInNewContext(readUi('quota.js'), { window: browser });
  const ui = browser.HerdrPages.quota(fakeHost({ view: () => view }, { page: 'other' }));
  const draw = () => { ui.onState(q.snapshot()); ui.afterState(); };
  const done = q.refresh();
  await nextTurn();
  draw();
  assert.match(view.innerHTML, /剩余 30%/);
  assert.match(view.innerHTML, /<div class="auth-cell">[\s\S]*?<span class="refresh-badge" title="正在刷新…">正在刷新…<\/span><\/div>/);
  const quotaCells = view.innerHTML.match(/<div class="quota-cell">[\s\S]*?<\/div><\/div>/g) || [];
  assert.ok(quotaCells.length >= 1);
  assert.doesNotMatch(quotaCells.join(''), /正在刷新…/);
  assert.doesNotMatch(view.innerHTML, /class="quota-note"[^>]*>正在刷新…/);
  finish();
  await done;
  draw();
  assert.doesNotMatch(view.innerHTML, /refresh-badge/);
  assert.doesNotMatch(view.innerHTML, /正在刷新…/);
});

// ---------- 订阅和到期时间：登录信息由接口给，核对结果由页面向核对插件要 ----------
const login = (tool, value, id = 'x') => statusCards([{ key: id, account: id, tool, name: tool, label: '', source: 's' }], { [id]: { login: { auth: 'in', ...value } } })[0];
const seat = (id) => login('claude', { authSource: 'claude-auth-status', planType: 'team' }, id);

/** 画一遍额度页。checked 是各家核对插件的返回值，没装就是空列表。 */
function draw(agents, checked, waiting = false) {
  const view = { addEventListener() {}, innerHTML: '' }, window = {}, seen = { page: 'status', subscriptions: checked, waiting };
  runInNewContext(readUi('quota.js'), { window });
  const ui = window.HerdrPages.quota(fakeHost({ view: () => view }, seen));
  ui.onState({ agents, statusText: '11:05 已检查' });
  ui.afterState();
  return { ui, seen, html: () => view.innerHTML };
}
/** 每行的 [套餐, 到期时间, 悬停文字, 有没有「待核对」]。 */
const cells = (html) => html.split('<div class="agent-group">').slice(1).map((row) => [
  /class="plan-(?:badge|muted)"[^>]*>([^<]*)</.exec(row)[1], ...((m) => [m[2], m[1]])(/class="billing-text[^"]*" title="([^"]*)">([^<]*)</.exec(row)), row.includes('billing-warning')]);
const one = (card, record) => cells(draw([card], [record ? { x: record } : {}]).html())[0];

test('有核对结果：套餐和到期日用它的，核对没成写明是哪一种', () => {
  const codex = login('codex', { planType: 'plus' }), kimi = login('kimi', {}), claude = login('claude', { authSource: 'claude-auth-status', planType: 'max' });
  assert.deepEqual(one(codex, { status: 'ok', plan: 'ChatGPT Pro', periodEnd: '2099-01-02' }), ['Pro', '2099-01-02', '2099-01-02', false]);
  assert.deepEqual(one(kimi, { status: 'ok', plan: 'Allegro', periodEnd: '2099-01-02' }), ['Allegro', '2099-01-02', '2099-01-02', false]);
  assert.deepEqual(one(claude, { status: 'ok', plan: '别的', periodEnd: '2099-01-02' }), ['Max', '2099-01-02', '2099-01-02', false]);
  assert.deepEqual(one(kimi, { status: 'no_subscription' }), ['无订阅', '不适用', '不适用', false]);
  for (const [status, words] of [['org_managed', '组织管理'], ['not_shown', '平台未提供'], ['login_required', '需网页登录'], ['mismatch', '账号不一致'], ['unavailable', '暂不可获取']]) {
    assert.deepEqual(one(kimi, { status }), ['暂不可获取', words, words, false], status);
  }
  assert.equal(one(kimi, { status: 'unavailable', reason: 'browser_error' })[2], '浏览器订阅页读取失败，请核对订阅');
});

test('没有核对结果：登录信息里有的照写，没有的写暂不可获取；没登录是 —', () => {
  assert.deepEqual(one(login('codex', { planType: 'plus', subscriptionPeriodEnd: '2099-03-04' })), ['Plus', '2099-03-04', '2099-03-04', false]);
  assert.deepEqual(one(login('kimi', {})), ['暂不可获取', '暂不可获取', '暂不可获取', false]);
  assert.deepEqual(one(login('kimi', { auth: 'out' })), ['—', '—', '—', false]);
  // 没登录时别的不认，核对过的到期日照样有用
  assert.deepEqual(one(login('kimi', { auth: 'out' }), { status: 'ok', plan: 'Allegro', periodEnd: '2099-01-02' }), ['—', '2099-01-02', '2099-01-02', false]);
});

test('公司席位核对成 unavailable，还是「组织管理」', () => {
  assert.deepEqual(one(seat('x'), { status: 'unavailable' }), ['Team 公司席位', '组织管理', '组织管理', false]);
});

test('公司席位没有核对记录，还是「组织管理」', () => {
  assert.deepEqual(cells(draw([seat('v')], [{ other: { status: 'ok', periodEnd: '2099-01-02' } }]).html())[0], ['Team 公司席位', '组织管理', '组织管理', false]);
});

test('到期日早于今天写「待核对」，今天到期的不算', () => {
  const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-'); };
  const kimi = login('kimi', {});
  assert.deepEqual(one(kimi, { status: 'ok', periodEnd: day(-1) }), ['暂不可获取', day(-1), '已过期或已续费，待刷新', true]);
  assert.deepEqual(one(kimi, { status: 'ok', periodEnd: day(0) }), ['暂不可获取', day(0), day(0), false]);
  // 登录信息自己带的到期日过了也一样；有原因时先说过期
  assert.deepEqual(one(login('kimi', { subscriptionPeriodEnd: day(-1) }), { status: 'unavailable', reason: 'browser_error' }).slice(1), [day(-1), '已过期或已续费，待刷新', true]);
});

test('没装核对插件时没有「订阅」「到期时间」两列；装了还没起来时照画', () => {
  const agy = login('agy', { subscriptionName: 'Ultra' });
  const drawn = (checked, waiting) => {
    const listeners = {}, view = { addEventListener(type, fn) { listeners[type] = fn; }, innerHTML: '' }, window = {};
    runInNewContext(readUi('quota.js'), { window });
    const ui = window.HerdrPages.quota(fakeHost({ view: () => view }, { page: 'status', subscriptions: checked, waiting }));
    ui.onState({ agents: [agy] });
    // 展开共享额度那一行再看
    listeners.click({ target: { closest: (s) => (s === '[data-agent-key]' ? { getAttribute: () => 'x' } : null) } });
    return view.innerHTML;
  };
  const without = drawn([], false);
  assert.doesNotMatch(without, /订阅|到期时间|plan-cell|billing-cell|<div><\/div>/);
  assert.match(without, /status-table-head no-billing[\s\S]*agent-list no-billing[\s\S]*agent-shared-row/);
  for (const html of [drawn([], true), drawn([{}], false)]) {
    assert.match(html, /<span>订阅<\/span><span>到期时间<\/span>[\s\S]*Ultra[\s\S]*agent-shared-row[\s\S]*<div><\/div><div><\/div>/);
    assert.doesNotMatch(html, /no-billing/);
  }
});

test('核对插件还没起来时写「正在读取…」，起来以后按有没有记录画', () => {
  const agents = [login('kimi', {}), login('codex', { planType: 'plus' }), seat('v'), login('kimi', { auth: 'out' })];
  const page = draw(agents, [], true);
  const first = () => cells(page.html()).map((row) => row.slice(0, 2));
  assert.deepEqual(first(), [['正在读取…', '正在读取…'], ['Plus', '正在读取…'], ['Team 公司席位', '组织管理'], ['—', '—']]);
  assert.match(page.html(), /<span class="plan-muted">正在读取…/);
  Object.assign(page.seen, { waiting: false, subscriptions: [{ x: { status: 'ok', periodEnd: '2099-01-02' } }] });
  page.ui.pages.status.extensionsChanged();
  assert.deepEqual(first(), [['暂不可获取', '2099-01-02'], ['Plus', '2099-01-02'], ['Team 公司席位', '组织管理'], ['—', '2099-01-02']]);
  page.seen.subscriptions = [{}]; // 起来了，还没有结果
  page.ui.pages.status.extensionsChanged();
  assert.deepEqual(first(), [['暂不可获取', '暂不可获取'], ['Plus', '暂不可获取'], ['Team 公司席位', '组织管理'], ['—', '—']]);
});

test('核对插件一直起不来：中控台放弃后两列不画，再启动又写「正在读取…」', () => {
  const page = draw([login('kimi', {})], [], true);
  const change = (waiting) => { page.seen.waiting = waiting; page.ui.pages.status.extensionsChanged(); return page.html(); };
  assert.match(page.html(), /到期时间[\s\S]*正在读取…/);
  assert.doesNotMatch(change(false), /到期时间|正在读取|plan-cell/);
  assert.match(change(true), /到期时间[\s\S]*正在读取…/);
});

test('核对插件说还没读回第一次结果：和还没起来一样写「正在读取…」；说读过了，或没说，就按记录画', () => {
  const agents = [login('kimi', {}), login('codex', { planType: 'plus' }), seat('v'), login('kimi', { auth: 'out' })];
  const shown = (loaded, checked = [{}]) => {
    const page = draw(agents, checked);
    page.seen.loaded = loaded;
    page.ui.pages.status.extensionsChanged();
    return cells(page.html()).map((row) => row.slice(0, 2));
  };
  const same = [['Team 公司席位', '组织管理'], ['—', '—']];
  const reading = [['正在读取…', '正在读取…'], ['Plus', '正在读取…'], ...same], done = [['暂不可获取', '暂不可获取'], ['Plus', '暂不可获取'], ...same];
  assert.deepEqual(shown([false]), reading);
  assert.deepEqual(shown([true, false]), reading);
  assert.deepEqual(shown([false], []), reading); // 只说了在读、没给数据，两列也照画
  assert.deepEqual(shown([true, true]), done);
  assert.deepEqual(shown([]), done);
  assert.deepEqual(shown([true], [{ x: { status: 'ok', periodEnd: '2099-01-02' } }])[0], ['暂不可获取', '2099-01-02']);
});

test('核对插件说有新结果就重画', () => {
  const page = draw([login('kimi', {})], [{}]);
  page.seen.subscriptions = [{ x: { status: 'ok', periodEnd: '2099-01-02' } }];
  page.ui.pages.status.extensionsChanged();
  assert.equal(cells(page.html())[0][1], '2099-01-02');
});

test('额度页的小标签平时不显示，排上刷新或读不到时才有；不在额度页就不碰顶栏', () => {
  const { ui, seen } = draw([], []);
  assert.equal(seen.topbar.pill, null);
  assert.match(seen.topbar.actions, /topRefreshStatusBtn[\s\S]*topAddAgentBtn/);
  const pill = (state) => { ui.onState({ agents: [], ...state }); ui.afterState(); return seen.topbar.pill && { ...seen.topbar.pill }; };
  assert.deepEqual(pill({ statusText: '手动刷新已排上', pending: true }), { text: '手动刷新已排上', tone: 'loading' });
  assert.deepEqual(pill({ statusText: '部分状态暂不可用' }), { text: '部分状态暂不可用', tone: 'stale' });
  assert.equal(pill({ statusText: '正在读取状态…', pending: true }), null);
  seen.page = 'map';
  seen.topbar = {};
  ui.afterState();
  assert.deepEqual(seen.topbar, {});
});

test('中控台里拖好的顺序只搬一次，之后只看自己的', async t => {
  const { settings } = await panel(t);
  const theirs = path.join(settings.consoleData, 'settings.json'), mine = path.join(settings.stateDir, 'card-order.json');
  const keys = () => { const q = new Quota(settings); t.after(() => q.close()); return q.snapshot().agents.map((x) => x.key); };
  assert.deepEqual(keys(), ['a', 'b']);
  assert.ok(!fs.existsSync(mine)); // 那边没有顺序，就不留空文件
  fs.writeFileSync(theirs, JSON.stringify({ order: ['b', 'a'] }));
  assert.deepEqual(keys(), ['b', 'a']);
  assert.deepEqual(JSON.parse(fs.readFileSync(mine, 'utf8')), ['b', 'a']);
  fs.writeFileSync(theirs, JSON.stringify({ order: ['a', 'b'] }));
  assert.deepEqual(keys(), ['b', 'a']);
});

test('有没有登录：有一个登着就算，都没登是没有，还没查到是不知道', async t => {
  const { settings } = await panel(t);
  let auths = [];
  const q = new Quota({ ...settings, readStoredQuota: () => Object.fromEntries(['a', 'b'].map((id, i) => [id, { id, quota: {}, login: { auth: auths[i] } }])) });
  t.after(() => q.close());
  for (const [given, answer] of [[['in', 'out'], true], [['out', 'unknown'], false], [['unknown', 'expired'], false], [['unknown', undefined], null]]) {
    auths = given;
    assert.equal(q.signedIn(), answer, String(given));
  }
  fs.writeFileSync(settings.registry, JSON.stringify({ clients: [], accounts: [] }));
  assert.equal(q.signedIn(), null);
});

// ---------- 只有登录状态、没有剩余额度的账号（例如 Pi） ----------
const piCard = (row, nowAt = now) => statusCards(
  [{ key: 'home-pi', account: 'home-pi', tool: 'pi', name: 'Pi', label: '', source: 'pi-auth-check' }],
  { 'home-pi': row },
  { now: nowAt }
)[0];
const piRow = (loginState = 'in', exhausted = null) => ({
  login: { auth: loginState, authSource: 'pi-auth-check', subscriptionName: 'Google AI Ultra' },
  quota: {
    status: 'login_only',
    observedAt: now.getTime(),
    source: 'pi-auth-check',
    reason: '官方不提供剩余额度',
    windows: [],
    groups: null,
    subscriptions: [{
      id: 'google-ai-ultra',
      name: 'Google AI Ultra',
      billing: '登录 7 天一到期',
      period: 'month',
      quotaText: '本月额度，官方不提供剩余数',
      exhaustedText: '本月已用完',
      exhaustedUnknownResetText: '本月已用完，重置时间没给',
    }],
    exhausted,
  },
});

test('Pi 卡片：已登录、未登录、查不到、用完有重置时间、用完没给时间、过了重置时间', () => {
  const ready = piCard(piRow('in'));
  assert.deepEqual([ready.name, ready.subLabel, ready.auth, ready.plan, ready.billing, ready.quotaNote],
    ['Pi', 'Google AI Ultra', '已登录', 'Google AI Ultra', '登录 7 天一到期', '']);
  assert.deepEqual(ready.quota, { kind: 'message', text: '本月额度，官方不提供剩余数' });

  const out = piCard(piRow('out'));
  assert.equal(out.auth, '未登录');
  assert.deepEqual(out.quota, { kind: 'message', text: '本月额度，官方不提供剩余数' });

  const unknown = piCard(piRow('unknown'));
  assert.equal(unknown.auth, '暂无法确认');

  const withReset = piCard(piRow('in', { endedAt: now.getTime(), resetsAt: now.getTime() + 3 * 86_400_000 }));
  assert.deepEqual(withReset.quota, { kind: 'exhausted', text: '本月已用完，3 天后重置' });

  const noReset = piCard(piRow('in', { endedAt: now.getTime(), resetsAt: null }));
  assert.deepEqual(noReset.quota, { kind: 'exhausted', text: '本月已用完，重置时间没给' });

  const passed = piCard(piRow('in', { endedAt: now.getTime(), resetsAt: now.getTime() - 1000 }));
  assert.deepEqual(passed.quota, { kind: 'message', text: '本月额度，官方不提供剩余数' });

  // 页面渲染：有副标题 Google AI Ultra，不画进度条，订阅列和到期时间列不被核对插件盖掉
  const rendered = draw([ready], [{}], true).html();
  assert.match(rendered, /class="agent-sub"><span title="Google AI Ultra">Google AI Ultra<\/span><\/div>/);
  assert.match(rendered, /class="quota-msg">本月额度，官方不提供剩余数<\/div>/);
  assert.doesNotMatch(rendered, /quota-track/);
  assert.deepEqual(cells(rendered)[0].slice(0, 2), ['Google AI Ultra', '登录 7 天一到期']);
});

test('Pi 没有剩余数不亮铃铛、不进待处理、不参与所有账号用完判断；未登录照常提醒', () => {
  const registry = {
    clients: [{ id: 'pi', label: 'Pi' }, { id: 'kimi', label: 'Kimi' }, { id: 'dsh', label: 'DeepSeek Harness' }],
    accounts: [
      { id: 'home-pi', client: 'pi', command: 'pi', dispatch: 'named', quotaSource: 'pi-auth-check' },
      { id: 'demo-kimi', client: 'kimi', command: 'kimi', dispatch: 'auto', quotaSource: 'kimi-usages' },
      { id: 'demo-dsh', client: 'dsh', command: 'dsh', dispatch: 'off', quotaSource: null },
    ],
  };
  // 只有 Pi 已登录且无剩余数：不进待处理
  assert.deepEqual(pendingAccounts({ 'home-pi': piRow('in') }, registry), []);
  // 查不到登录也不亮铃铛
  assert.deepEqual(pendingAccounts({ 'home-pi': piRow('unknown') }, registry), []);
  // Kimi 已用完且 Pi 已登录：Pi 不参与「所有能用的账号都没额度了」的判断
  const kimiEmpty = {
    login: { auth: 'in' },
    quota: { status: 'ok', windows: [{ label: '本周', state: 'known', remainingPercent: 0, resetsAt: Date.now() + 3600_000 }] },
  };
  assert.deepEqual(pendingAccounts({ 'home-pi': piRow('in'), 'demo-kimi': kimiEmpty }, registry).map((x) => x.kind), ['quota']);
  // Pi 未登录：照别家口径提醒
  assert.deepEqual(pendingAccounts({ 'home-pi': piRow('out') }, registry).map((x) => [x.id, x.kind, x.title]), [
    ['login:home-pi', 'login', 'Pi · pi 未登录'],
  ]);
});

test('没跑登记命令时（quotaSource 为 null）和停用的 DeepSeek 都不出现在额度页', () => {
  const registry = {
    clients: [{ id: 'pi', label: 'Pi' }, { id: 'dsh', label: 'DeepSeek Harness' }, { id: 'kimi', label: 'Kimi' }],
    accounts: [
      { id: 'home-pi', client: 'pi', command: 'pi', dispatch: 'named', quotaSource: null },
      { id: 'demo-dsh', client: 'dsh', command: 'dsh', dispatch: 'off', quotaSource: null },
      { id: 'demo-kimi', client: 'kimi', command: 'kimi', dispatch: 'auto', quotaSource: 'kimi-usages' },
    ],
  };
  assert.deepEqual(readAccounts(registry).map((a) => a.id), ['demo-kimi']);
});

test('卡片上下内边距对称、refresh-badge 脱离文档流且停动画规则齐备、quota-note 带转义与 title 且不收缩进度条宽度', () => {
  const longNote = '上次 18:10 · 读数已过期（超长错误信息 <"需转义">）';
  const card = { ...login('kimi', {}), authNote: '登录将过期', quotaNote: longNote, refreshing: true,
    quota: { kind: 'cycles', cycles: [{ label: '5 小时', percentValue: 40, percentText: '剩余 40%', resetText: '1 小时后' }] } };
  const html = draw([card], [{}]).html();
  const authMatch = /<div class="auth-cell">([\s\S]*?)<\/div>/.exec(html);
  assert.ok(authMatch, '未找到 .auth-cell');
  const authHtml = authMatch[1];
  const noteIdx = authHtml.indexOf('class="auth-note"');
  const refreshIdx = authHtml.indexOf('<span class="refresh-badge" title="正在刷新…">正在刷新…</span>');
  assert.ok(noteIdx >= 0 && refreshIdx > noteIdx, '有 authNote 时 refresh-badge 应排在其后避免重叠');
  assert.match(html, /<div class="quota-cycle-row quota-line" title="上次 18:10 · 读数已过期（超长错误信息 &lt;&quot;需转义&quot;&gt;）"><span class="quota-label">上次<\/span><span class="quota-line-text">18:10 · 读数已过期（超长错误信息 &lt;&quot;需转义&quot;&gt;）<\/span><\/div>/);
  const quotaPart = html.slice(html.indexOf('<div class="quota-cell">'));
  assert.doesNotMatch(quotaPart, /正在刷新…/);

  const css = readUi('pages.css');
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css);
    assert.ok(match, `未找到样式规则 ${selector}`);
    return match[1];
  };
  const cardCss = rule('.agent-card');
  assert.match(cardCss, /align-items:\s*center;/);
  assert.match(cardCss, /min-height:\s*84px;/);
  assert.match(cardCss, /padding:\s*14px 16px;/);

  const authCss = rule('.auth-cell');
  assert.match(authCss, /position:\s*relative;/);

  const badgeCss = rule('.refresh-badge');
  assert.match(badgeCss, /position:\s*absolute;/);
  assert.match(badgeCss, /left:\s*2px;/);
  assert.match(badgeCss, /top:\s*calc\(100%\s*\+\s*4px\);/);
  assert.match(badgeCss, /display:\s*inline-flex;/);
  assert.match(badgeCss, /align-items:\s*center;/);
  assert.match(badgeCss, /gap:\s*5px;/);
  assert.match(badgeCss, /font-size:\s*11px;/);
  assert.match(badgeCss, /line-height:\s*14px;/);
  assert.match(badgeCss, /white-space:\s*nowrap;/);
  assert.match(badgeCss, /pointer-events:\s*none;/);

  const spinnerCss = rule('.refresh-badge::before');
  assert.match(spinnerCss, /width:\s*10px;/);
  assert.match(spinnerCss, /height:\s*10px;/);
  assert.match(spinnerCss, /animation:\s*refresh-spin\s+/);
  assert.match(css, /\.paused\s+\.refresh-badge::before[\s\S]*?animation:\s*none;/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.refresh-badge::before\s*\{\s*animation:\s*none;\s*\}/);

  const cellCss = rule('.quota-cell');
  assert.match(cellCss, /display:\s*flex;/);
  assert.match(cellCss, /flex-direction:\s*column;/);
  assert.match(cellCss, /justify-content:\s*center;/);
  assert.match(cellCss, /align-items:\s*stretch;/);
  assert.match(cellCss, /gap:\s*4px;/);
  assert.match(cellCss, /min-width:\s*0;/);
  assert.doesNotMatch(cellCss, /align-self:\s*stretch;/);

  const cyclesCss = rule('.quota-cycles');
  assert.match(cyclesCss, /width:\s*100%;/);

  const noteCss = rule('.quota-note');
  assert.doesNotMatch(noteCss, /position:\s*absolute;/);
  assert.doesNotMatch(noteCss, /bottom:/);
  assert.match(noteCss, /font-size:\s*11px;/);
  assert.match(noteCss, /line-height:\s*14px;/);
  assert.match(noteCss, /white-space:\s*nowrap;/);
  assert.match(noteCss, /overflow:\s*hidden;/);
  assert.match(noteCss, /text-overflow:\s*ellipsis;/);
});

test('额度卡片标签：有 command 时单账号也显示 command；无 command 保持多账号显示 label、单账号为空', () => {
  const registry = {
    clients: [
      { id: 'claude', label: 'Claude' },
      { id: 'codex', label: 'Codex' },
      { id: 'agy', label: 'Antigravity' },
      { id: 'kimi', label: 'Kimi' },
      { id: 'pi', label: 'Pi' },
      { id: 'solo', label: 'Solo' },
      { id: 'duo', label: 'Duo' },
    ],
    accounts: [
      { id: 'c1', client: 'claude', command: 'demo-c1', label: 'Claude 主号', quotaSource: 's' },
      { id: 'c2', client: 'claude', command: 'demo-c2', label: 'Claude 副号', quotaSource: 's' },
      { id: 'x1', client: 'codex', command: 'demo-x', label: 'Codex', quotaSource: 's' },
      { id: 'a1', client: 'agy', command: 'demo-a1', label: 'Antigravity 主号', quotaSource: 's' },
      { id: 'a2', client: 'agy', command: 'demo-a2', label: 'Antigravity 副号', quotaSource: 's' },
      { id: 'k1', client: 'kimi', command: 'demo-k', label: 'Kimi', quotaSource: 's' },
      { id: 'p1', client: 'pi', command: 'pi', label: 'Pi', quotaSource: 's' },
      { id: 's1', client: 'solo', label: 'Solo', quotaSource: 's' },
      { id: 'd1', client: 'duo', label: '一区', quotaSource: 's' },
      { id: 'd2', client: 'duo', label: '二区', quotaSource: 's' },
    ],
  };
  const byId = Object.fromEntries(cardsFor(readAccounts(registry)).map((c) => [c.account, c.label]));
  assert.deepEqual(byId, {
    c1: 'demo-c1', c2: 'demo-c2',
    x1: 'demo-x',
    a1: 'demo-a1', a2: 'demo-a2',
    k1: 'demo-k',
    p1: 'pi',
    s1: '',
    d1: '一区', d2: '二区',
  });

  // 渲染核对：所有卡片第一行放 AI 名紧跟 .agent-account 小标签，第二行仅在有副标题（Gemini / Pi 订阅名）时出现
  const cards = statusCards(cardsFor(readAccounts(registry).filter((a) => ['x1', 'k1', 'p1'].includes(a.id))), {
    p1: piRow('in'),
  }, { now });
  const html = draw(cards, [{}]).html();
  assert.match(html, /<div class="agent-name-row"><span class="agent-name" title="Codex">Codex<\/span><span class="agent-account" title="demo-x">demo-x<\/span><\/div><\/div>/);
  assert.match(html, /<div class="agent-name-row"><span class="agent-name" title="Kimi">Kimi<\/span><span class="agent-account" title="demo-k">demo-k<\/span><\/div><\/div>/);
  assert.match(html, /<div class="agent-name-row"><span class="agent-name" title="Pi">Pi<\/span><span class="agent-account" title="pi">pi<\/span><\/div><div class="agent-sub"><span title="Google AI Ultra">Google AI Ultra<\/span><\/div>/);
});

test('撞限预测格式化与渲染：将撞限、可撑到重置、旧读数不显示、Pi 保持干净', () => {
  const sameDay = formatForecast({ state: 'will_exhaust', tone: 'warn', ratePerHour: 20, exhaustAt: new Date(2026, 11, 23, 16, 40).getTime() }, now);
  assert.equal(sameDay.text, '今天 16:40 用完（4 小时后）');
  assert.equal(sameDay.tone, 'warn');
  assert.equal(sameDay.title, '约 16:40 耗尽（平均每小时 20%）');

  const soon = formatForecast({ state: 'will_exhaust', tone: 'danger', ratePerHour: 50, exhaustAt: now.getTime() + 20 * 60_000 }, now);
  assert.equal(soon.tone, 'danger');

  const safe = formatForecast({ state: 'lasts_until_reset', tone: 'ok', ratePerHour: 5 }, now);
  assert.deepEqual(safe, { text: '预计够用', tone: 'ok', title: '预计可撑到重置（平均每小时 5%）' });

  const nextDay = formatForecast({ state: 'will_exhaust', tone: 'warn', ratePerHour: 2, exhaustAt: new Date(2026, 11, 24, 9, 5).getTime() }, now);
  assert.equal(nextDay.text, '明天 09:05 用完（21 小时后）');
  const later = formatForecast({ state: 'will_exhaust', tone: 'warn', ratePerHour: 1, exhaustAt: new Date(2026, 11, 26, 9, 5).getTime() }, now);
  assert.equal(later.text, '12-26 09:05 用完（3 天后）');
  // 天数和重置那一列同一个取整；周和月的速度按天写
  const week = formatForecast({ state: 'will_exhaust', tone: 'warn', ratePerHour: 0.87, exhaustAt: now.getTime() + 3.8 * 86400_000 }, now, 'week');
  assert.match(week.text, /（4 天后）$/);
  assert.equal(formatResetRemaining(new Date(now.getTime() + 3.8 * 86400_000), now), '剩 4 天');
  assert.match(week.title, /（平均每天 20\.9%）$/);

  const rowWithForecast = {
    quota: {
      status: 'ok',
      source: 'claude-oauth-usage',
      observedAt: now.getTime(),
      windows: [
        { ...window('5 小时', now.getTime() + 4 * 3600_000, 40), forecast: { state: 'will_exhaust', tone: 'danger', ratePerHour: 45, exhaustAt: now.getTime() + 30 * 60_000 } },
        { ...window('本周', now.getTime() + 5 * 86400_000, 80), forecast: { state: 'lasts_until_reset', tone: 'ok', ratePerHour: 1.2 } },
      ],
    },
  };
  const card = statusCards([agent], { a: rowWithForecast }, { now })[0];
  assert.equal(card.quota.cycles[0].forecastTone, 'danger');
  assert.equal(card.quota.cycles[1].forecastText, '预计够用');

  // 旧读数（status !== ok）即使带 forecast 也不展示预测
  const staleRow = failed([{ ...window('5 小时', now.getTime() + 4 * 3600_000, 40), forecast: { state: 'will_exhaust', tone: 'danger', ratePerHour: 45, exhaustAt: now.getTime() + 30 * 60_000 } }]);
  assert.equal(quotaView(agent, staleRow, null, now).cycles[0].forecastText, undefined);

  const html = draw([card], [{}]).html();
  // 不够用：在额度条下面单独一行写哪段额度、大约什么时候用完，和上面各行同一套列；重置时间那一格不再塞字
  assert.match(html, /<div class="quota-cycle-row" title="约 12:30 耗尽（平均每小时 45%）">[\s\S]*?<div class="quota-reset-wrap"><span class="quota-reset">剩 4 小时<\/span><\/div>/);
  assert.match(html, /<div class="quota-cycle-row quota-line" title="5 小时：约 12:30 耗尽（平均每小时 45%）"><span class="quota-label">预计<\/span><span class="quota-line-text"><span class="danger">5 小时额度 今天 12:30 用完（30 分钟后）<\/span><\/span><\/div><\/div>/);
  assert.equal(html.match(/quota-line-text/g).length, 1);
  assert.doesNotMatch(html, /不够用|预计够用/);
  // 够用：不显示预测文字，完整说明挂在整行悬停提示里
  assert.match(html, /<div class="quota-cycle-row" title="预计可撑到重置（平均每小时 1\.2%）">[\s\S]*?<div class="quota-reset-wrap"><span class="quota-reset">剩 5 天<\/span><\/div>/);

  // 两段都不够用：仍是一行
  const both = structuredClone(rowWithForecast);
  both.quota.windows[1].forecast = { state: 'will_exhaust', tone: 'warn', ratePerHour: 2, exhaustAt: new Date(2026, 11, 25, 8, 0).getTime() };
  const bothHtml = draw(statusCards([agent], { a: both }, { now }), [{}]).html();
  assert.match(bothHtml, /<span class="quota-line-text"><span class="danger">5 小时 今天 12:30<\/span>，<span class="warn">本周 12-25 08:00 用完（2 天后）<\/span><\/span>/);
  assert.equal(bothHtml.match(/quota-line-text/g).length, 1);

  // 旧读数的提示也用同一行；没有额度条时照旧整句写
  assert.match(draw(statusCards([agent], { a: staleRow }, { now }), [{}]).html(),
    /<\/div><div class="quota-cycle-row quota-line" title="上次 11:05 · 限流"><span class="quota-label">上次<\/span><span class="quota-line-text">11:05 · 限流<\/span><\/div><\/div>/);
});

test('官方服务状态灯渲染：全部正常或未知时不显示；仅故障时显示提示条、账号圆点与安全链接，不阻塞额度刷新', async (t) => {
  const { settings } = await panel(t);
  let statusCalls = 0;
  let releaseStatus;
  let entries = [
    { tool: 'claude', label: 'Anthropic', level: 'ok', text: '正常', description: 'All good', pageUrl: 'https://status.claude.com/', checkedAt: now.getTime() },
    { tool: 'codex', label: 'OpenAI', level: 'unknown', text: '状态未知', description: '', pageUrl: 'https://status.openai.com/', checkedAt: now.getTime() },
  ];
  const mockStatus = {
    snapshot: () => entries,
    refresh: () => {
      statusCalls++;
      return new Promise((resolve) => { releaseStatus = resolve; });
    },
  };
  const q = new Quota(settings, { collector: async () => ({}), providerStatus: mockStatus });
  t.after(() => q.close());
  // 即使状态页请求一直未完成，额度刷新也能立刻完成
  await q.refresh();
  assert.equal(statusCalls, 1);
  releaseStatus([]);

  const windowObj = {};
  const view = { addEventListener() {}, innerHTML: '' };
  runInNewContext(readUi('quota.js'), { window: windowObj });
  const ui = windowObj.HerdrPages.quota(fakeHost({ view: () => view }, { page: 'status' }));

  // 全部正常或未知：整条不显示，账号旁也不显示圆点
  ui.onState({
    agents: [
      { ...login('claude', {}, 'c1'), providerStatus: entries[0] },
      { ...login('codex', {}, 'x1'), providerStatus: entries[1] },
    ],
    providerStatus: entries,
  });
  ui.afterState();
  assert.doesNotMatch(view.innerHTML, /provider-status-bar|provider-dot/);

  // 出现故障时只列出故障那几家，文意一眼看懂，账号旁圆点只给故障那一家
  entries = [
    { tool: 'claude', label: 'Anthropic', level: 'ok', text: '正常', description: 'All good', pageUrl: 'https://status.claude.com/', checkedAt: now.getTime() },
    { tool: 'codex', label: 'OpenAI', level: 'degraded', text: '部分降级', description: 'Slow <script>', pageUrl: 'https://status.openai.com/', checkedAt: now.getTime() },
    { tool: 'kimi', label: 'Kimi', level: 'outage', text: '服务中断', description: 'Down', pageUrl: 'javascript:alert(1)', checkedAt: now.getTime() },
  ];
  ui.onState({
    agents: [
      { ...login('claude', {}, 'c1'), providerStatus: entries[0] },
      { ...login('codex', {}, 'x1'), providerStatus: entries[1] },
      { ...login('kimi', {}, 'k1'), providerStatus: entries[2] },
    ],
    providerStatus: entries,
  });
  ui.afterState();
  const html = view.innerHTML;
  assert.match(html, /class="provider-status-bar"/);
  assert.doesNotMatch(html, /Anthropic/);
  assert.match(html, /class="provider-chip degraded" href="https:\/\/status\.openai\.com\/"[^>]*title="OpenAI：官方服务部分故障 · Slow &lt;script&gt;[^"]*">[\s\S]*OpenAI[\s\S]*官方服务部分故障/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.match(html, /<span class="provider-chip outage" title="Kimi：官方服务中断 · Down[^"]*">[\s\S]*Kimi[\s\S]*官方服务中断/);
  assert.match(html, /class="provider-dot outage"/);
  // 只有故障的两家卡片有账号旁圆点，加上状态条里 2 个圆点，总共 4 个
  assert.equal((html.match(/class="provider-dot /g) || []).length, 4);
});
