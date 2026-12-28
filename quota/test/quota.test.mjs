import { registryFile } from './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectQuotas, refreshQuotas } from '../lib/quota.mjs';
import { hideReal } from '../../scheduler/test/hide-real.mjs';
import { capture, launcherCommand } from '../lib/process.mjs';
import { activeAccounts, quotaAccounts, mergeAccounts } from '../lib/registry.mjs';
import * as agy from '../lib/sources/agy.mjs';
import * as claude from '../lib/sources/claude.mjs';
import * as codex from '../lib/sources/codex.mjs';
import * as kimi from '../lib/sources/kimi.mjs';
import { dataPaths } from '../lib/state.mjs';
import { withLock } from '../lib/store.mjs';
import { quotaWindow } from '../lib/windows.mjs';
import { quotaLine, quotaOf } from '../../src/selection.mjs';
import { RealPathError } from '../../src/write-guard.mjs';

const registered = JSON.parse(readFileSync(registryFile, 'utf8'));
const now = Date.parse('2026-12-16T06:00:00Z');
const later = now + 3600_000;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ai-pool-quota-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return dataPaths({ AI_POOL_DIR: directory });
}
const latest = paths => JSON.parse(readFileSync(paths.quotaLatest, 'utf8'));
const reading = (percent, resetsAt = later) => ({
  source: 'test', observedAt: now, windows: [quotaWindow('five_hour', percent, resetsAt), quotaWindow('week', 60, later)]
});
const gitBash = process.env.PATH.split(delimiter).flatMap(dir => [join(dir, '..', 'bin', 'bash.exe'), join(dir, 'bash.exe')])
  .find(file => existsSync(file) && !/system32|WindowsApps/i.test(file));
const base = { checkStatus: () => true, checkEntry: () => true, clock: () => now };
const pick = (...ids) => mergeAccounts([], registered).filter(account => ids.includes(account.id));

test('名单里的客户端都起不到真的：写全路径的不存在，只写名字的在 PATH 里也找不到', async t => {
  const paths = fixture(t), real = join(paths.directory, 'real'), trace = join(paths.directory, 'trace.txt');
  // 顶替本机装着的那几家：真起到了会留下痕迹
  mkdirSync(real);
  for (const name of ['claude', 'codex', 'kimi', 'agy']) writeFileSync(join(real, name), `#!/bin/bash\necho ${name} >> '${trace.replaceAll('\\', '/')}'\n`);
  const env = { PATH: real + delimiter + process.env.PATH };
  const run = (account, more = {}) => {
    const plan = launcherCommand({ gitBash }, account, ['--version']), rest = Object.entries(plan.env).filter(([key]) => key.toUpperCase() !== 'PATH');
    return capture({ ...plan, env: { ...Object.fromEntries(rest), PATH: process.env.PATH, ...more }, timeoutMs: 20_000 });
  };
  const accounts = mergeAccounts([], registered);
  assert.ok(accounts.some(account => account.launcher.endsWith('/codex')));
  // 总闸只看名字和全路径就先拦下的，也是起不到
  for (const account of accounts) { const { code, stderr } = await run(account).catch(error => ({ code: error instanceof RealPathError ? 127 : null, stderr: error.message })); assert.ok([126, 127].includes(code) || (code === 64 && account.launcher.endsWith('.ps1') && !existsSync(account.launcher)), `${account.id} ${code} ${stderr}`); }
  // 对照：目录留在 PATH 里就会起到，去掉就起不到
  const codex = mergeAccounts([], { accounts: [{ ...registered.accounts.find(a => a.id === 'main-codex'), launcher: undefined }] })[0];
  assert.equal(codex.launcher, 'codex');
  assert.equal((await run(codex, env)).code, 0); assert.equal(readFileSync(trace, 'utf8').trim(), 'codex');
  hideReal(env); assert.equal((await run(codex, env)).code, 127);
});

test('同一家的多个账号各查各的，登记里增减账号不用改配置', async t => {
  const paths = fixture(t);
  const seen = [];
  const run = accounts => refreshQuotas({}, [], { ...base, accounts, paths, readQuota: (_, account) => {
    seen.push([account.id, account.env.CLAUDE_CONFIG_DIR ?? account.args[0] ?? null]);
    return reading(account.id === 'alt-claude' ? 79 : 12);
  } });
  await run(pick('work-claude', 'alt-claude', 'main-agy', 'alt-agy'));
  assert.deepEqual(Object.fromEntries(seen), {
    'work-claude': 'X:/data/claude-work', 'alt-claude': 'X:/data/claude-alt',
    'main-agy': null, 'alt-agy': '--gemini_dir=X:\\data\\agy-alt'
  });
  const { accounts } = latest(paths);
  assert.equal(accounts['alt-claude'].windows[0].remainingPercent, 79);
  assert.equal(accounts['work-claude'].windows[0].remainingPercent, 12);

  const grown = structuredClone(registered);
  grown.accounts.push({ ...grown.accounts.find(item => item.id === 'alt-claude'), id: 'third-claude', label: 'third',
    home: 'X:/data/claude-3', env: { CLAUDE_CONFIG_DIR: 'X:/data/claude-3' } });
  grown.accounts.find(item => item.id === 'main-agy').dispatch = 'off';
  const ids = activeAccounts({ accounts: mergeAccounts([], grown) }).map(account => account.id);
  assert.ok(ids.includes('third-claude'));
  assert.ok(!ids.includes('main-agy'));
  assert.ok(quotaAccounts({ accounts: mergeAccounts([], grown) }).some(account => account.id === 'main-agy'));
  assert.ok(!ids.includes('main-dsh'));
  const third = mergeAccounts([], grown).find(account => account.id === 'third-claude');
  assert.notEqual(third.quota.sharedCache, pick('alt-claude')[0].quota.sharedCache);
});

