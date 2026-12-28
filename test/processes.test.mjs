// 认出从安装目录跑着的进程：是什么、属于哪个窗口或后台任务、是不是旧版。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { listProcesses, oldProcesses, ownProcesses, renewSteps, withOwners } from '../scripts/lib/processes.mjs';
import { installTasks, MARK, mentions } from '../scripts/lib/scheduled.mjs';

const APP = 'C:\\tools\\app';
const row = (pid, parent, name, command, at = 100) => ({ pid, parent, name, command, at });
/** 毫秒 → 任务库里记的 Windows 启动时间，带上毫秒以下的零头。 */
const filetime = (ms) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n + 9_999n);
const node = '"C:\\Program Files\\nodejs\\node.exe"';

test('共享服务下的旧派活工具按连接地址找到面板，其他端口不算', async () => {
  const url = 'ws://127.0.0.1:12345';
  const all = [
    row(2, 1, 'pwsh.exe', 'pwsh'),
    row(3, 1, 'pwsh.exe', 'pwsh'),
    row(10, 1, 'codex.exe', 'codex.exe app-server --listen ' + url),
    row(11, 10, 'node.exe', 'node C:/tools/app/scheduler/agent-control.mjs'),
    row(12, 2, 'codex.exe', 'codex.exe --remote "' + url + '"'),
    row(13, 1, 'codex.exe', 'codex.exe app-server --listen ws://127.0.0.1:54321'),
    row(14, 13, 'node.exe', 'node C:/tools/app/scheduler/agent-control.mjs'),
  ];
  const ask = async (_, method) => ({
    'pane.list': { panes: [{ pane_id: 'w1:p2', tab_id: 'w1:t1' }] },
    'tab.list': { tabs: [{ tab_id: 'w1:t1', label: '示例' }] },
    'pane.process_info': { process_info: { shell_pid: 2 } },
  })[method];
  const owned = await withOwners(ownProcesses(all, APP), all, { upstreams: ['demo'], ask });
  const [matched, other] = oldProcesses(owned, 200, APP);
  assert.equal(matched.owner, '窗口「示例」（w1:p2）');
  assert.equal(matched.pane, 'w1:p2');
  assert.equal(other.pane, undefined);

  all.push(row(15, 3, 'codex.exe', 'codex.exe --remote ' + url));
  const two = async (upstream, method, params) => {
    const result = await ask(upstream, method);
    if (method === 'pane.list') result.panes.push({ pane_id: 'w1:p3', tab_id: 'w1:t2' });
    if (params?.pane_id === 'w1:p3') result.process_info.shell_pid = 3;
    return result;
  };
  const [ambiguous] = await withOwners(ownProcesses(all, APP), all, { upstreams: ['demo'], ask: two });
  assert.equal(ambiguous.pane, undefined);
  assert.match(ambiguous.owner, /w1:p2.*w1:p3.*归属不唯一/);
});

test('只认从安装目录跑的程序：命令行里提到不算，相邻目录不算', () => {
  const all = [
    row(11, 1, 'node.exe', `${node} C:/tools/app/scheduler/agent-control.mjs`),
    row(12, 1, 'node.exe', `${node} --no-warnings "C:\\Tools\\App\\scheduler\\cli.mjs" serve`),
    row(13, 1, 'node.exe', `${node} C:\\tools\\app\\scheduler\\cli.mjs guard`),
    row(14, 1, 'python.exe', '"C:\\Python\\python.exe" -I -B C:\\tools\\app\\scheduler\\native\\agentjob.py x'),
    row(15, 1, 'claude.exe', 'C:\\tools\\app\\build\\entry\\claude.exe --resume'),
    row(16, 1, 'node.exe', `${node} C:\\tools\\app\\bin\\herdr-gatewayd.mjs supervise`),
    row(17, 1, 'node.exe', `${node} C:\\tools\\app\\window\\bin\\x.mjs`),
    row(18, 1, 'python.exe', '"C:\\Python\\python.exe" -I -B C:\\tools\\app\\src\\cpu-sampler.py --interval 2000'),
    row(21, 1, 'node.exe', `${node} C:\\tools\\app2\\scheduler\\agent-control.mjs`),
    row(22, 1, 'node.exe', `${node} -e "x" C:\\other.mjs C:\\tools\\app\\scheduler\\agent-control.mjs`),
    row(23, 1, 'rg.exe', 'rg agent-control C:\\tools\\app\\scheduler'),
    row(24, 1, 'svchost.exe', ''),
  ];
  const own = ownProcesses(all, APP);
  assert.deepEqual(own.map((p) => [p.pid, p.kind, p.stoppable]), [[11, 'tool', false], [12, 'scheduler', true], [13, 'guard', true], [14, 'task', false], [15, 'entry', false], [16, 'gateway', true], [17, 'other', false], [18, 'sampler', true]]);
});

