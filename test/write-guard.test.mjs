// 测试总闸。真实目录在这里一律用临时目录冒充：闸要是坏了，写坏的也只是临时文件。
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.mjs';
import { ensureGateway } from '../src/supervisor.mjs';
import { listProcesses } from '../scripts/lib/processes.mjs';
import { managed } from './helpers/managed.mjs';
import { checkPlaces, guardedRoots, guardFs, guardNet, guardSpawn, ownProcess, realProgram, realRootOf, realThings, RealPathError, refuseReal, SWITCH } from '../src/write-guard.mjs';

function dir(t) {
  const made = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'write-guard-')));
  t.after(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
}
const low = (file) => path.resolve(file).toLowerCase();

test('跑测试时闸一定开着，真实的公共目录和各家账号目录都在名单里；不跑测试时什么都不做', () => {
  assert.ok(fs.writeFileSync.guarded && fs.promises.writeFile.guarded && writeFileSync.guarded);
  const user = os.userInfo().homedir;
  for (const name of ['.agents', '.claude', '.codex', '.gemini']) assert.ok(guardedRoots().includes(low(path.join(user, name))), name);
  const url = pathToFileURL(path.resolve(import.meta.dirname, '../src/channel.mjs')).href;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['NODE_TEST_CONTEXT', SWITCH].includes(name)));
  const plain = (extra) => spawnSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(url)}; import fs from 'node:fs'; console.log(Boolean(fs.writeFileSync.guarded))`],
    { encoding: 'utf8', windowsHide: true, env: { ...env, ...extra } }).stdout.trim();
  assert.equal(plain({}), 'false');
  assert.equal(plain({ NODE_TEST_CONTEXT: 'child-v8', USERPROFILE: os.tmpdir() }), 'true'); // 子进程继承得到
  assert.equal(plain({ [SWITCH]: '1' }), 'true');
});

test('不经 node --test 也开着：直接跑一个 *.test.mjs、走查脚本，和它们再起的进程；网关看护不继承环境变量，靠命令行带上', async (t) => {
  const root = dir(t), channel = pathToFileURL(path.resolve(import.meta.dirname, '../src/channel.mjs')).href;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['NODE_TEST_CONTEXT', SWITCH].includes(name)));
  const code = `import ${JSON.stringify(channel)}; import fs from 'node:fs'; import { spawnSync } from 'node:child_process';