test('读不到时旧字段照旧，上次读数和原因放新字段；非限流失败逐次拉长间隔', async t => {
  const paths = fixture(t);
  const accounts = pick('main-kimi');
  let at = now, calls = 0, result = reading(70);
  const run = (options = {}) => refreshQuotas({}, [], { ...base, clock: () => at, accounts, paths, maxAgeMs: 60_000, ...options,
    readQuota: () => { calls++; return result; } });
  await run();
  const good = latest(paths).accounts['main-kimi'];
  assert.equal(good.status, 'ok');
  result = { reason: '额度获取失败', failure: { kind: 'server', status: 502 } };
  at += 61_000;
  const [row] = await run();
  const { last, failure, ...old } = latest(paths).accounts['main-kimi'];
  assert.deepEqual(old, { status: 'unavailable', observedAt: at, source: null, reason: '额度获取失败', windows: [], groups: null });
  assert.deepEqual(last, { observedAt: now, source: 'test', windows: good.windows, groups: null });
  assert.deepEqual(failure, { kind: 'server', status: 502, text: '接口出错（502）' });
  assert.equal(row.dispatch, null);
  assert.deepEqual(JSON.parse(readFileSync(paths.quotaState, 'utf8')).accounts['main-kimi'].failure, { kind: 'server', status: 502, at });
  const [dispatched] = await collectQuotas({}, [], { ...base, clock: () => at, accounts, paths, readQuota: () => assert.fail() });
  assert.deepEqual([dispatched.source, dispatched.fiveHour.status], ['ledger', 'unknown']);

  at += 59_000; await run();
  assert.equal(calls, 2);
  at += 1_000; await run();
  assert.equal(calls, 3);
  at += 61_000; await run();
  assert.equal(calls, 3);
  // 手动点刷新立即重查；再失败时旧读数一直带着
  at += 1; await run({ fresh: true, manual: true });
  assert.equal(calls, 4);
  assert.equal(latest(paths).accounts['main-kimi'].last.observedAt, now);
  result = reading(60);
  at += 1; await run({ fresh: true, manual: true });
  assert.deepEqual(Object.keys(latest(paths).accounts['main-kimi']).filter(key => ['last', 'failure'].includes(key)), []);
  assert.equal(JSON.parse(readFileSync(paths.quotaState, 'utf8')).accounts['main-kimi'].failure, undefined);
});

test('限流才长等：按 Retry-After，没有就 10 分钟；手动刷新隔 60 秒可再试，自动的强制刷新不行', async t => {
  for (const [retryAfterMs, wait] of [[undefined, 600_000], [1_800_000, 1_800_000]]) {
    const paths = fixture(t);
    const accounts = pick('main-kimi');
    let at = now, calls = 0;
    const run = (options = {}) => refreshQuotas({}, [], { ...base, clock: () => at, accounts, paths, ...options,
      readQuota: () => { calls++; return { reason: '额度获取失败', failure: { kind: 'rate_limit', status: 429, retryAfterMs } }; } });
    const [first] = await run();
    assert.equal(first.entry.failure.text, '限流');
    at = now + 59_000;
    await run({ fresh: true });
    await run({ fresh: true, manual: true });
    // 账本里多一条耗尽记录会让读数失效，但不能结束限流等待
    const [row] = await refreshQuotas({}, [{ accountId: 'main-kimi', result: 'quota_exhausted', endedAt: 'x' }],
      { ...base, clock: () => at, accounts, paths, fresh: true, readQuota: () => assert.fail('限流期内不查') });
    assert.equal(row.entry.failure.text, '限流');
    assert.equal(calls, 1);
    at = now + 60_000;
    await run({ fresh: true, manual: true });
    assert.equal(calls, 2);
    at += wait - 1; await run(); await run({ fresh: true });
    assert.equal(calls, 2);
    at += 1; await run();
    assert.equal(calls, 3);
  }
});

test('确认登出后旧读数删掉，不再回来', async t => {
  for (const how of ['reading', 'login']) {
    const paths = fixture(t);
    const accounts = pick('main-agy');
    let at = now, result = reading(70), auth = 'in';
    const run = () => refreshQuotas({}, [], { ...base, clock: () => at, accounts, paths, withLogin: true, fresh: true, manual: true,
      login: () => ({ auth }), readQuota: () => result });
    await run();
    at += 20_000;
    result = { reason: how === 'reading' ? '未登录' : '额度获取失败' };
    if (how === 'login') auth = 'out';
    const [row] = await run();
    assert.equal(row.entry.last, undefined);
    assert.equal(latest(paths).accounts['main-agy'].last, undefined);
    at += 20_000; auth = 'unknown'; result = { reason: '额度获取失败' };
    assert.equal((await run())[0].entry.last, undefined);
  }
});

test('接口失败按类别分，只带状态码', async t => {
  const { createServer, Agent } = await import('node:http');
  const { getJson } = await import('../lib/sources/https.mjs');
  const { httpFailure } = await import('../lib/failure.mjs');
  assert.deepEqual(httpFailure(429, '0'), { kind: 'rate_limit', status: 429 });
  assert.deepEqual(httpFailure(429, '120'), { kind: 'rate_limit', status: 429, retryAfterMs: 120_000 });
  assert.equal(httpFailure(429, new Date(now + 5000).toUTCString(), now).retryAfterMs, 5000);
  assert.deepEqual([401, 403, 500].map(status => httpFailure(status).kind), ['auth', 'auth', 'server']);
  const server = createServer((request, response) => {
    if (request.url === '/slow') return;
    if (request.url === '/bad') return response.end('<html>secret</html>');
    if (request.url === '/limit') response.writeHead(429, { 'retry-after': '30' });
    else if (request.url !== '/ok') response.writeHead(500);
    response.end('{"a":1}');
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const ask = async (path, target = port) => {
    let failure = null;
    // getJson 只用于 https；这里换成本机明文服务器的代理对象
    const agent = new Agent();
    agent.protocol = 'https:';
    const data = await getJson(`https://127.0.0.1:${target}${path}`, {}, 300, agent, value => { failure = value; });
    return [data, failure];
  };
  assert.deepEqual(await ask('/ok'), [{ a: 1 }, null]);
  assert.deepEqual(await ask('/limit'), [null, { kind: 'rate_limit', status: 429, retryAfterMs: 30_000 }]);
  assert.deepEqual(await ask('/boom'), [null, { kind: 'server', status: 500 }]);
  assert.deepEqual(await ask('/bad'), [null, { kind: 'content' }]);
  assert.deepEqual(await ask('/slow'), [null, { kind: 'timeout' }]);
  server.closeAllConnections(); await new Promise(done => server.close(done));
  assert.deepEqual(await ask('/ok'), [null, { kind: 'network' }]);
});

test('过了重置点的读数作废，不写成满额', async t => {
  const paths = fixture(t);
  const accounts = pick('main-codex');
  const [row] = await collectQuotas({}, [], { ...base, accounts, paths, readQuota: () => reading(3, now - 1) });
  const entry = latest(paths).accounts['main-codex'];
  assert.equal(entry.windows[0].state, 'unknown');
  assert.equal(entry.windows[0].remainingPercent, null);
  assert.equal(entry.windows[1].remainingPercent, 60);
  // 派活一直按「已重置」处理这种读数，保持不变
  assert.deepEqual([row.fiveHour.usedPercent, row.fiveHour.resetPassed, row.available], [0, true, true]);
});

test('同时触发只采集一次，包括来自不同进程', async t => {
  const paths = fixture(t);
  const accounts = pick('main-agy', 'alt-agy');
  let calls = 0;
  const readQuota = async () => { calls++; await new Promise(done => setTimeout(done, 80)); return reading(50); };
  const all = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    refreshQuotas({}, [], { ...base, accounts, paths, fresh: i % 2 === 0, readQuota })));
  assert.equal(calls, 2);
  assert.ok(all.flat().every(row => row.entry.status === 'ok'));

  const log = join(paths.directory, 'calls.log');
  const script = join(paths.directory, 'collector.mjs');
  const url = name => pathToFileURL(fileURLToPath(new URL(`../lib/${name}.mjs`, import.meta.url))).href;
  writeFileSync(script, `import { appendFileSync } from 'node:fs';
    import { refreshQuotas } from ${JSON.stringify(url('quota'))};
    import { dataPaths } from ${JSON.stringify(url('state'))};
    import { mergeAccounts } from ${JSON.stringify(url('registry'))};
    const accounts = mergeAccounts().filter(a => a.id === 'main-kimi');
    while (Date.now() < Number(process.argv[2])) await new Promise(r => setTimeout(r, 1));
    const [row] = await refreshQuotas({}, [], { accounts, paths: dataPaths(), fresh: true, readQuota: async () => {
      appendFileSync(${JSON.stringify(log)}, 'x'); await new Promise(r => setTimeout(r, 400));
      return { source: 'test', observedAt: Date.now(), windows: [{ key: 'week', label: '本周', state: 'known', remainingPercent: 40, resetsAt: null }] };
    } });
    process.exitCode = row.entry.status === 'ok' ? 0 : 3;`);
  const start = String(Date.now() + 1200);
  const codes = await Promise.all([1, 2, 3].map(() => new Promise(done => spawn(process.execPath, [script, start], {
    windowsHide: true, stdio: 'ignore', env: { ...process.env, AI_POOL_DIR: paths.directory, AGENTS_REGISTRY_FILE: registryFile }
  }).on('close', done))));
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(readFileSync(log, 'utf8'), 'x');
  // 别的账号的结果没有被并发写入覆盖
  assert.deepEqual(Object.keys(latest(paths).accounts).sort(), ['alt-agy', 'main-agy', 'main-kimi']);
});

