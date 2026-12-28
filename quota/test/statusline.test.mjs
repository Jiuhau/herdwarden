import './setup.mjs';
import { registryFile } from './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectQuotas, refreshQuotas } from '../lib/quota.mjs';
import { mergeAccounts } from '../lib/registry.mjs';
import { dataPaths } from '../lib/state.mjs';
import { quotaWindow } from '../lib/windows.mjs';

const registered = JSON.parse(readFileSync(registryFile, 'utf8'));
const now = Date.parse('2026-12-16T06:00:00Z');
const later = now + 3600_000;
const MINUTE = 60_000;

function lab(t, id = 'work-claude') {
  const directory = mkdtempSync(join(tmpdir(), 'ai-pool-line-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const paths = dataPaths({ AI_POOL_DIR: directory });
  const accounts = mergeAccounts([], registered).filter(account => account.id === id);
  mkdirSync(join(directory, 'statusline'));
  const line = (observedAt, windows) => writeFileSync(join(directory, 'statusline', `${id}.json`), JSON.stringify({ schema: 1,
    account: id, source: `${accounts[0].tool}-statusline`,
    windows: windows.map(([key, remainingPercent, group = null]) => ({ group, key, remainingPercent, resetsAt: later, observedAt })) }));
  const calls = { read: 0, route: 0 };
  const options = { accounts, paths, clock: () => now, maxAgeMs: MINUTE,
    checkStatus: () => { calls.route++; return true; }, checkEntry: () => { calls.route++; return true; },
    readQuota: () => { calls.read++; return { source: 'test-official', observedAt: now,
      windows: [quotaWindow('five_hour', 80, later), quotaWindow('week', 70, later)] }; } };
  const run = async (extra = {}, ledger = []) => (await refreshQuotas({}, ledger, { ...options, ...extra }))[0];
  return { directory, accounts, paths, line, calls, options, run };
}
const BOTH = [['five_hour', 40], ['week', 50]];

test('够新的状态栏读数直接用：不查线路、不查登录、不问接口', async t => {
  const box = lab(t);
  box.line(now - 4 * MINUTE, BOTH);
  const row = await box.run({ withLogin: true, login: () => assert.fail('不该启动客户端') });
  assert.deepEqual(box.calls, { read: 0, route: 0 });
  assert.equal(row.entry.source, 'claude-statusline');
  assert.deepEqual(row.entry.windows, [quotaWindow('five_hour', 40, later), quotaWindow('week', 50, later)]);
  assert.equal(row.login.auth, 'in');
  assert.equal(JSON.parse(readFileSync(box.paths.quotaLatest, 'utf8')).accounts['work-claude'].source, 'claude-statusline');
});

test('手动刷新、--fresh、超龄、缺窗口都走官方；过期的状态栏结果不当缓存用', async t => {
  for (const [extra, at, windows] of [[{ manual: true, fresh: true }, now, BOTH], [{ fresh: true }, now, BOTH],
    [{}, now - 6 * MINUTE, BOTH], [{}, now, [['five_hour', 40]]]]) {
    const box = lab(t);
    box.line(at, windows);
    assert.equal((await box.run(extra)).entry.source, 'test-official');
  }
  const box = lab(t);
  box.line(now - MINUTE, BOTH);
  await box.run();
  const row = await box.run({ clock: () => now + 5 * MINUTE });
  assert.equal(row.entry.source, 'test-official');
});

test('线路断开：页面照样显示，派活仍然不可用', async t => {
  const box = lab(t);
  box.line(now - MINUTE, BOTH);
  const down = { checkStatus: () => false, checkEntry: () => false };
  assert.equal((await box.run(down)).entry.status, 'ok');
  const [row] = await collectQuotas({}, [], { ...box.options, ...down });
  assert.deepEqual([row.source, row.fiveHour.remainingPercent, row.available], ['claude-statusline', 40, false]);
  const [up] = await collectQuotas({}, [], box.options);
  assert.deepEqual([up.available, up.weekly.remainingPercent, box.calls.read], [true, 50, 0]);
});

test('重来源的状态栏读数在 10 分钟内够新，派活仍按原来的期限', async t => {
  const box = lab(t, 'main-codex');
  box.line(now - 7 * MINUTE, BOTH);
  assert.equal((await box.run()).entry.source, 'codex-statusline');
  assert.deepEqual(box.calls, { read: 0, route: 0 });
  const [dispatch] = await collectQuotas({}, [], box.options);
  assert.equal(dispatch.source, 'test-official');
  assert.equal(box.calls.read, 1);
});

test('官方读数补回额度后，更早的状态栏低值盖不回来；更新的读数才用', async t => {
  const box = lab(t);
  box.line(now - MINUTE, BOTH);
  await box.run({ fresh: true, manual: true });
  const row = await box.run();
  assert.deepEqual([row.entry.source, row.entry.windows[0].remainingPercent], ['test-official', 80]);
  box.line(now + 1000, BOTH);
  assert.equal((await box.run({ clock: () => now + 2000 })).entry.source, 'claude-statusline');
  // 状态栏结果写进去以后，官方时间仍然记得
  box.line(now - MINUTE, BOTH);
  assert.equal((await box.run({ clock: () => now + 3000 })).entry.source, 'test-official');
});

test('早于额度耗尽记录或重新登录的读数不用', async t => {
  const box = lab(t);
  box.line(now - MINUTE, BOTH);
  const exhausted = [{ accountId: 'work-claude', result: 'quota_exhausted', endedAt: new Date(now - 30_000).toISOString() }];
  assert.equal((await box.run({}, exhausted)).entry.source, 'test-official');

  const again = lab(t);
  const credentials = join(again.directory, 'credentials.json');
  writeFileSync(credentials, '{}');
  utimesSync(credentials, new Date(now - 30_000), new Date(now - 30_000));
  again.accounts[0].quota.credentials = credentials;
  again.line(now - MINUTE, BOTH);
  assert.equal((await again.run()).entry.source, 'test-official');
});

test('agy 的分组和计费组跟官方查询一个样', async t => {
  const box = lab(t, 'main-agy');
  box.line(now - MINUTE, [['five_hour', 90, 'Gemini'], ['week', 25, 'Gemini'],
    ['five_hour', 100, 'Claude / GPT'], ['week', 60, 'Claude / GPT']]);
  const { entry } = await box.run();
  assert.equal(entry.source, 'agy-statusline');
  assert.deepEqual(entry.windows.map(w => w.remainingPercent), [90, 25]);
  assert.deepEqual(entry.groups.map(g => g.label), ['Gemini', 'Claude / GPT']);
});
