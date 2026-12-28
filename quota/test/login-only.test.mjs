import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentOf } from '../../src/agents/index.mjs';
import { collectQuotas, refreshQuotas } from '../lib/quota.mjs';
import { loginOnlySource, parseAuthCheck } from '../lib/sources/login-only.mjs';
import { quotaAccounts, activeAccounts, mergeAccounts } from '../lib/registry.mjs';
import { dataPaths } from '../lib/state.mjs';
import { createStoredQuotaReader } from '../lib/stored.mjs';
import { quotaLine, quotaOf, judgeAccounts } from '../../src/selection.mjs';

const now = Date.parse('2026-12-27T06:00:00Z');
const sub = { id: 'google-ai-ultra', name: 'Google AI Ultra', billing: '登录 7 天一到期', authSource: 'pi-auth-check' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'login-only-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dataPaths({ AI_POOL_DIR: dir });
}

test('parseAuthCheck 区分已登录、未登录（含退出码 1）和查不到', () => {
  assert.deepEqual(
    parseAuthCheck({ code: 0, stdout: '{"status":"ready","provider":"google-ai-ultra","authType":"oauth"}' }, sub),
    { auth: 'in', authSource: 'pi-auth-check', subscriptionName: 'Google AI Ultra' }
  );
  assert.deepEqual(
    parseAuthCheck({ code: 1, stdout: '{"status":"not_ready","provider":"google-ai-ultra","reason":"credentials_not_configured"}' }, sub),
    { auth: 'out', authSource: 'pi-auth-check' }
  );
  assert.equal(parseAuthCheck({ code: 2, stdout: '{"status":"invalid","provider":"google-ai-ultra","reason":"invalid_state"}' }, sub).auth, 'unknown');
  assert.equal(parseAuthCheck({ code: 1, stdout: '{"status":"not_ready","provider":"google-ai-ultra","reason":"provider_not_found"}' }, sub).auth, 'unknown');
  assert.equal(parseAuthCheck({ code: 0, stdout: '{"status":"ready","provider":"other-provider"}' }, sub).auth, 'unknown');
  assert.equal(parseAuthCheck({ code: null, timedOut: true, stdout: '{"status":"ready"}' }, sub).auth, 'unknown');
  assert.equal(parseAuthCheck({ code: 0, launchError: true, stdout: '' }, sub).auth, 'unknown');
  assert.equal(parseAuthCheck({ code: 0, stdout: 'not-json' }, sub).auth, 'unknown');
});

test('Pi 适配器声明 login-only 来源；没配 quotaSource 时不进采集名单，DeepSeek 不出现', () => {
  const meta = agentOf('pi').quotaMeta;
  assert.equal(meta.kind, 'login-only');
  assert.equal(meta.subscriptions[0].name, 'Google AI Ultra');
  assert.equal(meta.subscriptions[0].billing, '登录 7 天一到期');
  assert.equal(meta.subscriptions[0].quotaText, '本月额度，官方不提供剩余数');

  const baseRegistry = {
    clients: [{ id: 'pi', label: 'Pi' }, { id: 'dsh', label: 'DeepSeek Harness' }],
    accounts: [
      { id: 'home-pi', client: 'pi', label: 'Pi', command: 'pi', home: 'X:/pi', route: 'clash', quotaSource: null, dispatch: 'named', env: {} },
      { id: 'demo-dsh', client: 'dsh', label: 'DeepSeek Harness', command: 'dsh', home: 'X:/dsh', route: 'direct', quotaSource: null, dispatch: 'off', env: {} },
    ],
  };
  assert.deepEqual(quotaAccounts({ accounts: mergeAccounts([], baseRegistry) }), []);
  assert.deepEqual(activeAccounts({ accounts: mergeAccounts([], baseRegistry) }), []);

  const enabled = structuredClone(baseRegistry);
  enabled.accounts[0].quotaSource = 'pi-auth-check';
  assert.deepEqual(quotaAccounts({ accounts: mergeAccounts([], enabled) }).map((a) => a.id), ['home-pi']);
  assert.deepEqual(activeAccounts({ accounts: mergeAccounts([], enabled) }).map((a) => a.id), ['home-pi']);
});

