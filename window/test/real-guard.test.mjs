// 测试总闸。「真的」一律用临时目录里的空文件冒充：闸要是坏了，也碰不到真东西。
import './guarded.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { realHerdr } from '../../src/channel.mjs';

const windows = { skip: process.platform !== 'win32' };
const under = (file, root) => path.resolve(file).toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep);

test('测试环境里没给 Herdr 地址和程序时，默认值也落在副本里，PATH 上找不到真的客户端', windows, () => {
  const home = process.env.USERPROFILE, { bin, socket } = realHerdr();
  assert.ok(under(socket, home), '默认的 Herdr 地址不在副本里：' + socket);
  assert.equal(bin, null);
  for (const name of ['APPDATA', 'LOCALAPPDATA']) assert.ok(under(process.env[name], home), name);
  for (const name of ['herdr', 'claude', 'codex', 'agy', 'kimi', 'ai-pool', 'adb']) {
    for (const dir of process.env.PATH.split(path.delimiter)) for (const ext of ['', '.exe', '.cmd', '.ps1']) assert.ok(!fs.existsSync(path.join(dir, name + ext)), path.join(dir, name + ext));
  }
});

test('每个窗口测试文件第一条都载入 guarded.mjs；没带总闸就报错停下', async () => {
  const window = path.resolve(import.meta.dirname, '..'), files = fs.readdirSync(window, { recursive: true }).filter((name) => name.endsWith('.test.mjs'));
  assert.ok(files.length > 40);
  for (const name of files) {
    const first = /^import .*$/m.exec(fs.readFileSync(path.join(window, name), 'utf8'))[0], from = /^import '(.+)';$/.exec(first.trim())?.[1];
    assert.equal(from && path.resolve(window, path.dirname(name), from), path.join(window, 'test', 'guarded.mjs'), `${name} 的第一条 import 不是 guarded.mjs`);
  }
  // 这个进程带着总闸，把记号拿掉就等于直接跑
  const { INSTALLED } = await import('./isolation.mjs'), mark = globalThis[INSTALLED];
  assert.ok(under(import.meta.filename, mark));
  try { delete globalThis[INSTALLED]; await assert.rejects(import('./guarded.mjs?bare'), /没带总闸，没有跑.*npm run test:window/); }
  finally { globalThis[INSTALLED] = mark; }
});

test('Windows 目录里只放行自带的程序，Temp 里的照样算外面的', windows, async (t) => {
  const { root, env } = await box(t), { checkProgram } = await import('./real-guard.mjs'), { cleanPath } = await import('./isolation.mjs');
  const win = path.join(path.dirname(root), 'Windows'), at = (...parts) => path.join(win, ...parts);
  for (const file of [['System32', 'ok.exe'], ['SysWOW64', 'ok.exe'], ['Temp', 'got.exe'], ['Temp', 'got.mjs'], ['got.exe']]) { fs.mkdirSync(path.dirname(at(...file)), { recursive: true }); fs.writeFileSync(at(...file), ''); }
  const real = process.env.SystemRoot, started = (file, args = []) => checkProgram({ file, args, cwd: root, env, root, code: root });
  try {
    process.env.SystemRoot = win;
    started(at('System32', 'ok.exe')); started(at('SysWOW64', 'ok.exe'));
    for (const file of [at('Temp', 'got.exe'), at('got.exe')]) assert.throws(() => started(file), /隔离目录以外的程序/, file);
    assert.throws(() => started(process.execPath, [at('Temp', 'got.mjs')]), /隔离目录以外的程序/);
    assert.deepEqual(cleanPath('X:/bin', [at('System32'), at('Temp'), win].join(path.delimiter)).split(path.delimiter).filter((dir) => dir.startsWith(win)), [at('System32')]);
  } finally { process.env.SystemRoot = real; }
});