test('占着锁的进程不放时按时返回，不会一直等', async t => {
  const paths = fixture(t);
  let free;
  const held = withLock(paths.directory, 'quota:main-kimi', () => new Promise(done => { free = done; }));
  const [row] = await refreshQuotas({}, [], { ...base, accounts: pick('main-kimi'), paths, budgetMs: 150,
    readQuota: () => assert.fail('不该重复采集') });
  assert.equal(row.entry.status, 'unavailable');
  assert.match(row.entry.reason, /另一处/);
  free(true);
  assert.equal(await held, true);
});

test('Claude 专线断开时不查，旧字段写断线、上次读数另放，恢复后立即重查', async t => {
  const paths = fixture(t);
  let connected = true, calls = 0;
  const run = () => refreshQuotas({}, [], { ...base, accounts: pick('alt-claude'), paths,
    checkEntry: () => connected, withLogin: true, login: () => ({ auth: 'in' }), readQuota: () => { calls++; return reading(20); } });
  await run();
  connected = false;
  const [down] = await run();
  assert.deepEqual(down.login, { auth: 'unknown', note: '专线未就绪' });
  assert.equal(latest(paths).accounts['alt-claude'].reason, '专线未就绪');
  assert.deepEqual(latest(paths).accounts['alt-claude'].windows, []);
  assert.equal(latest(paths).accounts['alt-claude'].last.windows[0].remainingPercent, 20);
  connected = true;
  await run();
  assert.equal(latest(paths).accounts['alt-claude'].status, 'ok');
  assert.equal(calls, 2);
});

// 2026-12-24 17:23：派活名单上 demo-account 显示「未知」，查询记录里那一轮唯独没有它
test('线路没查成也记一条，分得清是线路不通还是检查没回音；名单看得到原因和上次读数', async t => {
  const paths = fixture(t);
  let line = true, at = now;
  const run = () => refreshQuotas({}, [], { ...base, accounts: pick('alt-claude'), paths, clock: () => at, checkEntry: () => line, readQuota: () => reading(20) });
  const skipped = () => readFileSync(join(paths.directory, 'quota-events.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row)).filter(row => row.source === 'line-check');
  await run();
  for (const [state, kind] of [[null, 'line_unknown'], [false, 'line']]) {
    line = state;
    at += 4 * 60_000;
    await run();
    const event = skipped().at(-1);
    assert.deepEqual([event.account, event.ok, event.kind, event.at], ['alt-claude', false, kind, at]);
    assert.ok(Number.isInteger(event.durationMs));
    const row = quotaOf(latest(paths).accounts['alt-claude'], { now: at });
    assert.deepEqual([row.state, row.recent, row.failure], ['ok', true, kind], '十分钟内的读数接着用');
    assert.match(quotaLine(row, at), /剩 20%.*的读数，这次没读到：.+/);
  }
  assert.equal(skipped().length, 2);
  at += 30 * 60_000;
  await run();
  assert.match(quotaLine(quotaOf(latest(paths).accounts['alt-claude'], { now: at }), at), /^读不到：.+；38 分钟前读到 .*剩 60%.*只供参考$/);
});

test('经启动脚本检查的账号不看线路状态命令。整批共享一次检查，失败时禁用缓存和登录探测', async t => {
  const paths = fixture(t);
  let vmChecks = 0, hostChecks = 0, reads = 0, logins = 0;
  const run = online => refreshQuotas({}, [], {
    ...base, paths, accounts: pick('work-claude', 'alt-claude'), withLogin: true,
    checkStatus: () => { hostChecks++; return false; },
    checkEntry: () => { vmChecks++; if (!online) throw Error('unreachable'); return true; },
    readQuota: (_, account) => { reads++; return reading(account.id === 'alt-claude' ? 12 : 34); },
    login: () => { logins++; return { auth: 'in' }; }
  });
  assert.deepEqual((await run(true)).map(x => x.entry.windows[0].remainingPercent).sort(), [12, 34]);
  assert.deepEqual((await run(false)).map(x => x.login.auth), ['unknown', 'unknown']);
  assert.deepEqual([vmChecks, hostChecks, reads, logins], [2, 0, 2, 2]);
  for (const entry of Object.values(latest(paths).accounts)) {
    assert.equal(entry.reason, '专线状态未知');
    assert.deepEqual(entry.windows, []);
  }
});

test('登录检查超时但刚用这个登录查到额度，按已登录算', async t => {
  const paths = fixture(t);
  let at = now;
  const run = () => refreshQuotas({}, [], { ...base, clock: () => at, accounts: pick('main-agy'), paths, withLogin: true,
    login: () => ({ auth: 'unknown' }), readQuota: () => ({ ...reading(50), observedAt: at }) });
  assert.equal((await run())[0].login.auth, 'in');
  at += 5_000;
  assert.equal((await run())[0].login.auth, 'in');
});

test('额度写入后先回一行，登录补好后回完整的一行', async t => {
  const paths = fixture(t);
  const [account] = pick('main-kimi');
  const rows = [];
  const [row] = await refreshQuotas({}, [], { ...base, paths, accounts: [account], withLogin: true,
    readQuota: () => reading(30),
    login: () => {
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].login, { auth: 'unknown' });
      assert.deepEqual(rows[0].entry, latest(paths).accounts[account.id]);
      return { auth: 'in', subscriptionName: 'Andante' };
    },
    onAccount: row => rows.push(row)
  });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].entry, rows[1].entry);
  assert.deepEqual(rows[1], row);
  assert.equal(row.login.subscriptionName, 'Andante');
});

