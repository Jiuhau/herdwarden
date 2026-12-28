#!/usr/bin/env node
// 在一台「空白机器」上走一遍：临时的用户目录，没有公共脚本目录，AI 客户端和 Herdr 全是假的。
// 出包 → 从包装 → 安装向导接四家（预演、装、重复装）→ 体检 → 装底座并自检 → 四家各派一次后台任务并取结果 → 开窗关窗
//   → 照中控台的做法起停页面接口 → 升级，认出旧进程，调度先预演再重启 → 退回 → 有窗口开着时卸载被拦 → 卸干净。
//   node smoke/blank.mjs              全部，约二十分钟；要从 npm 下载底座
//   --install-only                    跳过底座、派活和开窗，只走安装链路，一两分钟
//   --paseo <已装好底座的目录>        不重新下载（仍会重新自检）
//   --keep                            留下临时目录
//   --proxy                           下载底座时带上当前的 HTTP(S)_PROXY，默认不带（空白机器上没有）
// 不发任何 AI 请求，不装计划任务，端口随机取。需要 Git（只用来出包）、PowerShell 7、Python 3.11 以上。
import { realThings } from '../src/write-guard.mjs'; // 排第一：走查里写到这台电脑的真实目录就报错。起的进程靠 env 里的开关带上
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { excluded } from '../scripts/export.mjs';
import { npmClient } from '../test/helpers/fake-ai.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const { values } = parseArgs({ options: { paseo: { type: 'string' }, keep: { type: 'boolean' }, proxy: { type: 'boolean' }, 'install-only': { type: 'boolean' } } });
const full = !values['install-only'];
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'blank-')));
const at = (...parts) => path.join(root, ...parts);
const make = (...parts) => (fs.mkdirSync(at(...parts), { recursive: true }), at(...parts));
const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
const user = make('user'), local = make('user', 'AppData', 'Local'), bin = make('bin'), work = make('work'), repo = make('repo');
// 临时目录要和真电脑一样在用户目录里：放到外面时，账号目录会被当成「别人用户目录下的路径」挪走（agents-registry 的 accountHome）
const tmp = make('user', 'AppData', 'Local', 'Temp');
const install = path.join(local, 'Programs', 'Herdwarden'), home = path.join(local, 'Herdwarden');

// ---- 这台机器上有什么 ----
const which = (name) => execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
const python = execFileSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true }).trim();
const system = process.env.SystemRoot || 'C:\\Windows';
const paths = [bin, path.dirname(process.execPath), path.dirname(which('git')), path.dirname(which('pwsh')), path.dirname(python),
  path.join(system, 'System32'), system, path.join(system, 'System32', 'Wbem'), path.join(system, 'System32', 'WindowsPowerShell', 'v1.0')];
const keep = ['SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'CommonProgramFiles',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'COMPUTERNAME', 'OS', ...(values.proxy ? ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] : [])];
const env = { ...Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
  HERDWARDEN_WRITE_GUARD: '1', USERPROFILE: user, HOME: user, HOMEDRIVE: path.parse(user).root.slice(0, 2), HOMEPATH: user.slice(2),
  APPDATA: make('user', 'AppData', 'Roaming'), LOCALAPPDATA: local, TEMP: tmp, TMP: tmp, PATH: paths.join(';') };

/** refused：就该失败，返回它说的话。 */
const node = (args, { cwd = root, extra = {}, quiet = false, refused = false, timeout = 600_000 } = {}) => new Promise((ok, no) => {
  const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const timer = setTimeout(() => { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); }, timeout);
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (d) => { out += d; if (!quiet) process.stdout.write(d); });
  child.on('error', no);
  child.on('close', (code) => {
    clearTimeout(timer);
    if (refused ? code === 1 : code === 0) return ok(out);
    fs.writeFileSync(at('last-error.log'), out);
    no(new Error(`node ${args.join(' ')} 退出码 ${code}，完整输出在 ${at('last-error.log')}\n${quiet ? out.slice(-4000) : ''}`));
  });
});
const freePort = () => new Promise((ok, no) => {
  const server = net.createServer().once('error', no).listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => ok(port)); });
});
const integrationEnv = { NODE_OPTIONS: `--import=${pathToFileURL(path.join(bin, 'herdr-fake.mjs')).href}` };
const step = (title) => console.log(`\n== ${title}`);
const installed = (...parts) => path.join(install, ...parts);

