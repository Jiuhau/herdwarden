// 测试只认自己造的东西：找不到真的账号名单、Herdr、公共脚本、线路和调度，也停不到别处的底座。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { home } from './setup.mjs';
import { makeEnv } from './env.mjs';
import { sweep } from './temp.mjs';
import { RuntimeClient } from '../lib/runtime-client.mjs';
import { loadSettings } from '../lib/settings.mjs';
import { herdrQuery } from '../lib/whoami.mjs';
import { holdsReal } from './hide-real.mjs';
import { realHerdr } from '../../src/channel.mjs';
import { loadConfig } from '../../src/config.mjs';
import { AGENTS, HANDOFFS } from '../../window/lib/settings.mjs';
import { REGISTRY_FILE, accounts, clients } from '../../window/bin/agents-registry.mjs';

const inside = (file) => path.resolve(file).toLowerCase().startsWith(home.toLowerCase() + path.sep);

test('没写明的位置全落在测试目录里，端口连不上正式服务，线路只有假的那条', async () => {
  const s = loadSettings(), config = loadConfig();
  for (const key of ['data', 'registry', 'quota', 'agents', 'launchers', 'db', 'tokenFile', 'paseoHome']) assert.ok(inside(s[key]), key);
  assert.ok(inside(config.scheduler.herdr)); assert.ok(!fs.existsSync(config.scheduler.herdr));
  assert.deepEqual([s.apiPort, s.paseoPort, s.deviceServer, Object.keys(config.lines)], [1, 1, null, ['vpn']]);
  // 环境里没有真 Herdr 的地址；把地址都去掉，默认位置也不是真的
  for (const [key, value] of Object.entries(process.env)) if (/^HERDR_/i.test(key) && !/HOME$/i.test(key)) assert.ok(inside(value), key);
  const bare = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:HERDR_|HERDWARDEN_(?!HOME$|WRITE_GUARD$))/i.test(key)));
  assert.ok(inside(realHerdr(process.env).socket)); assert.ok(inside(realHerdr(bare).socket));
  assert.ok(!process.env.PATH.split(path.delimiter).some(holdsReal), 'PATH 里没有真的客户端和 Herdr'); assert.equal(realHerdr(process.env).bin, null);
  await assert.rejects(herdrQuery(process.env)('agent', 'list'), /ENOENT/);
});

test('窗口那边的代码读到的也是测试名单：公共目录、交接目录都在测试目录里，只有四家假客户端、没有账号', () => {
  for (const file of [AGENTS, HANDOFFS, REGISTRY_FILE]) assert.ok(inside(file), file);
  assert.deepEqual([clients().map((c) => c.id), accounts()], [['claude', 'codex', 'agy', 'kimi'], []]);
});

test('每个测试文件都先换成测试配置，漏了就会读到本机真的那份', () => {
  // 这三个自己不载入被测的配置：在仓库副本里另起并自己给数据目录；只测一份独立的文件校验；另起的进程先载入 env.mjs
  const own = ['fifth.test.mjs', 'paseo-verification.test.mjs', 'temp.test.mjs'];
  const names = fs.readdirSync(import.meta.dirname).filter((name) => name.endsWith('.test.mjs') && !own.includes(name));
  // 头一个相对路径的导入就得是它：配置在载入时就读定了，排在后面没用
  const first = (name) => /^import (?:[^'\n]* from )?'(\.[^']*)'/m.exec(fs.readFileSync(path.join(import.meta.dirname, name), 'utf8'))?.[1];
  const bare = names.filter((name) => !['./setup.mjs', './env.mjs'].includes(first(name)));
  assert.deepEqual(bare, []);
});

test('连接文件写的是别处的底座：清旧目录不连它，调度也不认', async (t) => {
  // 别处的底座用一个假的顶替，谁连上来、说了什么都记下
  const heard = [], other = 'ffffffffffff', pipe = `\\\\.\\pipe\\agent-runtime-${other}-${process.pid}`;
  const server = net.createServer((c) => { heard.push('连上'); c.on('error', () => {}).on('data', (d) => heard.push(String(d))); });
  await new Promise((ok, no) => server.once('error', no).listen(pipe, ok));
  const dir = path.join(os.tmpdir(), 'sched-' + Math.random().toString(36).slice(2, 8).padEnd(6, '0')), data = path.join(dir, 'data');
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(data, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(data, 'runtime', 'connection.json'), JSON.stringify({ pipe, token: 'x', instance: other, generation: 'g', protocol: 1, pid: process.pid }));
  await assert.rejects(new RuntimeClient(loadSettings({ data })).start({ launch: false }), /底座实例或协议不匹配/);
  const old = new Date(Date.now() - 30 * 3_600_000); fs.utimesSync(dir, old, old);
  assert.ok((await sweep()).includes(path.basename(dir)));
  assert.deepEqual(heard, []);
});

test('本机登记的入口、名单、线路只给写明要的线路检查，普通测试拿不到', () => {
  // 本机配置用一份假的顶替
  const machine = fs.mkdtempSync(path.join(home, 'machine-')), file = path.join(machine, 'config.json'), roster = path.join(machine, '名单.json');
  fs.writeFileSync(roster, JSON.stringify({ schema: 1, clients: [], accounts: [], note: '本机' }));
  fs.writeFileSync(file, JSON.stringify({ registry: { file: roster }, lines: { real: {} }, scheduler: { launchers: 'X:/本机/bin', check: { entries: [{ file: 'X:/本机/bin/a.ps1', replace: [] }] } } }));
  const url = (name) => JSON.stringify(pathToFileURL(path.join(import.meta.dirname, name)).href);
  const seen = (before) => { const { SCHED_TEST_LOCAL: _, ...env } = process.env;
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `${before}await import(${url('setup.mjs')}); const fs = await import('node:fs'); const { loadConfig } = await import(${url('../../src/config.mjs')}); const c = loadConfig();
      console.log(JSON.stringify([c.registry.file === ${JSON.stringify(roster)}, fs.readFileSync(c.registry.file, 'utf8'), c.scheduler.launchers, c.scheduler.check.entries?.length ?? 0, Object.keys(c.lines)].map((x) => typeof x === 'string' ? x.includes('本机') : x)))`], { env: { ...env, HERDWARDEN_HOME: machine }, encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  assert.deepEqual(seen(''), [false, false, false, 0, ['vpn']]);
  assert.deepEqual(seen(`await import(${url('../check/local.mjs')}); `), [false, true, true, 1, ['real', 'vpn']]); // 名单内容是本机的，文件是拷贝
  for (const name of ['route', 'registry']) assert.match(fs.readFileSync(path.join(import.meta.dirname, '../check', name + '.test.mjs'), 'utf8'), /import '\.\/local\.mjs';[\s\S]*\.\.\/test\//, name);
});

test('用例环境的数据、名单、额度都在自己的目录里，端口不是正式的', async () => {
  const e = await makeEnv();
  try {
    for (const key of ['data', 'registry', 'quota', 'db', 'tokenFile']) assert.ok(path.resolve(e.settings[key]).startsWith(e.root + path.sep), key);
    assert.deepEqual([e.settings.notifyModule, e.settings.patrolMs], [null, 0], '不叫醒窗口，不巡查窗口');
    for (const a of e.registry.accounts) { assert.ok(a.home.startsWith(e.root + path.sep)); assert.ok(a.launcher.startsWith(path.join(import.meta.dirname, 'fake') + path.sep), a.id); }
  } finally { e.clean(); }
});