test('登录检查有独立时钟，按上次检查、文件变化和显式要求触发', async t => {
  const paths = fixture(t), [account] = pick('main-kimi');
  account.quota.credentials = join(paths.directory, 'credentials.json');
  let at = now, probes = 0;
  writeFileSync(account.quota.credentials, '{}');
  utimesSync(account.quota.credentials, new Date(at), new Date(at));
  const run = async extra => (await refreshQuotas({}, [], { ...base, clock: () => at, paths, accounts: [account],
    withLogin: true, manual: true, fresh: true, refresh: { loginMinutes: 2 },
    readQuota: () => ({ ...reading(25), observedAt: at }),
    login: () => ({ auth: 'in', subscriptionName: 'Plan ' + ++probes }), ...extra
  }))[0];
  assert.equal((await run()).login.subscriptionName, 'Plan 1');
  at += 61_000;
  assert.equal((await run()).login.subscriptionName, 'Plan 1');
  assert.equal((await run()).login.checkedAt, at);
  at += 60_000;
  assert.equal((await run()).login.subscriptionName, 'Plan 1');
  at += 121_000;
  // A shared cache can still supply numbers. It cannot renew the login check.
  assert.equal((await run({ readQuota: () => ({ ...reading(25), observedAt: at, cached: true }) })).login.subscriptionName, 'Plan 2');
  at += 20_000;
  utimesSync(account.quota.credentials, new Date(at), new Date(at));
  assert.equal((await run()).login.subscriptionName, 'Plan 3');
  at += 1;
  assert.equal((await run({ forceLogin: true })).login.subscriptionName, 'Plan 4');
  at += 1;
  rmSync(account.quota.credentials);
  assert.equal((await run()).login.subscriptionName, 'Plan 5');
  assert.equal(probes, 5);
});

test('登录超时或抛错保留套餐和检查时间，下轮仍查', async t => {
  const paths = fixture(t), accounts = pick('main-kimi');
  let at = now, probes = 0;
  const run = extra => refreshQuotas({}, [], { ...base, clock: () => at, paths, accounts,
    withLogin: true, fresh: true, manual: true, ...extra });
  const state = () => JSON.parse(readFileSync(paths.quotaState, 'utf8')).accounts['main-kimi'];
  await run({ readQuota: () => reading(25), login: () => ({ auth: 'in', subscriptionName: 'Test plan' }) });
  const first = state();
  for (const check of [() => ({ auth: 'unknown' }), () => { throw Error('fake'); }]) {
    at += 61_000;
    await run({ readQuota: () => ({ reason: '额度获取失败', failure: { kind: 'auth' } }),
      login: () => { probes++; return check(); } });
    assert.deepEqual(state().login, first.login);
    assert.deepEqual(state().loginCheck, first.loginCheck);
  }
  assert.equal(probes, 2);
});

test('只有本轮实时读数推进登录检查时间', async t => {
  const paths = fixture(t), accounts = pick('alt-claude');
  let at = now;
  const run = value => refreshQuotas({}, [], { ...base, clock: () => at, paths, accounts, fresh: true,
    readQuota: () => ({ ...reading(50), source: 'claude-oauth-usage', ...value }) });
  const check = () => JSON.parse(readFileSync(paths.quotaState, 'utf8')).accounts['alt-claude'].loginCheck.at;
  await run({});
  at += 61_000;
  await run({ observedAt: at, cached: true });
  assert.equal(check(), now);
  at += 61_000;
  await run({ observedAt: at - 1 });
  assert.equal(check(), now);
  at += 61_000;
  await run({ observedAt: at });
  assert.equal(check(), at);
});

test('Codex 官方读数失败时只接纳更新的会话记录，保留上次时间并按失败重查', async t => {
  const paths = fixture(t), accounts = pick('main-codex');
  const account = accounts[0];
  account.home = account.quota.sessions = paths.directory;
  const auth = join(account.home, 'auth.json');
  const login = at => {
    writeFileSync(auth, '{}');
    utimesSync(auth, at / 1000, at / 1000);
  };
  const rollout = at => writeFileSync(join(paths.directory, 'rollout-fake.jsonl'), JSON.stringify({
    timestamp: new Date(at).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex', secondary: { window_minutes: 10080,
      used_percent: 25, resets_at: later / 1000 } } }
  }) + '\n');
  let at = now, live = { login: { auth: 'unknown' }, windows: [] }, calls = 0;
  const run = async (fresh = true) => (await refreshQuotas({}, [], { ...base, clock: () => at,
    paths, accounts, fresh, appServer: () => { calls++; return live; } }))[0].entry;
  login(now - 3600_000);
  rollout(now - 600_000);
  assert.equal((await run()).source, 'codex-rollout');
  at += 60_000;
  live = { login: { auth: 'in' }, windows: reading(80).windows };
  const good = await run();
  assert.equal(good.source, 'codex-app-server');
  live = { login: { auth: 'in' }, windows: [] };
  at += 60_000;
  const failed = await run();
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.last.observedAt, good.observedAt);
  assert.deepEqual(failed.last.windows, good.windows);
  assert.deepEqual(latest(paths).accounts[account.id], failed);
  at += 60_000;
  rollout(good.observedAt);
  assert.equal((await run(false)).last.observedAt, good.observedAt);
  assert.equal(calls, 4);
  at += 60_000;
  rollout(good.observedAt + 1);
  assert.equal((await run()).source, 'codex-rollout');
  at += 60_000;
  login(at - 1);
  const changed = await run(false);
  assert.equal(changed.status, 'unavailable');
  assert.equal(changed.last, undefined);
  at += 60_000;
  rollout(at - 1);
  assert.equal((await run()).source, 'codex-rollout');
  at += 60_000;
  live = { login: { auth: 'out' }, windows: [] };
  const out = await run();
  assert.equal(out.status, 'unavailable');
  assert.equal(out.last, undefined);
});