test('login-only 来源不反复起客户端：按 loginMinutes 和凭证变更时间检查，且离线可用', async (t) => {
  const paths = fixture(t);
  const authFile = join(paths.directory, 'auth.json');
  writeFileSync(authFile, '{}');
  utimesSync(authFile, new Date(now), new Date(now));

  const account = {
    id: 'home-pi', tool: 'pi', label: 'Pi', route: 'clash', home: paths.directory,
    dispatch: 'named', launcher: 'X:/fake/pi.cmd', quotaSource: 'pi-auth-check', args: [], env: {},
    quota: { type: 'pi-auth-check' },
  };
  let at = now, probes = 0, nextAuth = { auth: 'in', authSource: 'pi-auth-check', subscriptionName: 'Google AI Ultra' };
  const run = (extra = {}) => refreshQuotas({}, [], {
    accounts: [account], paths, clock: () => at, withLogin: true, checkStatus: () => false,
    refresh: { lightMinutes: 5, loginMinutes: 60 },
    login: () => { probes++; return nextAuth; },
    ...extra,
  });

  const [first] = await run();
  assert.equal(first.entry.status, 'login_only');
  assert.equal(first.entry.reason, '官方不提供剩余额度');
  assert.equal(first.entry.failure, undefined);
  assert.equal(first.entry.subscriptions[0].name, 'Google AI Ultra');
  assert.equal(first.login.auth, 'in');
  assert.equal(probes, 1);

  // 5 分钟后自动刷新、手动刷新都不重复查登录
  at += 5 * 60_000;
  await run();
  await run({ fresh: true, manual: true });
  assert.equal(probes, 1);

  // 60 分钟到了再查一次（未登录）
  nextAuth = { auth: 'out', authSource: 'pi-auth-check' };
  at += 56 * 60_000;
  const [out] = await run();
  assert.equal(out.entry.status, 'login_only');
  assert.equal(out.login.auth, 'out');
  assert.equal(probes, 2);

  // auth.json mtime 变化立即重查
  at += 1000;
  utimesSync(authFile, new Date(at), new Date(at));
  nextAuth = { auth: 'in', authSource: 'pi-auth-check', subscriptionName: 'Google AI Ultra' };
  const [back] = await run();
  assert.equal(back.login.auth, 'in');
  assert.equal(probes, 3);
});

test('stored 读取器不过期 login_only，并实时跟随 ledger 用完 / 重置 / 恢复', async (t) => {
  const paths = fixture(t);
  const registry = {
    clients: [{ id: 'pi', label: 'Pi' }],
    accounts: [{ id: 'home-pi', client: 'pi', label: 'Pi', command: 'pi', home: paths.directory, route: 'clash', quotaSource: 'pi-auth-check', dispatch: 'named', env: {} }],
  };
  const account = mergeAccounts([], registry)[0];
  await refreshQuotas({}, [], {
    accounts: [account], paths, clock: () => now, withLogin: true, checkStatus: () => true,
    login: () => ({ auth: 'in', authSource: 'pi-auth-check', subscriptionName: 'Google AI Ultra' }),
  });

  const read = createStoredQuotaReader();
  // 过去 24 小时仍显示 login_only，不会变成读数已过期
  const later = read(paths, { registry, refresh: { lightMinutes: 5 }, now: now + 86_400_000 })['home-pi'];
  assert.equal(later.quota.status, 'login_only');
  assert.equal(later.quota.exhausted, null);

  // 记一条带重置时间的用完记录
  const resetAt = now + 3 * 3600_000;
  writeFileSync(paths.ledger, JSON.stringify({ accountId: 'home-pi', result: 'quota_exhausted', endedAt: new Date(now).toISOString(), resetsAt: new Date(resetAt).toISOString() }) + '\n');
  assert.equal(read(paths, { registry, refresh: {}, now: now + 60_000 })['home-pi'].quota.exhausted.resetsAt, resetAt);
  // 过了重置时间回到正常
  assert.equal(read(paths, { registry, refresh: {}, now: resetAt })['home-pi'].quota.exhausted, null);

  // 记一条没给重置时间的用完记录
  writeFileSync(paths.ledger, JSON.stringify({ accountId: 'home-pi', result: 'quota_exhausted', endedAt: new Date(now).toISOString() }) + '\n');
  assert.deepEqual(read(paths, { registry, refresh: {}, now: now + 3600_000 })['home-pi'].quota.exhausted, { endedAt: now, resetsAt: null });

  // 后来又成功完成任务，回到正常
  writeFileSync(paths.ledger, [
    JSON.stringify({ accountId: 'home-pi', result: 'quota_exhausted', endedAt: new Date(now).toISOString() }),
    JSON.stringify({ accountId: 'home-pi', result: 'completed', endedAt: new Date(now + 10_000).toISOString() }),
  ].join('\n') + '\n');
  assert.equal(read(paths, { registry, refresh: {}, now: now + 20_000 })['home-pi'].quota.exhausted, null);
});

