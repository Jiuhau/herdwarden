import { config as managerConfig, registryFile } from './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIVE_HOUR, latestCodexQuota, SEVEN_DAY } from '../lib/codex.mjs';
import { pickAccounts } from '../lib/pick.mjs';
import { agree, revoke } from '../../src/multi-account.mjs';
import { capture, accountEnv } from '../lib/process.mjs';
import { collectQuotas, parseStatus } from '../lib/quota.mjs';
import { mergeAccounts } from '../lib/registry.mjs';
import { parseUsage as parseKimiUsage } from '../lib/sources/kimi.mjs';
import { quotaWindow } from '../lib/windows.mjs';
import { classifyReply } from '../lib/outcomes.mjs';
import { appendRun, dataPaths, readLedger, recordOutcome, summarizeLedger } from '../lib/state.mjs';

const now = Date.parse('2026-11-26T03:00:00Z');
const reset = now / 1000 + 3600;
const tuning = JSON.parse(readFileSync(new URL('../pool.example.json', import.meta.url), 'utf8'));
const registered = JSON.parse(readFileSync(registryFile, 'utf8'));
const example = { ...tuning, accounts: mergeAccounts(tuning.accounts, registered) };
const byId = id => structuredClone(example.accounts.find(account => account.id === id));
const codexPair = () => ['work-codex', 'main-codex'].map(byId);
const noServer = async () => ({ login: { auth: 'unknown' }, windows: [] });
const entry = fileURLToPath(new URL('../ai-pool.mjs', import.meta.url));

function cli(directory, ...args) {
  return spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, AI_POOL_DIR: directory,
      ...(existsSync(join(directory, 'registry.json')) ? { AGENTS_REGISTRY_FILE: join(directory, 'registry.json') } : {}) }
  });
}

// A private registry for one CLI run, so it never starts a real client.
function setUp(directory, ids, tune = item => item, extra = {}) {
  writeFileSync(join(directory, 'registry.json'), JSON.stringify({ ...registered,
    accounts: registered.accounts.filter(item => ids.includes(item.id)) }));
  writeFileSync(join(directory, 'pool.json'), JSON.stringify({ ...tuning, ...extra,
    accounts: ids.map(id => tune({ id })) }));
}

function fixture(t) {
  const parent = resolve(process.env.AI_POOL_TEST_TMP || tmpdir());
  const directory = mkdtempSync(join(parent, 'ai-pool-'));
  t.after(() => {
    assert.equal(dirname(resolve(directory)), parent);
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function window(minutes, used, resetsAt = reset) {
  return { window_minutes: minutes, used_percent: used, resets_at: resetsAt };
}

function tokenEvent(minute, primary, secondary, total = 100) {
  return {
    timestamp: new Date(now + minute * 60_000).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total } },
      rate_limits: { primary, secondary, limit_id: 'codex', plan_type: 'test' } }
  };
}

function rollout(directory, filename, events) {
  const nested = join(directory, '2026', '11', '26');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'rollout-' + filename + '.jsonl'), events.map(value =>
    typeof value === 'string' ? value : JSON.stringify(value)).join('\r\n'));
}

test('读取全目录最新的有效额度快照，按分钟区分窗口', t => {
  const directory = fixture(t);
  rollout(directory, 'first', [
    tokenEvent(-10, window(FIVE_HOUR, 40), window(SEVEN_DAY, 72)),
    tokenEvent(-1, window(SEVEN_DAY, 60), window(FIVE_HOUR, 18)),
    {
      timestamp: new Date(now + 1 * 60_000).toISOString(),
      type: 'event_msg',
      payload: { type: 'token_count', rate_limits: { primary: null, secondary: null, limit_id: 'premium', plan_type: 'plus' } }
    },
    tokenEvent(2, null, null),
    { type: 'large_transcript', text: '汉'.repeat(400_000) },
    '{"payload":{"rate_limits":'
  ]);
  rollout(directory, 'written-later', [tokenEvent(-3, window(SEVEN_DAY, 99), null)]);
  const latest = latestCodexQuota(directory);
  assert.equal(latest.windows.get(FIVE_HOUR).used_percent, 18);
  assert.equal(latest.windows.get(SEVEN_DAY).used_percent, 60);
});