console.log(Boolean(fs.writeFileSync.guarded)); if (process.argv[2] !== 'child') process.stdout.write(spawnSync(process.execPath, [${JSON.stringify(path.join(root, 'plain.mjs'))}, 'child'], { encoding: 'utf8' }).stdout);`;
  fs.mkdirSync(path.join(root, 'smoke'));
  for (const name of ['plain.mjs', 'one.test.mjs', 'smoke/walk.mjs']) fs.writeFileSync(path.join(root, name), code);
  const run = (name, ...args) => spawnSync(process.execPath, [path.join(root, name), ...args], { encoding: 'utf8', windowsHide: true, env }).stdout.trim().split('\n');
  assert.deepEqual(run('plain.mjs'), ['false', 'false']);
  for (const name of ['one.test.mjs', 'smoke/walk.mjs']) assert.deepEqual(run(name), ['true', 'true'], name);
  assert.deepEqual(run('plain.mjs', 'child', '--write-guard'), ['true']);
  assert.match(fs.readFileSync(path.resolve(import.meta.dirname, '../smoke/blank.mjs'), 'utf8'), /const env = \{[^;]*HERDWARDEN_WRITE_GUARD: '1'/);

  // 真起一次看护：系统代为启动的进程，命令行里要有这个开关
  const { env: managedEnv, socket, bin } = managed(t), { pid } = await ensureGateway({ socket, bin }, { env: managedEnv, timeout: 30_000 });
  assert.match(listProcesses().find((p) => p.pid === pid).command, /herdr-gatewayd\.mjs.*--write-guard/);
});

test('真实目录从位置记录找：安装目录、数据目录、配置指到别处的几样、名单里各账号的目录', (t) => {
  const user = dir(t), at = (...parts) => path.join(user, ...parts);
  const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
  write(at('AppData', 'Local', 'Herdwarden', 'location.json'), { install: at('tools', 'manager') });
  write(at('tools', 'manager', 'local.json'), { home: at('data') });
  write(at('data', 'config.json'), { scheduler: { data: at('sched'), apiPort: 7102, deviceServer: { port: 7037 } }, paths: { quota: '~/pool' }, registry: { file: at('shared', 'roster.json') } });
  write(at('shared', 'roster.json'), { accounts: [{ home: at('second'), command: 'wr', launcher: 'X:/tools/Wren-Start.cmd' }, { launcher: null }], clients: [{ id: 'wren', capabilities: { programs: ['X:/bin/wren-cli.exe'] } }, {}] });
  write(at('data', 'console.json'), { port: 7140, consoleData: at('panel-data') });
  write(at('AppData', 'Local', 'AgentConsole', 'location.json'), { installDir: at('panel'), dataDir: at('panel-data'), pluginDir: at('plugins') });
  const { roots, ports, pipes, install, programs } = realThings(user);
  assert.deepEqual(programs.sort(), ['wr', 'wren', 'wren-cli', 'wren-start']);
  assert.deepEqual([6801, 6802, 6840, 5037, 7102, 7037, 7140].filter((x) => !ports.has(x)), []);
  assert.ok(pipes.includes(createHash('sha256').update(low(at('sched'))).digest('hex').slice(0, 12)));
  assert.equal(install, low(at('tools', 'manager')));
  for (const want of ['AppData/Roaming/herdr', 'AppData/Roaming/Herdwarden', 'panel', 'panel-data', 'plugins', '.agents', 'tools/manager', 'data', 'sched', 'pool', 'shared/roster.json', 'second', '.kimi-code']) assert.ok(roots.includes(low(at(want))), want);
});

test('写、改名、删、复制、追加到真实目录都拦下；读和别处的写不管；经联接绕过去也拦', (t) => {
  const root = dir(t), real = path.join(root, 'real'), free = path.join(root, 'free');
  for (const at of [real, free]) fs.mkdirSync(at);
  const roster = path.join(real, 'agents-registry.json'), other = path.join(free, 'a.json'), link = path.join(free, 'link');
  fs.writeFileSync(roster, '好的名单');
  fs.writeFileSync(other, '测试数据');
  fs.symlinkSync(real, link, 'junction');
  // 拿一份没装过闸的函数来装，和进程里已经生效的那道分开
  const calls = [], plain = (name) => (...args) => { calls.push([name, ...args]); };
  const names = ['writeFile', 'appendFile', 'rename', 'unlink', 'rm', 'copyFile', 'mkdir', 'open'];
  const fake = guardFs({ ...Object.fromEntries(names.flatMap((n) => [[n, plain(n)], [n + 'Sync', plain(n + 'Sync')]])), createWriteStream: plain('createWriteStream'),
    promises: Object.fromEntries(names.map((n) => [n, plain('p.' + n)])) }, [low(real)]);
  for (const act of [() => fake.writeFileSync(roster, 'x'), () => fake.writeFile(roster, 'x', () => {}), () => fake.promises.writeFile(roster, 'x'), () => fake.appendFileSync(roster, 'x'),
    () => fake.renameSync(other, roster), () => fake.renameSync(roster, other), () => fake.copyFileSync(other, roster), () => fake.unlinkSync(roster), () => fake.rmSync(real), () => fake.openSync(roster, 'w'),
    () => fake.openSync(roster, fs.constants.O_RDWR), () => fake.createWriteStream(roster), () => fake.mkdirSync(path.join(real, 'new')),
    () => fake.writeFileSync(roster.toUpperCase(), 'x'), () => fake.writeFileSync(path.join(link, 'agents-registry.json'), 'x'), () => fake.writeFileSync(path.join(free, '..', 'real', 'x'), 'x')]) {
    assert.throws(act, RealPathError, String(act));
  }
  assert.deepEqual(calls, []);
  fake.writeFileSync(other, 'x'); fake.copyFileSync(roster, other); fake.openSync(roster, 'r'); fake.openSync(roster); fake.mkdirSync(real, { recursive: true });
  assert.equal(calls.length, 5);
  assert.equal(realRootOf(path.join(root, 'realistic'), [low(real)]), null); // 只是名字开头一样
});

test('临时数据目录算出来的写入位置指到真实目录：读配置就报错', (t) => {
  const root = dir(t), real = path.join(root, 'real'), home = path.join(root, 'home'), limits = [low(real)];
  const roster = path.join(real, 'agents-registry.json');
  assert.throws(() => checkPlaces(home, { 'registry.file': roster }, limits), /registry\.file 却指到真实目录/);
  checkPlaces(home, { 'registry.file': path.join(home, 'accounts.json'), 'scheduler.data': null }, limits);
  checkPlaces(path.join(real, 'data'), { 'registry.file': roster }, limits); // 本来就在读真实配置
  // 接到读配置那一步：真实公共目录只拿来比对，不往里写
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ registry: { file: path.join(os.userInfo().homedir, '.agents', 'agents-registry.json') } }));
  assert.throws(() => loadConfig({ HERDWARDEN_HOME: home }), RealPathError);
});

test('连、占正式的端口和管道都拦下，包括 fetch；别的端口和临时目录里的管道照常', async (t) => {
  assert.ok(net.Socket.prototype.connect.guarded && net.Server.prototype.listen.guarded);
  await assert.rejects(fetch('http://127.0.0.1:6840/health'), (e) => e.cause instanceof RealPathError);
  assert.throws(() => net.connect({ port: 6802, host: 'localhost' }), RealPathError);
  assert.throws(() => net.connect('\\\\.\\pipe\\' + path.join(os.userInfo().homedir, 'AppData', 'Roaming', 'herdr', 'herdr.sock')), /正式的管道/);
  assert.throws(() => http.createServer().listen(6840, '127.0.0.1'), RealPathError);
  // 其余用没装过闸的假原型，认的真东西也换成假的
  const root = dir(t), calls = [], proto = () => ({ connect: (...args) => calls.push(args), listen: (...args) => calls.push(args) }), fake = proto();
  guardNet({ socket: fake, server: fake }, { roots: [low(path.join(root, 'real'))], ports: new Set([7000]), pipes: ['abc123abc123'] });
  for (const act of [() => fake.connect(7000), () => fake.connect('7000', '127.0.0.1'), () => fake.connect({ port: 7000, host: '::1' }), () => fake.connect([{ port: 7000 }, null]), () => fake.listen(7000), () => fake.listen({ port: 7000 }),
    () => fake.connect('\\\\.\\pipe\\' + path.join(root, 'real', 'gateways', 'x.sock')), () => fake.connect({ path: '\\\\.\\pipe\\agent-scheduler-guard-abc123abc123' })]) assert.throws(act, RealPathError, String(act));
  assert.deepEqual(calls, []);
  fake.connect(7001); fake.connect(7000, 'example.com'); fake.listen(0, '127.0.0.1'); fake.connect('\\\\.\\pipe\\' + path.join(root, 'free.sock'));
  assert.equal(calls.length, 4);
});

test('起真的客户端、Herdr、adb 和装着的管家都拦下；临时目录里同名的假程序照常', async (t) => {
  assert.ok(childProcess.spawn.guarded && spawnSync.guarded);
  const root = dir(t), real = path.join(root, 'real'), free = path.join(root, 'free'), install = path.join(root, 'installed'), calls = [];
  for (const at of [real, free]) { fs.mkdirSync(at); fs.writeFileSync(path.join(at, 'claude.exe'), ''); }
  fs.writeFileSync(path.join(real, 'adb.exe'), '');
  const names = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'], fake = Object.fromEntries(names.map((n) => [n, (...args) => { calls.push(args); }]));
  fake.execFile[promisify.custom] = async (...args) => { calls.push(args); };
  guardSpawn(fake, { install: low(install) }, [free]);
  const env = { Path: [free, real].join(path.delimiter) }, script = path.join(install, 'scheduler', 'cli.mjs');
  for (const act of [() => fake.spawn(path.join(real, 'claude.exe'), []), () => fake.spawnSync('adb', ['kill-server'], { env }), () => fake.execFileSync('claude', { env: { PATH: real } }), () => fake.execSync('adb devices', { env }),
    () => fake.exec(`"${path.join(real, 'adb.exe')}" devices`), () => fake.spawn(process.execPath, ['--no-warnings', script, 'shutdown']), () => fake.fork(script), () => promisify(fake.execFile)('adb', [], { env })]) assert.throws(act, RealPathError, String(act));
  // 新接的一家：程序名从总登记里来
  fs.writeFileSync(path.join(real, 'wren.exe'), '');
  assert.equal(realProgram('wren', [], env, {}, [free]), null);
  assert.equal(realProgram('wren', [], env, { programs: ['wren'] }, [free]), path.join(real, 'wren.exe'));
  assert.deepEqual(calls, []);
  fake.spawn('claude', [], { env }); fake.spawnSync('kimi', [], { env }); fake.spawn(process.execPath, [path.join(free, 'x.mjs'), script]); await promisify(fake.execFile)('claude', [], { env });
  assert.equal(calls.length, 3 + 1);
});

test('动手前核对：安装目录、数据目录、中控台命令行是真实的就报错', async () => {
  const user = os.userInfo().homedir, { install } = realThings();
  assert.throws(() => refuseReal('安装目录', path.join(user, 'AppData', 'Local', 'Herdwarden')), RealPathError);
  refuseReal('安装目录', path.join(os.tmpdir(), 'x'));
  refuseReal('安装目录', undefined);
  const { locate } = await import('../scripts/install.mjs'), { consoleCall } = await import('../scripts/lib/console.mjs'), { endProcess } = await import('../scripts/lib/processes.mjs');
  const at = install ?? path.join(user, 'AppData', 'Local', 'Programs', 'Herdwarden');
  assert.throws(() => locate({ target: at }), RealPathError);
  assert.throws(() => consoleCall({ cli: ['python', path.join(user, 'AppData', 'Local', 'AgentConsole', 'console_cli.py')] }, 'plugin', 'list'), RealPathError);
  assert.throws(() => endProcess({ pid: 1, at: 1, kind: 'gateway' }, at, () => assert.fail('不该去查')), RealPathError);
});

test('用真 Herdr、真 Claude 的两个实测脚本：测试和走查都不引用，带着闸启动就退出', () => {
  const root = path.resolve(import.meta.dirname, '..'), labs = ['window-lab', 'isolated-lab'];
  for (const lab of labs) {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', lab + '.mjs')], { encoding: 'utf8', windowsHide: true, env: { ...process.env, [SWITCH]: '1' }, timeout: 30_000 });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /只能由人手动跑/);
  }
  const files = ['test', 'smoke', 'quota', 'scheduler', 'console-plugin', 'window', 'contract'].flatMap((name) => fs.readdirSync(path.join(root, name), { recursive: true }).map((x) => path.join(root, name, x)))
    .filter((x) => /\.(?:mjs|json|py|ps1)$/.test(x) && !/node_modules/.test(x)).concat(path.join(root, 'package.json'));
  // 这两处只是写着它们的名字
  const names = files.filter((x) => labs.some((lab) => fs.readFileSync(x, 'utf8').includes(lab))).map((x) => path.relative(root, x).replaceAll('\\', '/'));
  assert.deepEqual(names.sort(), ['test/agents.test.mjs', 'test/write-guard.test.mjs']);
});

test('套一层壳也拦：bash、cmd、PowerShell 里起的真客户端，和真实目录里的启动脚本；只是提到名字、起的是假程序的照常', (t) => {
  const root = dir(t), real = path.join(root, 'real'), free = path.join(root, 'free'), calls = [];
  for (const at of [real, free]) { fs.mkdirSync(at); fs.writeFileSync(path.join(at, 'claude.exe'), ''); }
  for (const name of ['claude-launcher.ps1', 'start']) fs.writeFileSync(path.join(real, name), '');
  fs.writeFileSync(path.join(free, 'start.ps1'), '');
  const fake = { spawn: (...args) => { calls.push(args); }, execSync: (...args) => { calls.push(args); } };
  guardSpawn(fake, { install: null, roots: [low(real)] }, [free], () => []);
  const only = { env: { PATH: real } }, claude = path.join(real, 'claude.exe'), encoded = Buffer.from('& "claude" --version', 'utf16le').toString('base64');
  const run = (file, ...args) => () => fake.spawn(file, args, only);
  const posix = (file) => file.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, x) => '/' + x.toLowerCase());
  for (const act of [run('bash', '-c', 'cd /tmp && claude --version'), run('bash.exe', '--noprofile', '--norc', '-c', 'exec "$@"', 'agent', claude, 'models'), run('sh', '-lc', 'FOO=1 claude'), run('bash', posix(path.join(real, 'start'))),
    run('cmd.exe', '/d', '/s', '/c', `""${claude}" "--version""`), run('cmd', '/c', 'claude', '--version'), run('cmd.exe', '/c', 'echo x & call claude'), run('cmd.exe', '/c', 'start "" claude'),
    run('pwsh.exe', '-NoProfile', '-Command', `& '${claude}' --version`), run('powershell', '-Command', '$x = 1; claude --version'), run('powershell.exe', '-Command', 'Start-Process claude'), run('pwsh', '-EncodedCommand', encoded),
    run('pwsh.exe', '-ExecutionPolicy', 'Bypass', '-File', path.join(real, 'claude-launcher.ps1'), 'x'), run('cmd.exe', '/c', 'bash', '-c', 'claude'),
    () => fake.spawn('claude', ['--version'], { ...only, shell: true }), () => fake.execSync('echo 1 && claude', only)]) assert.throws(act, RealPathError, String(act));
  assert.deepEqual(calls, []);
  const loose = { env: { PATH: free } };
  fake.spawn('cmd.exe', ['/d', '/c', 'claude', '--version'], loose); fake.spawn('bash', ['-c', 'claude --version'], loose); fake.spawn('pwsh', ['-File', path.join(free, 'start.ps1'), 'claude'], only);
  fake.spawn('bash', ['-c', 'echo claude; grep "codex" x'], only); fake.spawn('powershell', ['-Command', "$n=@('claude','codex'); $n | % { $_ }"], only); fake.spawn('cmd.exe', ['/d', '/c', 'echo', 'claude'], only);
  assert.equal(calls.length, 6);
});

test('taskkill：自己起的进程放行，别人的、按名字挑的都拦', () => {
  const free = path.join(os.tmpdir(), 'mine'), calls = [], me = process.pid;
  const row = (pid, parent, command, at = 10) => ({ pid, parent, command, at });
  const all = [row(me, 1, 'node test'), row(501, me, 'node child'), row(502, 501, 'node grandchild'), row(503, 1, 'node C:\\real\\cli.mjs serve'), row(504, 1, `"C:\\node.exe" "${path.join(free, 'x.mjs')}"`), row(505, me, '"C:\\real\\herdr.exe"', 5)];
  const child = { pid: 600, exitCode: null, signalCode: null, once() {} };
  const fake = { spawn: () => child, spawnSync: (...args) => { calls.push(args); } };
  guardSpawn(fake, { install: null, roots: [] }, [free], () => all);
  fake.spawn('node', ['x']);
  const kill = (...args) => () => fake.spawnSync('C:\\Windows\\System32\\taskkill.exe', args);
  for (const act of [kill('/PID', '503', '/T', '/F'), kill('/F', '/PID', '501', '/PID', '503'), kill('/IM', 'herdr.exe', '/F'), kill('/PID', String(me)), kill('/PID', '505'), () => fake.spawnSync('cmd.exe', ['/c', 'taskkill /f /pid 503']),
    () => fake.spawnSync('powershell', ['-Command', 'Stop-Process -Id 503 -Force']), () => fake.spawnSync('powershell', ['-Command', 'Get-Process claude | Stop-Process'])]) assert.throws(act, RealPathError, String(act));
  assert.deepEqual(calls, []);
  for (const pid of [501, 502, 504, 600, 999]) kill('/PID', String(pid), '/T', '/F')(); // 999 已经没了
  assert.equal(calls.length, 5);
  // 从装着的那份里跑自检：正式的调度也从那个目录跑，测试开始以前就在的不算自己的
  const install = 'C:\\real', served = [row(503, 1, 'node C:\\real\\cli.mjs serve', 10)], ask = (since) => ownProcess(503, served, [install], { roots: [low(install)], since });
  assert.deepEqual([ask(5), ask(20)], [true, false]);
});

test('三条测试命令和装好后的自检都预先载入闸：不碰放行通道的测试也有', (t) => {
  const root = path.resolve(import.meta.dirname, '..'), { scripts } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')), at = dir(t);
  fs.writeFileSync(path.join(at, 'plain.test.mjs'), "import fs from 'node:fs'; import { test } from 'node:test'; test('x', () => { if (!fs.writeFileSync.guarded) throw new Error('没闸'); });\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['NODE_TEST_CONTEXT', SWITCH].includes(name)));
  for (const name of ['test', 'test:scheduler']) {
    const [, ...args] = scripts[name].split(' ').filter((x) => !x.startsWith('"'));
    const r = spawnSync(process.execPath, [...args, path.join(at, 'plain.test.mjs')], { cwd: root, encoding: 'utf8', windowsHide: true, env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  for (const file of ['window/test/run.mjs', 'scheduler/check-paseo.mjs']) assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /'--import', ?pathToFileURL\(path\.join\(.*'write-guard\.mjs'\)\)\.href, ?'--test'/);
  assert.match(fs.readFileSync(path.join(root, 'scheduler', 'check-paseo.mjs'), 'utf8'), /testEnv\.HERDWARDEN_WRITE_GUARD = '1'/);
});

test('装好的那份、解开的安装包只认明确的开关：在别的项目的 node --test 里不开', (t) => {
  const root = dir(t), src = path.resolve(import.meta.dirname, '..', 'src');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['NODE_TEST_CONTEXT', SWITCH].includes(name)));
  for (const [name, record] of [['仓库'], ['装好的', 'install.json'], ['安装包', 'release.json']]) {
    const at = path.join(root, name);
    fs.cpSync(src, path.join(at, 'src'), { recursive: true });
    if (record) fs.writeFileSync(path.join(at, record), '{}');
    fs.writeFileSync(path.join(at, 'other.test.mjs'), `import './src/write-guard.mjs'; import fs from 'node:fs'; console.log(Boolean(fs.writeFileSync.guarded), process.env.${SWITCH} ?? '没设');`);
    const run = (extra, ...args) => spawnSync(process.execPath, [path.join(at, 'other.test.mjs'), ...args], { encoding: 'utf8', windowsHide: true, env: { ...env, ...extra } }).stdout.trim();
    assert.equal(run({ NODE_TEST_CONTEXT: 'child-v8' }), record ? 'false 没设' : 'true 1', name);
    assert.equal(run({ [SWITCH]: '1' }), 'true 1', name);
    assert.equal(run({}, '--write-guard'), 'true 1', name);
  }
});