test('以前手工放进中控台的接口，只有记着用这份管家的才算', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-page-')), server = path.join(root, 'app', 'server.mjs');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const look = () => ownProcesses([row(11, 1, 'node.exe', `${node} "${server}" serve`)], APP);
  assert.deepEqual(look(), []);
  fs.writeFileSync(path.join(root, 'manager.json'), JSON.stringify({ manager: 'C:/别的一份' }));
  assert.deepEqual(look(), []);
  fs.writeFileSync(path.join(root, 'manager.json'), JSON.stringify({ manager: 'C:/tools/app' }));
  assert.deepEqual(look().map((p) => [p.kind, p.manual]), [['page', true]]);
});

test('说得出是哪个窗口、哪个后台任务；进程号被重用时不顺着错的父进程找', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owners-')), db = path.join(root, 's.sqlite');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const open = new DatabaseSync(db);
  open.exec("CREATE TABLE tasks(id TEXT, name TEXT); CREATE TABLE processes(task TEXT, pid INTEGER, started_at TEXT); CREATE TABLE runs(task TEXT, ended_at INTEGER, retry_at INTEGER);"
    + "INSERT INTO tasks VALUES('t1','修登录'),('t2','查日志'),('t3','等重试'); INSERT INTO processes VALUES(" + [['t1', 40, 1], ['t2', 42, 1], ['t3', 43, 1], ['t2', 6, 90_000]].map(([task, pid, at]) => `'${task}', ${pid}, '${filetime(at)}'`).join('),(') + "); INSERT INTO runs VALUES('t1', 1, NULL),('t1', NULL, NULL),('t2', 5, NULL),('t3', 5, 9)");
  open.close();
  const tool = 'C:/tools/app/scheduler/agent-control.mjs';
  const all = [row(5, 1, 'pwsh.exe', 'pwsh', 1), row(6, 5, 'claude.exe', 'claude', 2), row(7, 6, 'node.exe', `${node} ${tool}`, 3),
    row(40, 1, 'python.exe', 'python C:\\tools\\app\\scheduler\\native\\agentjob.py', 1), row(41, 40, 'node.exe', `${node} ${tool}`, 2),
    row(42, 1, 'python.exe', 'python C:\\tools\\app\\scheduler\\native\\agentjob.py', 1), row(43, 1, 'python.exe', 'python C:\\tools\\app\\scheduler\\native\\agentjob.py', 1),
    row(49, 1, 'python.exe', 'python C:\\别的一份\\scheduler\\native\\agentjob.py', 0), row(50, 49, 'codex.exe', 'codex', 1), // 别的安装的任务外壳不算
    row(51, 50, 'node.exe', `${node} ${tool}`, 2),
    row(60, 5, 'node.exe', `${node} ${tool}`, 0)]; // 比「父进程」还早，父进程号是后来被重用的
  const ask = async (_, method) => ({ 'pane.list': { panes: [{ pane_id: 'w1:p1', tab_id: 'w1:t1' }] }, 'tab.list': { tabs: [{ tab_id: 'w1:t1', label: '主窗' }] },
    'pane.process_info': { process_info: { shell_pid: 5, foreground_processes: [] } } })[method];
  const own = await withOwners(ownProcesses(all, APP), all, { upstreams: ['x'], db, ask }), of = (pid) => own.find((p) => p.pid === pid);
  assert.equal(of(7).owner, '窗口「主窗」（w1:p1）'); // 它的 claude 用着做完的任务 t2 用过的进程号 6，启动时间对不上，不算那个任务的
  assert.deepEqual([of(7).background, of(7).idle], [undefined, undefined]);
  assert.deepEqual([of(41).owner, of(41).background], ['后台任务「修登录」', true]);
  assert.deepEqual([40, 41, 42, 43].map((pid) => of(pid).idle), [false, false, true, false]); // 做完了只是留着等续接的；还要重试的不算
  assert.match(of(42).owner, /「查日志」（已做完，留着等续接）/);
  assert.equal(of(51).owner, 'codex.exe（进程 50，不在 Herdr 窗口里）');
  assert.equal(of(60).owner, '不知道是谁开的');

  const old = oldProcesses(own.map((p) => ({ ...p, at: p.at + 100 })), 103, APP);
  assert.deepEqual(old.map((p) => [p.pid, Boolean(p.minor)]), [[41, true], [51, false], [60, false]]);
});

