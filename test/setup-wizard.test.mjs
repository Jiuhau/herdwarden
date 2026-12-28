// 安装向导：预演不写、装、重复装、跳过、已接好的不动、卸载还原、三种命令行的网关入口。
// 全在临时用户目录里跑一份复制出来的安装目录；AI、Herdr 都是假的，PATH 用一个文件代替注册表。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stopGateway } from '../src/supervisor.mjs';
import { fakeHerdr, npmClient } from './helpers/fake-ai.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CLIENTS = ['claude', 'codex', 'agy', 'kimi'];
const SYSTEM = process.env.SystemRoot || 'C:\\Windows';

function machine(t, clients = CLIENTS) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wizard 向导-')));
  const at = (...parts) => path.join(root, ...parts);
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  const install = at('app'), user = at('user'), bin = at('bin'), home = at('data'), pathFile = at('path.json');
  for (const name of ['src', 'bin', 'launcher', 'shim', 'scheduler', 'window', 'package.json']) {
    fs.cpSync(path.join(REPO, name), path.join(install, name), { recursive: true, filter: (from) => !/[\\/](test|build)$/.test(from) });
  }
  for (const dir of [user, bin, at('temp'), at('roaming'), at('herdr')]) fs.mkdirSync(dir, { recursive: true });
  for (const name of clients) npmClient(bin, name);
  const herdr = fakeHerdr(at('herdr'));
  write(pathFile, JSON.stringify({ user: bin, machine: '' }, null, 2));
  const keep = ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'WINDIR', 'ProgramFiles', 'ProgramData', 'HERDWARDEN_WRITE_GUARD'].filter((k) => process.env[k]);
  const env = { ...Object.fromEntries(keep.map((k) => [k, process.env[k]])), USERPROFILE: user, HOME: user, APPDATA: at('roaming'), LOCALAPPDATA: at('user', 'AppData', 'Local'),
    TEMP: at('temp'), TMP: at('temp'), HERDWARDEN_HOME: home, HERDR_BIN_PATH: herdr,
    PATH: [bin, path.dirname(process.execPath), path.join(SYSTEM, 'System32'), SYSTEM].join(';') };
  const setupWith = (node, flags, args) => spawnSync(node, ['--no-warnings', ...flags, path.join(install, 'bin', 'herdr-setup.mjs'), ...args, '--path-file', pathFile],
    { encoding: 'utf8', windowsHide: true, env, cwd: root, timeout: 120_000 });
  const setup = (...args) => setupWith(process.execPath, [], args);
  const ok = (...args) => { const r = setup(...args); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };
  const userPath = () => JSON.parse(fs.readFileSync(pathFile, 'utf8')).user;
  const setPath = (value) => write(pathFile, JSON.stringify({ machine: '', ...value }, null, 2));
  const entry = path.join(install, 'build', 'entry'), pointer = at('user', 'AppData', 'Local', 'Herdwarden', 'location.json');
  t.after(async () => {
    await stopGateway(path.join(env.APPDATA, 'herdr', 'herdr.sock'), env).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });
  return { root, at, write, install, pointer, user, bin, home, env, herdr, setup, setupWith, ok, userPath, setPath, entry, pathFile };
}

/** 整个临时目录里每个文件的内容摘要和改动时间。 */
function snapshot(dir, out = {}) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) { out[full + '\\'] = ''; snapshot(full, out); }
    else out[full] = createHash('sha256').update(fs.readFileSync(full)).digest('hex') + fs.statSync(full).mtimeMs;
  }
  return out;
}

// 用户原来就有的配置：注释、缩进、换行都要原样留着
const ORIGINAL = {
  '.claude.json': '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    }\n  }\n}\n',
  '.codex/config.toml': '# 我的注释\nmodel = "m"   # 行尾注释\n\n[mcp_servers.other]\ncommand = "x"\n',
  '.kimi-code/mcp.json': '{\r\n\t"mcpServers": {\r\n\t\t"other": { "command": "x" }\r\n\t}\r\n}\r\n',
};

test('预演一个文件都不写，说清改哪个、加什么、怎么撤', (t) => {
  const m = machine(t);
  for (const [name, text] of Object.entries(ORIGINAL)) m.write(path.join(m.user, name), text);
  const before = snapshot(m.root);
  const out = m.ok();
  assert.deepEqual(snapshot(m.root), before);
  assert.match(out, /没有\s+Paseo/);
  for (const want of [/账号名单：写 .*accounts\.json/, /\[会做\] Claude 默认账号.*mcp add agent_control --scope user.*撤销：claude mcp remove agent_control/,
    /\[会做\] Kimi 默认账号.*mcp\.json 的 mcpServers 里加 agent_control/, /\[会做\] codex：生成 .*codex\.exe.*原程序不动/, /\[会做\] 用户 PATH/,
    /herdr integration install antigravity-cli.*撤销/, /计划任务仍是真账号的/, /--skip entry,autostart/, /undo/]) assert.match(out, want);
  assert.doesNotMatch(out, /\[做了\]/);
  assert.match(m.ok('undo'), /没有向导加过的东西可撤/);
  assert.equal(m.setup('--skip', 'nothing').status, 1);
});

