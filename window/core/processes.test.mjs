// idleProcessTree 的回归测试：面板下只剩客户端本体和已知 MCP 时要判为可关，
// 多出任何不认识的后台进程要判为不可关。
// 跑：node window/test/run.mjs processes
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { launchedWith } from '../lib/resume-checks.mjs';
import { WINDOW } from '../lib/settings.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { bareShellTree, creationMs, foregroundClient, processArgs, idleProcessTree, inspectProcessTree, parentOf, PROCESS_LIST, windowsProcessTree } from './processes.mjs';
import { ancestorsScript } from '../../scheduler/lib/whoami.mjs';

const SHELL = 1000;
const STAMP = '20261206212200.000000+480';
const proc = (ProcessId, ParentProcessId, Name, CommandLine) =>
  ({ ProcessId, ParentProcessId, Name, CommandLine, CreationDate: STAMP });

// agy 面板：shell → cmd.exe（跑 agy.cmd，前台进程）→ agy.exe（CommandLine 读不到）
//           → node rea.mjs mcp → node REA 本体
const agyPane = () => {
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  const list = [
    proc(SHELL, 1, 'pwsh.exe', 'pwsh'),
    proc(1100, SHELL, 'cmd.exe', 'C:/WINDOWS/system32/cmd.exe /c "X:/tools/agy/agy.cmd" --model gemini-4-neon'),
    { ProcessId: 1200, ParentProcessId: 1100, Name: 'agy.exe', CommandLine: null, CreationDate: STAMP },
    proc(1300, 1200, 'node.exe', '"C:/Program Files/nodejs/node.exe" X:/Users/someone/.agents/bin/rea.mjs mcp'),
    proc(1400, 1300, 'node.exe', '"C:/Program Files/nodejs/node.exe" X:/Users/someone/.agents/packages/rea/1.0.0/rea.mjs'),
  ];
  return { info, list };
};

test('agy 子窗口干净时可以关（曾经因白名单漏了 agy.exe 永远关不掉）', () => {
  const { info, list } = agyPane();
  const tree = idleProcessTree(info, list);
  assert.notEqual(tree, null, 'agy 面板只剩客户端本体和 MCP 服务 时应判为可关');
  assert.deepEqual(tree.map(([pid]) => pid), [1000, 1100], '只有 shell 和前台 cmd 进 roots');
});

test('agy.exe 不是本面板前台进程的子进程时不放行', () => {
  const { info, list } = agyPane();
  list.push({ ProcessId: 1500, ParentProcessId: 1300, Name: 'agy.exe', CommandLine: null, CreationDate: STAMP });
  assert.equal(idleProcessTree(info, list), null, '挂在别处的 agy.exe 不该被当成客户端本体');
});

test('共用记忆插件（claude-mem）的 MCP 不算后台活（曾经因此所有窗口都关不掉）', () => {
  const { info, list } = agyPane();
  list.push(proc(1700, 1200, 'node.exe', '"C:/Program Files/nodejs/node.exe" X:/tools/claude-mem/mcp-server.mjs'));
  assert.notEqual(idleProcessTree(info, list), null, '四家都接了它，挂着它必须还能关窗');
  // 名字沾边但不是那个服务的，照旧拦住
  list.push(proc(1800, 1200, 'node.exe', '"C:/Program Files/nodejs/node.exe" X:/tools/claude-mem/import-everything.mjs'));
  assert.equal(idleProcessTree(info, list), null, '同目录的别的脚本不在放行范围');
});

test('cua_driver 的桌面 MCP 不算后台活（曾经挡住接管和关窗）', () => {
  const { info, list } = agyPane();
  list.push(proc(1900, 1200, 'cua-driver.exe', 'X:/tools/cua-driver/0.82.1/cua-driver.exe mcp --direct'));
  assert.notEqual(idleProcessTree(info, list), null, '接了它的窗口必须还能接管和关窗');
  // 同一个程序拿去干别的（录制、代理）就不是 stdio MCP，照旧拦住
  list.push(proc(2000, 1200, 'cua-driver.exe', 'X:/tools/cua-driver/0.82.1/cua-driver.exe record --out X:/tmp'));
  assert.equal(idleProcessTree(info, list), null, '同一程序的别的子命令不在放行范围');
});