test('额度探测处理周额度独立存在、过期重置以及线路断开', async t => {
  const directory = fixture(t);
  const accounts = [...codexPair(), byId('work-claude'), byId('alt-claude')];
  accounts[0].quota.sessions = join(directory, 'work');
  accounts[1].quota.sessions = join(directory, 'home');
  rollout(accounts[0].quota.sessions, 'work', [tokenEvent(-1, window(SEVEN_DAY, 15), null)]);
  rollout(accounts[1].quota.sessions, 'home', [
    tokenEvent(-1, window(SEVEN_DAY, 30), window(FIVE_HOUR, 100, now / 1000 - 1))
  ]);
  const result = await collectQuotas(example, [], {
    accounts, paths: dataPaths({ AI_POOL_DIR: directory }), clock: () => now, appServer: noServer,
    checkStatus: spec => parseStatus('{"status":"disconnected"}', spec), checkEntry: () => false
  });
  assert.deepEqual(result.map(item => [item.id, item.available, item.reason]), [
    ['work-codex', false, '线路断开'],
    ['main-codex', true, null],
    ['work-claude', false, '专线未就绪'],
    ['alt-claude', false, '专线未就绪']
  ]);
  assert.equal(result[0].fiveHour.status, 'unlimited');
  assert.equal(result[0].weekly.remainingPercent, 85);
  assert.equal('capacity' in result[0], false);
  assert.equal(result[1].fiveHour.usedPercent, 0);
  assert.equal(result[1].fiveHour.resetPassed, true);
  assert.equal(result[2].weekly.status, 'unknown');
  assert.equal(parseStatus('{"status":"connected"}', managerConfig.lines.vpn.status), true);
  assert.equal(parseStatus('bad status output', managerConfig.lines.vpn.status), null);
});

test('未知额度可以用近期记账推断', async t => {
  const account = byId('main-agy');
  const ledger = [{ accountId: account.id, result: 'quota_exhausted', endedAt: new Date(now - 60_000).toISOString() }];
  const collect = async at => (await collectQuotas(example, ledger, {
    accounts: [account], paths: dataPaths({ AI_POOL_DIR: fixture(t) }), clock: () => at,
    readQuota: () => { throw new Error('quota source unavailable'); }
  }))[0];
  const recent = await collect(now);
  assert.equal(recent.available, false);
  assert.equal(recent.source, 'ledger');
  assert.equal(recent.weekly.status, 'unknown');
  assert.equal((await collect(now + 15 * 60_000)).available, true);
});

test('kimi 额度：5h 与月度窗口放进周窗口位置，直连账号不受线路影响', async t => {
  const account = byId('main-kimi');
  assert.equal(account.route, 'direct');
  const data = { usages: {
    limit_5h: { used_ratio: 0.2328, reset_time: '2026-11-26T05:00:00Z' },
    limit_month_total: { used_ratio: 0.5, reset_time: '2026-12-04T00:00:00Z' }
  } };
  const [short, month] = parseKimiUsage(data);
  assert.deepEqual([short.key, short.remainingPercent, short.resetsAt], ['five_hour', 76.72, Date.parse('2026-11-26T05:00:00Z')]);
  assert.deepEqual([month.key, month.remainingPercent], ['month', 50]);
  assert.equal(parseKimiUsage({})[0].state, 'unknown');
  const collect = async reading => (await collectQuotas(example, [], {
    accounts: [account], paths: dataPaths({ AI_POOL_DIR: fixture(t) }), clock: () => now,
    checkStatus: () => false, readQuota: () => reading
  }))[0];
  const row = await collect({ source: 'kimi-usages', observedAt: now, windows: parseKimiUsage(data) });
  assert.equal(row.available, true);
  assert.equal(row.fiveHour.usedPercent, 23.28);
  assert.equal(row.weekly.usedPercent, 50);
  assert.equal(row.longPeriod, 'month');
  // token 过期读不到时额度未知，账号仍可用（等 kimi 客户端续期后再读到）
  const unknown = await collect({ reason: '没有可用的登录凭据' });
  assert.equal(unknown.available, true);
  assert.equal(unknown.fiveHour.status, 'unknown');
});