test('Claude 短时共享缓存不能盖掉更新的客户端读数', async t => {
  const paths = fixture(t), accounts = pick('alt-claude');
  let at = now, value = { ...reading(80), source: 'claude-cli-usage' };
  const run = async () => (await refreshQuotas({}, [], { ...base, clock: () => at,
    paths, accounts, fresh: true, readQuota: () => value }))[0].entry;
  await run();
  at += 60_000;
  value = { ...reading(20), source: 'claude-oauth-usage', observedAt: now - 1000, cached: true };
  const failed = await run();
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.last.windows[0].remainingPercent, 80);
});

test('Codex 退回会话旧数后，重查期限内自动刷新不再启动', async t => {
  const paths = fixture(t), accounts = pick('main-codex');
  accounts[0].quota.sessions = paths.directory;
  const seenAt = now - 20 * 60_000;
  writeFileSync(join(paths.directory, 'rollout-fake.jsonl'), JSON.stringify({
    timestamp: new Date(seenAt).toISOString(), type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex', secondary: { window_minutes: 10080,
      used_percent: 25, resets_at: later / 1000 } } }
  }) + '\n');
  let at = now, starts = 0;
  const noAccount = { login: { auth: 'unknown' }, windows: [] };
  const run = () => refreshQuotas({}, [], { ...base, clock: () => at, paths, accounts, withLogin: true,
    appServer: () => { starts++; return noAccount; }, login: ctx => ctx.appServer().then(result => result.login) });
  for (const elapsed of [0, 5 * 60_000, 9 * 60_000 - 1, 9 * 60_000]) {
    at = now + elapsed;
    const [row] = await run();
    const observed = row.entry.last ?? row.entry;
    assert.equal(observed.source, 'codex-rollout');
    assert.equal(observed.observedAt, seenAt);
    assert.equal(row.entry.status, elapsed < 9 * 60_000 ? 'ok' : 'unavailable');
    assert.equal(starts, elapsed < 9 * 60_000 ? 1 : 2);
  }
});

test('落盘时旧结果或状态读失败，拒绝覆盖其他账号', async t => {
  for (const field of ['quotaLatest', 'quotaState']) {
    const paths = fixture(t), accounts = pick('main-kimi', 'main-agy');
    await refreshQuotas({}, [], { ...base, paths, accounts, readQuota: () => reading(40) });
    const original = readFileSync(paths[field], 'utf8');
    const other = field === 'quotaLatest' ? paths.quotaState : paths.quotaLatest;
    const otherOriginal = readFileSync(other, 'utf8');
    await assert.rejects(refreshQuotas({}, [], { ...base, clock: () => now + 61_000, paths,
      accounts: accounts.slice(0, 1), fresh: true, readQuota: () => {
        writeFileSync(paths[field], '{broken');
        return reading(20);
      }
    }), /读取失败，未能写入/);
    assert.equal(readFileSync(paths[field], 'utf8'), '{broken');
    assert.equal(readFileSync(other, 'utf8'), otherOriginal);
    writeFileSync(paths[field], original);
    assert.deepEqual(Object.values(latest(paths).accounts).map(entry => entry.windows[0].remainingPercent), [40, 40]);
  }
});

test('只有当次登录类或不明原因失败会提前查登录', async t => {
  const paths = fixture(t), accounts = pick('main-kimi');
  let at = now, probes = 0, result = reading(30);
  const run = () => refreshQuotas({}, [], { ...base, clock: () => at, paths, accounts,
    fresh: true, manual: true, withLogin: true,
    readQuota: () => result, login: () => { probes++; return { auth: 'in' }; }
  });
  await run();
  for (const [kind, expected] of [
    ['network', 1], ['server', 1], ['content', 1], ['timeout', 1], ['rate_limit', 1],
    ['auth', 2], ['expired', 3], ['signed_out', 4], ['unknown', 5]
  ]) {
    at += 61_000;
    result = { reason: '额度获取失败', failure: { kind } };
    await run();
    assert.equal(probes, expected, kind);
  }
});

test('自动过期时间分轻重，手点仍强制且成功后 15 秒内共用', async t => {
  const paths = fixture(t), accounts = pick('main-agy', 'main-codex', 'main-kimi');
  const calls = {};
  let at = now;
  const run = extra => refreshQuotas({}, [], { ...base, clock: () => at, paths, accounts,
    readQuota: (_, account) => {
      calls[account.tool] = (calls[account.tool] ?? 0) + 1;
      return { ...reading(30), observedAt: at };
    }, ...extra
  });
  await run();
  at += 301_000;
  await run();
  assert.deepEqual(calls, { agy: 1, codex: 1, kimi: 2 });
  at += 239_500;
  await run();
  assert.deepEqual(calls, { agy: 2, codex: 2, kimi: 2 });
  at += 20_000;
  await run({ fresh: true, manual: true });
  at += 10_000;
  await run({ fresh: true, manual: true });
  assert.deepEqual(calls, { agy: 3, codex: 3, kimi: 3 });
  at += 121_000;
  await run({ refresh: { lightMinutes: 2, heavyMinutes: 2 } });
  assert.deepEqual(calls, { agy: 4, codex: 4, kimi: 4 });
});

test('只记真正发出的查询，失败状态脱敏，超过 1 MiB 滚动', async t => {
  const paths = fixture(t), [account] = pick('main-kimi');
  const file = join(paths.directory, 'quota-events.jsonl');
  account.quota.credentials = join(paths.directory, 'kimi.json');
  writeFileSync(account.quota.credentials, JSON.stringify({ access_token: 'not-to-log' }));
  const readQuota = context => kimi.readQuota(context, account, { fetch: async (_url, _headers, _ms, _agent, fail) => {
    fail({ kind: 'server', status: 503, response: 'someone@example.com' });
    return null;
  } });
  await refreshQuotas({}, [], { ...base, paths, accounts: [account], readQuota, manual: true, fresh: true });
  await refreshQuotas({}, [], { ...base, paths, accounts: [account], readQuota: () => assert.fail('复用时不写日志') });
  const first = readFileSync(file, 'utf8');
  const { durationMs, ...data } = JSON.parse(first);
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(data, { at: now, account: account.id, source: 'kimi-usages', ok: false, kind: 'server', status: 503, trigger: 'manual' });
  const full = first.padEnd(1024 ** 2 - 1, ' ');
  writeFileSync(file, full);
  await collectQuotas({}, [], { ...base, clock: () => now + 61_000, paths, accounts: [account], readQuota });
  assert.equal(readFileSync(file + '.old', 'utf8'), full);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).trigger, 'dispatch');
});