test('装、再装一次、卸载还原：原配置原样，重复运行不重复加', (t) => {
  const m = machine(t);
  for (const [name, text] of Object.entries(ORIGINAL)) m.write(path.join(m.user, name), text);
  const config = (name) => fs.readFileSync(path.join(m.user, name), 'utf8');
  const first = m.ok('--apply');
  assert.doesNotMatch(first, /\[失败\]/);
  const script = path.join(m.install, 'scheduler', 'agent-control.mjs').replaceAll('\\', '/');
  assert.deepEqual(JSON.parse(config('.claude.json')).mcpServers.agent_control, { command: 'node', args: [script] });
  assert.ok(config('.codex/config.toml').startsWith(ORIGINAL['.codex/config.toml']));
  assert.match(config('.codex/config.toml'), /\[mcp_servers\.agent_control\]/);
  // 直接改文件的那一家：除了插进去的那段，一个字符不动，缩进和换行跟着原文件
  const kimi = config('.kimi-code/mcp.json');
  assert.deepEqual(JSON.parse(kimi).mcpServers.agent_control.args, [script]);
  assert.ok(kimi.startsWith('{\r\n\t"mcpServers": {\r\n\t\t"other": { "command": "x" },\r\n\t\t"agent_control": {'));
  assert.ok(!/[^\r]\n/.test(kimi));
  assert.equal(m.userPath(), `${m.entry};${m.bin}`);
  for (const name of CLIENTS) assert.ok(fs.existsSync(path.join(m.entry, `${name}.exe`)), name);
  assert.ok(fs.existsSync(path.join(m.user, '.codex', 'herdr-agent-state.ps1')));
  assert.equal(JSON.parse(fs.readFileSync(m.pointer, 'utf8')).clients.codex, true);

  const watched = () => [...Object.keys(ORIGINAL).map(config), m.userPath(), fs.readFileSync(path.join(m.home, 'setup.json'), 'utf8'),
    fs.readFileSync(path.join(m.home, 'accounts.json'), 'utf8')];
  const after = watched();
  const second = m.ok('--apply');
  assert.doesNotMatch(second, /\[做了\]|\[失败\]/);
  assert.match(second, /已接好，不改[\s\S]*已装过，不改[\s\S]*已装好当前版本，不改/);
  assert.deepEqual(watched(), after);

  const still = snapshot(m.root);
  assert.match(m.ok('undo'), /会从用户 PATH 里拿掉/);
  assert.deepEqual(snapshot(m.root), still);
  m.ok('undo', '--apply');
  for (const [name, text] of Object.entries(ORIGINAL)) {
    // codex 那段是它自己的命令删的，别的两个我们自己改或由客户端重写
    if (name === '.claude.json') assert.deepEqual(JSON.parse(config(name)), JSON.parse(text));
    else assert.equal(config(name), text, name);
  }
  assert.equal(m.userPath(), m.bin);
  assert.ok(!fs.existsSync(m.entry));
  assert.ok(!fs.existsSync(path.join(m.user, '.codex', 'herdr-agent-state.ps1')));
  assert.ok(!fs.existsSync(m.pointer));
  for (const name of ['accounts.json', 'config.json', 'setup.json', 'launchers/codex.cmd']) assert.ok(!fs.existsSync(path.join(m.home, name)), name);
});

test('单项跳过', (t) => {
  const m = machine(t, ['codex']);
  const out = m.ok('--apply', '--skip', 'mcp,entry', '--skip', 'integration');
  assert.match(out, /按 --skip 跳过/);
  assert.ok(fs.existsSync(path.join(m.home, 'accounts.json')));
  assert.ok(!fs.existsSync(path.join(m.user, '.codex', 'config.toml')));
  assert.ok(!fs.existsSync(path.join(m.user, '.codex', 'herdr-agent-state.ps1')));
  assert.equal(m.userPath(), m.bin);
  assert.ok(!fs.existsSync(m.entry));
});

