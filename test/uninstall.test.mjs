// 卸载：预演不写、有人占着就不动手并说清是谁、卸完不留、数据默认留着。全在临时用户目录里。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { npmClient } from './helpers/fake-ai.mjs';
import { fakeHerdr } from './helpers/fake-herdr.mjs';
import { listProcesses } from '../scripts/lib/processes.mjs';
import { packaged } from './helpers/packaged.mjs';
import { uninstall } from '../scripts/uninstall.mjs';

const idle = "console.log('up'); setInterval(() => {}, 1000);\n";
/** 任务库里记的启动时间：Windows 的 FILETIME。 */
const started = (pid) => String((BigInt(listProcesses().find((p) => p.pid === pid).at) + 11_644_473_600_000n) * 10_000n);
const exited = (child) => (child.exitCode !== null || child.signalCode !== null ? null : new Promise((done) => child.once('exit', done)));

test('预演什么都不动；确认后程序、上一版、位置记录都没了，数据和手工加的登记留着并说清在哪', (t) => {
  const m = packaged(t);
  m.ok(m.release().dir, 'install', '--target', m.target);
  m.commit({ 'src/log.mjs': (s) => s + '// v2\n' });
  m.ok(m.release().dir, 'install');
  fs.writeFileSync(path.join(m.target, '我的笔记.txt'), '');
  fs.writeFileSync(path.join(m.home, 'config.json'), JSON.stringify({ paths: { quota: m.at('别处额度') } }));
  fs.mkdirSync(m.at('别处额度'));
  fs.writeFileSync(path.join(m.home, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'main-kimi', client: 'kimi', home: path.join(m.user, '.kimi-code') }] }));
  const mcp = path.join(m.user, '.kimi-code', 'mcp.json');
  fs.mkdirSync(path.dirname(mcp));
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { agent_control: { command: 'node', args: [path.join(m.target, 'scheduler', 'agent-control.mjs')] } } }));

  const list = () => fs.readdirSync(m.user, { recursive: true }).sort().join('\n'), before = list();
  const preview = m.ok(m.target, 'uninstall');
  assert.equal(list(), before);
  assert.match(preview, /会撤这些（这是预演，什么都没动）/);
  assert.match(preview, /确认后加 --apply/);

  const said = m.ok(m.target, 'uninstall', '--apply');
  assert.match(said, /卸完了/);
  assert.deepEqual(fs.readdirSync(m.target), ['我的笔记.txt']);
  assert.ok(!fs.existsSync(m.pointer));
  assert.ok(fs.existsSync(path.join(m.home, 'config.json')) && fs.existsSync(mcp));
  for (const want of [`还留着：数据目录 ${m.home}`, `还留着：${mcp} 里手工登记的派活工具`, `还留着：额度数据 ${m.at('别处额度')}`, '还留着：' + m.target + ' 里不是管家放的 1 个文件']) assert.ok(said.includes(want), want + '\n' + said);
  assert.match(m.run(m.at('unpacked', '2'), 'uninstall', '--apply').stderr, /没有装着的管家/);
});

test('窗口里的派活工具占着：列出是哪个、什么都没动；--stop-tools 只结束工具', async (t) => {
  const m = packaged(t);
  m.commit({ 'scheduler/agent-control.mjs': idle });
  m.ok(m.release().dir, 'install');
  const tool = await m.spawnFrom('scheduler/agent-control.mjs'), before = fs.readdirSync(m.target).join();
  const refused = m.run(m.target, 'uninstall', '--apply');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`进程 ${tool.pid}：.*派活工具[\\s\\S]*--stop-tools[\\s\\S]*网关也停了，.*Herdr 命令会报错[\\s\\S]*什么都没动`));
  assert.equal(fs.readdirSync(m.target).join(), before);
  assert.match(m.ok(m.target, 'uninstall'), new RegExp(`进程 ${tool.pid}：[\\s\\S]*先照上面处理`));
  m.ok(m.target, 'uninstall', '--apply', '--stop-tools');
  await exited(tool);
  assert.ok(!fs.existsSync(m.target));
});

test('自己停得掉的自己停：网关；停不掉的（正跑着管家的别的命令）说清是谁', async (t) => {
  const m = packaged(t), socket = m.at('herdr.sock'), herdr = await fakeHerdr(socket);
  t.after(() => herdr.stop());
  m.commit({ 'bin/slow.mjs': idle });
  m.ok(m.release().dir, 'install');
  const gate = m.node([path.join(m.target, 'bin', 'herdr-gatewayd.mjs'), 'start', '--upstream', socket], { HERDR_BIN_PATH: process.execPath });
  assert.equal(gate.status, 0, gate.stderr);
  const other = await m.spawnFrom('bin/slow.mjs');
  assert.match(m.run(m.target, 'uninstall', '--apply').stderr, new RegExp(`进程 ${other.pid}：.*bin/slow\\.mjs`));
  other.kill();
  await exited(other);
  assert.match(m.ok(m.target, 'uninstall', '--apply'), /停掉了网关/);
  assert.throws(() => process.kill(JSON.parse(gate.stdout).pid, 0));
  assert.ok(!fs.existsSync(m.target));
});

