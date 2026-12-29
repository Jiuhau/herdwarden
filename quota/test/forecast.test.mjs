import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MAX_SAMPLES, attachForecasts, forecastWindow, recordSamples, sampleKey } from '../lib/forecast.mjs';
import { refreshQuotas } from '../lib/quota.mjs';
import { dataPaths } from '../lib/state.mjs';
import { createStoredQuotaReader, storedQuotaRows } from '../lib/stored.mjs';
import { quotaWindow } from '../lib/windows.mjs';
import { mergeAccounts } from '../lib/registry.mjs';
import { registryFile } from './setup.mjs';

const T0 = Date.parse('2026-12-29T06:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const registered = JSON.parse(fs.readFileSync(registryFile, 'utf8'));

function tempPaths(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pool-forecast-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dataPaths({ AI_POOL_DIR: dir });
}

test('recordSamples：只记有效读数、限制长度、重置或大幅回升清零重算', () => {
  const reset1 = T0 + 5 * HOUR;
  const reset2 = T0 + 10 * HOUR;
  const entry = (observedAt, pct, resetsAt = reset1, status = 'ok') => ({
    status, observedAt, windows: [quotaWindow('five_hour', pct, resetsAt)],
  });

  // 非 ok 读数不写入
  assert.equal(recordSamples(undefined, entry(T0, 80, reset1, 'unavailable')), undefined);

  let samples = recordSamples(undefined, entry(T0, 80));
  samples = recordSamples(samples, entry(T0 + 10 * MIN, 75));
  assert.deepEqual(samples.five_hour, { resetsAt: reset1, points: [[T0, 80], [T0 + 10 * MIN, 75]] });

  // 乱序更早的点忽略；同时间点值不同则覆盖
  samples = recordSamples(samples, entry(T0 + 5 * MIN, 78));
  assert.equal(samples.five_hour.points.length, 2);
  samples = recordSamples(samples, entry(T0 + 10 * MIN, 74));
  assert.deepEqual(samples.five_hour.points.at(-1), [T0 + 10 * MIN, 74]);

  // 超过 MAX_SAMPLES 只留最近 MAX_SAMPLES 条
  for (let i = 1; i <= MAX_SAMPLES + 5; i++) {
    samples = recordSamples(samples, entry(T0 + (10 + i) * MIN, Math.max(0, 74 - i * 0.5)));
  }
  assert.equal(samples.five_hour.points.length, MAX_SAMPLES);

  // 同周期大幅回升（>5%）清零重算
  const refunded = recordSamples(samples, entry(T0 + 2 * HOUR, 95, reset1));
  assert.deepEqual(refunded.five_hour.points, [[T0 + 2 * HOUR, 95]]);

  // 周期重置（resetsAt 变化）清零重算
  const nextCycle = recordSamples(refunded, entry(T0 + 5 * HOUR, 100, reset2));
  assert.deepEqual(nextCycle.five_hour, { resetsAt: reset2, points: [[T0 + 5 * HOUR, 100]] });
});

test('forecastWindow：采样不足、间隔过短、无消耗、已耗尽或跨周期不瞎猜', () => {
  const reset = T0 + 4 * HOUR;
  const win = (pct, resetsAt = reset) => quotaWindow('five_hour', pct, resetsAt);
  const bucket = (points, resetsAt = reset) => ({ resetsAt, points });

  assert.equal(forecastWindow(win(50), bucket([[T0, 50]]), T0), null);
  assert.equal(forecastWindow(win(50), bucket([[T0, 60], [T0 + MIN, 50]]), T0 + MIN), null);
  assert.equal(forecastWindow(win(50), bucket([[T0, 50], [T0 + 30 * MIN, 50]]), T0 + 30 * MIN), null);
  assert.equal(forecastWindow(win(50), bucket([[T0, 45], [T0 + 30 * MIN, 50]]), T0 + 30 * MIN), null);
  assert.equal(forecastWindow(win(0.5), bucket([[T0, 20], [T0 + 30 * MIN, 0.5]]), T0 + 30 * MIN), null);
  assert.equal(forecastWindow(win(50), bucket([[T0, 60], [T0 + 30 * MIN, 50]], reset + 5 * HOUR), T0 + 30 * MIN), null);
  assert.equal(forecastWindow(win(50, T0 - 1), bucket([[T0 - HOUR, 60], [T0 - 10 * MIN, 50]], T0 - 1), T0), null);
});

test('forecastWindow：区分将撞限（warn/danger）、可撑到重置（ok）及无重置时间', () => {
  const reset = T0 + 4 * HOUR;
  // 每小时消耗 20%，剩 50%，预计 2.5h 后耗尽（早于 4h 后重置）-> warn
  const warn = forecastWindow(
    quotaWindow('five_hour', 50, reset),
    { resetsAt: reset, points: [[T0 - HOUR, 70], [T0, 50]] },
    T0
  );
  assert.equal(warn.state, 'will_exhaust');
  assert.equal(warn.tone, 'warn');
  assert.equal(warn.ratePerHour, 20);
  assert.equal(warn.exhaustAt, T0 + 2.5 * HOUR);

  // 每小时消耗 20%，剩 10%，预计 30 分钟后耗尽 -> danger
  const danger = forecastWindow(
    quotaWindow('five_hour', 10, reset),
    { resetsAt: reset, points: [[T0 - HOUR, 30], [T0, 10]] },
    T0
  );
  assert.equal(danger.state, 'will_exhaust');
  assert.equal(danger.tone, 'danger');
  assert.equal(danger.msUntilExhaust, 30 * MIN);

  // 每小时消耗 5%，剩 50%，预计 10h 后耗尽（晚于 4h 后重置）-> lasts_until_reset
  const safe = forecastWindow(
    quotaWindow('five_hour', 50, reset),
    { resetsAt: reset, points: [[T0 - HOUR, 55], [T0, 50]] },
    T0
  );
  assert.equal(safe.state, 'lasts_until_reset');
  assert.equal(safe.tone, 'ok');
  assert.equal(safe.exhaustAt, null);

  // 没有重置时间：7 天内耗尽给预测，超过 7 天返回 null
  const unbound = forecastWindow(
    quotaWindow('week', 50, null),
    { resetsAt: null, points: [[T0 - HOUR, 60], [T0, 50]] },
    T0
  );
  assert.equal(unbound.state, 'will_exhaust');
  assert.equal(forecastWindow(
    quotaWindow('week', 90, null),
    { resetsAt: null, points: [[T0 - 10 * HOUR, 91], [T0, 90]] },
    T0
  ), null);
});

test('attachForecasts：支持分组窗口，没有预测时原样返回对象', () => {
  const reset = T0 + 5 * HOUR;
  const entry = {
    status: 'ok',
    observedAt: T0,
    windows: [quotaWindow('week', 50, reset)],
    groups: [
      { label: 'Gemini', windows: [quotaWindow('five_hour', 40, reset)] },
      { label: 'Claude / GPT', windows: [quotaWindow('five_hour', 80, reset)] },
    ],
  };
  assert.equal(attachForecasts(entry, {}, T0), entry);

  const attached = attachForecasts(entry, {
    [sampleKey('five_hour', 'Gemini')]: { resetsAt: reset, points: [[T0 - HOUR, 60], [T0, 40]] },
  }, T0);
  assert.equal(attached.groups[0].windows[0].forecast.state, 'will_exhaust');
  assert.equal(attached.groups[1].windows[0].forecast, undefined);
});

test('refreshQuotas 与 storedQuotaRows：采样持久化、预测计算、登出清理', async (t) => {
  const paths = tempPaths(t);
  const [account] = mergeAccounts([], registered).filter((a) => a.id === 'main-kimi');
  const reset = T0 + 4 * HOUR;
  let now = T0;
  let pct = 80;
  const run = (opts = {}) => refreshQuotas({}, [], {
    accounts: [account],
    paths,
    fresh: true,
    clock: () => now,
    checkStatus: () => true,
    checkEntry: () => true,
    readQuota: () => ({ source: 'test', observedAt: now, windows: [quotaWindow('five_hour', pct, reset)] }),
    ...opts,
  });

  await run();
  // 只有 1 条采样，不输出预测
  assert.equal(storedQuotaRows(paths, now)['main-kimi'].quota.windows[0].forecast, undefined);

  now = T0 + 30 * MIN;
  pct = 60;
  await run();
  const stored = storedQuotaRows(paths, now)['main-kimi'].quota.windows[0].forecast;
  assert.equal(stored.state, 'will_exhaust');
  assert.equal(stored.ratePerHour, 40);

  // createStoredQuotaReader 也能拿到 forecast
  const reader = createStoredQuotaReader();
  const rows = reader(paths, { registry: registered, refresh: {}, now });
  assert.equal(rows['main-kimi'].quota.windows[0].forecast.state, 'will_exhaust');

  // 确认登出后清除采样历史
  now = T0 + 40 * MIN;
  await run({
    readQuota: () => ({ reason: '未登录', login: { auth: 'out' } }),
  });
  const state = JSON.parse(fs.readFileSync(paths.quotaState, 'utf8'));
  assert.equal(state.accounts['main-kimi'].samples, undefined);
});

test('login_only 账号（如 Pi）不记录采样也不生成预测', async (t) => {
  const paths = tempPaths(t);
  const [piAccount] = mergeAccounts([], {
    accounts: [{ id: 'demo-pi', client: 'pi', home: paths.directory, route: 'direct', dispatch: 'named', quotaSource: 'pi-auth-check' }],
  });
  await refreshQuotas({}, [], {
    accounts: [piAccount],
    paths,
    fresh: true,
    clock: () => T0,
    checkStatus: () => true,
    checkEntry: () => true,
    readQuota: () => ({ status: 'login_only', source: 'pi-auth-check', reason: '官方不提供剩余额度', subscriptions: [] }),
  });
  const state = JSON.parse(fs.readFileSync(paths.quotaState, 'utf8'));
  assert.equal(state.accounts['demo-pi'].samples, undefined);
  assert.deepEqual(storedQuotaRows(paths, T0)['demo-pi'].quota.windows, []);
});