test('已经接好的不动，认不准的不动', (t) => {
  const m = machine(t);
  const own = m.at('own'), scripts = path.join(m.user, '.agents', 'bin');
  // claude：三种命令行都经自己的启动脚本，脚本里接了网关
  m.write(path.join(scripts, 'claude-launcher.ps1'), ". (Join-Path $x 'launcher\\herdr-env.ps1')\n$h = Enter-Herdwarden\n");
  m.write(path.join(own, 'claude.cmd'), '@echo off\r\npwsh -File "%USERPROFILE%\\.agents\\bin\\claude-launcher.ps1" %*\r\n');
  m.write(path.join(own, 'claude.ps1'), "& (Join-Path $env:USERPROFILE '.agents\\bin\\claude-launcher.ps1') @args\n");
  m.write(path.join(own, 'claude'), '#!/bin/sh\nexec pwsh -File "$(cygpath -m "$HOME/.agents/bin/claude-launcher.ps1")" "$@"\n');
  // kimi：接了网关但开关没开
  m.write(path.join(scripts, 'herdr-gate.mjs'), '// Herdwarden/location.json\n');
  m.write(path.join(own, 'kimi.cmd'), '@echo off\r\nnode "%USERPROFILE%\\.agents\\bin\\herdr-gate.mjs" kimi\r\n');
  m.write(path.join(own, 'kimi'), '#!/bin/sh\neval "$(node "$HOME/.agents/bin/herdr-gate.mjs" kimi sh)"\n');
  // agy：不认识的包装脚本
  m.write(path.join(own, 'agy.cmd'), '@echo off\r\nrem 自己写的\r\nsomething.exe %*\r\n');
  // codex：PowerShell 配置里自己定义了函数
  m.write(path.join(m.user, 'Documents', 'PowerShell', 'profile.ps1'), 'function codex { & real @args }\n');
  m.setPath({ user: `${own};${m.bin}` });
  const out = m.ok('--apply', '--skip', 'mcp,integration,accounts');
  assert.match(out, /claude：已接好，不改/);
  assert.match(out, /kimi：.*开关没开/);
  assert.match(out, /agy：.*认不出的脚本.*没把握，不改/);
  assert.match(out, /codex：.*自己定义了 codex.*没把握，不改/);
  assert.equal(m.userPath(), `${own};${m.bin}`);
  assert.ok(!fs.existsSync(m.entry));
  // 原程序在系统 PATH 里：用户 PATH 盖不过
  fs.rmSync(path.join(m.user, 'Documents'), { recursive: true });
  m.setPath({ machine: m.bin, user: '' });
  assert.match(m.ok('--skip', 'mcp,integration,accounts'), /codex：.*在系统 PATH 里.*没把握，不改/);
  // 别处已经有能用的派活登记
  m.write(path.join(m.user, '.kimi-code', 'mcp.json'), JSON.stringify({ mcpServers: { agent_control: { command: 'node', args: [path.join(REPO, 'scheduler', 'agent-control.mjs')] } } }));
  m.write(path.join(m.user, '.claude.json'), JSON.stringify({ mcpServers: { agent_control: { command: 'something-else' } } }));
  const mcp = m.ok('--skip', 'entry,integration,accounts');
  assert.match(mcp, /Kimi 默认账号.*已接好，不改/);
  assert.match(mcp, /Claude 默认账号.*没把握，不改/);
});

test('装完以后用户改过：卸载不覆盖改过的地方，也不重新加删掉的', (t) => {
  const m = machine(t, ['codex', 'kimi']);
  m.ok('--apply');
  const kimi = path.join(m.user, '.kimi-code', 'mcp.json'), toml = path.join(m.user, '.codex', 'config.toml');
  const data = JSON.parse(fs.readFileSync(kimi, 'utf8'));
  data.mcpServers.agent_control.args.push('--mine');
  data.mcpServers.later = { command: 'y' };
  fs.writeFileSync(kimi, JSON.stringify(data));
  fs.writeFileSync(toml, ''); // codex 这一项用户删掉了
  m.setPath({ user: `C:\\mine;${m.userPath()}` });
  fs.appendFileSync(path.join(m.home, 'config.json'), '\n');
  const again = m.ok('--apply');
  assert.match(again, /装过之后被删掉了，不重新加/);
  assert.equal(fs.readFileSync(toml, 'utf8'), '');
  const out = m.ok('undo', '--apply');
  assert.match(out, /派活工具这一项后来改过，留着没动/);
  assert.match(out, /派活工具本来就不在了/);
  assert.match(out, /后来改过，留着没动：.*config\.json/);
  assert.deepEqual(JSON.parse(fs.readFileSync(kimi, 'utf8')), data);
  assert.equal(m.userPath(), `C:\\mine;${m.bin}`);
  assert.ok(fs.existsSync(path.join(m.home, 'config.json')));
});