test('向导接上的一起撤；加 --remove-data 连数据一起删，写在别处的不删', (t) => {
  const m = packaged(t), pathFile = m.at('path.json');
  for (const name of ['claude', 'kimi']) npmClient(m.bin, name);
  fs.writeFileSync(pathFile, JSON.stringify({ user: m.bin, machine: '' }));
  m.ok(m.release().dir, 'install');
  const wizard = m.node([path.join(m.target, 'bin', 'herdr-setup.mjs'), '--apply', '--path-file', pathFile]);
  assert.equal(wizard.status, 0, wizard.stdout + wizard.stderr);
  assert.match(fs.readFileSync(path.join(m.user, '.claude.json'), 'utf8'), /agent-control/);
  fs.writeFileSync(path.join(m.home, '别人放的.txt'), '');
  const preview = m.ok(m.target, 'uninstall', '--remove-data', '--path-file', pathFile);
  assert.match(preview, /会拿掉派活工具/);
  assert.match(preview, /数据目录里管家自己的东西/);
  m.ok(m.target, 'uninstall', '--apply', '--remove-data', '--path-file', pathFile);
  assert.doesNotMatch(fs.readFileSync(path.join(m.user, '.claude.json'), 'utf8'), /agent-control/);
  assert.equal(JSON.parse(fs.readFileSync(pathFile, 'utf8')).user, m.bin);
  assert.ok(!fs.existsSync(m.target));
  assert.deepEqual(fs.readdirSync(m.home), ['别人放的.txt']);
});

/** 假调度：serve 占一个随机端口，照真的那样记下来；busy 这个文件在就当有任务，不肯停。收到的请求记在数据目录的 asked。 */
const fakeScheduler = (busy) => `import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
import { announce } from '../src/running.mjs';
const dir = path.join(process.env.LOCALAPPDATA, 'Herdwarden', 'scheduler'), tokenFile = path.join(dir, 'token');
fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(tokenFile, 't-1');
const server = http.createServer((q, r) => {
  fs.appendFileSync(path.join(dir, 'asked'), q.url + ' ' + q.headers.authorization + '\\n');
  if (fs.existsSync(${JSON.stringify(busy)})) { r.statusCode = 409; r.end(JSON.stringify({ ok: false, error: { message: '还有 1 个任务在跑' } })); return; }
  r.end('{"ok":true}'); done(); try { process.kill(Number(fs.readFileSync(path.join(dir, 'shell')))); } catch {} setTimeout(() => process.exit(), 50);
}).listen(0, '127.0.0.1', () => { if (process.argv[3] !== 'silent') done = announce(dir, { port: server.address().port, tokenFile }); console.log('up'); });
let done = () => {};\n`;

for (const extra of [[], ['--remove-data']]) test(`后台调度在跑${extra.length ? '（连数据一起删）' : ''}：有任务就不动手，清空后自己停掉再卸；中控台里的页面一起移掉，期间留着「别拉起来」的标记`, async (t) => {
  const m = packaged(t), busy = m.at('busy'), log = m.at('console.log');
  // 假中控台：记下收到的命令和那一刻标记在不在
  m.commit({ 'scheduler/cli.mjs': fakeScheduler(busy) });
  m.ok(m.release().dir, 'install');
  const plugins = m.at('plugins'), cli = m.at('cli.mjs'), panel = path.join(m.local, 'AgentConsole', 'location.json');
  fs.writeFileSync(cli, `import fs from 'node:fs'; const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + ' 标记' + fs.existsSync(${JSON.stringify(path.join(plugins, '.install', 'hold', 'herdwarden'))}) + '\\n');
console.log(JSON.stringify(args[1] === 'list' ? { ok: true, plugins: [{ id: 'herdwarden', version: '1' }] } : { ok: true, changed: true, message: '', next: [] }));\n`);
  fs.mkdirSync(path.dirname(panel), { recursive: true });
  fs.writeFileSync(panel, JSON.stringify({ version: '9', installDir: 'x', dataDir: 'x', pluginDir: plugins, cli: [process.execPath, cli] }));
  const serve = await m.spawnFrom('scheduler/cli.mjs', ['serve']);
  fs.writeFileSync(busy, '');
  assert.match(m.run(m.target, 'uninstall', '--apply').stderr, /后台调度没停下来，什么都没动：还有 1 个任务在跑/);
  assert.ok(fs.existsSync(path.join(m.target, 'install.json')) && !fs.existsSync(log));
  fs.rmSync(busy);
  const said = m.ok(m.target, 'uninstall', '--apply', ...extra);
  await exited(serve);
  assert.match(said, /停掉了后台调度[\s\S]*中控台里的页面移掉了/);
  assert.equal(fs.readFileSync(log, 'utf8'), `plugin list --json 标记true\nplugin remove herdwarden ${extra.length ? '--remove-data ' : ''}--json 标记true\n`); // 默认就是留数据，--keep-data 这个写法已经没有了
  assert.ok(!fs.existsSync(path.join(plugins, '.install', 'hold', 'herdwarden')) && !fs.existsSync(m.target));
});

