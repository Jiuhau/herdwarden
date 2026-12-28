// 中控台按 plugin.json 跑的那几条命令：装、启动、停止、卸。照中控台的做法从插件目录里跑，数据全在临时用户目录里。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { manifest } from '../manifest.mjs';
import { listProcesses } from '../../scripts/lib/processes.mjs';
import { packaged, REPO } from '../../test/helpers/packaged.mjs';
import { freePort } from './helpers.mjs';

/** 照说明里写的命令跑，工作目录是插件目录。 */
function act(m, dir, action, extra = {}) {
  const { command: [program, script, ...args] } = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).manage[action];
  assert.equal(program, 'node');
  return m.node([path.join(dir, script), ...args], { AGENT_CONSOLE_ACTION: action, AGENT_CONSOLE_PLUGIN_DIR: dir, AGENT_CONSOLE_DATA_DIR: m.at('console'), ...extra });
}

test('从中控台装、起接口、停、连程序一起卸', async (t) => {
  const m = packaged(t), port = await freePort(), { dir } = m.release({ port });
  const installed = act(m, dir, 'install');
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /^下一步：.*herdr-setup\.mjs".*--apply/m);
  assert.ok(!fs.existsSync(path.join(m.home, 'config.json')) && !fs.existsSync(path.join(m.user, '.claude.json'))); // 登记这些留给向导
  assert.match(act(m, dir, 'update').stdout, /已经是这一版/);

  const { api } = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')), token = path.join(m.local, api.tokenFile.replace('%LOCALAPPDATA%\\', ''));
  const health = async () => { try { return (await fetch(`${api.url}/health`, { headers: { authorization: 'Bearer ' + fs.readFileSync(token, 'utf8').trim() } })).ok; } catch { return false; } };
  m.ports();
  m.cleanup(() => act(m, dir, 'stop')); // 要在删临时目录之前
  assert.equal(act(m, dir, 'start').status, 0);
  for (let i = 0; i < 100 && !await health(); i++) await delay(100);
  assert.ok(await health(), '接口没起来');
  assert.equal(act(m, dir, 'stop').status, 0);
  for (let i = 0; i < 50 && await health(); i++) await delay(100);
  assert.ok(!await health());
  assert.equal(act(m, dir, 'stop').status, 0); // 本来没开也不算错

  act(m, dir, 'start');
  const removed = act(m, dir, 'uninstall', { AGENT_CONSOLE_KEEP_DATA: '1' });
  assert.equal(removed.status, 0, removed.stderr);
  assert.match(removed.stdout, /^还留着：数据目录/m);
  assert.ok(!fs.existsSync(m.target) && fs.existsSync(m.home));
  assert.equal(act(m, dir, 'uninstall').status, 0); // 重跑一遍不出错
});

test('独立装的，从中控台移除时只停接口，程序留着并说怎么卸；没点「一起删」不删数据', async (t) => {
  const m = packaged(t), { dir } = m.release({ port: await freePort() });
  m.ok(dir, 'install');
  act(m, dir, 'install');
  const removed = act(m, dir, 'uninstall', { AGENT_CONSOLE_KEEP_DATA: '0' });
  assert.match(removed.stdout, /^还留着：Herdwarden 的程序.*uninstall\.mjs/m);
  assert.ok(fs.existsSync(path.join(m.target, 'install.json')) && fs.existsSync(m.home));
});

test('说明里没有本机路径，命令指向包里的文件；页面、扩展位、托盘照旧', () => {
  const made = manifest({ version: '1.2.3' }), text = JSON.stringify(made);
  assert.doesNotMatch(text, /\b[A-Za-z]:[\\/]/);
  assert.deepEqual([made.id, made.version, made.name], ['herdwarden', '1.2.3', 'Herdwarden']);
  assert.equal(made.api.tokenFile, '%LOCALAPPDATA%\\Herdwarden\\console\\console-token');
  assert.equal(manifest({ version: '1', name: '牧群看守' }).description, '额度、工作台、派活三页由 牧群看守提供。');
  for (const { command } of Object.values(made.manage).filter((x) => x.command)) assert.ok(fs.existsSync(path.join(REPO, command[1])));
  for (const file of [...made.scripts, ...made.styles]) assert.ok(fs.existsSync(path.join(REPO, made.static, file)), file);
  assert.deepEqual(made.pages.map((page) => [page.title, page.slot]), [['额度', 'quota'], ['工作台', undefined], ['派活', undefined]]);
  assert.deepEqual([made.provides.addAgent.page, made.provides.openTask, made.provides.signIn], ['status', { page: 'map' }, {}]);
  assert.deepEqual(made.tray, [{ label: '工作台', order: 10, page: 'map' }, { label: '刷新额度', order: 110, path: '/refresh' }]);
  assert.ok(made.manage.start && made.manage.stop && made.manage.install && made.manage.update && made.manage.uninstall);
});

const SECRETS = ['someone@example.com', 'sk-ant-api03-abcdefgh12345678', 'f3a9c1d27b6e4085a1c2d3e4f5a6b7c8d9e0f1a2'];
/** 没做成时中控台显示的那几行：最后 20 行，每行 300 字。原因和怎么办都要在里面，不许有密钥。 */
function shown(r, ...want) {
  assert.notEqual(r.status, 0, r.stdout);
  const all = (r.stdout + r.stderr).trimEnd().split(/\r?\n/), lines = all.slice(-20);
  for (const x of lines) assert.ok(x.length <= 300, `${x.length} 字：${x}`);
  for (const x of want) assert.match(lines.join('\n'), x);
  assert.doesNotMatch(all.join('\n'), /^\s+at |node:internal/m);
  for (const x of SECRETS) assert.ok(!all.join('\n').includes(x), x);
}
const idle = "console.log('up'); setInterval(() => {}, 1000);\n";