test('多份订阅数据结构：readLogin 逐份查询并保留全部结果', async () => {
  const seen = [];
  const src = loginOnlySource({
    type: 'multi-check',
    source: 'multi-check',
    subscriptions: [
      { id: 'sub-a', name: 'Plan A', authArgs: ['auth', 'check', '--provider', 'sub-a', '--json'] },
      { id: 'sub-b', name: 'Plan B', authArgs: ['auth', 'check', '--provider', 'sub-b', '--json'] },
    ],
  }, {
    run: async (plan) => {
      seen.push(plan.args);
      const joined = plan.args.join(' ');
      return joined.includes('sub-b')
        ? { code: 0, stdout: '{"status":"ready","provider":"sub-b"}' }
        : { code: 1, stdout: '{"status":"not_ready","provider":"sub-a","reason":"credentials_not_configured"}' };
    },
  });
  const login = await src.readLogin({ config: {}, left: (n) => n }, { id: 'x', launcher: 'X:/fake.cmd', env: {}, args: [] });
  assert.equal(login.auth, 'in');
  assert.equal(login.subscriptionName, 'Plan B');
  assert.deepEqual(login.subscriptions.map((s) => [s.id, s.auth]), [['sub-a', 'out'], ['sub-b', 'in']]);
  assert.equal(seen.length, 2);
});

test('dispatchRow、quotaOf、quotaLine、judgeAccounts 对 login-only 统一显示官方不提供剩余额度且保持点名才用', async (t) => {
  const paths = fixture(t);
  const account = {
    id: 'home-pi', tool: 'pi', client: 'pi', label: 'Pi', route: 'direct', home: paths.directory,
    dispatch: 'named', launcher: 'X:/fake/pi.cmd', quotaSource: 'pi-auth-check', args: [], env: {},
    quota: { type: 'pi-auth-check' },
  };
  const [dispatched] = await collectQuotas({}, [], { accounts: [account], paths, clock: () => now, checkStatus: () => true });
  assert.equal(dispatched.available, true);
  assert.equal(dispatched.reason, '官方不提供剩余额度');
  assert.equal(dispatched.loginOnly, true);

  const entry = { status: 'login_only', reason: '官方不提供剩余额度', windows: [], groups: null };
  assert.equal(quotaLine(quotaOf(entry, { now })), '官方不提供剩余额度');
  assert.equal(quotaLine(quotaOf(null, { now, noQuotaText: '官方不提供剩余额度' })), '官方不提供剩余额度');

  const [judged] = judgeAccounts([account], { quota: () => quotaOf(entry, { now }), now });
  assert.equal(judged.available, true);
  assert.equal(judged.permission, 'named');
  assert.equal(judged.needsUserQuote, true);
});