// ---- 假客户端和假 Herdr ----
function fakes() {
  const fake = path.join(repo, 'scheduler', 'test', 'fake'), fakeAi = pathToFileURL(path.join(repo, 'test', 'helpers', 'fake-ai.mjs')).href;
  // 四家都做成 npm 全局安装的样子：安装向导要认得出来才肯接网关。mcp 子命令走能改配置的假实现，其余走调度的假程序
  const client = (name, script, extra, before = '') => npmClient(bin, name, { node: process.execPath, script: [
    `if (process.argv[2] === 'mcp') import(${JSON.stringify(fakeAi)}).then((f) => f.client(${JSON.stringify(name)}));`,
    'else {', before, `  process.argv.splice(2, 0, ...${JSON.stringify(extra)});`,
    `  import(${JSON.stringify(pathToFileURL(path.join(fake, script)).href)});`, '}', ''].join('\n') });
  client('claude', 'fake-claude.mjs', [], "  process.env.CLAUDE_CONFIG_DIR ||= require('node:path').join(require('node:os').homedir(), '.claude');");
  client('codex', 'fake-rpc.mjs', ['codex']);
  client('agy', 'fake-rpc.mjs', ['acp'], "  if (process.argv[2] === 'models') { console.log('gemini-fake-high'); process.exit(0); }");
  client('kimi', 'fake-rpc.mjs', ['acp']);
  for (const name of ['herdr.exe', 'claude-main.exe']) fs.copyFileSync(process.execPath, path.join(bin, name));
  // 认人按进程名开头，主窗和面板里的客户端要叫 claude
  fs.mkdirSync(path.join(bin, 'main'));
  fs.renameSync(path.join(bin, 'claude-main.exe'), path.join(bin, 'main', 'claude.exe'));
  fs.copyFileSync(path.join(REPO, 'smoke', 'herdr-fake.mjs'), path.join(bin, 'herdr-fake.mjs'));
  fs.copyFileSync(path.join(REPO, 'test', 'helpers', 'fake-ai.mjs'), path.join(bin, 'fake-ai.mjs'));
  // 两家「登录过一次」之后自己会有的型号清单
  write(path.join(user, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-fake', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }] }] }));
  write(path.join(user, '.kimi-code', 'config.toml'), 'default_model = "kimi-fake"\n[providers.fake]\ntype = "kimi"\n[models.kimi-fake]\nprovider = "fake"\n');
  write(path.join(user, '.gemini', 'fake.txt'), '');
}

/** 命令行里带着这个临时目录完整路径的进程，只看走查会起的这几种；自己和在旁边看日志的不算。 */
const leftovers = () => {
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-CimInstance Win32_Process|%{\"$($_.ProcessId) $($_.Name) $($_.CommandLine)\"}";
  const under = root.toLowerCase() + '\\', kind = /^\d+ (?:node|pythonw?|pwsh|powershell|cmd|herdr|claude|codex)\.exe /i;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 })
    .split(/\r?\n/).filter((line) => kind.test(line) && line.replaceAll('/', '\\').toLowerCase().includes(under) && Number.parseInt(line, 10) !== process.pid);
};

/** 起常驻服务之前核对：端口都不是正式的，数据目录和 Herdr 地址都在临时目录里。不对就停在这里。 */
const isolated = async (pagePort) => {
  const code = `import { loadConfig } from ${JSON.stringify(pathToFileURL(installed('src', 'config.mjs')).href)}; import { gatewayFor, realHerdr } from ${JSON.stringify(pathToFileURL(installed('src', 'channel.mjs')).href)};
const c = loadConfig(), h = realHerdr(); console.log(JSON.stringify({ ports: { 调度: c.scheduler.apiPort, Paseo: c.scheduler.paseoPort }, places: { 数据目录: c.home, 调度数据: c.scheduler.data, 额度: c.paths.quota, Herdr: h.socket, 网关: gatewayFor(h.socket).socket, Herdr程序: h.bin } }))`;
  const { ports, places } = JSON.parse(await node(['--input-type=module', '-e', code], { quiet: true })), used = { ...ports, 页面接口: pagePort }, real = realThings().ports;
  for (const [name, port] of Object.entries(used)) assert.ok(Number.isInteger(port) && !real.has(port), `${name}的端口 ${port} 是正式的`);
  for (const [name, at] of Object.entries(places)) assert.ok(path.resolve(at).toLowerCase().startsWith(root.toLowerCase() + path.sep), `${name} ${at} 不在临时目录里`);
  console.log(`端口：${Object.entries(used).map((x) => x.join(' ')).join('，')}；位置都在 ${root}`);
};

const passed = [];
try {
  step('造一份公开版仓库');
  const patterns = fs.readFileSync(path.join(REPO, 'scripts', 'public-exclude.txt'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const names = execFileSync('git', ['-C', REPO, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 })
    .split('\0').filter((name) => name && !excluded(name, patterns) && fs.existsSync(path.join(REPO, name)));
  for (const name of names) { fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); fs.copyFileSync(path.join(REPO, name), path.join(repo, name)); }
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const commit = (message) => { git('add', '-A'); git('-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-q', '-m', message); };
  git('init', '-q', '-b', 'main');
  commit('blank');
  fakes();
  console.log(`${names.length} 个文件；临时目录 ${root}`);

  const pagePort = await freePort(), packages = at('packages');
  /** 出一次包并解开，和用户拿到 zip 的样子一样。 */
  const release = async (name) => {
    await node(['scripts/pack.mjs', '--out', packages, '--port', String(pagePort)], { cwd: repo });
    const file = fs.readdirSync(packages).map((x) => path.join(packages, x)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0], dir = make(name);
    execFileSync(path.join(system, 'System32', 'tar.exe'), ['-xf', file, '-C', dir], { windowsHide: true });
    return { dir, version: JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8')).version };
  };
  step('出包，从包安装');
  const first = await release('v1');
  await node([path.join(first.dir, 'scripts', 'install.mjs')]);
  await node([installed('scripts', 'install.mjs'), '--check']);
  passed.push('从包安装');

  step('安装向导：预演、装、重复装');
  // PATH 用一个文件代替注册表：真账号的 PATH 不能碰。假 Herdr 这时只应付状态集成
  const pathFile = at('path.json');
  write(pathFile, JSON.stringify({ user: bin, machine: '' }));
  const wizard = (...args) => node([installed('bin', 'herdr-setup.mjs'), ...args, '--path-file', pathFile], { extra: integrationEnv });
  const untouched = () => JSON.stringify([fs.readdirSync(user, { recursive: true }).filter((n) => !n.startsWith('AppData')).sort(), fs.readdirSync(home), fs.readFileSync(pathFile, 'utf8')]);
  const before = untouched();
  await wizard();
  assert.equal(untouched(), before, '预演写了东西');
  assert.doesNotMatch(await wizard('--apply'), /\[失败\]/);
  const entry = installed('build', 'entry'), userPath = () => JSON.parse(fs.readFileSync(pathFile, 'utf8')).user;
  assert.equal(userPath(), `${entry};${bin}`);
  for (const file of [['.claude.json'], ['.codex', 'config.toml'], ['.gemini', 'config', 'mcp_config.json'], ['.kimi-code', 'mcp.json']]) {
    assert.match(fs.readFileSync(path.join(user, ...file), 'utf8'), /agent-control\.mjs/, file.join('/'));
  }
  // 经网关入口起一次假客户端
  execFileSync(path.join(entry, 'codex.exe'), ['mcp', 'remove', 'nothing'], { env: { ...env, ...integrationEnv, PATH: `${entry};${env.PATH}` }, windowsHide: true, stdio: 'inherit', timeout: 120_000 });
  assert.doesNotMatch(await wizard('--apply'), /\[做了\]|\[失败\]/);
  assert.equal(userPath(), `${entry};${bin}`);
  const registry = JSON.parse(fs.readFileSync(path.join(home, 'accounts.json'), 'utf8'));
  assert.deepEqual(registry.accounts.map((a) => a.client), ['claude', 'codex', 'agy', 'kimi']);
  // 这台电脑上可能有正式调度占着默认端口，走查换随机端口
  const configFile = path.join(home, 'config.json'), config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  Object.assign(config.scheduler, { paseoPort: await freePort(), apiPort: await freePort(), ...(values.paseo ? { paseoRoot: path.resolve(values.paseo) } : {}) });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  await isolated(pagePort);
  passed.push('向导安装和重复安装');

  step('体检');
  const doctor = (options) => node([installed('scripts', 'doctor.mjs'), '--path-file', pathFile], { extra: integrationEnv, ...options });
  assert.match(await doctor(), /^都好/);
  passed.push('体检');

  const herdr = { FAKE_HERDR_STATE: at('herdr.json'), ...integrationEnv };
  if (full) {
  step('装底座并用假程序自检');
  await node([installed('scheduler', 'install-paseo.mjs')], { extra: { npm_config_cache: at('npm-cache') }, timeout: 900_000 });
  await node([installed('scheduler', 'check-paseo.mjs')], { quiet: true, timeout: 2_400_000 });
  console.log('自检通过');
  passed.push('底座自检');

  // ---- 假 Herdr 接进来 ----
  const main = randomUUID(), child = randomUUID(), state = herdr.FAKE_HERDR_STATE;
  write(state, JSON.stringify({ calls: [], prompts: [], unknown: [], pids: [], opened: 0, childSession: child, agent: path.join(bin, 'main', 'claude.exe'), claudeHome: path.join(user, '.claude'),
    tabs: { 'w4:t1': { tab_id: 'w4:t1', workspace_id: 'w4', number: 1, label: '主窗', focused: true, pane_count: 1 } },
    panes: { 'w4:p10': { pane_id: 'w4:p10', tab_id: 'w4:t1', workspace_id: 'w4', terminal_id: 'term-main', agent: 'claude', focused: true, agent_status: 'working',
      agent_session: { kind: 'id', agent: 'claude', source: 'herdr:claude', value: main } } } }));
  const transcript = path.join(user, '.claude', 'projects', 'fixture', `${main}.jsonl`);
  write(transcript, JSON.stringify({ type: 'user', uuid: 'first', timestamp: new Date().toISOString(), cwd: work, sessionId: main, message: { role: 'user', content: '开始走查' } }) + '\n');
  const pane = { ...herdr, HERDR_ENV: '1', HERDR_PANE_ID: 'w4:p10', HERDR_TAB_ID: 'w4:t1', HERDR_WORKSPACE_ID: 'w4', HERDR_BIN_PATH: path.join(bin, 'herdr.exe'), CLAUDE_CODE_SESSION_ID: main };
  const session = (stage) => new Promise((ok, no) => {
    const want = { node: process.execPath, install, work, main, transcript,
      models: { claude: 'haiku', codex: 'gpt-fake', agy: 'gemini-fake', kimi: 'kimi-fake' }, efforts: { claude: 'none', codex: 'medium', agy: 'high', kimi: 'none' } };
    const running = spawn(path.join(bin, 'main', 'claude.exe'), [path.join(REPO, 'smoke', 'session.mjs'), stage, JSON.stringify(want)],
      { cwd: work, env: { ...env, ...pane }, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'] });
    running.on('error', no);
    running.on('close', (code) => code === 0 ? ok() : no(new Error(`${stage} 没走通`)));
  });

  step('后台派活：四家各一次');
  await node([installed('scheduler', 'cli.mjs'), 'start'], { extra: herdr, timeout: 300_000 });
  await session('background');
  passed.push('四家派活和取结果');

  step('开窗和关窗');
  // 窗口派给 Claude 要先读得到它的额度。真电脑上登录过的 Claude 读得到；假的没有令牌，这里放一份刚读到的用量代替（不联网）
  write(path.join(user, '.claude', '.credentials.json'), '{}');
  const later = new Date(Date.now() + 3_600_000).toISOString();
  write(path.join(home, 'quota', 'main-claude-usage-cache.json'), JSON.stringify({ ts: Date.now(),
    data: { five_hour: { utilization: 20, resets_at: later }, seven_day: { utilization: 20, resets_at: later } } }));
  await session('window');
  passed.push('开窗和关窗');

  const seen = JSON.parse(fs.readFileSync(state, 'utf8'));
  if (seen.unknown.length) console.log('假 Herdr 没准备的命令：' + [...new Set(seen.unknown)].join(' | '));
  }

  step('中控台页面：照说明里的命令起、停');
  const plugin = path.join(local, 'AgentConsole', 'plugins', 'herdwarden');
  fs.cpSync(first.dir, plugin, { recursive: true });
  const { manage, api } = JSON.parse(fs.readFileSync(path.join(plugin, 'plugin.json'), 'utf8'));
  const manageRun = (action) => node(manage[action].command.slice(1), { cwd: plugin, extra: { ...herdr, AGENT_CONSOLE_PLUGIN_DIR: plugin, AGENT_CONSOLE_KEEP_DATA: '1' } });
  await manageRun('install');
  await manageRun('start');
  const tokenFile = path.join(local, api.tokenFile.replace('%LOCALAPPDATA%\\', ''));
  const get = async (route) => (await fetch(`${api.url}/${route}`, { headers: { authorization: 'Bearer ' + fs.readFileSync(tokenFile, 'utf8').trim() }, signal: AbortSignal.timeout(60_000) }));
  for (let i = 0; i < 100; i++) { try { if ((await get('health')).ok) break; } catch {} await delay(200); }
  const routes = ['health', 'state', ...(full ? ['tasks', 'accounts', 'dispatch'] : [])];
  for (const route of routes) {
    const reply = await get(route);
    assert.equal(reply.status, 200, `页面接口 ${route}：${reply.status} ${(await reply.text()).slice(0, 300)}`);
  }
  console.log(`页面接口 ${routes.join('、')} 都回了 200`);
  passed.push('页面接口');

  step('升级：换新空闲的网关，认出别的旧进程');
  const socket = at('gate', 'herdr.sock'), gate = (word) => node([installed('bin', 'herdr-gatewayd.mjs'), word, '--upstream', socket], { extra: { HERDR_BIN_PATH: path.join(bin, 'herdr.exe') }, quiet: true });
  const build = async () => JSON.parse(await gate('status')).build;
  await gate('start');
  const oldBuild = await build();
  // 一个开着的窗口：它的派活工具从安装目录跑着
  const window = spawn(process.execPath, [installed('scheduler', 'agent-control.mjs')], { cwd: work, env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  await delay(1500);
  assert.equal(window.exitCode, null, '派活工具没起来');
  fs.appendFileSync(path.join(repo, 'src', 'log.mjs'), '// 新一版\n');
  commit('新一版');
  const second = await release('v2');
  const upgraded = await node([path.join(second.dir, 'scripts', 'install.mjs')]);
  assert.match(upgraded, /网关换成这一版了/);
  assert.match(upgraded, new RegExp(`下一步：.*进程 ${window.pid}：.*派活工具.*还是旧版`));
  assert.match(upgraded, /下一步：.*页面接口.*还是旧版/);
  assert.notEqual(await build(), oldBuild);
  assert.match(await doctor({ refused: true }), new RegExp(`要处理\\] 进程 ${window.pid}：.*重连 agent_control`));
  if (full) {
    // 调度还在跑旧版：先预演，再只换它自己，底座和里面的进程不动
    assert.match(upgraded, /下一步：.*后台调度还是旧版。.*restart --plan/);
    const sched = (...args) => node([installed('scheduler', 'cli.mjs'), ...args], { extra: herdr, timeout: 300_000 }), pid = () => JSON.parse(fs.readFileSync(path.join(home, 'scheduler', 'running.json'), 'utf8')).pid;
    const old = pid();
    assert.equal(JSON.parse(await sched('restart', '--plan')).action, 'restart');
    assert.equal(pid(), old, '预演就重启了');
    assert.match(await sched('restart'), /调度已重启，底座未变/);
    assert.notEqual(pid(), old);
    assert.doesNotMatch(await doctor({ refused: true }), /后台调度：还是旧版/);
    passed.push('调度预演和重启');
  }
  passed.push('升级和认旧进程');

  step('退回');
  assert.match(await node([installed('scripts', 'install.mjs'), '--rollback']), /已退回/);
  assert.equal(await build(), oldBuild);
  assert.equal(JSON.parse(fs.readFileSync(installed('install.json'), 'utf8')).version, first.version);
  passed.push('退回');

  step('有窗口开着时卸载：先拦下，说清是谁');
  const uninstall = (args, options) => node([installed('scripts', 'uninstall.mjs'), '--path-file', pathFile, ...args], { extra: herdr, ...options });
  const kept = fs.readdirSync(install).join();
  assert.match(await uninstall(['--apply'], { refused: true }), new RegExp(`进程 ${window.pid}：.*派活工具[\\s\\S]*--stop-tools[\\s\\S]*什么都没动`));
  assert.equal(fs.readdirSync(install).join(), kept);
  assert.equal(userPath(), `${entry};${bin}`);
  passed.push('有窗口时拦下');

  step('卸载');
  // 源码和包都不在也卸得掉。假客户端还要用仓库里的测试文件，那两处留着
  for (const dir of [first.dir, second.dir, packages, ...['.git', 'src', 'bin', 'scripts', 'console-plugin', 'window'].map((x) => path.join(repo, x))]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await uninstall(['--stop-tools']);
  const said = await uninstall(['--stop-tools', '--apply']);
  assert.match(said, /还留着：数据目录/);
  assert.ok(!fs.existsSync(install), '安装目录还在');
  assert.ok(!fs.existsSync(path.join(home, 'location.json')) && !fs.existsSync(path.join(home, 'setup.json')), '位置记录或向导记录还在');
  assert.ok(!fs.existsSync(path.join(user, '.agents')), '不该建公共目录');
  assert.equal(userPath(), bin);
  assert.ok(fs.existsSync(configFile), '改过的配置和数据不该删');
  for (const file of [['.claude.json'], ['.codex', 'config.toml']]) {
    assert.doesNotMatch(fs.readFileSync(path.join(user, ...file), 'utf8'), /agent-control\.mjs/, file.join('/'));
  }
  await assert.rejects(get('health'));
  assert.deepEqual(leftovers().filter((line) => /node|python/i.test(line)), [], '还有进程没停');
  passed.push('卸载');
} catch (e) {
  console.error('\n' + e.stack);
  process.exitCode = 1;
} finally {
  // 没走到卸载就停掉的调度和插件接口，连同空转进程一起收掉
  const rest = leftovers();
  if (rest.length) {
    console.log(`\n收尾：结束 ${rest.length} 个还在跑的进程`);
    for (const line of rest) {
      console.log('  ' + line.slice(0, 160));
      try { execFileSync('taskkill.exe', ['/PID', String(Number.parseInt(line, 10)), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
    }
  }
  console.log(`\n走通：${passed.join('、') || '没有'}${process.exitCode ? '；后面失败了' : ''}`);
  if (values.keep || process.exitCode) console.log('临时目录留着：' + root);
  else fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