test('挂在别处的 cua-driver 不放行（父进程不是客户端本体）', () => {
  const { info, list } = agyPane();
  list.push(proc(1900, 1300, 'cua-driver.exe', 'X:/tools/cua-driver/0.82.1/cua-driver.exe mcp --direct'));
  assert.equal(idleProcessTree(info, list), null, '不是客户端直接拉起的，不能当成随窗口退出的服务');
});

test('面板下有真的后台活时仍然不可关', () => {
  const { info, list } = agyPane();
  list.push(proc(1600, 1200, 'python.exe', 'python tools/run_tests.py'));
  assert.equal(idleProcessTree(info, list), null, '跑着测试的面板不该放行');
});

test('登记的常驻助手（虚拟环境启动器加解释器）不算后台活，它起的别的进程算', () => {
  const {info,list} = agyPane();
  const args = '-u X:/tools/glow-helper/server.py';
  list.push(proc(1700,1200,'python.exe','X:/tools/glow-helper/env/Scripts/python.exe '+args));
  list.push(proc(1800,1700,'python.exe','"C:/Program Files/Python313/python.exe" '+args));
  assert.ok(idleProcessTree(info,list));
  list.push(proc(1900,1800,'python.exe','"C:/Program Files/Python313/python.exe" temporary-work.py'));
  assert.equal(idleProcessTree(info,list),null);
});

test('解释器那层的父进程对不上就算后台活', () => {
  const {info,list} = agyPane();
  list.push(proc(1700,1200,'python.exe','"C:/Program Files/Python313/python.exe" -u X:/tools/glow-helper/server.py'));
  assert.equal(idleProcessTree(info,list),null);
});

test('会话自带的 agent_tasks 服务不算后台活，同目录别的脚本和它的子进程算（2026-12-17 曾让所有窗口续不了窗）', () => {
  const install = path.join(WINDOW, '..', 'scheduler').replaceAll('\\', '/');
  // PowerShell 的输出可能把中文目录名弄乱，那几段只按位置认
  const garbled = install.split('/').map(part => /[^\x20-\x7e]/.test(part) ? '\ufffd\ufffd' : part).join('/');
  for (const dir of [install, garbled]) {
    const { info, list } = agyPane();
    list.push(proc(1700, 1200, 'node.exe', `"C:\\Program Files\\nodejs\\node.exe" ${dir}/mcp.mjs`));
    assert.ok(idleProcessTree(info, list));
    assert.equal(idleProcessTree(info, [...list, proc(1800, 1200, 'node.exe', `node ${dir}/cli.mjs serve`)]), null);
    assert.equal(idleProcessTree(info, [...list, proc(1800, 1700, 'python.exe', 'python work.py')]), null);
  }
});

test('agya 走的也是 agy.exe，同样放行', () => {
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  const list = [
    proc(SHELL, 1, 'pwsh.exe', 'pwsh'),
    proc(1100, SHELL, 'cmd.exe', 'C:/WINDOWS/system32/cmd.exe /c "X:/tools/agy/agya.cmd"'),
    { ProcessId: 1200, ParentProcessId: 1100, Name: 'agy.exe', CommandLine: null, CreationDate: STAMP },
  ];
  assert.notEqual(idleProcessTree(info, list), null);
});

test('纯 shell 只认 shell 自己和 conhost；shell 下还挂着别的进程就不放行', () => {
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: SHELL }] };
  const list = [proc(SHELL, 1, 'pwsh.exe', 'pwsh'), proc(1001, SHELL, 'conhost.exe', 'conhost')];
  assert.deepEqual(bareShellTree(info, list), [[SHELL, STAMP]]);
  assert.equal(bareShellTree(info, [...list, proc(1002, SHELL, 'python.exe', 'python job.py')]), null);
  assert.equal(bareShellTree({ shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] }, list), null);
});

