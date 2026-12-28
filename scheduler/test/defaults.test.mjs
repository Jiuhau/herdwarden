// 没写过开关时的默认、本机写死的那份和改之前一致、同家多个自动号的同意。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { makeEnv } from './env.mjs';
import { Accounts } from '../lib/accounts.mjs';
import { recommendedClients } from '../lib/dispatch-policy.mjs';
import { loadSettings } from '../lib/settings.mjs';
import { SWITCH_CLIENTS, switchOn } from '../lib/switches.mjs';
import { createTools } from '../mcp.mjs';
import { agree, agreedAt, revoke } from '../../src/multi-account.mjs';

// 改动之前就在用、要保持原样的机器写这一份
const KEEP = { autoContinue: true, autoResume: true, autoSwitch: true, patrol: true, patrolSend: true,
  multiAccount: { claude: '2026-12-22T00:00:00.000Z', codex: '2026-12-22T00:00:00.000Z', agy: '2026-12-22T00:00:00.000Z', kimi: '2026-12-22T00:00:00.000Z' } };
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'defaults-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const each = (s, name) => Object.fromEntries(SWITCH_CLIENTS.map((c) => [c, switchOn(s, name, undefined, c)]));
const ALL = Object.fromEntries(SWITCH_CLIENTS.map((c) => [c, true])); // 现在是 pi、claude、codex、agy、kimi

test('没写过开关：两个按客户端的只有 Kimi 关，其余都开', (t) => {
  const s = loadSettings({ data: tmp(t) });
  for (const name of ['auto-continue', 'auto-resume']) assert.deepEqual(each(s, name), { ...ALL, kimi: false }, name);
  for (const name of ['auto-switch', 'patrol', 'patrol-send']) assert.equal(switchOn(s, name), true, name);
});

test('按客户端改只动那一家；不写客户端四家一起改，之前单独改过的作废', (t) => {
  const s = loadSettings({ data: tmp(t) });
  switchOn(s, 'auto-resume', true, 'kimi'); switchOn(s, 'auto-resume', false, 'codex');
  assert.deepEqual(each(s, 'auto-resume'), { ...ALL, codex: false });
  assert.deepEqual(each(s, 'auto-continue'), { ...ALL, kimi: false }, '另一个开关不受影响');
  switchOn(s, 'auto-resume', true); assert.deepEqual(each(s, 'auto-resume'), ALL);
  switchOn(s, 'auto-resume', false); assert.ok(Object.values(each(s, 'auto-resume')).every((v) => v === false));
});

test('写死的那份：和改之前逐项相同，旧代码读它也一样', (t) => {
  const data = tmp(t), s = loadSettings({ data });
  fs.writeFileSync(path.join(data, 'switches.json'), JSON.stringify(KEEP));
  for (const name of ['auto-continue', 'auto-resume']) assert.deepEqual(each(s, name), ALL, name);
  for (const name of ['auto-switch', 'patrol', 'patrol-send']) assert.equal(switchOn(s, name), true, name);
  // 改动前的读法：不认识的键不看，写的时候原样留着
  const before = (key) => JSON.parse(fs.readFileSync(path.join(data, 'switches.json'), 'utf8'))[key] ?? { patrolSend: false }[key] ?? true;
  for (const key of ['autoContinue', 'autoSwitch', 'patrol', 'patrolSend']) assert.equal(before(key), true, key);
  switchOn(s, 'patrol', false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'switches.json'), 'utf8')), { ...KEEP, patrol: false });
});

const e = await makeEnv(); test.after(() => e.clean());
const { data } = e.settings, a = new Accounts(e.settings);
const base = { client: 'claude', model: 'haiku', effort: 'none', category: 'general' };

test('两个同家自动号：没同意只用排第一的，同意后挑额度多的，撤销又变回去；点名都不受影响', () => {
  e.quota({ 'c-one': 30, 'c-two': 70 });
  const named = () => assert.equal(a.select({ ...base, account: 'c-two', userQuote: '用第二个号' }).account, 'c-two');
  const row = (id) => a.options().find((o) => o.account === id);
  const alone = () => {
    assert.equal(a.select(base).account, 'c-one'); named();
    assert.deepEqual([row('c-one').permission, row('c-two').permission, row('c-two').needsUserQuote], ['auto', 'named', true]);
    assert.match(row('c-two').notice, /只自动用 c-one.*herdr-setup\.mjs" agree claude/);
    assert.ok(!('notice' in row('c-one')) && !('notice' in row('x-one')) && !('notice' in row('c-named')));
    assert.throws(() => a.select({ ...base, account: 'c-two' }), { code: 'NAMED', message: /agree claude/ });
    // 第一个没额度也不改用第二个
    e.quota({ 'c-one': 0, 'c-two': 70 }); assert.throws(() => a.select(base), { code: 'UNAVAILABLE' }); e.quota({ 'c-one': 30, 'c-two': 70 });
  };
  revoke('claude', data); assert.equal(agreedAt('claude', data), null); alone();
  agree('claude', data, Date.parse('2026-12-22T01:02:03Z')); assert.equal(agreedAt('claude', data), '2026-12-22T01:02:03.000Z');
  assert.equal(a.select(base).account, 'c-two'); named();
  assert.ok(a.options().every((o) => !('notice' in o))); assert.equal(row('c-two').permission, 'auto');
  revoke('claude', data); alone();
  agree('claude', data);
});

test('有时间规则的号也算自动号；一家只有一个自动号时不用同意', () => {
  revoke('claude', data);
  const two = e.registry.accounts.find((x) => x.id === 'c-two');
  try {
    two.dispatch = 'named'; two.schedule = { rules: [{ days: [1, 2, 3, 4, 5, 6, 7], mode: 'auto' }], otherwise: 'named' }; e.saveRegistry();
    assert.equal(a.select(base).account, 'c-one');
    delete two.schedule; e.saveRegistry();
    assert.ok(a.options().every((o) => !('notice' in o)));
  } finally { two.dispatch = 'auto'; delete two.schedule; e.saveRegistry(); agree('claude', data); }
});

test('options 工具：没同意带一句提示；写死的那份和改之前逐字相同', async () => {
  const before = JSON.stringify(a.options()), file = path.join(data, 'switches.json'), kept = fs.readFileSync(file, 'utf8');
  const tools = createTools({ settings: e.settings, call: async (op, args) => op === 'whose' ? { task: null } : a.options(args) });
  try {
    fs.writeFileSync(file, JSON.stringify(KEEP));
    assert.equal(JSON.stringify(a.options()), before);
    const rows = await tools.options({}); assert.ok(rows.every((r) => !('notice' in r)));
    revoke('claude', data);
    const held = await tools.options({}); assert.deepEqual(held.filter((r) => r.notice).map((r) => r.account), ['c-two']);
    assert.equal(recommendedClients(e.settings, 'general', a.options())[0], 'claude', 'claude 固定自动就排最前');
  } finally { fs.writeFileSync(file, kept); }
});