test('调度没有自己的记录：不猜端口、不发请求，说明原因、什么都没动', async (t) => {
  const m = packaged(t), data = path.join(m.home, 'scheduler');
  m.commit({ 'scheduler/cli.mjs': fakeScheduler(m.at('busy')) });
  m.ok(m.release().dir, 'install');
  const { apiPort } = m.ports(), asked = [], other = http.createServer((q, r) => { asked.push(q.url); r.end('{"ok":true}'); }); // 配置写的端口上是别人的接口
  await new Promise((done) => other.listen(apiPort, '127.0.0.1', done));
  t.after(() => other.close());
  const serve = await m.spawnFrom('scheduler/cli.mjs', ['serve', 'silent']);
  const refused = m.run(m.target, 'uninstall', '--apply');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`后台调度 ${serve.pid}.*没有它自己记的端口.*什么都没动`));
  assert.ok(fs.existsSync(path.join(m.target, 'install.json')) && !fs.existsSync(path.join(data, 'asked')));

  // 记录还在、进程号是别人的（正式的那份就是这样）：不理它，也不发请求
  serve.kill();
  await exited(serve);
  fs.writeFileSync(path.join(data, 'running.json'), JSON.stringify({ pid: process.pid, port: apiPort, tokenFile: path.join(data, 'token') }));
  assert.match(m.ok(m.target, 'uninstall', '--apply'), /这份安装没有在跑的调度[\s\S]*卸完了/);
  assert.deepEqual(asked, []);
});