// 2026-12-11：前一天起的 某个程序父进程早已退出，其 PID 被本面板的 MCP 服务复用，
// 进程树把它算成本面板的后台任务，close 一直 deferred。比父进程还早创建的进程不算后代。
test('父 PID 被复用时，比父进程更早的旧进程不算面板后台任务', () => {
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  const at = (ms) => `/Date(${ms})/`;
  const list = [
    { ProcessId: SHELL, ParentProcessId: 1, Name: 'pwsh.exe', CommandLine: 'pwsh', CreationDate: at(2000) },
    { ProcessId: 1100, ParentProcessId: SHELL, Name: 'claude-office.exe', CommandLine: 'claude.exe', CreationDate: at(2100) },
    { ProcessId: 1300, ParentProcessId: 1100, Name: 'node.exe', CommandLine: '"C:/Program Files/nodejs/node.exe" X:/Users/someone/.agents/mcp/some-server/server.mjs', CreationDate: at(2200) },
    { ProcessId: 1400, ParentProcessId: 1300, Name: 'GlowApp.exe', CommandLine: '"X:/Tools/GlowApp/GlowApp.exe"', CreationDate: at(1000) },
  ];
  assert.deepEqual(idleProcessTree(info, list), [[SHELL, at(2000)], [1100, at(2100)]]);
  // 真是本面板后起的同名进程，仍算后台任务
  list[3].CreationDate = at(2300);
  assert.equal(idleProcessTree(info, list), null);
});

test('creationMs 认 /Date()/、WMI 和 ISO 时间戳，认不出时不做先后判断', () => {
  assert.equal(creationMs('/Date(1796914272898)/'), 1796914272898);
  assert.equal(creationMs('20261206212200.000000+480'), Date.UTC(2026, 11, 6, 13, 22, 0));
  assert.equal(creationMs('2026-12-06T13:22:00Z'), Date.UTC(2026, 11, 6, 13, 22, 0));
  assert.ok(Number.isNaN(creationMs('a')));
  const byPid = new Map([[1, { ProcessId: 1, CreationDate: 'b' }]]);
  assert.equal(parentOf({ ParentProcessId: 1, CreationDate: 'a' }, byPid)?.ProcessId, 1);
});

test('裸 shell 判定同样不把父 PID 被复用的旧进程算进来', () => {
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: SHELL }] };
  const list = [
    { ProcessId: SHELL, ParentProcessId: 1, Name: 'pwsh.exe', CreationDate: '/Date(2000)/' },
    { ProcessId: 1400, ParentProcessId: SHELL, Name: 'GlowApp.exe', CreationDate: '/Date(1000)/' },
  ];
  assert.deepEqual(bareShellTree(info, list), [[SHELL, '/Date(2000)/']]);
});

