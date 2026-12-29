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

test('recordSamples：周、月额度每小时留一个点，最新的总在，留得住一整天', () => {
  const reset = T0 + 6 * 24 * HOUR;
  let samples;
  for (let i = 0; i <= 30 * 12; i++) { // 30 小时，每 5 分钟读一次
    samples = recordSamples(samples, { status: 'ok', observedAt: T0 + i * 5 * MIN, windows: [quotaWindow('week', 90 - i * 0.05, reset)] });
  }
  const { points } = samples.week;
  assert.ok(points.length <= MAX_SAMPLES);
  assert.equal(points.at(-1)[0], T0 + 30 * HOUR);
  assert.ok(points.at(-1)[0] - points[0][0] >= 23 * HOUR);
  points.slice(0, -1).forEach((point, n) => n && assert.ok(point[0] - points[n - 1][0] >= HOUR));
});

test('forecastWindow：没用过、已耗尽、已过重置时间，或不知道周期又采样不足时不猜', () => {
  const reset = T0 + 4 * HOUR;
  const win = (pct, resetsAt = reset) => quotaWindow('five_hour', pct, resetsAt);
  const bucket = (points, resetsAt = reset) => ({ resetsAt, points });

  assert.equal(forecastWindow(win(100), bucket([[T0 - HOUR, 100], [T0, 100]]), T0), null);
  assert.equal(forecastWindow(win(0.5), bucket([[T0, 20], [T0 + 30 * MIN, 0.5]]), T0 + 30 * MIN), null);
  assert.equal(forecastWindow(win(50, T0 - 1), bucket([[T0 - HOUR, 60], [T0 - 10 * MIN, 50]], T0 - 1), T0), null);
  // 没有重置时间，周期从哪天开始不知道，只能看采样
  assert.equal(forecastWindow(win(50, null), bucket([[T0, 50]], null), T0), null);
  assert.equal(forecastWindow(win(50, null), bucket([[T0, 60], [T0 + MIN, 50]], null), T0 + MIN), null);
  assert.equal(forecastWindow(win(50, null), bucket([[T0, 50], [T0 + 30 * MIN, 50]], null), T0 + 30 * MIN), null);
  // 5 小时周期刚开始几分钟，还看不出速度
  assert.equal(forecastWindow(win(95, T0 + 5 * HOUR - 5 * MIN), undefined, T0), null);
});

test('forecastWindow：最近一段和本周期的平均各占一半', () => {
  const day = 24 * HOUR;
  // 周额度过了 3 天用了 30%（每天 10%），近 24 小时用了 20%：按每天 15% 算，剩 70% 用 4.67 天，撑得到 4 天后重置
  const reset = T0 + 4 * day;
  const points = (from) => ({ resetsAt: reset, points: [[T0 - day, from], [T0, 70]] });
  const safe = forecastWindow(quotaWindow('week', 70, reset), points(90), T0);
  assert.equal(safe.state, 'lasts_until_reset');
  assert.equal(safe.tone, 'ok');
  assert.equal(safe.exhaustAt, null);
  assert.equal(safe.ratePerHour, 0.63);

  // 近 24 小时用了 30%：按每天 20% 算，3.5 天用完
  const warn = forecastWindow(quotaWindow('week', 70, reset), points(100), T0);
  assert.equal(warn.state, 'will_exhaust');
  assert.equal(warn.tone, 'warn');
  assert.equal(Math.round((warn.exhaustAt - T0) / HOUR), 84);

  // 采样只有 6 小时：最近一段只占八分之一，不会被它带偏
  const short = forecastWindow(quotaWindow('week', 70, reset), { resetsAt: reset, points: [[T0 - 6 * HOUR, 80], [T0, 70]] }, T0);
  assert.equal(short.ratePerHour, Math.round((30 / 72 * 0.875 + 10 / 6 * 0.125) * 100) / 100);

  // 没有采样，或采样是上个周期的：只按本周期平均算
  for (const bucket of [undefined, { resetsAt: reset - 7 * day, points: [[T0 - day, 90], [T0, 10]] }]) {
    assert.equal(forecastWindow(quotaWindow('week', 70, reset), bucket, T0).ratePerHour, 0.42);
  }
  // 周期刚开始 3 小时用了 10%：按一整天摊，不当成一天要用 80%
  const fresh = T0 + 7 * day - 3 * HOUR;
  assert.equal(forecastWindow(quotaWindow('week', 90, fresh), undefined, T0).ratePerHour, 0.42);

  // 5 小时额度：过了 1 小时用了 90%，剩 10% -> 7 分钟后用完
  const soon = T0 + 4 * HOUR;
  const danger = forecastWindow(quotaWindow('five_hour', 10, soon), { resetsAt: soon, points: [[T0 - HOUR, 100], [T0, 10]] }, T0);
  assert.equal(danger.state, 'will_exhaust');
  assert.equal(danger.tone, 'danger');
  assert.equal(danger.ratePerHour, 90);
});

test('forecastWindow：月额度从上个月同一天算起，那个月没有这一天就取月底', () => {
  const at = (month, day) => new Date(2027, month, day, 8).getTime();
  const pace = (reset, now) => forecastWindow(quotaWindow('month', 50, reset), undefined, now).ratePerHour;
  assert.equal(pace(at(0, 20), at(0, 9)), Math.round(50 / (20 * 24) * 100) / 100); // 12-20 起过了 20 天
  assert.equal(pace(at(2, 31), at(2, 20)), Math.round(50 / (20 * 24) * 100) / 100); // 2 月没有 31 号，从 02-28 起过了 20 天
});

test('forecastWindow：没有重置时间时只看采样，7 天内用完才给预测', () => {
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
  const reset = T0 + 4 * HOUR;
  const entry = {
    status: 'ok',
    observedAt: T0,
    windows: [quotaWindow('week', 100, reset)],
    groups: [
      { label: 'Gemini', windows: [quotaWindow('five_hour', 40, reset)] },
      { label: 'Claude / GPT', windows: [quotaWindow('five_hour', 100, reset)] },
    ],
  };
  const unused = { ...entry, groups: entry.groups.slice(1) };
  assert.equal(attachForecasts(unused, {}, T0), unused);
  assert.equal(attachForecasts(unused, undefined, T0), unused);
  assert.equal(attachForecasts(entry, undefined, T0).groups[0].windows[0].forecast.state, 'will_exhaust'); // 没有采样也按本周期平均算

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
  let pct = 100;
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
  // 还没用过，不输出预测
  assert.equal(storedQuotaRows(paths, now)['main-kimi'].quota.windows[0].forecast, undefined);

  now = T0 + 30 * MIN;
  pct = 60;
  await run();
  const stored = storedQuotaRows(paths, now)['main-kimi'].quota.windows[0].forecast;
  assert.equal(stored.state, 'will_exhaust');
  // 本周期 1.5 小时用了 40%；最近半小时用了 40%，不满 1 小时，占四分之一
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
