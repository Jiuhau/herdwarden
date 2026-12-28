import { home, registryFile } from './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { canAutoPick, judgeAccounts } from '../../src/selection.mjs';
import { activeAccounts, mergeAccounts, registryData } from '../lib/registry.mjs';

// 账号什么时候能派只认名单里的 dispatch 和 schedule：三档加自定义时间。
const day = 86_400_000;
// 从北京时间 2026-12-07（周一）零点起的一整周
const week = Array.from({ length: 7 }, (_, i) => Date.parse('2026-12-06T16:00:00Z') + i * day);
const ID = 'work-claude';

// 只改这一个账号，其余要确认的账号全部停用，免得互相放行
function use(t, patch) {
  const data = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  for (const account of data.accounts) if (account.confirmRule && account.id !== ID) account.dispatch = 'off';
  const account = data.accounts.find(row => row.id === ID);
  delete account.schedule;
  Object.assign(account, patch);
  assert.ok(account.confirmRule, '这个账号要带确认规则');
  const file = path.join(home, `dispatch-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify(data));
  process.env.AGENTS_REGISTRY_FILE = file;
  t.after(() => { process.env.AGENTS_REGISTRY_FILE = registryFile; fs.rmSync(file, { force: true }); });
}

// 此刻：自动挑得到吗、要不要用户确认、还在可点名的范围里吗
function at(now) {
  const config = { accounts: mergeAccounts([], registryData()) };
  const [row] = judgeAccounts(config.accounts.filter(a => a.id === ID), { now, quota: () => ({ state: 'ok', windows: [] }) });
  return { picked: canAutoPick(row), confirm: row.needsCompanyConfirm, usable: activeAccounts(config, now).some(a => a.id === ID) };
}

const AUTO = { picked: true, confirm: false, usable: true };
const NAMED = { picked: false, confirm: true, usable: true };
const OFF = { picked: false, confirm: true, usable: false };

test('设成自动：哪一天都直接用，不用确认', t => {
  use(t, { dispatch: 'auto' });
  for (const now of week) assert.deepEqual(at(now), AUTO);
});

test('点名才用：哪一天都不自动挑，要确认', t => {
  use(t, { dispatch: 'named' });
  for (const now of week) assert.deepEqual(at(now), NAMED);
});

test('停用：哪一天都不派', t => {
  use(t, { dispatch: 'off' });
  for (const now of week) assert.deepEqual(at(now), OFF);
});

test('自定义时间：按名单里写的换档，别的日子照 otherwise', t => {
  // 周二自动，周四停用，其余点名才用。用户自己定了时间的，点名时附原话就行，不再另要确认
  const NAMED = { picked: false, confirm: false, usable: true }, OFF = { picked: false, confirm: false, usable: false };
  use(t, { dispatch: 'named', schedule: { rules: [{ days: [2], mode: 'auto' }, { days: [4], mode: 'off' }], otherwise: 'named' } });
  assert.deepEqual(week.map(at), [NAMED, AUTO, NAMED, OFF, NAMED, NAMED, NAMED]);
  // 按北京时间零点切换
  assert.deepEqual([at(week[1] - 1), at(week[2] - 1), at(week[2])], [NAMED, AUTO, NAMED]);
});

test('配置里写时间规则会提醒并忽略，盖不过名单', async () => {
  const { resolveConfig } = await import('../../src/config.mjs');
  const schedules = { [ID]: { rules: [{ days: [1], mode: 'auto' }], otherwise: 'named' } };
  const config = resolveConfig({ schedules }, home);
  assert.equal(Object.hasOwn(config, 'schedules'), false);
  assert.deepEqual(config.warnings, ['config 已忽略不认识的项：schedules']);
});