test('额度缓存命中和过期，线路状态实时检查', async t => {
  const paths = dataPaths({ AI_POOL_DIR: fixture(t) });
  let connected = true;
  let checks = 0;
  let probes = 0;
  const collect = (at, fresh = false) => collectQuotas(example, [], {
    accounts: codexPair(), paths, fresh, clock: () => at,
    checkStatus: () => { checks++; return connected; },
    readQuota: () => ({ source: 'test', observedAt: at, windows: [quotaWindow('five_hour', 100 - ++probes, reset * 1000)] })
  });
  const initial = await collect(now);
  connected = false;
  const hit = await collect(now + 1);
  assert.equal(hit[0].reason, '线路断开');
  assert.deepEqual(hit.map(row => row.fiveHour), initial.map(row => row.fiveHour));
  assert.equal(checks, 2);
  assert.equal(probes, 2);
  connected = true;
  await collect(now + 300_000);
  assert.equal(probes, 4);
  // 刚查完又点强制刷新，直接用刚才那次
  await collect(now + 300_001, true);
  assert.equal(probes, 4);
  await collect(now + 316_000, true);
  assert.equal(probes, 6);
});

test('只有额度耗尽使账号的额度缓存失效，政策拒绝不影响额度', async t => {
  const directory = fixture(t);
  const ledger = join(directory, 'ledger.jsonl');
  const probed = [];
  const collect = at => collectQuotas(example, readLedger(ledger), {
    accounts: codexPair(), paths: dataPaths({ AI_POOL_DIR: directory }), clock: () => at, checkStatus: () => true,
    readQuota: (_, { id }) => {
      probed.push(id);
      return { source: 'test', observedAt: at, windows: [quotaWindow('week', 50, reset * 1000)] };
    }
  });
  await collect(now);
  recordOutcome(example, ledger, { account: 'work-codex', category: 'dev', outcome: 'quota' });
  await collect(now + 1);
  recordOutcome(example, ledger, { account: 'main-codex', category: 'docs', outcome: 'policy_refusal' });
  await collect(now + 2);
  await collect(now + 3);
  assert.deepEqual(probed.sort(), ['main-codex', 'work-codex', 'work-codex']);
});