test('验证链接只交给当次调用方，不落盘', async t => {
  const paths = fixture(t);
  const link = 'https://accounts.google.com/v3/signin/continue?private=1';
  const rows = [];
  await refreshQuotas({}, [], { ...base, accounts: pick('alt-agy'), paths, onAccount: row => rows.push(row),
    readQuota: () => agy.failure({ stderr: 'Please verify your account in your browser to continue:\n' + link, stdout: '' }) });
  assert.equal(rows[0].verificationUrl, link);
  assert.doesNotMatch(readFileSync(paths.quotaLatest, 'utf8') + readFileSync(paths.quotaState, 'utf8'), /accounts\.google/);
  assert.deepEqual(agy.failure({ timedOut: true }), { reason: '额度查询超时' });
  assert.deepEqual(agy.failure({ stderr: 'Error: Please sign in to view account usage.', stdout: '' }), { reason: '未登录' });
});

test('Claude 官方接口失败才用命令行读数，都失败时估算只给派活', async t => {
  const paths = fixture(t);
  const account = pick('alt-claude')[0];
  account.quota = { ...account.quota, credentials: join(paths.directory, 'none'), projects: join(paths.directory, 'none'),
    samples: join(paths.directory, 's.jsonl'), sharedCache: join(paths.directory, 'c.json') };
  const context = { connected: true, left: limit => limit };
  const none = async () => null;
  const live = await claude.readQuota(context, account, { fetch: none, runCli: async () => ({ code: 0, stdout: JSON.stringify({
    loggedIn: true, officialLogin: true, usage: ['Current session: 10% used', 'Current week (all models): 40% used'] }) }) });
  assert.equal(live.source, 'claude-cli-usage');
  assert.deepEqual(live.windows.map(window => window.remainingPercent), [90, 60]);

  writeFileSync(account.quota.sharedCache, JSON.stringify({ ts: Date.now() - 600_000, data: {
    five_hour: { utilization: 30, resets_at: new Date(Date.now() + 3600_000).toISOString() } } }));
  const failed = await claude.readQuota(context, account, { fetch: none, runCli: async () => ({ code: 2, stdout: '' }) });
  assert.equal(failed.windows, undefined);
  const [row] = await collectQuotas({}, [], { ...base, accounts: [account], paths, readQuota: () => failed });
  assert.equal(latest(paths).accounts['alt-claude'].status, 'unavailable');
  assert.equal(row.source, 'claude-estimate');
  assert.equal(row.fiveHour.remainingPercent, 70);
});

test('Claude 命令行用量只认账号整体的两个周期', () => {
  const at = Date.parse('2026-12-05T08:40:00Z');
  const rows = claude.parseCliUsage([
    'Current session: 0% used', 'Current week (all models): 99% used · resets Dec 6, 2:59am (Asia/Shanghai)',
    'Current week (Fable): 0% used · resets Dec 6, 3am (Asia/Shanghai)', 'Approximate · 10% used'
  ], at);
  assert.deepEqual(rows.map(row => [row.key, row.remainingPercent, row.resetsAt]),
    [['five_hour', 100, null], ['week', 1, Date.parse('2026-12-05T18:59:00Z')]]);
  assert.deepEqual(claude.parseCliUsage(['Current session: 101% used', 'Failed to load usage'], at), []);
  assert.equal(claude.parseCliUsage(['Current session: 37% used · resets 5pm (Asia/Shanghai)'], at)[0].resetsAt,
    Date.parse('2026-12-05T09:00:00Z'));
  assert.deepEqual(claude.parseAuth({ code: 0, stdout: '{"loggedIn":true,"officialLogin":true,"subscriptionType":"team"}' }),
    { auth: 'in', authSource: 'claude-auth-status', planType: 'team' });
  assert.equal(claude.parseAuth({ code: 0, stdout: '{"loggedIn":false}' }).auth, 'out');
  assert.equal(claude.parseAuth({ code: 2, stdout: '{"loggedIn":false}' }).auth, 'unknown');
  assert.equal(claude.parseAuth({ code: 0, stdout: '{"loggedIn":true,"officialLogin":false}' }).auth, 'unknown');
});

test('agy 用量：共享组、零额度、停用的 5 小时和纪元时间', () => {
  const body = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0, reset_time: '2099-01-05T10:00:00Z' },
      { window: '5h', disabled: true, remaining_fraction: 1,
        description: 'You have hit your weekly limit, the 5-hour limit does not currently apply.' }
    ] },
    { name: 'Claude and GPT models', buckets: [
      { window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      { window: 'weekly', remaining_fraction: 0.5, reset_time: '2099-01-05T10:03:00Z' }
    ] }
  ] } } };
  const [gemini, shared] = agy.parseUsage(JSON.stringify(body));
  assert.deepEqual(gemini.windows.map(row => [row.key, row.remainingPercent]), [['week', 0]]);
  assert.equal(shared.label, 'Claude / GPT');
  assert.deepEqual(shared.windows.map(row => [row.key, row.remainingPercent]), [['five_hour', 100], ['week', 50]]);
  assert.equal(shared.windows[0].resetsAt, null);
  body.command.data.groups[0].buckets.shift();
  assert.deepEqual(agy.parseUsage(JSON.stringify(body))[0].windows.map(row => [row.key, row.remainingPercent]), [['week', 0]]);
  assert.deepEqual(agy.parseUsage(JSON.stringify({ ...body, status: 'ERROR' })), []);
  const table = agy.parseUsage(['\x1b[32mGemini Models\x1b[0m\tFive Hour Limit Remaining\t82%\t2099-01-05T10:00:00Z',
    'GPT Models\tWeekly Limit Remaining\t95%\t2099-01-05T10:00:00Z'].join('\n'));
  assert.deepEqual(table.map(row => [row.label, row.windows[0].remainingPercent]), [['Gemini', 82], ['GPT', 95]]);
});

test('agy 登录检查只发握手和空会话，超时不算登出', async () => {
  const script = ["const rl=require('node:readline').createInterface({input:process.stdin});",
    "rl.on('line',line=>{const q=JSON.parse(line);",
    "if(q.method==='initialize')console.log(JSON.stringify({id:q.id,result:{protocolVersion:1}}));",
    "else if(q.method==='session/new'&&q.params.mcpServers.length===0)",
    "console.log(JSON.stringify({id:q.id,result:{sessionId:'t',_meta:{antigravity:{tier:{id:'g1',name:'Google AI Pro'}}}}}));",
    'else process.exit(33);});'].join('\n');
  const command = { command: process.execPath, args: ['-e', script], cwd: process.cwd() };
  assert.deepEqual(await agy.readAcp(command, 5000), { auth: 'in', authSource: 'agy-acp', subscriptionName: 'Google AI Pro' });
  assert.deepEqual(await agy.readAcp({ ...command, args: ['-e', 'process.stdin.resume()'] }, 100), { auth: 'unknown' });
  assert.equal(agy.parseSession({ error: { code: -32000 } }).auth, 'out');
  assert.equal(agy.parseSession({ error: { code: -32603 } }).auth, 'unknown');
});