test('只给登记多加了字段、读不懂配置、关了开关、拿掉 PATH：都不覆盖', (t) => {
  const m = machine(t, ['codex', 'kimi']);
  m.setPath({ user: m.bin });
  fs.rmSync(path.join(m.bin, 'kimi.cmd'));
  fs.rmSync(path.join(m.bin, 'kimi'));
  fs.rmSync(path.join(m.bin, 'kimi.ps1'));
  m.ok('--apply');
  const toml = path.join(m.user, '.codex', 'config.toml');
  // codex 自己记的工具授权不算改过
  fs.appendFileSync(toml, '\n[mcp_servers.agent_control.tools.options]\napproval_mode = "approve"\n');
  assert.match(m.ok('undo'), /会拿掉派活工具/);
  fs.appendFileSync(toml, '\n[mcp_servers.agent_control.env]\nMINE = "1"\n');
  assert.match(m.ok('undo'), /后来改过，留着没动/);
  // 装过以后拿掉了 PATH，又多装了一家：不把目录加回去
  m.setPath({ user: m.bin });
  npmClient(m.bin, 'kimi');
  const again = m.ok('--apply');
  assert.match(again, /kimi：装过之后你把入口目录从 PATH 拿掉了/);
  assert.equal(m.userPath(), m.bin);
  // 配置一时读不懂：这次撤不成，记录留着
  const kimi = path.join(m.user, '.kimi-code', 'mcp.json'), good = fs.readFileSync(kimi, 'utf8');
  fs.writeFileSync(kimi, good + ',');
  const broken = m.setup('undo', '--apply');
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /没撤成.*看不懂/);
  fs.writeFileSync(kimi, good);
  assert.match(m.ok('undo', '--apply'), /拿掉了派活工具/);
});

test('开关被关着的那一家不接', (t) => {
  const m = machine(t, ['codex']);
  const pointer = m.write(m.pointer, JSON.stringify({ clients: { codex: false } }));
  assert.match(m.ok('--apply', '--skip', 'mcp,integration'), /codex 的开关被你关着/);
  assert.deepEqual(JSON.parse(fs.readFileSync(pointer, 'utf8')), { clients: { codex: false } });
  assert.ok(!fs.existsSync(m.entry));
});

test('位置记录：保留其他客户端的开关，不碰公共目录', (t) => {
  const m = machine(t, ['codex']), read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  m.write(m.pointer, JSON.stringify({ install: m.install, clients: { kimi: true } }));
  m.ok('--apply', ...ONLY_ENTRY);
  assert.deepEqual(read(m.pointer), { install: m.install, clients: { kimi: true, codex: true } });
  m.ok('undo', '--apply');
  assert.deepEqual(read(m.pointer), { install: m.install, clients: { kimi: true } });

  const fresh = machine(t, ['codex']);
  fresh.ok('--apply', ...ONLY_ENTRY);
  assert.equal(read(fresh.pointer).clients.codex, true);
  assert.ok(!fs.existsSync(path.join(fresh.user, '.agents')));
});