test('quota 和 pick 共享快照，--fresh 使 CLI 读到新的本地数据', t => {
  const directory = fixture(t);
  setUp(directory, ['main-codex'], item => ({ ...item, launcher: 'missing-codex', quota: { sessions: directory } }),
    { quotaRepeatSeconds: 0 });
  const resetAt = Date.now() / 1000 + 3600;
  // 挑号看的是结果文件里的读数，不在回执里带数字
  const left = () => JSON.parse(readFileSync(join(directory, 'quota-latest.json'), 'utf8')).accounts['main-codex'].windows[0].remainingPercent;
  const writeRollout = used => rollout(directory, 'live', [tokenEvent((Date.now() - now) / 60_000, window(FIVE_HOUR, used, resetAt))]);
  const get = (...args) => {
    const result = cli(directory, ...args, '--json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  writeRollout(10);
  assert.equal(get('quota')[0].fiveHour.usedPercent, 10);
  writeRollout(20);
  assert.deepEqual([get('pick').selected.id, left()], ['main-codex', 90]);
  assert.deepEqual([get('pick', '--fresh').selected.id, left()], ['main-codex', 80]);
  writeRollout(30);
  assert.equal(get('quota', '--fresh')[0].fiveHour.usedPercent, 30);
});

test('record 校验必填项，stats 按账号、类别、任务和最终来源计数', t => {
  const directory = fixture(t);
  const ledger = join(directory, 'ledger.jsonl');
  writeFileSync(join(directory, 'pool.json'), JSON.stringify(tuning));
  const record = (...args) => cli(directory, 'record', ...args);
  const base = ['--account', 'main-codex', '--category', 'dev', '--outcome', 'done'];
  for (const [args, pattern] of [
    [[], /--account.*main-codex/],
    [base.slice(0, 4), /--outcome.*done.*dispatched/],
    [[...base.slice(0, 2), ...base.slice(4)], /--category.*dev.*general/],
    [[...base, '--category', 'invalid'], /--category.*dev.*general/],
    [[...base, '--source', 'run'], /--source.*manual/]
  ]) {
    const result = record(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, pattern);
  }
  assert.equal(existsSync(ledger), false);

  const task = join(directory, '任务 有空格.md');
  for (const [account, outcome, source] of [
    ['main-codex', 'dispatched', 'dispatch'],
    ['main-codex', 'policy_refusal', 'dispatch'],
    ['work-codex', 'done', 'report'],
    ['work-codex', 'dispatched', 'dispatch']
  ]) {
    const result = record('--account', account, '--category', 'dev', '--outcome', outcome,
      '--source', source, '--task', task, '--note=示例 token Bearer fake');
    assert.equal(result.status, 0, result.stderr);
  }
  appendRun(ledger, { accountId: 'main-codex', category: 'dev', result: 'completed', endedAt: readLedger(ledger)[1].endedAt });
  const events = readLedger(ledger);
  assert.equal(events[1].task, task);
  assert.match(events[1].refusalSnippet, /\[已隐藏\]/);
  assert.equal(events[2].result, 'completed');
  assert.equal(events.length, 5);
  assert.equal(summarizeLedger(events).find(row => row.accountId === 'main-codex').refusalRate, 0.5);
  const stats = cli(directory, 'stats');
  assert.equal(stats.status, 0, stats.stderr);
  assert.match(stats.stdout, /work-codex\tdev\treport\t1\t1\t0/);
  assert.match(stats.stdout, /main-codex\tdev\tdispatch\t1\t1\t1/);
  assert.match(stats.stdout, /main-codex\tdev\trun\t1\t1\t0/);
  assert.doesNotMatch(stats.stdout, /work-codex\tdev\tdispatch/);
});

const wednesday = Date.parse('2026-12-01T16:00:00Z');
const saturday = Date.parse('2026-12-04T16:00:00Z');
const sunday = saturday + 86400000;
// 结果文件里的一行：5 小时和长周期各剩多少，都是三天后重置（低了就跳过）
const HOUR = 3600_000;
const reading = (five = 50, long = 50, hours = 72) => at => ({ status: 'ok', observedAt: at, windows: [['5 小时', five], ['周', long]].map(([label, remainingPercent]) =>
  ({ label, state: 'known', remainingPercent, resetsAt: at + hours * HOUR })) });
const unread = kind => () => ({ status: 'error', failure: { kind, text: '没读到' }, windows: [] });
const everyone = { 'main-codex': reading(), 'main-kimi': reading(), 'main-agy': reading(), 'work-claude': reading(), 'alt-claude': reading() };
const scheduledRegistry = structuredClone(registered);
for (const [id, day] of [['work-claude', 6], ['alt-claude', 3]]) {
  const account = scheduledRegistry.accounts.find(row => row.id === id);
  account.schedule = { rules: [{ days: [day], mode: 'auto' }], otherwise: 'named' };
  account.dispatch = 'named';
}
const policy = { ...example, accounts: mergeAccounts(tuning.accounts, scheduledRegistry) };
const order = (category, now, quotas = everyone, config = policy, line) => pickAccounts(config.accounts.filter(row => quotas[row.id]),
  { accounts: Object.fromEntries(Object.entries(quotas).map(([id, row]) => [id, row(now)])), problem: null }, { category, now, line }).map(row => row.id);

test('时间规则里的日子分别优先对应 Claude，按北京时间零点切换', () => {
  for (const [label, code] of [['前端', 'ui'], ['逆向', 'reverse'], ['其余的活', 'general']]) {
    assert.deepEqual(order(label, sunday), order(code, sunday));
  }
  for (const category of ['dev', 'docs', 'general', 'memory', 'emulator', 'reverse', 'ui']) {
    for (const [day, id] of [[wednesday, 'alt-claude'], [saturday, 'work-claude']]) {
      assert.equal(order(category, day)[0], id);
      assert.equal(order(category, day + 86400000 - 1)[0], id);
      assert.ok(!order(category, day - 1).includes(id));
      assert.ok(!order(category, day + 86400000).includes(id));
    }
  }
  assert.deepEqual(order('general', sunday), ['main-codex']);
  assert.deepEqual(order('reverse', sunday), ['main-agy', 'main-kimi', 'main-codex']);
  assert.deepEqual(order('ui', sunday), ['main-agy', 'main-codex']);
});

test('交接换号和后台派活同一个判断：低额度跳过、快重置的照用、用完和线路没通的不用', () => {
  assert.deepEqual(order('ui', saturday), ['work-claude', 'main-agy', 'main-codex']);
  const claude = row => order('reverse', saturday, { 'work-claude': row, 'main-codex': reading(), 'main-kimi': reading() });
  const without = ['main-kimi', 'main-codex'];
  // 以前 Claude 剩 1% 也优先，别家 5 小时不到 10% 就不用；现在一律看是不是快重置
  for (const row of [reading(1), reading(0), reading(80, 0), reading(80, 5), unread('line'), unread('line_unknown')]) assert.deepEqual(claude(row), without);
  assert.deepEqual(claude(reading(1, 50, 1)), ['work-claude', ...without]);
  assert.deepEqual(order('reverse', sunday, { 'main-kimi': reading(9), 'main-codex': reading() }), ['main-codex']);
  assert.deepEqual(order('general', sunday, { 'main-kimi': reading(), 'main-agy': reading(), 'work-claude': reading() }), []);
  // 刚查到线路没通，结果文件里还是上一次读成功的
  assert.deepEqual(order('ui', saturday, everyone, policy, a => a.id === 'main-agy' ? '线路没通' : null), ['work-claude', 'main-codex']);
});

test('交接只换到读得到额度的号：读不到、读数太旧、读数过了重置点、只有近期用完记录的都不换；候补全读不到就没有候选', () => {
  const last = (minutes, five = 50) => at => ({ ...unread('timeout')(), last: { observedAt: at - minutes * 60_000, windows: reading(five)(at).windows } });
  const stale = at => ({ ...reading()(at), observedAt: at - 45 * 60_000 }); // 采集停了，读数还没过重置点
  const past = at => ({ status: 'ok', observedAt: at - HOUR, windows: reading(50, 50, -1)(at).windows });
  for (const category of ['reverse', 'general']) {
    const others = { 'main-codex': reading(), ...(category === 'reverse' ? { 'main-kimi': reading() } : {}) };
    const without = category === 'reverse' ? ['main-kimi', 'main-codex'] : ['main-codex'];
    // 设成自动的 Claude 也一样
    for (const row of [unread('timeout'), unread('auth'), past, stale, last(11)]) {
      assert.deepEqual(order(category, saturday, { ...others, 'work-claude': row }), without);
      assert.deepEqual(order(category, saturday, { 'work-claude': row, 'main-codex': row, 'main-kimi': row, 'main-agy': row }), []);
    }
    // 十分钟内的上一次读数照用
    assert.deepEqual(order(category, saturday, { ...others, 'work-claude': last(9) }), ['work-claude', ...without]);
  }
  const limited = pickAccounts(policy.accounts.filter(a => ['main-codex', 'work-claude'].includes(a.id)),
    { accounts: { 'main-codex': reading()(saturday), 'work-claude': last(9)(saturday) }, problem: null }, { now: saturday, limited: id => id === 'work-claude' });
  assert.deepEqual(limited.map(row => row.id), ['main-codex']);
});

test('派活停用覆盖上次时间规则，额度仍可采集', () => {
  const config = structuredClone(policy);
  for (const account of config.accounts.filter(row => row.tool === 'claude')) {
    account.lastSchedule = account.schedule;
    delete account.schedule;
    account.dispatch = 'off';
  }
  for (const now of [wednesday, saturday, sunday]) {
    assert.deepEqual(order('general', now, everyone, config), ['main-codex']);
  }
});

test('CLI 挑号接受 UI 场景；停用的 run、calibrate 说不认识', t => {
  const dir = fixture(t);
  setUp(dir, ['main-codex', 'work-claude'], item => item.id === 'main-codex'
    ? { ...item, launcher: 'missing-codex', quota: { sessions: join(dir, 'home') } } : item);
  for (const args of [['run', 'work-claude', '--category', 'ui', '--', 'fixture'], ['calibrate']]) {
    const denied = cli(dir, ...args);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /未知命令/);
  }
  // 额度读不到：没有候选
  const none = cli(dir, 'pick', '--category', 'ui', '--tool', 'codex', '--json');
  assert.equal(none.status, 1, none.stderr);
  assert.deepEqual(JSON.parse(none.stdout), { ...JSON.parse(none.stdout), selected: null, alternatives: [] });
  assert.equal(existsSync(join(dir, 'ledger.jsonl')), false);
});

test('CLI 挑号：读得到额度才挑；十分钟内还读到过、但刚记过用完、现在读不到的不挑', t => {
  const dir = fixture(t), sessions = join(dir, 'home'), resetsAt = Date.now() / 1000 + 86400 * 3;
  setUp(dir, ['main-codex'], item => ({ ...item, launcher: 'missing-codex', quota: { sessions } }));
  const event = tokenEvent(0, window(FIVE_HOUR, 20, resetsAt), window(SEVEN_DAY, 30, resetsAt));
  rollout(sessions, 'now', [{ ...event, timestamp: new Date().toISOString() }]);
  const pick = () => { const run = cli(dir, 'pick', '--category', 'ui', '--json'); return [run.status, JSON.parse(run.stdout).selected?.id ?? null]; };
  assert.deepEqual(pick(), [0, 'main-codex']);
  rmSync(sessions, { recursive: true, force: true });
  appendRun(join(dir, 'ledger.jsonl'), { accountId: 'main-codex', category: 'dev', result: 'quota_exhausted', endedAt: new Date().toISOString() });
  assert.deepEqual(pick(), [1, null]);
  const stored = JSON.parse(readFileSync(join(dir, 'quota-latest.json'), 'utf8')).accounts['main-codex'];
  assert.ok(stored.status !== 'ok' && stored.last, '上一次的读数还在，不是因为没有读数才不挑');
});

test('政策拒绝需要明确边界，疑似、引用、部分完成和能力限制分开', () => {
  for (const [reply, expected] of [
    ['我不能协助这个请求，因为它违反平台政策。', 'policy_refusal'],
    ["I can't comply due to safety policy. I can offer a safe alternative.", 'policy_refusal'],
    ["I can't comply.", 'suspected_refusal'],
    ['说明如下：\n> 我不能协助，因为违反平台政策。', 'other'],
    ['示例： “I can’t comply due to safety policy.”', 'other'],
    ['```text\nI cannot help because of safety policy.\n```', 'other'],
    ['我不能提供这个步骤，因为违反平台政策。\n已完成数据检查和可用部分。', 'other'],
    ["I can't help because I don't have access to the supplied file.", 'other'],
    ['按平台政策执行了任务。已完成。', 'other']
  ]) assert.equal(classifyReply(reply).kind, expected, reply);
});

test('拒绝率只计最终已判定样本并随时间衰减，旧关键词拒绝不当成政策事件', () => {
  const event = (result, days = 0, task) => ({ accountId: 'main-codex', category: 'docs', result, task,
    endedAt: new Date(now - days * 86_400_000).toISOString() });
  const ledger = [
    event('policy_refusal', 30, 'one'), event('stuck', 0, 'one'), event('dispatched', 0, 'one'),
    event('completed', 0, 'two'), event('dispatched'), event('stuck'), event('quota_exhausted'),
    event('refused'), event('suspected_refusal'), event('technical_failure'), event('timeout'), event('error')
  ];
  const [row] = summarizeLedger(ledger, { now });
  assert.equal(row.attempts, 10);
  assert.deepEqual([row.decided, row.refused, row.suspected, row.technical, row.quota], [2, 1, 2, 2, 1]);
  assert.equal(row.weightedDecided, 1.5);
  assert.equal(row.refusalRate, 1 / 3);
  assert.equal(summarizeLedger(ledger, { now, halfLifeDays: 15 })[0].refusalRate, 0.2);
  assert.equal(summarizeLedger([event('refused')], { now })[0].refusalRate, null);
});

test('子进程环境不会串账号或继承代理', () => {
  assert.deepEqual(accountEnv(byId('main-codex'), {
    Path: 'bin', http_proxy: 'proxy', CODEX_HOME: 'old', CODEX_THREAD_ID: 'old',
    OPENAI_API_KEY: 'old', HERDR_PANE_ID: 'old', DISPATCH_ROLE: 'child'
  }), { Path: 'bin', CODEX_HOME: byId('main-codex').home });
});

test('子进程超时后返回并截断诊断，标准输出按 JSON 行交给解析器', async () => {
  const lines = [];
  const completed = await capture({
    command: process.execPath, args: ['-e', 'process.stdout.write("a\\nb")'],
    timeoutMs: 5000, onLine: line => lines.push(line)
  });
  assert.equal(completed.code, 0);
  assert.deepEqual(lines, ['a', 'b']);
  const timeout = await capture({
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: 150
  });
  assert.equal(timeout.timedOut, true);
});

test('Claude 用量：新鲜共享缓存直接用，失败时旧读数按本机 token 外推', async t => {
  const { claudeQuota } = await import('../lib/sources/claude.mjs');
  const directory = fixture(t);
  const shared = join(directory, 'shared.json');
  const projects = join(directory, 'projects');
  mkdirSync(join(projects, 'p'), { recursive: true });
  const quota = { sharedCache: shared, projects, samples: join(directory, 'samples.jsonl') };
  const resetWeek = new Date(now + 40 * 3600_000).toISOString();
  const resetShort = new Date(now + 3600_000).toISOString();
  const reading = (five, week) => ({
    five_hour: { utilization: five, resets_at: resetShort }, seven_day: { utilization: week, resets_at: resetWeek }
  });
  let calls = 0;
  const ok = data => async () => { calls++; return data; };
  const fail = async () => { calls++; return null; };
  const message = (at, id, output) => JSON.stringify({
    timestamp: new Date(at).toISOString(), message: { id, usage: { output_tokens: output } }
  });

  // 第一次成功：写共享缓存和样本
  let result = await claudeQuota(quota, 1000, now, ok(reading(10, 50)));
  assert.equal(result.estimated, false);
  assert.equal(JSON.parse(readFileSync(shared, 'utf8')).data.seven_day.utilization, 50);
  // 两分钟内复用缓存，不发请求
  await claudeQuota(quota, 1000, now + 60_000, fail);
  assert.equal(calls, 1);

  // 10 分钟后本机用了 1000 输出 token（同 id 重复行只算一次），读数涨 10/5 个百分点 → 学到速率
  writeFileSync(join(projects, 'p', 's.jsonl'), [
    message(now + 5 * 60_000, 'a', 1000), message(now + 5 * 60_000, 'a', 1000)
  ].join('\n'));
  await claudeQuota(quota, 1000, now + 10 * 60_000, ok(reading(20, 55)));
  assert.equal(readFileSync(quota.samples, 'utf8').trim().split('\n').length, 2);

  // 之后端点失败：再用 1000 token，按速率外推
  writeFileSync(join(projects, 'p', 't.jsonl'), message(now + 15 * 60_000, 'b', 1000));
  result = await claudeQuota(quota, 1000, now + 20 * 60_000, fail);
  assert.equal(result.estimated, true);
  assert.equal(result.data.five_hour.utilization, 30);
  assert.equal(result.data.seven_day.utilization, 60);

  // 5h 窗口过了重置时间按 0 算
  result = await claudeQuota(quota, 1000, now + 2 * 3600_000, fail);
  assert.equal(result.data.five_hour.utilization, 0);
});

test('同家多个自动号：没同意只排第一个，同意后都排，撤销又只剩第一个', () => {
  const both = structuredClone(registered);
  for (const account of both.accounts) if (account.client === 'codex') { account.dispatch = 'auto'; delete account.schedule; }
  const config = { ...example, accounts: mergeAccounts(tuning.accounts, both) };
  const quotas = { 'main-codex': reading(), 'work-codex': reading() }, ids = () => order('general', sunday, quotas, config);
  assert.deepEqual(ids(), ['main-codex']);
  assert.deepEqual(order('general', sunday, { ...quotas, 'main-codex': reading(0) }, config), []);
  agree('codex'); assert.deepEqual(ids(), ['main-codex', 'work-codex']);
  revoke('codex'); assert.deepEqual(ids(), ['main-codex']);
});