test('agy 同账号复用订阅，登出跳过探测，强刷后只清理本次空会话', async t => {
  const { directory } = fixture(t);
  const trace = join(directory, 'trace');
  const launcher = join(directory, 'fake.sh');
  const brain = join(directory, 'antigravity-cli', 'brain', 'probe-id');
  const identity = 'test@example.invalid';
  const accountHash = createHash('sha256').update(identity).digest('hex');
  const previousLogin = { auth: 'in', subscriptionName: 'Pro', accountHash };
  const account = { ...pick('main-agy')[0], launcher, home: directory, args: [], route: 'direct' };
  const context = { config: { gitBash }, directory, left: limit => limit, previousLogin };
  writeFileSync(launcher, `#!/bin/sh
echo "$*" >> '${trace.replaceAll('\\', '/')}'
case "$1" in
  login) echo "  ${identity}  " ;;
  acp) read init; echo '{"id":1,"result":{"protocolVersion":1}}'
       read session; echo '{"id":2,"result":{"sessionId":"probe-id","_meta":{"antigravity":{"tier":{"id":"g1","name":"Pro"}}}}}' ;;
  conversations) sleep 0.2; echo cleaned >> '${trace.replaceAll('\\', '/')}' ;;
esac
`);
  const login = changes => agy.readLogin({ ...context, ...changes }, account);
  const cached = { ...previousLogin, authSource: 'agy-login-status' };
  assert.deepEqual(await login(), cached);
  const commands = () => readFileSync(trace, 'utf8').trim().split('\n');
  assert.deepEqual(commands(), ['login --status']);
  mkdirSync(join(brain, 'scratch', 'nested'), { recursive: true });
  mkdirSync(join(brain, '.user_uploaded'));
  const refreshed = { ...previousLogin, authSource: 'agy-acp' };
  assert.deepEqual(await login({ forceLogin: true }), refreshed);
  assert.deepEqual(await login(), cached);
  assert.deepEqual(commands().slice(1), ['login --status', 'acp --disable-telemetry',
    'conversations clean --yes probe-id', 'cleaned', 'login --status']);
  assert.equal(existsSync(brain), false);
  mkdirSync(join(brain, 'scratch'), { recursive: true });
  const file = join(brain, 'scratch', 'keep.txt');
  writeFileSync(file, 'keep');
  assert.deepEqual(await login({ previousLogin: { ...previousLogin, accountHash: 'changed' } }), refreshed);
  assert.deepEqual(await login(), cached);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
  assert.equal(commands().filter(line => line === 'cleaned').length, 2);
  writeFileSync(launcher, '#!/bin/sh\necho "$*" >> "' + trace.replaceAll('\\', '/') + '"\nexit 1\n');
  const before = commands().length;
  assert.deepEqual(await login({ forceLogin: true }), { auth: 'out', authSource: 'agy-login-status' });
  assert.deepEqual(commands().slice(before), ['login --status']);
});

test('agy 出数就先用上，不等它收尾，也不提前结束它；同一个号的登录检查等它退出再起', async t => {
  const paths = fixture(t), trace = join(paths.directory, 'trace.txt'), script = join(paths.directory, 'agy.sh');
  const usage = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.4, reset_time: '2099-01-05T10:00:00Z' }] }] } } });
  // 分两截出数，再收尾两秒
  writeFileSync(script, `#!/bin/sh
echo "start $1 skip=$HERDWARDEN_SKIP" >> '${trace.replaceAll('\\', '/')}'
if [ "$1" = usage ]; then printf '%s' '${usage.slice(0, 40)}'; sleep 0.3; printf '%s\\n' '${usage.slice(40)}'; sleep 2; fi
echo "end $1" >> '${trace.replaceAll('\\', '/')}'
`);
  const account = { ...pick('main-agy')[0], launcher: script.replaceAll('\\', '/'), args: [], route: 'direct' };
  const context = { config: { gitBash }, directory: paths.directory, left: limit => limit };
  const read = await agy.readQuota(context, account);
  assert.deepEqual(read.windows.map(row => row.remainingPercent), [40]);
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), ['start usage skip=1'], '返回时它还没收尾');
  await agy.readLogin(context, account);
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), ['start usage skip=1', 'end usage', 'start login skip=1', 'end login', 'start acp skip=1', 'end acp']);
});

test('Codex 官方接口给登录、套餐和额度，不带出邮箱；失败才读会话记录', async () => {
  const script = `const rl=require("node:readline").createInterface({input:process.stdin});
    rl.on("line",line=>{const p=JSON.parse(line);
    if(p.method==="initialize")console.log('{"id":1,"result":{}}');
    if(p.method==="account/read"){if(p.params.refreshToken!==false)process.exit(2);
      console.log('{"id":2,"result":{"account":{"type":"chatgpt","planType":"prolite","email":"never-output@example.test"}}}');}
    if(p.method==="account/rateLimits/read")console.log('{"id":3,"result":{"rateLimits":{"primary":{"windowDurationMins":10080,"usedPercent":8,"resetsAt":4070908800}}}}');});`;
  const live = await codex.readAppServer({ command: process.execPath, args: ['-e', script], env: process.env }, 5000);
  assert.deepEqual(live.login, { auth: 'in', authSource: 'codex-app-server', planType: 'prolite' });
  assert.deepEqual(live.windows.map(row => [row.key, row.remainingPercent]), [['week', 92]]);
  assert.ok(!JSON.stringify(live).includes('never-output'));
  assert.deepEqual(codex.parseRateLimits({ rateLimits: { primary: { usedPercent: 11 } } }), []);
  const context = { config: {}, connected: true, left: limit => limit, appServer: async () => live };
  const [account] = pick('main-codex');
  assert.equal((await codex.readQuota(context, account)).source, 'codex-app-server');
  account.quota.sessions = 'Z:/missing';
  const none = await codex.readQuota({ ...context, appServer: async () => ({ login: { auth: 'in' }, windows: [] }) }, account);
  assert.deepEqual(none, { reason: '额度获取失败', login: { auth: 'in' } });
  assert.equal(codex.parseLoginStatus({ stderr: 'Not logged in', code: 1 }), 'out');
  assert.equal(codex.parseLoginStatus({ stderr: 'Not logged in', code: 1, timedOut: true }), 'unknown');
});

