import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { makeEnv } from './env.mjs';
import { Accounts } from '../lib/accounts.mjs';
import { Engine } from '../lib/engine.mjs';
import { auditConfig, buildConfig, BUILTIN, checkInstall, checkLeftover, writeConfig } from '../lib/paseo-config.mjs';

const e = await makeEnv(); test.after(() => e.clean());
const a = new Accounts(e.settings), data = a.registry(), list = a.usable(), ids = list.map((x) => x.id);
const fresh = () => buildConfig(e.settings, list, data);
const start = (settings) => new Engine(settings, { accounts: list, data }).start();
const refused = (list) => (err) => { assert.equal(err.code, 'SELF_CHECK', err.message); for (const x of list) assert.match(err.message, x); return true; };

test('生成的配置自己能过检查；派活停用的号照样进配置（停用只在挑号时拦）；不含令牌', () => {
  assert.deepEqual(auditConfig(fresh(), ids), []); assert.ok(fresh().agents.providers['c-off']);
  assert.ok(!/password|token/i.test(JSON.stringify(fresh())));
});
test('走 ACP 的账号都声明了不让底座代跑终端', () => {
  const providers = fresh().agents.providers, acp = Object.entries(providers).filter(([id, p]) => !BUILTIN.includes(id) && p.extends === 'acp');
  assert.ok(acp.length >= 2, '登记里应当有走 ACP 的账号');
  for (const [, p] of acp) assert.equal(p.options.clientCapabilities.terminal, false);
});
test('额度查询、插件、续跑、外部监听、内置账号、登记外账号、绕过外壳，逐个拦住', () => {
  const cases = [[(c) => { c.daemon.usage.enabled = true; }, /额度查询/], [(c) => { c.pluginsEnabled = true; }, /插件/], [(c) => { delete c.daemon.usage; }, /额度查询/], [(c) => { c.agents.resumeOnStartup = true; }, /续跑/], [(c) => { c.daemon.listen = '0.0.0.0:1'; }, /监听/],
    [(c) => { c.agents.providers.antigravity.enabled = true; }, /antigravity/], [(c) => { c.agents.providers.mine = { extends: 'claude', command: ['x'] }; }, /登记以外/], [(c) => { c.agents.providers['c-one'].command = ['claude']; }, /任务外壳/],
    [(c) => { delete c.agents.providers['k-one'].options; }, /k-one 没有关掉底座代跑终端/], [(c) => { c.agents.providers['g-one'].options.clientCapabilities.terminal = true; }, /g-one 没有关掉底座代跑终端/]];
  for (const [change, want] of cases) { const c = fresh(); change(c); assert.match(auditConfig(c, ids).join(), want); }
});
test('版本不对、没装、没过假程序检查：拒绝启动', async () => {
  await assert.rejects(start({ ...e.settings, paseoVersion: '9.9.9' }), refused([/版本/]));
  await assert.rejects(start({ ...e.settings, paseoDir: e.root }), refused([/没装/]));
  const dir = path.join(e.root, 'p'), pkg = path.join(dir, 'node_modules/@getpaseo/server'); fs.mkdirSync(pkg, { recursive: true }); fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: e.settings.paseoVersion }));
  const s = { ...e.settings, paseoDir: dir, requireVerified: true };
  assert.match(checkInstall(s).join(), /假程序检查/);
  fs.writeFileSync(path.join(dir, 'verified.json'), JSON.stringify({ version: s.paseoVersion })); assert.deepEqual(checkInstall(s), []);
  fs.mkdirSync(path.join(pkg, 'dist/server/builtin-plugins/claude-usage-source'), { recursive: true }); assert.match(checkInstall(s).join(), /claude-usage-source/);
});
test('上次留下的配置被人改开：拒绝启动，不悄悄盖掉', async () => {
  const c = fresh(); c.daemon.usage.enabled = true; c.agents.providers.other = { extends: 'claude', command: ['x'] }; writeConfig(e.settings, c, list);
  await assert.rejects(start(e.settings), refused([/额度查询/, /登记以外的账号：other/]));
  writeConfig(e.settings, fresh(), list); assert.deepEqual(checkLeftover(e.settings, list), []);
  assert.deepEqual(checkLeftover(e.settings, list.slice(1)), [], '上次有、这次从登记里去掉的号不算外来');
});
// 新加的检查项不能把旧版留下的配置判成不过：旧版没写过这一项，启动时整份重写就有了
test('旧版留下的配置里没有「不让底座代跑终端」：照常启动并写全；明确改开的照旧拦', async () => {
  const stale = fresh(), acp = (c) => Object.entries(c.agents.providers).filter(([, p]) => p.extends === 'acp');
  assert.ok(acp(stale).length >= 2);
  for (const [, p] of acp(stale)) delete p.options;
  writeConfig(e.settings, stale, list);
  assert.deepEqual(checkLeftover(e.settings, list), [], '旧版形状的留存配置不该拦住启动');
  const g = new Engine(e.settings, { accounts: list, data });
  await g.start();
  try {
    const now = JSON.parse(fs.readFileSync(path.join(e.settings.paseoHome, 'config.json'), 'utf8'));
    for (const [id, p] of acp(now)) assert.equal(p.options?.clientCapabilities?.terminal, false, id + ' 启动后没写上');
  } finally { await g.stop(); }
  const opened = fresh();
  for (const [, p] of acp(opened)) p.options.clientCapabilities.terminal = true;
  writeConfig(e.settings, opened, list);
  await assert.rejects(start(e.settings), refused([/没有关掉底座代跑终端/]));
  writeConfig(e.settings, fresh(), list);
});
test('运行中读回的开关不对也拒绝', async () => {
  const g = new Engine(e.settings, { accounts: list, data }); await g.start();
  try {
    const real = g.client.getDaemonConfig.bind(g.client);
    g.client.getDaemonConfig = async () => { const r = structuredClone(await real()); r.config.usage.enabled = true; r.config.providers.other = { enabled: true }; r.config.providers.muse = { enabled: true }; return r; };
    const bad = (await g.verifyRunning()).join(); assert.match(bad, /额度查询/); assert.match(bad, /other/); assert.match(bad, /muse/);
  } finally { await g.stop(); }
});