test('调度记的启动时间和这里查到的是同一个数，换算后对得上', () => {
  const at = listProcesses().find((p) => p.pid === process.pid).at;
  const said = execFileSync('python', ['-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import winjob; print(winjob.started_at(int(sys.argv[2])))', path.resolve(import.meta.dirname, '..', 'scheduler', 'native'), String(process.pid)], { encoding: 'utf8', windowsHide: true }).trim();
  assert.ok(Math.abs(Number(BigInt(said) / 10_000n) - 11_644_473_600_000 - at) <= 1, `${said} ${at}`);
});

test('任务库只读看一眼，旁边不多出文件：平时、没正常退出留着 -wal 的都一样，内容也读得全', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-db-')), db = path.join(root, 's.sqlite'), left = path.join(root, '没正常退出.sqlite');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const open = new DatabaseSync(db);
  open.exec(`PRAGMA journal_mode=WAL; CREATE TABLE tasks(id TEXT, name TEXT); CREATE TABLE processes(task TEXT, pid INTEGER, started_at TEXT); CREATE TABLE runs(task TEXT, ended_at INTEGER, retry_at INTEGER);
    INSERT INTO tasks VALUES('t1','修登录'); INSERT INTO processes VALUES('t1', 40, '${filetime(1)}'); INSERT INTO runs VALUES('t1', 5, NULL)`);
  for (const x of ['', '-wal']) fs.copyFileSync(db + x, left + x); // 内容全在 -wal 里
  open.close();
  const all = [row(40, 1, 'python.exe', 'python C:\\tools\\app\\scheduler\\native\\agentjob.py', 1)], before = fs.readdirSync(root).sort();
  for (const file of [db, left]) {
    assert.equal((await withOwners(ownProcesses(all, APP), all, { db: file }))[0].idle, true, file);
    assert.deepEqual(fs.readdirSync(root).sort(), before);
  }
});

test('要换新的很多时归成几条，每条不超过中控台显示的 300 字', () => {
  const old = Array.from({ length: 30 }, (_, i) => ({ pid: i, kind: 'tool', what: '派活工具', owner: `窗口「续${i}·某个名字不短的主窗口」（w1:p${i}）`, how: '重连 agent_control' }));
  const lines = renewSteps(old);
  assert.ok(lines.length < 10 && lines.every((x) => ('下一步：' + x).length <= 300), lines.map((x) => x.length).join());
  for (let i = 0; i < 30; i++) assert.equal(lines.filter((x) => x.includes(`进程 ${i}：`)).length, 1);
});

test('真查一次：自己在里面，带启动时间；命令行查不到的极少', () => {
  const all = listProcesses(), me = all.find((p) => p.pid === process.pid);
  assert.match(me.command, /node/);
  assert.ok(Math.abs(me.at - (Date.now() - process.uptime() * 1000)) < 5000);
  // 以管理员身份开的窗口里的 node，普通权限从 WMI 查不到命令行，要靠另一个接口补上
  const blind = all.filter((p) => p.name === 'node.exe' && !p.command);
  assert.ok(blind.length <= 1, `${blind.length} 个 node 查不到命令行`); // 刚好退出的那个除外
});

test('计划任务：按路径认是不是指向这份安装；认的说明和登记时写的是同一句', () => {
  assert.ok(mentions('"C:\\py\\pythonw.exe" "C:/Tools/App/scheduler/native/autostart.pyw"', APP));
  assert.ok(!mentions('"C:\\tools\\app2\\x.pyw"', APP));
  assert.ok(fs.readFileSync(new URL('../scheduler/autostart.mjs', import.meta.url), 'utf8').includes(`MARK = '${MARK}'`));
  assert.deepEqual(installTasks(path.join(os.tmpdir(), 'nothing-here')), []);
});