test('装和更新没做成：最后 20 行里有原因和怎么办，没有堆栈和密钥', async (t) => {
  const m = packaged(t);
  m.commit({ 'scheduler/runtime.mjs': idle });
  const one = m.release();
  assert.equal(act(m, one.dir, 'install').status, 0);
  const runtime = await m.spawnFrom('scheduler/runtime.mjs');
  m.commit(Object.fromEntries(['runtime.mjs', 'lib/host.mjs', 'lib/launch.mjs', 'lib/engine.mjs', 'lib/manifest.mjs'].map((name) => ['scheduler/' + name, (s) => s + '// v2\n'])));
  const two = m.release();
  for (const action of ['install', 'update']) shown(act(m, two.dir, action), new RegExp(`底座（进程 ${runtime.pid}）正在用[\\s\\S]*没有安装[\\s\\S]*怎么办：.*shutdown`));
  fs.appendFileSync(path.join(m.target, 'src', 'log.mjs'), '// 断在一半\n');
  shown(act(m, two.dir, 'update'), /不完整[\s\S]*断电[\s\S]*怎么办：.*--repair/);
  // 报错里带出来的私人内容涂掉
  const file = path.join(two.dir, 'scripts', 'lib', 'package.mjs');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("export function loadPackage(dir) {", `export function loadPackage(dir) { throw new Error(${JSON.stringify(`读不了：${SECRETS[0]}，token: ${SECRETS[1]}，${SECRETS[2]}。怎么办：C:\\\\people\\\\me\\\\Herdwarden 里重来`)});`));
  shown(act(m, two.dir, 'install'), /读不了：（邮箱），token: （密钥），（密钥）。怎么办：.*Herdwarden 里重来/);
});

test('卸载没做成：最后 20 行里有是哪个窗口占着、怎么办，没有密钥；向导接的没撤成，也说得出是哪样', async (t) => {
  const m = packaged(t);
  m.commit({ 'scheduler/agent-control.mjs': idle });
  const { dir } = m.release({ port: await freePort() });
  act(m, dir, 'install');
  fs.writeFileSync(path.join(m.home, 'accounts.json'), JSON.stringify({ accounts: [{ id: SECRETS[0], label: SECRETS[0], client: 'kimi', home: path.join(m.user, '.kimi-code'), env: { KEY: SECRETS[1] } }] }));
  const tool = await m.spawnFrom('scheduler/agent-control.mjs');
  shown(act(m, dir, 'uninstall', { AGENT_CONSOLE_KEEP_DATA: '1' }), new RegExp(`进程 ${tool.pid}：.*派活工具[\\s\\S]*怎么办：[\\s\\S]*关掉这些窗口[\\s\\S]*--stop-tools[\\s\\S]*什么都没动`));
  const gone = new Promise((done) => tool.once('exit', done));
  tool.kill();
  await gone;
  // 向导记着很多样，其中早的那一样撤不掉：后面打印再多，结尾也要说是哪样
  const mcp = path.join(m.user, '.kimi-code', 'mcp.json');
  fs.mkdirSync(path.dirname(mcp), { recursive: true });
  fs.writeFileSync(mcp, `{坏了 "KEY": "${SECRETS[1]}"`);
  fs.writeFileSync(path.join(m.home, 'setup.json'), JSON.stringify({ schema: 1, items: [{ key: 'mcp', kind: 'mcp', client: 'kimi', file: mcp, entry: '' }, ...Array.from({ length: 30 }, (_, i) => ({ key: 'f' + i, kind: 'file', file: m.at('没有', String(i)), sha: '' }))] }));
  shown(act(m, dir, 'uninstall', { AGENT_CONSOLE_KEEP_DATA: '1' }), /1 样没撤成，程序还没删：[\s\S]*mcp\.json[\s\S]*弄好再运行一次/);
  fs.rmSync(mcp);
  assert.equal(act(m, dir, 'uninstall', { AGENT_CONSOLE_KEEP_DATA: '1' }).status, 0);
  assert.ok(!fs.existsSync(m.target));
});

test('启动没做成：端口被占、设置写坏、一起来就崩，最后几行都有原因和怎么办；已经有一个在跑的不算错', async (t) => {
  const m = packaged(t), port = await freePort(), { dir } = m.release({ port }), other = http.createServer((q, r) => r.end('别人的'));
  act(m, dir, 'install');
  m.ports();
  m.cleanup(() => act(m, dir, 'stop'));
  await new Promise((done) => other.listen(port, '127.0.0.1', done));
  t.after(() => other.close());
  shown(act(m, dir, 'start'), new RegExp(`端口 ${port} 被别的程序占着\\n怎么办：.*Get-NetTCPConnection -LocalPort ${port}`));
  await new Promise((done) => { other.close(done); other.closeAllConnections(); });
  assert.equal(act(m, dir, 'start').status, 0);
  assert.equal(act(m, dir, 'start').status, 0);
  assert.equal(listProcesses().filter((p) => p.command.includes(path.join(m.target, 'console-plugin', 'app', 'server.mjs'))).length, 1);
  act(m, dir, 'stop');
  const file = path.join(m.target, 'src', 'config.mjs');
  fs.writeFileSync(file, `throw new Error('${SECRETS[1]} 读不出来');`);
  shown(act(m, dir, 'start'), /一起来就退出了：Error: （密钥） 读不出来\n怎么办：.*再点启动.*日志在/);
});
