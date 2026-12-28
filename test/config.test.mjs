import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, configFile, loadConfig, places, resolveConfig } from '../src/config.mjs';
import { launcherCall, launcherFile, needsBash } from '../src/launcher.mjs';

const pool = fileURLToPath(new URL('../quota/ai-pool.mjs', import.meta.url));

function dir(t) {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-config-'));
  t.after(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
}
const envFor = (home) => ({ HERDWARDEN_HOME: home });

/** 当前用户目录换成临时的：公共目录默认在它下面，不能看到本机真有的那份。 */
function fakeUser(t) {
  const user = dir(t), before = process.env.USERPROFILE;
  process.env.USERPROFILE = user;
  t.after(() => { process.env.USERPROFILE = before; });
  return user;
}

test('公共目录、Herdr 程序、账号名单只有一个出处：config.json 写了就用它，没写才认 window.json 的老写法', (t) => {
  const user = fakeUser(t), home = dir(t), env = envFor(home), agents = path.join(user, '.agents');
  const save = (name, data) => fs.writeFileSync(path.join(home, name), JSON.stringify(data));
  // 没有公共目录：启动入口用自己数据目录里的，名单用自己的
  const own = path.join(home, 'accounts.json'), shared = path.join(agents, 'agents-registry.json');
  assert.deepEqual(places(env), { agents, herdr: null, registry: own, roster: own });
  assert.equal(loadConfig(env).scheduler.launchers, path.join(home, 'launchers'));
  // 公共目录里有现成的名单：读可以退到那份，要写的位置不跟着变
  fs.mkdirSync(path.join(agents, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(agents, 'agents-registry.json'), '{}');
  assert.deepEqual([places(env).roster, places(env).registry, loadConfig(env).registry.file], [shared, own, own]);
  save('accounts.json', {});
  assert.equal(places(env).roster, own);
  fs.rmSync(own);
  // 只有 window.json 写了
  save('window.json', { agents: path.join(user, 'old'), herdr: path.join(user, 'old.exe') });
  assert.deepEqual([places(env).agents, places(env).herdr], [path.join(user, 'old'), path.join(user, 'old.exe')]);
  // 两处都写了，听 config.json 的
  save('config.json', { scheduler: { agents: path.join(user, 'new'), herdr: path.join(user, 'new.exe') } });
  assert.deepEqual([places(env).agents, places(env).herdr], [path.join(user, 'new'), path.join(user, 'new.exe')]);
  // 写明了名单位置就只认它，文件还没有也不退
  save('config.json', { registry: { file: path.join(user, 'mine.json') }, scheduler: { agents } });
  assert.equal(places(env).roster, path.join(user, 'mine.json'));
  // config.json 坏了，窗口工具仍答得出位置
  fs.writeFileSync(path.join(home, 'config.json'), '{');
  assert.equal(places(env).agents, path.join(user, 'old'));
});

test('启动入口：只有 bash 脚本才经 Git Bash，向导写的 .cmd、.ps1 直接起', { skip: process.platform !== 'win32' }, (t) => {
  const root = dir(t), at = (name) => path.join(root, name), bash = () => 'BASH';
  for (const name of ['one', 'one.cmd', 'two.cmd', 'three.ps1']) fs.writeFileSync(at(name), '@echo off\r\necho got %*\r\n');
  const call = (name) => launcherCall(at(name), ['models'], { bash });
  assert.equal(call('one').file, 'BASH');
  assert.ok(call('one').args.includes(at('one')));
  assert.deepEqual([launcherFile(at('two')), needsBash(at('two'))], [at('two.cmd'), false]);
  const two = call('two'), r = spawnSync(two.file, two.args, { ...two.options, encoding: 'utf8', windowsHide: true });
  assert.match(r.stdout, /got "?models/);
  assert.match(call('three').args.join(' '), /-File .*three\.ps1 models/);
});

test('上下文提醒配置逐项回退，保留有效值', t => {
  const home = dir(t);
  const read = contextReminders => resolveConfig({ scheduler: { contextReminders } }, home);
  assert.deepEqual(resolveConfig({}, home).scheduler.contextReminders, { first: 300_000, step: 50_000 });
  assert.deepEqual(read({ first: 200_000 }).scheduler.contextReminders, { first: 200_000, step: 50_000 });
  for (const invalid of [null, '1', false, 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const config = read({ first: invalid, step: 1000 });
    assert.deepEqual(config.scheduler.contextReminders, { first: 300_000, step: 1000 });
    assert.match(config.warnings[0], /contextReminders.first.*300000/);
  }
  assert.equal(read(null).warnings.length, 1);
});

test('没有配置文件时全用默认值', (t) => {
  fakeUser(t);
  const home = dir(t), config = loadConfig(envFor(home));
  assert.equal(config.home, home);
  assert.equal(config.paths.quota, path.join(home, 'quota'));
  assert.deepEqual(config.registry, { file: path.join(home, 'accounts.json'), reader: null });
  assert.deepEqual([config.lines, config.routing, config.avoidModels], [{}, [], {}]);
  assert.match(config.prompts.needsConfirmation, /company_confirmed/);
});

test('给了的项覆盖默认，没给的照旧；~ 按用户目录展开，_ 开头当注释', (t) => {
  const home = dir(t), env = envFor(home);
  fs.writeFileSync(configFile(env), '\uFEFF' + JSON.stringify({ _说明: 'x', registry: { file: '~/accounts.json' }, lines: { vpn: {} } }));
  const config = loadConfig(env);
  assert.equal(config.registry.file, path.join(os.homedir(), 'accounts.json'));
  assert.equal(config.registry.reader, null);
  assert.deepEqual(config.lines, { vpn: {} });
  // 改了文件，下一次读到新的
  fs.writeFileSync(configFile(env), JSON.stringify({ lines: { vpn: {}, other: {} } }));
  assert.deepEqual(Object.keys(loadConfig(env).lines), ['vpn', 'other']);
});

test('内容坏了报错并指出位置，不退回默认', (t) => {
  const home = dir(t), env = envFor(home);
  fs.writeFileSync(configFile(env), '{"lines": ');
  assert.throws(() => loadConfig(env), (e) => e instanceof ConfigError && e.message.includes(configFile(env)) && /JSON/.test(e.message));
  for (const [data, at] of [
    [[], 'config'], [{ lines: { vpn: { status: { command: 'x' } } } }, 'config.lines.vpn.status 缺 up'],
    [{ lines: { vpn: { clients: { claude: { tunnel: { port: 0 } } } } } }, 'tunnel.port'],
    [{ paths: { quota: 'relative' } }, 'config.paths.quota'], [{ routing: [{ reason: 'x' }] }, 'config.routing[0] 缺 client'],
    [{ avoidModels: { codex: '(' } }, 'config.avoidModels.codex'],
    [{ quotaRefresh: { heavyMinutes: '10' } }, 'config.quotaRefresh.heavyMinutes'],
    [{ quotaRefresh: { weeklyPerHour: 0 } }, 'config.quotaRefresh.weeklyPerHour'],
    [{ scheduler: { apiPort: '6802' } }, 'config.scheduler.apiPort'], [{ scheduler: { data: 'relative' } }, 'config.scheduler.data'],
    [{ scheduler: { categoryClients: { ui: ['a'] } } }, 'categoryClients 缺 default'],
    [{ lines: { vpn: { clients: { claude: { wait: { name: 'x', blocked: 'y' } } } } } }, '写了 wait 就要写 tunnel'],
    [{ lines: { vpn: { clients: { claude: { tunnel: { port: 1 }, wait: { name: 'x', blocked: '(' } } } } } }, 'wait.blocked'],
  ]) assert.throws(() => resolveConfig(data, home), (e) => e instanceof ConfigError && e.message.includes(at), JSON.stringify(data));
});

test('派活：默认不带本机内容；只写几项时别的保持默认', (t) => {
  const home = dir(t), none = resolveConfig(undefined, home).scheduler;
  assert.deepEqual([none.data, none.paseoRoot, none.paseoPort, none.apiPort, none.minFreeMemoryMB], [path.join(home, 'scheduler'), path.join(home, 'paseo'), 6801, 6802, 2048]);
  assert.equal(resolveConfig({ scheduler: { minFreeMemoryMB: 0 } }, home).scheduler.minFreeMemoryMB, 0);
  assert.equal(resolveConfig({ scheduler: { minFreeMemoryMB: 4096 } }, home).scheduler.minFreeMemoryMB, 4096);
  for (const bad of [-1, 1.5, '2048']) assert.throws(() => resolveConfig({ scheduler: { minFreeMemoryMB: bad } }, home), /minFreeMemoryMB/);
  assert.deepEqual([none.deviceServer, none.python, none.herdr, none.guide, none.check.entries], [null, null, null, null, null]);
  const some = resolveConfig({ scheduler: { apiPort: 7001, launchers: '~/bin', check: { files: ['~/x.ps1'] } } }, home).scheduler;
  assert.deepEqual([some.apiPort, some.paseoPort, some.launchers], [7001, 6801, path.join(os.homedir(), 'bin')]);
  assert.deepEqual(some.check, { files: [path.join(os.homedir(), 'x.ps1')], entries: null });
});

// 临时用户目录：没有账号名单、没有配置、没有 pool.json
function cleanRun(t, ...args) {
  const user = dir(t);
  const env = { ...process.env, HOME: user, USERPROFILE: user, LOCALAPPDATA: path.join(user, 'local'), APPDATA: path.join(user, 'roaming') };
  for (const name of ['HERDWARDEN_HOME', 'AI_POOL_DIR', 'AGENTS_REGISTRY_FILE']) delete env[name];
  return { user, run: spawnSync(process.execPath, [pool, ...args], { env, encoding: 'utf8', windowsHide: true }) };
}

test('陌生项逐层忽略并在标准错误提醒，已知设置照常读取', t => {
  const home = dir(t);
  const env = { ...process.env, ...envFor(home), AI_POOL_DIR: path.join(home, 'quota'), AGENTS_REGISTRY_FILE: path.join(home, 'accounts.json') };
  fs.writeFileSync(configFile(env), JSON.stringify({
    _note: 'comment', schedules: {}, paths: { unknownPath: 'ignored' },
    quotaRefresh: { loginMinutes: 30, typo: 'ignored' },
    scheduler: { check: { typo: false } }
  }));
  const config = loadConfig(env);
  assert.deepEqual(config.quotaRefresh, { lightMinutes: 5, heavyMinutes: 10, loginMinutes: 30, staleMinutes: 30, weeklyPerHour: 2 });
  assert.deepEqual(config.warnings, [
    'config 已忽略不认识的项：schedules',
    'config.paths 已忽略不认识的项：unknownPath',
    'config.quotaRefresh 已忽略不认识的项：typo',
    'config.scheduler.check 已忽略不认识的项：typo'
  ]);
  const run = spawnSync(process.execPath, [pool, 'quota', '--json'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), []);
  assert.equal(run.stderr.trim().split(/\r?\n/).length, 1);
  assert.match(run.stderr, /schedules.*unknownPath/);
});

test('本机配置里还留着已删掉的 cpuRecorder、heavyQueue：只提醒一句，额度、派活、网关照常', t => {
  const home = dir(t);
  const env = { ...process.env, ...envFor(home), AI_POOL_DIR: path.join(home, 'quota'), AGENTS_REGISTRY_FILE: path.join(home, 'accounts.json') };
  // 原样照搬装过 0.1.0.27x 的本机配置里那两段（重活排队 2026-12-26 搬去公共钩子目录）
  fs.writeFileSync(configFile(env), JSON.stringify({
    cpuRecorder: { enabled: true, threshold: 90, sustainSeconds: 15, cooldownSeconds: 6, retentionDays: 14, idleIntervalMs: 2000, busyIntervalMs: 1000 },
    heavyQueue: { cpuThreshold: 85 },
    scheduler: { apiPort: 7001 },
    quotaRefresh: { loginMinutes: 30 }
  }));
  const config = loadConfig(env);
  assert.deepEqual(config.warnings, ['config 已忽略不认识的项：cpuRecorder、heavyQueue']);
  assert.equal(config.cpuRecorder, undefined);
  assert.equal(config.heavyQueue, undefined);
  // 别的几段都照常：改过的生效，没写的保持默认
  assert.equal(config.scheduler.apiPort, 7001);
  assert.equal(config.scheduler.minFreeMemoryMB, 2048);
  assert.equal(config.quotaRefresh.loginMinutes, 30);
  // 额度命令照样跑得通，只多一行提醒
  const run = spawnSync(process.execPath, [pool, 'quota', '--json'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), []);
  assert.match(run.stderr, /cpuRecorder/);
});

test('线路拼错 status、wrapperOnly、tunnel 时拒绝查询', t => {
  const home = dir(t), directory = path.join(home, 'quota');
  const accounts = path.join(home, 'accounts.json');
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [
    { id: 'kimi-a', client: 'kimi', home, route: 'proxy', quotaSource: 'x', dispatch: 'auto' },
    { id: 'codex-a', client: 'codex', home, route: 'proxy', quotaSource: 'x', dispatch: 'auto' }
  ] }));
  const env = { ...process.env, ...envFor(home), AI_POOL_DIR: directory, AGENTS_REGISTRY_FILE: accounts };
  for (const [typo, proxy] of [
    ['stauts', { stauts: { command: 'wrong', up: ['online'] } }],
    ['wraperOnly', { wraperOnly: ['kimi', 'codex'] }],
    ['tunel', { clients: { kimi: { tunel: { port: 1234 } } } }]
  ]) {
    fs.writeFileSync(configFile(env), JSON.stringify({ lines: { proxy } }));
    assert.throws(() => loadConfig(env), new RegExp('config.lines.proxy.*' + typo));
    for (const args of [['snapshot', '--fresh'], ['pick', '--json']]) {
      const run = spawnSync(process.execPath, [pool, ...args], { env, encoding: 'utf8', windowsHide: true });
      assert.notEqual(run.status, 0);
      assert.equal(run.stdout, '');
      assert.match(run.stderr, new RegExp('config.lines.proxy.*' + typo));
      assert.equal(fs.existsSync(directory), false);
    }
  }
});

test('snapshot --stored 只读磁盘，一号一行，不打开号池配置', t => {
  const home = dir(t), directory = path.join(home, 'quota');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'pool.json'), '{broken');
  const quota = { status: 'ok', observedAt: 1, windows: [], source: 'test' };
  const login = { auth: 'in', planType: 'plus' };
  fs.writeFileSync(path.join(directory, 'quota-latest.json'), JSON.stringify({ accounts: { a: quota, b: quota } }));
  fs.writeFileSync(path.join(directory, 'quota-state.json'), JSON.stringify({ accounts: { b: { login } } }));
  const run = spawnSync(process.execPath, [pool, 'snapshot', '--stored'], {
    env: { ...process.env, HERDWARDEN_HOME: home, AI_POOL_DIR: directory }, encoding: 'utf8', windowsHide: true
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split(/\r?\n/).map(JSON.parse), [
    { id: 'a', quota, login: { auth: 'unknown' } }, { id: 'b', quota, login }
  ]);
});