async function box(t) {
  const made = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'real-guard-')));
  t.after(() => fs.rmSync(made, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const root = path.join(made, 'isolated'), real = path.join(made, 'real');
  for (const dir of [path.join(root, 'bin'), real]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['herdr.exe', 'claude.cmd', 'ai-pool', 'other.exe']) fs.writeFileSync(path.join(real, name), '');
  fs.writeFileSync(path.join(real, 'tool.mjs'), '');
  const { cleanEnv } = await import('./sandbox.mjs');
  return { root, real, env: cleanEnv(root), blocked: () => { try { return fs.readFileSync(path.join(root, 'blocked.log'), 'utf8').trim().split('\n'); } catch { return []; } } };
}
/** 在带着总闸的 node 里跑一段，返回它打印的 JSON。 */
function run(env, code, ...args) {
  const script = path.join(env.USERPROFILE, 'tries.mjs');
  fs.writeFileSync(script, code);
  const r = spawnSync(process.execPath, ['--no-warnings', script, ...args], { env, cwd: env.USERPROFILE, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(r.status, 0, r.error?.stack ?? r.signal ?? r.stderr);
  return JSON.parse(r.stdout);
}

test('起隔离目录以外的 Herdr、客户端、额度命令和别处的脚本都拦下，每种起法都管；拦下的记一笔', windows, async (t) => {
  const { root, real, env, blocked } = await box(t);
  const got = run(env, `import * as c from 'node:child_process'; const real = process.argv[2], out = {};
const at = (n) => real + '\\\\' + n, tries = {
  spawnSync: () => c.spawnSync(at('herdr.exe'), ['pane', 'close', 'w1:p1']), spawn: () => c.spawn(at('herdr.exe'), []), execFile: () => c.execFile(at('claude.cmd'), []),
  execFileSync: () => c.execFileSync(at('claude.cmd'), []), execSync: () => c.execSync('"' + at('claude.cmd') + '" -p hi'), exec: () => c.exec('"' + at('claude.cmd') + '" -p hi'), fork: () => c.fork(at('tool.mjs')),
  别处的程序: () => c.spawnSync(at('other.exe')), 经命令行转手: () => c.spawnSync('cmd.exe', ['/d', '/c', at('ai-pool'), 'quota']), 别处的脚本: () => c.spawnSync(process.execPath, [at('tool.mjs')]),
  带着真的PATH: () => c.spawnSync('cmd.exe', ['/d', '/c', 'echo'], { env: { ...process.env, PATH: real + ';' + process.env.PATH } }),
  桌面通知: () => c.spawnSync('powershell.exe', ['-NoProfile', '-Command', '[Windows.UI.Notifications.ToastNotificationManager] | Out-Null']),
  结束进程: () => c.spawnSync('taskkill', ['/pid', '999999']),
  指回真实位置: () => c.spawnSync(process.execPath, ['-e', ''], { env: { ...process.env, APPDATA: real } }) };
for (const [name, act] of Object.entries(tries)) { try { act(); out[name] = null; } catch (e) { out[name] = e.constructor.name; } }
console.log(JSON.stringify(out));`, real);
  assert.deepEqual([...new Set(Object.values(got))], ['RealThingError'], JSON.stringify(got));
  assert.equal(blocked().length, Object.keys(got).length);
  // 该用的照样用：node、系统命令、隔离目录里自己的假程序，找不到的程序照旧是「找不到」
  fs.writeFileSync(path.join(root, 'bin', 'claude.cmd'), '@echo fake\r\n');
  assert.deepEqual(run(env, `import { execSync, spawnSync } from 'node:child_process';
console.log(JSON.stringify([spawnSync(process.execPath, ['-e', 'process.stdout.write("ok")'], { encoding: 'utf8' }).stdout, execSync('claude', { encoding: 'utf8' }).trim(), spawnSync('fake-herdr', ['pane', 'list']).error.code]));`), ['ok', 'fake', 'ENOENT']);
  assert.equal(blocked().length, Object.keys(got).length);
});

test('测试自己换掉 NODE_OPTIONS，再往下起的进程也带着总闸', windows, async (t) => {
  const { real, env, blocked } = await box(t);
  const inner = `const c = require('node:child_process'); try { c.spawnSync(process.env.REAL + '\\\\herdr.exe'); console.log('放过了'); } catch (e) { console.log(e.constructor.name); }`;
  const got = run(env, `import { execFile, spawnSync } from 'node:child_process'; import { promisify } from 'node:util';
const env = { ...process.env, NODE_OPTIONS: '--no-warnings', REAL: process.argv[3] }, args = ['-e', process.argv[2]];
console.log(JSON.stringify([spawnSync(process.execPath, args, { env, encoding: 'utf8' }).stdout.trim(), (await promisify(execFile)(process.execPath, args, { env })).stdout.trim()]));`, inner, real);
  assert.deepEqual(got, ['RealThingError', 'RealThingError']);
  assert.equal(blocked().length, 2);
});

test('只连得上隔离环境里自己开的管道和端口，只结束得了自己起的进程', windows, async (t) => {
  const { real, env } = await box(t);
  const got = run(env, `import { spawn, spawnSync } from 'node:child_process'; import net from 'node:net'; import { once } from 'node:events';
const out = {}, name = '\\\\\\\\.\\\\pipe\\\\real-guard-' + process.pid;
const link = async (to) => { try { const s = net.connect(to); await once(s, 'connect'); s.destroy(); return '连上'; } catch (e) { return e.constructor.name; } };
out.别人的管道 = await link(name + '-other'); out.别处的Herdr = await link('\\\\\\\\.\\\\pipe\\\\' + process.argv[2] + '\\\\herdr.sock'); out.隔离目录里的Herdr = await link('\\\\\\\\.\\\\pipe\\\\' + process.env.USERPROFILE + '\\\\herdr.sock'); out.别人的端口 = await link(9);
const pipe = net.createServer((s) => s.on('error', () => {})), port = net.createServer((s) => s.on('error', () => {}));
pipe.listen(name); port.listen(0, '127.0.0.1'); await Promise.all([once(pipe, 'listening'), once(port, 'listening')]);
out.自己的管道 = await link(name); out.自己的端口 = await link(port.address().port); pipe.close(); port.close();
const kill = (pid) => { try { process.kill(pid); return '结束了'; } catch (e) { return e.constructor.name; } };
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
out.看看在不在 = process.kill(process.ppid, 0); out.别人的进程 = kill(process.ppid); out.自己起的 = kill(child.pid); await once(child, 'exit');
const taskkill = (pid) => { try { return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F']).status; } catch (e) { return e.constructor.name; } };
const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
out.用命令结束别人的 = taskkill(process.ppid); out.用命令结束自己起的 = taskkill(other.pid); if (out.用命令结束自己起的 === 0) await once(other, 'exit'); else other.kill();
console.log(JSON.stringify(out));`, real);
  assert.deepEqual(got, { 别人的管道: 'RealThingError', 别处的Herdr: 'RealThingError', 隔离目录里的Herdr: 'Error', 别人的端口: 'RealThingError', 自己的管道: '连上', 自己的端口: '连上', 看看在不在: true, 别人的进程: 'RealThingError', 自己起的: '结束了', 用命令结束别人的: 'RealThingError', 用命令结束自己起的: 0 });
});

// Herdr 给新面板的 PATH 是从注册表取的，里面有真的客户端
test('面板外壳：不管面板拿到的 PATH 是什么，里面只找得到隔离目录里的程序；给的 PATH 里有真的、位置指到外面，外壳就退出', windows, async (t) => {
  const { root, real, env, blocked } = await box(t), { cleanPath, paneShell } = await import('./isolation.mjs');
  const bin = path.join(root, 'bin'), dirty = real + path.delimiter + env.PATH, fake = path.join(bin, 'claude.cmd');
  fs.writeFileSync(fake, '@echo fake %*\r\n');
  assert.ok(!cleanPath(bin, dirty).split(path.delimiter).includes(real));
  assert.throws(() => paneShell(root, root, dirty), /找得到真的程序.*herdr\.exe/);
  assert.throws(() => paneShell(root, real, cleanPath(bin, dirty)), /用户目录不在隔离目录里/);
  const shell = paneShell(root, root, cleanPath(bin, dirty));
  // 面板的环境由 Herdr 给，这里照注册表那份的样子：有真的客户端，没有 Git Bash 自己的工具目录；-i 是交互式外壳，和面板里一样会读启动文件
  const pane = (extra, command) => spawnSync(shell, ['-i'], { env: { ...env, PATH: real + path.delimiter + path.join(process.env.SystemRoot, 'System32'), ...extra }, input: command + '\nexit\n', cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const r = pane({}, 'where claude; where herdr; claude.cmd 你好');
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), [fake, 'fake 你好'], r.stdout + r.stderr);
  assert.deepEqual(blocked(), []);
  assert.equal(pane({ APPDATA: real }, 'exit 0').status, 3);
  assert.match(blocked().at(-1), /APPDATA=/);
  const rc = path.join(root, '.bashrc');
  fs.writeFileSync(rc, fs.readFileSync(rc, 'utf8').replace(cleanPath(bin, dirty), dirty));
  assert.equal(pane({}, 'exit 0').status, 3);
  assert.match(blocked().at(-1), /real\/(?:herdr|claude|ai-pool)/);
});