test('公共目录里已有名单：读得到、改不了；向导写明 registry.file 之后窗口和调度读同一份，也改得了', (t) => {
  const m = machine(t, ['codex']), wizard = ['--apply', '--skip', 'mcp,entry,integration'];
  m.ok(...wizard);
  const shared = path.join(m.user, '.agents', 'agents-registry.json'), own = path.join(m.home, 'accounts.json'), config = path.join(m.home, 'config.json');
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.renameSync(own, shared);
  for (const file of [config, path.join(m.home, 'setup.json')]) fs.rmSync(file);
  const ask = (code) => spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', `const reg = await import(${JSON.stringify(pathToFileURL(path.join(m.install, 'window/bin/agents-registry.mjs')).href)});
    const { loadConfig } = await import(${JSON.stringify(pathToFileURL(path.join(m.install, 'src/config.mjs')).href)}); ${code}`], { encoding: 'utf8', windowsHide: true, env: m.env });
  const both = () => JSON.parse(ask('console.log(JSON.stringify([reg.REGISTRY_FILE, loadConfig().registry.file]))').stdout).map((file) => path.normalize(file));
  const flip = () => ask("reg.setDispatch('main-codex', 'named')");
  const before = fs.readFileSync(shared, 'utf8');

  assert.deepEqual(both(), [shared, own]);
  assert.match(flip().stderr, /没写：名单读的是公共目录里的/);
  assert.equal(fs.readFileSync(shared, 'utf8'), before);
  assert.ok(!fs.existsSync(own), '也不另写一份出来');

  // 一份配置都没有：整份写
  assert.match(m.ok(...wizard), /账号名单指到 .*agents-registry\.json/);
  assert.deepEqual(both(), [shared, shared]);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).scheduler.launchers, undefined);
  assert.ok(!fs.existsSync(own));
  assert.equal(flip().status, 0);
  assert.match(fs.readFileSync(shared, 'utf8'), /"dispatch": "named"/);

  // 已经有配置但没写名单位置：只插这一段，撤销后一字不差
  const mine = '{\n  "_说明": "我自己写的",\n  "scheduler": { "apiPort": 7001 }\n}\n';
  fs.writeFileSync(config, mine);
  fs.rmSync(path.join(m.home, 'setup.json'));
  assert.match(m.ok(...wizard), /\[做了\] 管家配置：在 .*config\.json 里加 registry\.file/);
  assert.deepEqual(both(), [shared, shared]);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).scheduler.apiPort, 7001);
  assert.match(m.ok(...wizard), /已经有了，不改/);
  m.ok('undo', '--apply');
  assert.equal(fs.readFileSync(config, 'utf8'), mine);
});

test('往 JSON 里加一项再拿掉，原文一字不差；后来别人又加了项也拿得干净', async () => {
  const { addServer, removeServer } = await import('../bin/setup/mcp.mjs');
  const entry = { command: 'node', args: ['C:/a b/agent-control.mjs'] };
  for (const text of ['{}', '{\n}\n', '{\n  "mcpServers": {}\n}\n', '{"a":1}', '{"mcpServers":{"o":{"command":"} \\" {"}}}',
    '\uFEFF{\r\n    "a": [1, {"b": "]"}],\r\n    "mcpServers": {\r\n        "o": {}\r\n    },\r\n    "z": null\r\n}\r\n']) {
    const added = addServer(text, entry);
    assert.deepEqual(JSON.parse(added.text.replace(/^\uFEFF/, '')).mcpServers.agent_control, entry, text);
    const back = removeServer(added.text, added.inserted);
    assert.equal(back, text);
    const later = JSON.parse(added.text.replace(/^\uFEFF/, ''));
    later.mcpServers.new = { command: 'n' };
    for (const changed of [JSON.stringify(later), JSON.stringify(later, null, 2)]) {
      const left = JSON.parse(removeServer(changed, added.inserted));
      delete later.mcpServers.agent_control;
      assert.deepEqual(left, later);
      later.mcpServers.agent_control = entry;
    }
  }
});

test('登录自启：没装底座不装，装过不重复，改过的不删', async (t) => {
  const { autostartItems, autostartUndo } = await import('../bin/setup/extras.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-auto-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let task = null;
  const autostart = { TASK: 'T', MARK: 'mine', plan: () => ({ arguments: 'run' }), status: async () => task,
    install: async () => { task = { description: 'mine', arguments: 'run' }; }, uninstall: async () => { task = null; } };
  const records = new Map(), ctx = { redirected: true, autostart, config: { scheduler: { paseoRoot: root } }, record: { get: (key) => records.get(key) } };
  const one = async () => (await autostartItems(ctx))[0];
  assert.match((await one()).say, /底座还没装好/);
  const version = JSON.parse(fs.readFileSync(path.join(REPO, 'scheduler', 'paseo', 'package.json'), 'utf8')).dependencies['@getpaseo/cli'];
  fs.mkdirSync(path.join(root, version));
  for (const name of ['install.json', 'verified.json']) fs.writeFileSync(path.join(root, version, name), '{}');
  const item = await one();
  assert.equal(item.state, 'add');
  const record = await item.apply();
  assert.equal((await one()).state, 'done');
  task = { description: 'mine', arguments: 'other' };
  assert.match(await autostartUndo(record, ctx), /改过，留着没动/);
  task = { description: 'someone', arguments: 'run' };
  assert.equal((await one()).state, 'unsure');
  task = { description: 'mine', arguments: 'run' };
  await autostartUndo(record, ctx);
  assert.equal(task, null);
});

test('网关入口：三种命令行都生效，参数、退出码、输入输出原样，管家坏了 AI 照开', (t) => {
  const m = machine(t, ['codex']);
  m.ok('--apply', '--skip', 'mcp,integration,accounts');
  const exe = path.join(m.entry, 'codex.exe');
  const env = { ...m.env, PATH: `${m.entry};${m.env.PATH}`, FAKE_EXIT: '7' };
  delete env.HERDR_BIN_PATH;
  const seen = (r) => { const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith('FAKE ')); assert.ok(line, r.stdout + r.stderr); return JSON.parse(line.slice(5)); };
  const call = (file, args, options = {}) => spawnSync(file, args, { encoding: 'utf8', windowsHide: true, env: { ...env, ...options.env }, cwd: m.root, timeout: 90_000, ...options.spawn });
  const gateway = (got) => { assert.match(got.socket, /gateways[\\/][0-9a-f]{12}[\\/]gateway\.sock$/); assert.equal(got.gateway, got.socket); };

  const hard = ['a b', 'x&y|z', '%PATH%', '!v!', 'q"uote', 'back\\', '多行\n第二行', '', '^', '<>', '中文'];
  const direct = call(exe, hard, { env: { FAKE_STDIN: '1' }, spawn: { input: '从标准输入来' } });
  assert.equal(direct.status, 7, direct.stderr);
  assert.match(direct.stderr, /fake-stderr/);
  assert.deepEqual(seen(direct).args, hard);
  assert.equal(seen(direct).stdin, '从标准输入来');
  gateway(seen(direct));

  // 调用方没有控制台（编辑器插件、后台服务）时，管道照样通
  const lone = call(exe, ['x y'], { env: { FAKE_STDIN: '1' }, spawn: { input: '无控制台', detached: true } });
  assert.equal(lone.status, 7, String(lone.error ?? lone.stderr));
  assert.equal(seen(lone).stdin, '无控制台');

  const shells = [
    ['cmd', process.env.ComSpec, ['/d', '/s', '/c', '"codex "a b" "x&y" --f=1"'], { windowsVerbatimArguments: true }],
    ['powershell', path.join(SYSTEM, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', "codex 'a b' 'x&y' '--f=1'; exit $LASTEXITCODE"], {}],
  ];
  const git = (process.env.PATH ?? '').split(';').map((d) => path.join(d, '..', 'bin', 'bash.exe'))
    .find((file) => fs.existsSync(file) && fs.existsSync(path.join(path.dirname(file), '..', 'cmd', 'git.exe')))
    ?? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
  if (fs.existsSync(git)) shells.push(['bash', git, ['--noprofile', '--norc', '-c', "codex 'a b' 'x&y' '--f=1'"], {}]);
  for (const [name, file, args, spawn] of shells) {
    const r = call(file, args, { spawn });
    assert.equal(r.status, 7, `${name}: ${r.stdout}${r.stderr}`);
    assert.deepEqual(seen(r).args, ['a b', 'x&y', '--f=1'], name);
    gateway(seen(r));
  }

  // 开关关掉：直接开原程序
  const pointer = m.pointer;
  fs.writeFileSync(pointer, JSON.stringify({ clients: { codex: false } }));
  assert.equal(seen(call(exe, ['off'])).socket, null);
  fs.rmSync(pointer);
  // 管家的代码缺了：照常启动，地址指到没人听的地方
  const dead = (r, args) => { assert.equal(r.status, 7, r.stderr); const got = seen(r); assert.deepEqual(got.args, args); assert.match(got.socket, /gateway-unavailable\.sock$/); assert.match(r.stderr, /不会改走直连/); };
  fs.renameSync(path.join(m.install, 'src', 'supervisor.mjs'), path.join(m.install, 'src', 'supervisor.off'));
  dead(call(exe, ['a b', 'x&y']), ['a b', 'x&y']);
  fs.renameSync(path.join(m.install, 'launcher', 'entry.mjs'), path.join(m.install, 'launcher', 'entry.off'));
  dead(call(exe, ['a b', 'c']), ['a b', 'c']);
});

// 网关入口跑一次。AI 只该起来一次：每起一次打一行 FAKE
function throughEntry(m, args = ['a b'], extra = {}) {
  const env = { ...m.env, PATH: `${m.entry};${m.env.PATH}`, FAKE_EXIT: '7', ...extra };
  delete env.HERDR_BIN_PATH;
  const r = spawnSync(path.join(m.entry, 'codex.exe'), args, { encoding: 'utf8', windowsHide: true, env, cwd: m.root, timeout: 90_000 });
  const lines = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('FAKE '));
  assert.equal(lines.length, 1, `AI 起了 ${lines.length} 次：${r.stdout}${r.stderr}`);
  return { ...r, got: JSON.parse(lines[0].slice(5)) };
}
const ONLY_ENTRY = ['--skip', 'mcp,integration,accounts'];

test('管家的脚本没起来：外壳直接开原程序；AI 自己退出不再开第二次', (t) => {
  const m = machine(t, ['codex']);
  m.ok('--apply', ...ONLY_ENTRY);
  const script = path.join(m.install, 'launcher', 'entry.mjs'), good = fs.readFileSync(script, 'utf8');
  // 太旧的 Node：一声不响退出 0、直接抛错、语法不认
  for (const broken of ['process.exit(0);\n', 'throw new Error("boom");\n', 'const = ;\n']) {
    fs.writeFileSync(script, broken);
    const r = throughEntry(m);
    assert.equal(r.status, 7, broken + r.stderr);
    assert.deepEqual(r.got.args, ['a b']);
    assert.match(r.got.socket, /gateway-unavailable\.sock$/);
    assert.match(r.stderr, /网关脚本没起来/);
  }
  fs.writeFileSync(script, good);
  for (const code of ['7', '0', '1']) {
    const r = throughEntry(m, ['x'], { FAKE_EXIT: code });
    assert.equal(r.status, Number(code), r.stderr);
    assert.match(r.got.socket, /gateway\.sock$/);
    assert.doesNotMatch(r.stderr, /网关脚本没起来/);
  }
  assert.deepEqual(fs.readdirSync(m.at('temp')).filter((name) => name.startsWith('herdwarden-started-')), []);
});

test('Node 没有 import.meta.main（24.2 以前）：入口照样开 AI，向导照样说版本不够', (t) => {
  const m = machine(t, ['codex']);
  const hook = pathToFileURL(m.write(m.at('old-node.mjs'), `import { registerHooks } from 'node:module';
Object.defineProperty(process.versions, 'node', { value: '24.1.0' });
registerHooks({ load(url, context, next) {
  const out = next(url, context);
  return out.format === 'module' && url.startsWith('file:') ? { ...out, source: String(out.source).replaceAll('import.meta.main', 'undefined') } : out;
} });
`)).href;
  m.write(m.pointer, JSON.stringify({ clients: { codex: false } }));
  const r = spawnSync(process.execPath, ['--no-warnings', '--import', hook, path.join(m.install, 'launcher', 'entry.mjs'), 'codex', 'none', 'a'],
    { encoding: 'utf8', windowsHide: true, env: m.env, cwd: m.root, timeout: 90_000 });
  assert.match(r.stdout, /FAKE .*"args":\["a"\]/, r.stderr);
  const wizard = m.setupWith(process.execPath, ['--import', hook], []);
  assert.match(wizard.stdout, /没有\s+Node\.js 24\.2 以上（24\.1\.0）/, wizard.stderr);
});

test('PATH 没写成，重跑补上，不说是用户拿掉的', (t) => {
  const m = machine(t, ['codex']);
  fs.chmodSync(m.pathFile, 0o444);
  const first = m.setup('--apply', ...ONLY_ENTRY);
  fs.chmodSync(m.pathFile, 0o666);
  assert.equal(first.status, 1, first.stdout);
  assert.match(first.stdout, /\[失败\] 用户 PATH/);
  assert.equal(m.userPath(), m.bin);
  assert.deepEqual(fs.readdirSync(m.root).filter((name) => name.endsWith('.tmp')), []);
  const second = m.ok('--apply', ...ONLY_ENTRY);
  assert.doesNotMatch(second, /拿掉了/);
  assert.match(second, /\[做了\] 用户 PATH/);
  assert.equal(m.userPath(), `${m.entry};${m.bin}`);
  m.ok('undo', '--apply');
  assert.equal(m.userPath(), m.bin);
  assert.ok(!fs.existsSync(m.entry));
});

test('配置文件是链接：改后面的真实文件，链接还在；改名失败不留临时文件', async (t) => {
  const { writeFile } = await import('../bin/setup/common.mjs');
  const { writePointer } = await import('../src/pointer.mjs');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-link-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const read = (file) => fs.readFileSync(file, 'utf8');
  const target = path.join(root, 'dotfiles', 'real.json'), link = path.join(root, 'link.json');
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(target, 'old');
  let real = true;
  try { fs.symlinkSync(target, link, 'file'); }
  catch (e) {
    // 没开开发者模式建不了文件链接：拿一个普通文件顶替，让系统说它指向 target
    if (e.code !== 'EPERM') throw e;
    real = false;
    fs.writeFileSync(link, 'link');
    const readlink = fs.readlinkSync;
    t.mock.method(fs, 'readlinkSync', (file, ...rest) => (file === link ? path.join('dotfiles', 'real.json') : readlink(file, ...rest)));
  }
  for (const [write, value, want] of [[writeFile, 'one', 'one'], [writePointer, { a: 1 }, '{\n  "a": 1\n}\n']]) {
    write(link, value);
    assert.equal(read(target), want);
    if (real) assert.ok(fs.lstatSync(link).isSymbolicLink());
    else assert.equal(read(link), 'link');
  }
  fs.chmodSync(target, 0o444);
  t.after(() => { try { fs.chmodSync(target, 0o666); } catch {} });
  assert.throws(() => writeFile(link, 'two'));
  assert.throws(() => writePointer(target, { b: 2 }));
  fs.chmodSync(target, 0o666);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['real.json']);
  assert.deepEqual(fs.readdirSync(root).sort(), ['dotfiles', 'link.json']);
});

test('开关文件读不懂：装和卸都不重写，说清是哪个文件', (t) => {
  const m = machine(t, ['codex']);
  const pointer = m.pointer, broken = '{ "install": "C:/x", "clients": { "kimi": true },';
  m.write(pointer, broken);
  const out = m.ok('--apply', ...ONLY_ENTRY);
  assert.match(out, /codex：开关文件 .*location\.json 读不懂，没把握，不改/);
  assert.equal(fs.readFileSync(pointer, 'utf8'), broken);
  assert.ok(!fs.existsSync(m.entry));
  fs.rmSync(pointer);
  m.ok('--apply', ...ONLY_ENTRY);
  const good = fs.readFileSync(pointer, 'utf8');
  fs.writeFileSync(pointer, broken);
  const undo = m.setup('undo', '--apply');
  assert.equal(undo.status, 1, undo.stdout);
  assert.match(undo.stdout, /没撤成.*开关文件读不懂.*location\.json/);
  assert.equal(fs.readFileSync(pointer, 'utf8'), broken);
  fs.writeFileSync(pointer, good);
  assert.match(m.ok('undo', '--apply'), /codex 的开关还原了/);
  assert.ok(!fs.existsSync(pointer));
});

test('不是 UTF-8 的配置：装和撤都不写', (t) => {
  const m = machine(t, ['codex', 'kimi']);
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // GBK 的「中文」
  const kimi = path.join(m.user, '.kimi-code', 'mcp.json'), toml = path.join(m.user, '.codex', 'config.toml');
  const before = {
    [kimi]: Buffer.concat([Buffer.from('{"mcpServers":{"o":{"command":"'), gbk, Buffer.from('"}}}')]),
    [toml]: Buffer.concat([Buffer.from('# '), gbk, Buffer.from('\n')]),
  };
  for (const [file, bytes] of Object.entries(before)) m.write(file, bytes);
  const only = ['--skip', 'entry,integration,accounts'];
  const out = m.ok('--apply', ...only);
  for (const name of [/Kimi 默认账号.*mcp\.json 不是 UTF-8.*没把握，不改/, /Codex 默认账号.*config\.toml 不是 UTF-8.*没把握，不改/]) assert.match(out, name);
  for (const [file, bytes] of Object.entries(before)) assert.deepEqual(fs.readFileSync(file), bytes, file);
  // 装好以后用户用 GBK 存过：撤销也不写
  for (const file of Object.keys(before)) fs.rmSync(file);
  m.ok('--apply', ...only);
  const after = {};
  for (const file of Object.keys(before)) {
    const now = fs.readFileSync(file);
    after[file] = file === toml ? Buffer.concat([Buffer.from('# '), gbk, Buffer.from('\n'), now])
      : Buffer.from(now.toString('latin1').replace('{', `{"note": "${gbk.toString('latin1')}",`), 'latin1');
    fs.writeFileSync(file, after[file]);
  }
  const undo = m.setup('undo', '--apply');
  assert.equal(undo.status, 1, undo.stdout);
  assert.equal(undo.stdout.match(/没撤成.*不是 UTF-8/g)?.length, 2, undo.stdout);
  for (const [file, bytes] of Object.entries(after)) assert.deepEqual(fs.readFileSync(file), bytes, file);
});

test('fnm 那种按终端给的 Node 目录记真实路径，固定位置的链接照旧', (t) => {
  for (const [parts, pinned] of [[['fnm_multishells', '12_34'], true], [['nodejs'], false]]) {
    const m = machine(t, ['codex']);
    const link = m.at(...parts);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.dirname(process.execPath), link, 'junction');
    const r = m.setupWith(path.join(link, 'node.exe'), [], ['--apply', ...ONLY_ENTRY]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const [node] = fs.readFileSync(path.join(m.entry, 'codex.launch'), 'utf8').split('\r\n');
    assert.equal(node, pinned ? fs.realpathSync.native(process.execPath) : path.join(link, 'node.exe'));
    fs.rmSync(link); // 先拆链接再清临时目录，免得顺着删到真的 Node
  }
});