test('Claude 搜索助手随客户端退出，直启补投和 cmd 旧窗都能认出本体', () => {
  const info = { pane_id: 'w1:p1', shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  const shell = proc(SHELL, 1, 'pwsh.exe', 'pwsh');
  const cmd = proc(1100, SHELL, 'cmd.exe', 'cmd.exe /c "X:/tools/claude.cmd"');
  const client = proc(1200, 1100, 'claude.exe', 'claude.exe --model opus');
  const helper = proc(1300, 1200, 'claude.exe', 'rg --ant-search-server');
  const list = [shell, cmd, client, helper];
  assert.equal(foregroundClient(info, list, 'claude').proc, client);
  assert.deepEqual(inspectProcessTree(info, list).workloads, []);

  const direct = { ...info, foreground_processes: [{ pid: 1200, argv: ['claude.exe', '--model', 'opus'] }] };
  const herdr = () => ({ result: { process_info: direct } });
  const snapshot = () => [shell, { ...client, ParentProcessId: SHELL }, helper];
  assert.ok(launchedWith(herdr, info.pane_id, ['--model', 'opus'], 'claude', snapshot));
  assert.equal(launchedWith(herdr, info.pane_id, ['--model', 'other'], 'claude', snapshot), false);

  for (const other of [{ ...helper, CommandLine: 'claude.exe --model opus' }, { ...helper, ParentProcessId: 1100 }]) {
    const ambiguous = [shell, cmd, client, other];
    assert.equal(foregroundClient(info, ambiguous, 'claude').ambiguous, true);
    assert.equal(idleProcessTree(info, ambiguous), null);
  }
});

test('空白续窗认出 cmd 启动链，客户端下面的后台活仍拦关窗', () => {
  for (const id of ['codex', 'claude', 'kimi', 'agy']) {
    const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
    const list = [proc(SHELL, 1, 'pwsh.exe', 'pwsh'),
      proc(1100, SHELL, 'cmd.exe', `cmd.exe /c ""X:/tools/${id}.cmd" -m test"`)];
    if (id === 'codex') list.push(proc(1200, 1100, 'node.exe', '"node" "X:/npm/node_modules/@openai/codex/bin/codex.js" -m test'));
    const client = proc(1300, list.at(-1).ProcessId, id + '.exe', `"X:/tools/${id}.exe" -m "test model"`);
    list.push(client);
    assert.equal(foregroundClient(info, list, id).proc, client);
    assert.deepEqual(processArgs(client), ['-m', 'test model']);
    assert.ok(idleProcessTree(info, list), id);
    list.push(proc(1400, 1300, 'node.exe', 'node work.js'));
    assert.equal(idleProcessTree(info, list), null);
  }
});

// 经网关入口启动：shell → <客户端>.exe（入口）→ node launcher/entry.mjs → 原来的客户端。
const LAUNCHER = path.join(WINDOW, '..', 'launcher', 'entry.mjs');
const entryNode = (client, script = LAUNCHER) =>
  `"C:\\Program Files\\nodejs\\node.exe" "${script}" ${client} "X:\\npm\\${client}.cmd" --resume abc`;
const nodeScript = (file) => `"C:\\Program Files\\nodejs\\node.exe" X:\\npm\\node_modules\\${file}`;
// 每种启动形状里，1200 以下的就是入口转手起的各层，最后一个是真正的客户端
const SHAPES = {
  'claude 原生 exe': ['claude', [['claude.exe', 'X:/bin/claude.exe --resume abc']]],
  'claude npm 脚本': ['claude', [['node.exe', nodeScript('@anthropic-ai\\claude-code\\cli.js')]]],
  'codex 原生 exe': ['codex', [['codex.exe', 'X:/bin/codex.exe']]],
  'codex npm': ['codex', [['node.exe', nodeScript('@openai\\codex\\bin\\codex.js')], ['codex.exe', 'X:/npm/vendor/codex.exe']]],
  'agy 原生 exe': ['agy', [['agy.exe', null]]],
  'agy.cmd 转手': ['agy', [['cmd.exe', 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "X:\\Program^ Files\\agy\\agy.cmd ^"--model^""'], ['agy.exe', null]]],
  'codex.cmd 转手': ['codex', [['cmd.exe', 'cmd.exe /d /s /c "X:\\tools\\codex.cmd"'], ['node.exe', nodeScript('@openai\\codex\\bin\\codex.js')], ['codex.exe', 'codex.exe']]],
  'kimi 原生 exe': ['kimi', [['kimi.exe', 'X:/bin/kimi.exe']]],
  'kimi npm 脚本': ['kimi', [['node.exe', nodeScript('@moonshot-ai\\kimi-code\\dist\\main.mjs')]]],
};
const entryPane = (shape, foreground = 1100, script) => {
  const [client, layers] = SHAPES[shape];
  const list = [proc(SHELL, 1, 'pwsh.exe', 'pwsh'), proc(1100, SHELL, `${client}.exe`, client),
    proc(1200, 1100, 'node.exe', entryNode(client, script)),
    ...layers.map(([name, command], i) => proc(1300 + i * 100, 1200 + i * 100, name, command))];
  return { info: { shell_pid: SHELL, foreground_processes: [{ pid: foreground }] }, list, client, last: 1200 + layers.length * 100 };
};

test('经网关入口启动的窗口空闲时可以关，前台报在哪一层都一样', () => {
  for (const shape of Object.keys(SHAPES)) {
    const { list, last } = entryPane(shape);
    for (let foreground = 1100; foreground <= last; foreground += 100) {
      const { info } = entryPane(shape, foreground);
      assert.notEqual(idleProcessTree(info, list), null, `${shape}，前台 ${foreground}`);
    }
    // 外面还套了一层 cmd 时也认
    const wrapped = list.map((p) => (p.ProcessId === 1100 ? { ...p, ParentProcessId: 1050 } : p));
    wrapped.push(proc(1050, SHELL, 'cmd.exe', 'cmd /c claude'));
    assert.notEqual(idleProcessTree({ shell_pid: SHELL, foreground_processes: [{ pid: 1050 }] }, wrapped), null, `${shape}，外套 cmd`);
  }
});

test('经网关入口启动时，客户端开的后台活和入口各层旁边多出的进程仍算在干活', () => {
  for (const shape of Object.keys(SHAPES)) {
    const { info, list, last } = entryPane(shape);
    for (let parent = 1100; parent <= last; parent += 100) {
      for (const extra of [proc(5000, parent, 'python.exe', 'python work.py'),
        proc(5000, parent, 'node.exe', 'node X:/work/node_modules/vite/bin/vite.js'),
        proc(5000, parent, 'cmd.exe', 'cmd /c build.cmd')]) {
        assert.equal(idleProcessTree(info, [...list, extra]), null, `${shape}，${extra.Name} 挂在 ${parent}`);
      }
    }
  }
});

test('不是安装目录的 entry.mjs、客户端名对不上、客户端自己再开一个入口，都不放行', () => {
  const other = entryPane('claude 原生 exe', 1100, 'X:\\other\\launcher\\entry.mjs');
  assert.equal(idleProcessTree(other.info, other.list), null);
  const { info, list } = entryPane('claude 原生 exe');
  const renamed = list.map((p) => (p.ProcessId === 1100 ? { ...p, Name: 'codex.exe' } : p));
  assert.equal(idleProcessTree(info, renamed), null, '入口名和脚本参数不是同一家');
  const stranger = list.map((p) => (p.ProcessId === 1300 ? { ...p, Name: 'codex.exe' } : p));
  assert.equal(idleProcessTree(info, stranger), null, '下面起的不是这一家');
  // 客户端直接或经 bash 又开一个 AI：那是它在干活
  for (const parent of [1300, 1400]) {
    const nested = [...list, proc(1400, 1300, 'bash.exe', 'bash -c claude'),
      proc(5000, parent, 'claude.exe', 'claude -p x'), proc(5100, 5000, 'node.exe', entryNode('claude')),
      proc(5200, 5100, 'claude.exe', 'claude.exe -p x')].filter((p) => parent === 1400 || p.ProcessId !== 1400);
    for (const foreground of [1100, 1300]) {
      assert.equal(idleProcessTree({ shell_pid: SHELL, foreground_processes: [{ pid: foreground }] }, nested), null);
    }
  }
});

test('命令行读不到的进程单独标出来，和认得出的后台进程分开', () => {
  const { info, list } = agyPane();
  list.push(proc(1500, 1100, 'node.exe', null), proc(1600, 1100, 'ping.exe', 'ping -t localhost'));
  assert.deepEqual(inspectProcessTree(info, list).workloads.map((p) => [p.name, p.unreadable ?? false]),
    [['node.exe', true], ['ping.exe', false]]);
});

// 普通权限读不到管理员进程时靠这条补读。测试里建不出管理员进程，改成所有进程都走补读，核对读回来的内容。
test('补读拿到的是同一条命令行，中文不乱码', { skip: process.platform !== 'win32' }, async (t) => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', '--', '临时窗口·试读'], { stdio: 'ignore', windowsHide: true });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
  const all = PROCESS_LIST.replace('-not $_.CommandLine -and ', '');
  assert.notEqual(all, PROCESS_LIST);
  const r = spawnSync('powershell', ['-NoProfile', '-Command', all], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
  const found = JSON.parse(r.stdout).find((p) => p.ProcessId === child.pid);
  assert.match(found.CommandLine, /setTimeout.*临时窗口·试读/);
  const subtree = windowsProcessTree([process.pid]);
  assert.ok(subtree.some(p => p.ProcessId === child.pid));
  assert.ok(!subtree.some(p => p.ProcessId === process.ppid));
});

// Kimi 启动时自己升级，再用同样的命令行起一个自己（真窗口上的进程树脱敏）
const kimiPane = () => {
  const line = '"X:\\tools\\kimi-code\\bin\\kimi.exe" --model kimi-code/k3.2-flash';
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  // 真机上里面那个的程序路径不带引号
  return { info, line, list: [proc(SHELL, 1, 'pwsh.exe', 'pwsh'), proc(1100, SHELL, 'kimi.exe', line), proc(1200, 1100, 'kimi.exe', line.replaceAll('"', ''))] };
};
test('Kimi 升级后原样再起的自己算客户端本身，它下面的后台活照样拦', () => {
  const { info, list } = kimiPane();
  list.push(proc(1300, 1200, 'node.exe', '"C:/Program Files/nodejs/node.exe" X:/tools/claude-mem/mcp-server.mjs'));
  assert.deepEqual(idleProcessTree(info, list)?.map(([pid]) => pid), [SHELL, 1100]);
  list.push(proc(1400, 1200, 'python.exe', 'python tools/run_tests.py'));
  assert.deepEqual(inspectProcessTree(info, list).workloads.map(p => p.pid), [1400]);
});
test('参数不同的 kimi.exe、两个一样的、再往下一层的，照旧算后台活', () => {
  const { info, list, line } = kimiPane();
  const left = extra => inspectProcessTree(info, [...list, ...extra]).workloads.map(p => p.pid);
  assert.deepEqual(left([proc(1500, 1100, 'kimi.exe', line + ' --agent sub')]), [1500]);
  assert.deepEqual(left([proc(1500, 1100, 'kimi.exe', line)]), [1200, 1500], '分不出哪个是接着跑的');
  assert.deepEqual(left([proc(1500, 1200, 'kimi.exe', line)]), [1500]);
  assert.deepEqual(left([proc(1500, 1200, 'kimi.exe', 'kimi acp')]), [1500]);
  assert.deepEqual(left([proc(1500, 1100, 'kimi.exe', '"X:/other/kimi.exe" --model kimi-code/k3.2-flash')]), [1500], '别处的同名程序');
});
test('没写 relaunches 的客户端，一样的子进程不放行', () => {
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  const line = '"X:/tools/claude.exe" --model opus';
  assert.equal(idleProcessTree(info, [proc(SHELL, 1, 'pwsh.exe', 'pwsh'), proc(1100, SHELL, 'claude.exe', line), proc(1200, 1100, 'claude.exe', line)]), null);
});

// 开过独立窗口的主窗：派活服务定时起 worker.mjs 收回传，认主窗时起一条 PowerShell 查进程链
const nodeExe = '"C:/Program Files/nodejs/node.exe" ';
const quoted = s => '"' + s.replace(/(\\*)"/g, '$1$1\\"') + '"'; // Node 在 Windows 上给带引号参数加的引号
const query = (pid, script = ancestorsScript(pid)) => 'powershell.exe -NoProfile -NonInteractive -Command ' + quoted(script);
const dispatchPane = () => {
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  const server = nodeExe + path.join(WINDOW, '..', 'scheduler', 'agent-control.mjs');
  const worker = nodeExe + path.join(WINDOW, 'mcp', 'window-dispatch', 'worker.mjs');
  return { info, worker, list: [proc(SHELL, 1, 'pwsh.exe', 'pwsh'), proc(1100, SHELL, 'claude.exe', 'claude'),
    proc(1200, 1100, 'node.exe', server), proc(1300, 1200, 'node.exe', worker),
    proc(1400, 1200, 'powershell.exe', query(1200)), proc(1500, 1300, 'powershell.exe', query(1300))] };
};
test('派活服务起的 worker 和查进程链的 PowerShell 不算后台活', () => {
  const { info, list } = dispatchPane();
  assert.notEqual(idleProcessTree(info, list), null);
});
test('派活服务下面别的东西、别处起的同名进程照旧拦', () => {
  const { info, list, worker } = dispatchPane();
  const left = extra => inspectProcessTree(info, [...list, extra]).workloads.map(p => p.pid);
  for (const [why, extra] of Object.entries({
    '服务起的别的脚本': proc(1600, 1200, 'node.exe', nodeExe + path.join(WINDOW, 'mcp', 'window-dispatch', 'other.mjs')),
    'worker 脚本带了别的参数': proc(1600, 1200, 'node.exe', worker + ' --watch'),
    '客户端直接起的 worker': proc(1600, 1100, 'node.exe', worker),
    '别处的同名脚本': proc(1600, 1200, 'node.exe', nodeExe + 'X:/other/window/mcp/window-dispatch/worker.mjs'),
    'worker 起的别的 node': proc(1600, 1300, 'node.exe', worker),
    '服务起的别的 PowerShell': proc(1600, 1200, 'powershell.exe', query(1200, 'Get-CimInstance Win32_Process')),
    '查询后面多接了一段': proc(1600, 1200, 'powershell.exe', query(1200, ancestorsScript(1200) + ';Start-Sleep 600')),
    '客户端直接起的同一条查询': proc(1600, 1100, 'powershell.exe', query(1100)),
    'worker 下面跑着的测试': proc(1600, 1300, 'python.exe', 'python tools/run_tests.py'),
  })) assert.deepEqual(left(extra), [1600], why);
});

test('Claude 语法检查器须为客户端直系子进程，真实命令仍算后台活', () => {
  const shell = proc(SHELL, 1, 'pwsh.exe', 'pwsh');
  const client = proc(1100, SHELL, 'claude.exe', 'claude.exe');
  const info = { shell_pid: SHELL, foreground_processes: [{ pid: 1100 }] };
  const script = "trap{exit 1};$env:PSModulePath=$PSHOME+'/Modules';$env:PATH=$PSHOME;$ErrorActionPreference='SilentlyContinue';$parseScript={" +
    '$EncodedCommand = [Console]::In.ReadToEnd()\n' +
    '$Command = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($EncodedCommand))\n' +
    '[System.Management.Automation.Language.Parser]::ParseInput($Command,[ref]$tokens,[ref]$parseErrors)\n' +
    '};$realInput=[Console]::In;while($null -ne ($frame=$realInput.ReadLine())){' +
    '$part=$frame.Split(" ");[Console]::SetIn([IO.StringReader]::new($part[2]));$answer=-join(&$parseScript);' +
    '[Console]::Out.WriteLine($answer);[Console]::Out.Flush();$known=$count}';
  for (const name of ['pwsh.exe', 'powershell.exe']) {
    const workloads = (body, parent = 1100) => {
      const encoded = Buffer.from(body, 'utf16le').toString('base64');
      const worker = proc(1200, parent, name, `${name} -NoProfile -NonInteractive -NoLogo -EncodedCommand ${encoded}`);
      return inspectProcessTree(info, [shell, client, worker]).workloads.length;
    };
    assert.equal(workloads(script), 0);
    assert.equal(workloads('Get-ChildItem'), 1);
    assert.equal(workloads(script, SHELL), 1);
    assert.equal(workloads(script.replace('$answer=', 'Invoke-Expression $Command;$answer=')), 1);
  }
});