test('任务做完了、AI 进程还留着等续接：不算占用，跟着调度一起停；任务还没完的照样拦下', async (t) => {
  const m = packaged(t), data = path.join(m.home, 'scheduler');
  m.commit({ 'scheduler/cli.mjs': fakeScheduler(m.at('busy')), 'scheduler/native/agentjob.py': "import time\nprint('up', flush=True)\ntime.sleep(300)\n" });
  m.ok(m.release().dir, 'install');
  const serve = await m.spawnFrom('scheduler/cli.mjs', ['serve']);
  const shell = spawn('python', ['-I', '-B', path.join(m.target, 'scheduler', 'native', 'agentjob.py')], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  m.cleanup(async () => { shell.kill(); await exited(shell); });
  await new Promise((done) => shell.stdout.once('data', done));
  fs.writeFileSync(path.join(data, 'shell'), String(shell.pid));
  const db = new DatabaseSync(path.join(data, 'scheduler.sqlite'));
  db.exec(`CREATE TABLE tasks(id TEXT, name TEXT); CREATE TABLE processes(task TEXT, pid INTEGER, started_at TEXT); CREATE TABLE runs(task TEXT, ended_at INTEGER, retry_at INTEGER);
    INSERT INTO tasks VALUES('t1','修登录'); INSERT INTO processes VALUES('t1', ${shell.pid}, '${started(shell.pid)}'); INSERT INTO runs VALUES('t1', NULL, NULL)`);
  assert.match(m.run(m.target, 'uninstall', '--apply').stderr, /后台任务「修登录」\n[\s\S]*等它做完[\s\S]*什么都没动/);
  assert.ok(!fs.existsSync(path.join(data, 'asked')));
  db.exec('UPDATE runs SET ended_at = 5');
  db.close();
  assert.match(m.ok(m.target, 'uninstall'), /做完了留着等续接的任务进程跟着结束[\s\S]*确认后加 --apply/);
  assert.match(m.ok(m.target, 'uninstall', '--apply'), /停掉了后台调度[\s\S]*卸完了/);
  await Promise.all([exited(shell), exited(serve)]);
  assert.ok(!fs.existsSync(m.target));
});

/** 一份开着调度、有一个做完了的任务的安装。pid 是任务库里记的那个进程号，at 是记的启动时间。 */
function finishedTask(m, pid, at) {
  const db = new DatabaseSync(path.join(m.home, 'scheduler', 'scheduler.sqlite'));
  db.exec(`CREATE TABLE tasks(id TEXT, name TEXT); CREATE TABLE processes(task TEXT, pid INTEGER, started_at TEXT); CREATE TABLE runs(task TEXT, ended_at INTEGER, retry_at INTEGER);
    INSERT INTO tasks VALUES('t1','修登录'); INSERT INTO processes VALUES('t1', ${pid}, '${at}'); INSERT INTO runs VALUES('t1', 5, NULL)`);
  db.close();
}

test('做完的任务用过的进程号被一个窗口重用：窗口里的派活工具照样算占用，调度、登记、程序都没动；说明的两种办法都卸得掉', async (t) => {
  const m = packaged(t);
  m.commit({ 'scheduler/cli.mjs': fakeScheduler(m.at('busy')), 'scheduler/agent-control.mjs': idle });
  m.ok(m.release().dir, 'install');
  const serve = await m.spawnFrom('scheduler/cli.mjs', ['serve']), tool = await m.spawnFrom('scheduler/agent-control.mjs');
  finishedTask(m, tool.pid, 116_444_736_000_000_000n); // 1970 年起的，早就不是它了
  const setup = path.join(m.home, 'setup.json'), left = path.join(m.home, '入口.txt');
  fs.writeFileSync(left, 'x');
  fs.writeFileSync(setup, JSON.stringify({ schema: 1, items: [{ key: 'x', kind: 'file', file: left, sha: createHash('sha256').update('x').digest('hex') }] }));
  assert.match(m.run(m.target, 'uninstall', '--apply').stderr, new RegExp(`进程 ${tool.pid}：.*派活工具[\\s\\S]*什么都没动`));
  assert.ok(!fs.existsSync(path.join(m.home, 'scheduler', 'asked')) && fs.existsSync(setup) && fs.existsSync(left));
  assert.match(m.ok(m.target, 'uninstall', '--apply', '--stop-tools'), /停掉了后台调度[\s\S]*卸完了/);
  await Promise.all([exited(serve), exited(tool)]);
  assert.ok(!fs.existsSync(m.target) && !fs.existsSync(setup));
});

test('停调度那一会儿又开了窗口：停在撤登记之前，说清停了什么；关掉窗口再运行一次就卸完', async (t) => {
  const m = packaged(t);
  m.commit({ 'scheduler/agent-control.mjs': idle, 'scheduler/cli.mjs': fakeScheduler(m.at('busy')).replace("r.end('{\"ok\":true}');", "require('node:child_process').spawn(process.execPath, [path.join(import.meta.dirname, 'agent-control.mjs')], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); r.end('{\"ok\":true}');")
    .replace("import fs from 'node:fs';", "import fs from 'node:fs'; import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);") });
  m.ok(m.release().dir, 'install');
  await m.spawnFrom('scheduler/cli.mjs', ['serve']);
  const setup = path.join(m.home, 'setup.json');
  fs.writeFileSync(setup, JSON.stringify({ schema: 1, items: [{ key: 'x', kind: 'file', file: m.at('没有'), sha: '' }] }));
  const refused = m.run(m.target, 'uninstall', '--apply'), tool = listProcesses().find((p) => p.command.includes(path.join(m.target, 'scheduler', 'agent-control.mjs')));
  m.cleanup(() => { try { process.kill(tool.pid); } catch {} });
  assert.match(refused.stderr, new RegExp(`进程 ${tool.pid}：.*派活工具[\\s\\S]*登记、设置和程序都还在。处理完再运行一次`));
  assert.ok(fs.existsSync(setup) && fs.existsSync(path.join(m.target, 'install.json')));
  process.kill(tool.pid);
  assert.match(m.ok(m.target, 'uninstall', '--apply'), /卸完了/);
  assert.ok(!fs.existsSync(m.target) && !fs.existsSync(setup));
});

test('占着的窗口再多，中控台显示的最后 20 行里也有是谁、怎么办，每行不超过 300 字', async (t) => {
  const m = packaged(t);
  m.ok(m.release().dir, 'install');
  const file = path.join(m.target, 'scheduler', 'agent-control.mjs'), many = (n) => Array.from({ length: n }, (_, i) => ({ pid: 900_000 + i, parent: 1, name: 'node.exe', command: `node "${file}"`, at: 5 }));
  for (const n of [1, 10, 40, 400]) {
    const parts = { processes: () => [...many(n), { pid: 990_000, parent: 1, name: 'python.exe', command: `python "${path.join(m.target, 'scheduler', 'native', 'agentjob.py')}"`, at: 5 }], tasks: () => [], console: null };
    await assert.rejects(uninstall({ apply: true, target: m.target, home: m.home, pointer: m.pointer, say: () => {}, parts }), (e) => {
      const lines = e.message.split('\n');
      assert.ok(lines.length <= 20 && lines.every((x) => x.length <= 300), `${lines.length} 行，最长 ${Math.max(...lines.map((x) => x.length))}`);
      assert.match(e.message, /进程 900000：[\s\S]*怎么办：[\s\S]*关掉这些窗口[\s\S]*什么都没动$/);
      return true;
    });
  }
});