test('Kimi 登录状态只走本机回环，过期和登出分开', async () => {
  const provider = status => ({ code: 0, data: { managed_provider: { name: 'managed:kimi-code', status } } });
  for (const [status, auth] of [['authenticated', 'in'], ['unauthenticated', 'out'], ['expired', 'expired'],
    ['revoked', 'expired'], ['unknown', 'unknown']]) assert.equal(kimi.parseAuth(provider(status)).auth, auth);
  assert.equal(kimi.parseAuth({ ...provider('authenticated'), code: 40101 }).auth, 'unknown');
  assert.equal(kimi.parseSubscription({ code: 0, data: { kind: 'ok', userInfo: { userLevelName: 'Pro', phone: { number: 'x' } } } }), 'Pro');
  const server = ["const s=require('node:http').createServer((q,r)=>{",
    "if(q.headers.authorization!=='Bearer once'||q.method!=='GET'){r.writeHead(403);r.end();return;}",
    "if(q.url!=='/api/v1/auth'){r.writeHead(404);r.end();return;}",
    `r.end(${JSON.stringify(JSON.stringify(provider('authenticated')))});});`,
    "s.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({origin:'http://127.0.0.1:'+s.address().port,token:'once'})));",
    "process.stdin.resume();process.stdin.on('end',()=>s.close());"].join('\n');
  assert.deepEqual(await kimi.readLocalAccount({ command: process.execPath, args: ['-e', server] }, 5000),
    { auth: 'in', authSource: 'kimi-local-auth' });
  const foreign = "console.log(JSON.stringify({origin:'http://example.invalid:8888',token:'x'}));process.stdin.resume()";
  assert.equal((await kimi.readLocalAccount({ command: process.execPath, args: ['-e', foreign] }, 3000)).auth, 'unknown');
});

test('Claude 限流期内不问接口只走命令行，记下命令行没取到的原因', async t => {
  const paths = fixture(t);
  const account = pick('alt-claude')[0];
  account.quota = { ...account.quota, credentials: join(paths.directory, 'none'), projects: join(paths.directory, 'none'),
    samples: join(paths.directory, 's.jsonl'), sharedCache: join(paths.directory, 'c.json') };
  const runCli = async () => ({ code: 0, stdout: '{"loggedIn":true,"officialLogin":true,"usage":[]}' });
  const limited = await claude.readQuota({ connected: true, limited: true, left: limit => limit }, account,
    { fetch: () => assert.fail('限流期内不问接口'), runCli });
  assert.deepEqual(limited.failure, { kind: 'rate_limit', status: 429, commandLine: 'empty' });
  const signedOut = await claude.readQuota({ connected: true, left: limit => limit }, account, { runCli });
  assert.equal(signedOut.failure.kind, 'signed_out');
  const slow = await claude.readQuota({ connected: true, left: () => 5000 }, account,
    { fetch: async () => null, runCli: () => assert.fail('时间不够') });
  assert.equal(slow.failure.commandLine, 'skipped');
});

test('Kimi 令牌快到期先让客户端续再查，续不了报登录已过期', async t => {
  const paths = fixture(t);
  const file = join(paths.directory, 'kimi.json');
  const account = { quota: { credentials: file } };
  const save = (token, seconds) => writeFileSync(file, JSON.stringify({ access_token: token, expires_at: Date.now() / 1000 + seconds }));
  const sent = [];
  const fetch = async (url, headers) => { sent.push(headers.Authorization); return { usages: { limit_5h: { used_ratio: 0.25 } } }; };
  let renewals = 0, renews = true;
  const context = { left: limit => limit, localAccount: async () => { renewals++; if (renews) save('new', 900); } };

  save('current', 600);
  await kimi.readQuota(context, account, { fetch });
  save('old', 30);
  const read = await kimi.readQuota(context, account, { fetch });
  assert.equal(read.windows[0].remainingPercent, 75);
  assert.deepEqual([renewals, sent], [1, ['Bearer current', 'Bearer new']]);
  renews = false;
  save('old', -5);
  assert.deepEqual(await kimi.readQuota(context, account, { fetch: () => assert.fail('过期了不查') }),
    { reason: '额度获取失败', failure: { kind: 'expired' } });
  writeFileSync(file, '{}');
  assert.equal((await kimi.readQuota(context, account, { fetch })).failure.kind, 'signed_out');
});

test('Kimi 的额度和登录检查共用一次客户端', async t => {
  const paths = fixture(t);
  let runs = 0;
  await refreshQuotas({}, [], { ...base, accounts: pick('main-kimi'), paths, withLogin: true,
    localClient: async () => { runs++; await new Promise(done => setTimeout(done, 30)); return { auth: 'in' }; },
    readQuota: async context => { await context.localAccount(); return reading(50); },
    login: context => context.localAccount() });
  assert.equal(runs, 1);
});

test('线路没查出来不算断线：旧读数和原因照给，下一批立即重查，限流等待不清', async t => {
  const paths = fixture(t);
  let connected = true, calls = 0, at = now, result = reading(20);
  const run = () => refreshQuotas({}, [], { ...base, clock: () => at, accounts: pick('alt-claude'), paths,
    checkEntry: () => connected, readQuota: () => { calls++; return result; } });
  await run();
  connected = null;
  const [unsure] = await run();
  assert.equal(unsure.entry.reason, '专线状态未知');
  assert.equal(unsure.entry.failure.kind, 'line_unknown');
  assert.equal(unsure.entry.last.windows[0].remainingPercent, 20);
  assert.equal(calls, 1);
  connected = true;
  await run();
  assert.equal(calls, 2);

  result = { reason: '额度获取失败', failure: { kind: 'rate_limit', status: 429 } };
  at += 600_000; await run();
  connected = null; await run();
  connected = true;
  const [row] = await run();
  assert.equal(row.entry.failure.kind, 'rate_limit');
  assert.equal(calls, 3);
});

test('额度入口按覆盖、登记、默认顺序选择，换入口后旧读数失效', async t => {
  const { readingKey } = await import('../lib/evidence.mjs');
  const { directory } = fixture(t);
  const launcher = join(directory, 'entry');
  writeFileSync(launcher + '.cmd', '@exit /b 1');
  const item = { ...registered.accounts.find(a => a.id === 'main-codex'), launcher };
  const account = mergeAccounts([], { accounts: [item] })[0];
  const override = mergeAccounts([{ id: item.id, launcher: 'override' }], { accounts: [item] })[0];
  assert.equal(account.launcher, launcher);
  assert.equal(override.launcher, 'override');
  assert.notEqual(readingKey({}, account, []), readingKey({}, override, []));
  if (process.platform === 'win32') {
    const plan = launcherCommand({}, account, ['app-server']);
    assert.match(plan.command, /cmd.exe$/i);
    assert.ok(plan.args.join(' ').includes('entry.cmd'));
    assert.equal(plan.args.join(' ').split('app-server').length, 2);
  }
});