test('临时用户目录里没有账号名单也能运行', (t) => {
  const quota = cleanRun(t, 'quota', '--json');
  assert.equal(quota.run.status, 0, quota.run.stderr);
  assert.deepEqual(JSON.parse(quota.run.stdout), []);
  const pick = cleanRun(t, 'pick');
  assert.equal(pick.run.status, 1, pick.run.stderr);
  assert.match(pick.run.stdout, /没有满足条件的账号/);
  assert.equal(cleanRun(t, 'stats').run.status, 0);
});

test('名单里登记了账号但线路没登记：不查询，写明原因', (t) => {
  const home = dir(t), accounts = path.join(home, 'accounts.json');
  fs.writeFileSync(accounts, JSON.stringify({ accounts: ['claude', 'codex', 'kimi', 'agy'].map((client) =>
    ({ id: `${client}-a`, client, home: path.join(home, client), route: 'unregistered', dispatch: 'auto', quotaSource: 'x' })) }));
  const env = { ...process.env, ...envFor(home) };
  delete env.AI_POOL_DIR;
  delete env.AGENTS_REGISTRY_FILE;
  const run = spawnSync(process.execPath, [pool, 'quota', '--json', '--fresh'], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).map((row) => [row.id, row.available, row.reason]),
    ['claude-a', 'codex-a', 'kimi-a', 'agy-a'].map((id) => [id, false, '线路没有登记，未查询']));
});

test('名单坏了用上一份好的，两份都坏就报错', (t) => {
  const home = dir(t), accounts = path.join(home, 'accounts.json');
  const env = { ...process.env, ...envFor(home) };
  delete env.AI_POOL_DIR;
  delete env.AGENTS_REGISTRY_FILE;
  const run = () => spawnSync(process.execPath, [pool, 'quota', '--json'], { env, encoding: 'utf8', windowsHide: true });
  fs.writeFileSync(accounts, '{');
  const broken = run();
  assert.equal(broken.status, 2);
  assert.match(broken.stderr, /账号名单读不了/);
  fs.writeFileSync(accounts + '.last-good', '{"accounts":[]}');
  const restored = run();
  assert.equal(restored.status, 0, restored.stderr);
  assert.deepEqual(JSON.parse(restored.stdout), []);
});
