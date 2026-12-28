// 一个面板下面的进程：哪些是客户端自己和随它退出的服务，哪些是还在跑的活。全仓只有这一份白名单，
// 关窗、接管、续窗、巡查和交接前的检查都用它。各家的进程长什么样写在适配器的 window.process 里：
//   exe        客户端本体的程序名
//   startedBy  面板前台是这个程序跑的启动脚本、本体挂在它下面时，它的程序名
//   scriptForwards  npm 装的入口脚本只是转手，下面还有真正的程序
//   helpers    它自带、随窗口退出的进程，[{ name, command }]，没写 command 的只看程序名
//   relaunches 它会原样再起一个自己接着跑（升级后），那一个子进程也是本体
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { agentList } from '../../src/agents/index.mjs';
import { ancestorsScript } from '../../scheduler/lib/whoami.mjs';
import { AGENTS, SETTINGS, WINDOW } from '../lib/settings.mjs';

const literal = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// PowerShell's output may garble non-ASCII folder names: those parts match by position only.
const folder = dir => path.resolve(dir).replaceAll('\\', '/').replace(/\/+$/, '').split('/')
  .map(part => /[^\x20-\x7e]/.test(part) ? '[^"/]+' : literal(part)).join('/');
// The manager's own MCP servers, started from the public scripts folder or from the install.
const nodeScript = file => new RegExp('^(?:"[^"]*node(?:\\.exe)?"|\\S*node(?:\\.exe)?)\\s+"?' + file + '"?\\s*$', 'i');
const ownServers = [
  folder(AGENTS) + '/bin/(?:(?:herdr|window)-dispatch|agent-control)\\.mjs',
  folder(path.join(WINDOW, '..', 'scheduler')) + '/(?:mcp|agent-control)\\.mjs',
].map(nodeScript);
// The server forks this for every window tool call and for the periodic report pickup.
const ownWorker = nodeScript(folder(WINDOW) + '/mcp/window-dispatch/worker\\.mjs');
// Other long-lived helpers this machine registers in window.json. An entry with `parent` only counts
// when the parent's command line matches too (a Windows venv launcher starting the base interpreter).
const extra = SETTINGS.helpers.map(({ command, parent }) => ({ command: new RegExp(command, 'i'), parent: parent && new RegExp(parent, 'i') }));
const slashed = proc => (proc?.CommandLine || '').replaceAll('\\', '/');

const isNode = (proc, pattern) => /^node\.exe$/i.test(proc?.Name) && pattern.test(slashed(proc));
const isOwnServer = proc => ownServers.some(pattern => isNode(proc, pattern));

export function isHelperServer(proc, parent, helpers = extra) {
  const command = slashed(proc);
  if (isOwnServer(proc)) return true;
  return helpers.some(helper => helper.command.test(command) && (!helper.parent || helper.parent.test(slashed(parent))));
}

// Win32_Process keeps a dead parent's PID, and Windows reuses PIDs. A process
// created before its recorded parent cannot be that parent's child (2026-12-11:
// a program from the day before hung under a reused MCP server PID and kept a
// finished pane "deferred" forever). Unparseable stamps skip the check.
export function creationMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (value && typeof value === 'object') return creationMs(value.value ?? value.DateTime);
  if (typeof value !== 'string') return NaN;
  const net = /^\/Date\((-?\d+)\)\/$/.exec(value);
  if (net) return Number(net[1]);
  const wmi = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{3})\d*([+-]\d{3})$/.exec(value);
  if (wmi) {
    const [, y, mo, d, h, mi, sec, ms, off] = wmi.map(Number);
    return Date.UTC(y, mo - 1, d, h, mi, sec, ms) - off * 60000;
  }
  return /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
}
export function parentOf(proc, byPid) {
  const parent = byPid.get(proc?.ParentProcessId);
  if (!parent) return null;
  const child = creationMs(proc.CreationDate), born = creationMs(parent.CreationDate);
  return Number.isFinite(child) && Number.isFinite(born) && born > child ? null : parent;
}

// 各家合在一起认，不只认这个窗口的那一家：一个面板下面可能又挂着别家的客户端。
const CLIENTS = agentList.filter(agent => agent.window?.process).map(agent => ({ id: agent.id, ...agent.window.process }));
const matchesClient = (client, proc) => client.exe.test(proc.Name) || (client.nodeScript && isNode(proc, client.nodeScript));
const isClientExe = proc => CLIENTS.some(client => matchesClient(client, proc));

// The gateway entry adds two layers: <client>.exe -> node launcher/entry.mjs -> the original client
// (which may itself start through <client>.cmd or an npm script).
const entryScript = new RegExp('^(?:"[^"]*node(?:\\.exe)?"|\\S*node(?:\\.exe)?)\\s+"?' +
  folder(path.join(WINDOW, '..', 'launcher')) + '/entry\\.mjs"?\\s+(' + CLIENTS.map(client => literal(client.id)).join('|') + ')(?:\\s|$)', 'i');
const wrapperShell = /^(?:cmd|pwsh|powershell|bash|sh)\.exe$/i;

// PIDs of the entry's layers, down to the client. Only the pane's own launch counts: nothing but
// shells above the entry, so an AI that the client starts itself stays a workload.
function entryLayers(processes, byPid, shell, roots) {
  const layers = new Set();
  // Each launch layer starts exactly one program: a second child means this is not that chain.
  const only = (parent, accepts) => {
    const found = processes.filter(p => !/^conhost\.exe$/i.test(p.Name) && parentOf(p, byPid) === parent);
    if (found.length !== 1 || !accepts(found[0])) return null;
    layers.add(found[0].ProcessId);
    return found[0];
  };
  const launchedByPane = entry => {
    if (!roots.has(entry.ProcessId) && !roots.has(entry.ParentProcessId)) return false;
    let above = parentOf(entry, byPid);
    for (let n = 0; above && n < 80; n++, above = parentOf(above, byPid)) {
      if (above.ProcessId === shell) return true;
      if (!wrapperShell.test(above.Name)) return false;
    }
    return false;
  };
  for (const node of processes) {
    if (!/^node\.exe$/i.test(node.Name)) continue;
    const client = entryScript.exec(slashed(node))?.[1].toLowerCase();
    const entry = client && parentOf(node, byPid);
    if (!entry || entry.Name.toLowerCase() !== client + '.exe' || !launchedByPane(entry)) continue;
    const isClient = p => p.Name.toLowerCase() === client + '.exe';
    const isScript = p => /^node\.exe$/i.test(p.Name) && /\/node_modules\/[^"]+\.[cm]?js(?:[" ]|$)/i.test(slashed(p));
    // cmd quoting puts ^ before spaces and quotes.
    const isShim = p => /^cmd\.exe$/i.test(p.Name) &&
      new RegExp('/' + client + '\\.(?:cmd|bat)(?:[" ]|$)', 'i').test((p.CommandLine || '').replaceAll('^', '').replaceAll('\\', '/'));
    layers.add(entry.ProcessId).add(node.ProcessId);
    const top = only(node, p => isClient(p) || isScript(p) || isShim(p));
    const next = top && isShim(top) ? only(top, p => isClient(p) || isScript(p)) : top;
    // Some npm scripts only forward to the native program.
    if (CLIENTS.find(({ id }) => id === client).scriptForwards && next && isScript(next)) only(next, isClient);
  }
  return layers;
}

// The argument after -Command, undoing the quoting Node applies when it starts a program on Windows.
// execFile keeps the bare program name; our script never has a backslash right before a quote.
const commandArgument = line => /^powershell\.exe -NoProfile -NonInteractive -Command "(.*)"$/s.exec(line || '')?.[1].replaceAll('\\"', '"');

// 派活服务起的工具进程，和它认主窗时查进程链的那一条。开过独立窗口的窗每几秒起一次，随服务退出。
// 用户让它开窗、关窗时用的也是这个 worker.mjs，命令行分不出来；那时这一轮没结束，另有「没结束」那一项拦着。
// 只认这两样：脚本全路径、查询原文和父进程都要对上，它们下面别的东西照算后台活。
function isDispatchChild(proc, byPid) {
  const worker = p => isNode(p, ownWorker) && isOwnServer(parentOf(p, byPid));
  if (worker(proc)) return true;
  const parent = parentOf(proc, byPid);
  return /^powershell\.exe$/i.test(proc.Name) && Boolean(parent) && (isOwnServer(parent) || worker(parent)) &&
    commandArgument(proc.CommandLine) === ancestorsScript(parent.ProcessId);
}

// 命令行拆成 [程序, 参数]。再起自己时程序路径带不带引号不一定一样（实测外面的带、里面的不带），没引号的到 .exe 为止
function commandParts(line) {
  const found = /^\s*(?:"([^"]*)"|(.+?\.exe(?=\s|$))|(\S+))(.*)$/is.exec(line || '');
  return found && [(found[1] ?? found[2] ?? found[3]).replaceAll('\\', '/').toLowerCase(), found[4].trim()];
}

// 客户端原样再起的自己（window.process.relaunches）：面板上的客户端直接起的、同一程序、参数相同的唯一子进程。
// 参数不同的同名进程（子代理、后台命令）不算。
function relaunched(processes, byPid, clients) {
  const found = new Set();
  for (const pid of clients) {
    const parent = byPid.get(pid), own = commandParts(parent?.CommandLine);
    if (!own || !CLIENTS.some(client => client.relaunches && client.exe.test(parent.Name))) continue;
    const same = processes.filter(p => parentOf(p, byPid) === parent && p.Name.toLowerCase() === parent.Name.toLowerCase() &&
      commandParts(p.CommandLine)?.every((part, i) => part === own[i]));
    if (same.length === 1) found.add(same[0].ProcessId);
  }
  return found;
}

function branch(pid, byPid, shell) {
    const chain = [];
    for (let n = 0; pid && n < 80; n++) {
      const p = byPid.get(pid);
      if (!p || chain.includes(p)) return [];
      chain.push(p);
      if (pid === shell) return chain;
      pid = parentOf(p, byPid)?.ProcessId;
    }
    return [];
}

/** 面板的命令行下面，这一家客户端的进程（面板直接起的、经启动脚本或入口起的都算）。 */
export function clientProcesses(info, processes, id) {
  const shell = info?.shell_pid, own = CLIENTS.find(client => client.id === id);
  if (!own || !Number.isSafeInteger(shell) || shell <= 0) return [];
  const byPid = new Map(processes.map(p => [p.ProcessId, p]));
  return processes.filter(p => matchesClient(own, p) && p.ProcessId !== shell && branch(p.ProcessId, byPid, shell).length);
}

// 仅核验面板前台这一条启动链。客户端后代里的用户任务仍逐个走白名单。
export function foregroundClient(info, processes, id) {
  const shell = info?.shell_pid, front = info?.foreground_processes;
  const fail = reason => ({ reason });
  if (!Number.isSafeInteger(shell) || shell <= 0 || !front?.length) return fail('缺少面板 shell 或前台进程');
  if (!processes?.length) return fail('读不到面板进程树');
  const byPid = new Map(processes.map(p => [p.ProcessId, p]));
  const ids = new Set(front.map(p => p.pid));
  if (front.some(p => p.pid === shell || !branch(p.pid, byPid, shell).length))
    return fail('前台进程不在本面板 shell 下');
  const client = CLIENTS.find(c => c.id === id);
  const candidates = clientProcesses(info, processes, id)
    .filter(p => !isClientHelper(client, p, byPid));
  if (!candidates.length) return fail('本面板下找不到客户端进程');
  const interactive = client.interactive ? candidates.filter(p => {
    const args = processArgs(p);
    return args && client.interactive(args);
  }) : candidates;
  if (!interactive.length) return fail('只有 app-server 或非交互进程，或命令行无法核验');
  if (interactive.length !== 1) return { ...fail('本面板下有多个交互客户端进程'), ambiguous: true };
  const proc = interactive[0], chain = branch(proc.ProcessId, byPid, shell);
  const at = chain.findIndex(p => ids.has(p.ProcessId));
  if (at < 0) return fail('交互进程不属于本面板前台进程树');
  const direct = front.find(p => p.pid === proc.ProcessId);
  if (direct && client.interactive && Array.isArray(direct.argv) && !client.interactive(direct.argv.slice(1)))
    return fail('前台命令行显示为非交互进程');
  const layers = chain.slice(1, at + 1);
  const gateway = layers.length ? entryLayers(processes, byPid, shell, new Set(chain.map(p => p.ProcessId))) : new Set();
  for (const layer of layers) {
    if (gateway.has(layer.ProcessId)) continue;
    if (client.forwardingScript && isNode(layer, client.forwardingScript)) continue;
    if (wrapperShell.test(layer.Name) && new RegExp('(?:^|[/ "])' + literal(id) + '\\.(?:cmd|bat|ps1)(?:[" ]|$)', 'i').test(slashed(layer))) continue;
    return fail('前台到客户端之间有未核验的启动进程');
  }
  return { proc, layers };
}

// 启动参数只认完整的引号分组。命令行缺失或截断时不猜。
export function processArgs(proc) {
  const parts = commandParts(proc?.CommandLine);
  if (!parts) return null;
  const tokens = [];
  const pattern = /\s*(?:"((?:\\.|[^"\\])*)"|([^\s"]+))(?=\s|$)/gy;
  while (pattern.lastIndex < parts[1].length) {
    const match = pattern.exec(parts[1]);
    if (!match) return null;
    tokens.push(match[1] ?? match[2]);
  }
  return tokens;
}

// 同名助手必须是这家客户端的直接子进程，父子关系也要通过 PID 复用检查。
function isClientHelper(client, proc, byPid) {
  if (!client.helpers?.some(({ name, command }) => name.test(proc.Name) && (!command || (typeof command === 'function' ? command(slashed(proc)) : command.test(slashed(proc))))))
    return false;
  const parent = parentOf(proc, byPid);
  return Boolean(parent && matchesClient(client, parent));
}

// 白名单：客户端本体，和由它拉起、随窗口退出的服务。后代不跟着放行，各自再判。
export function isInfrastructure(proc, byPid, foreground) {
  const parent = byPid.get(proc.ParentProcessId);
  const command = slashed(proc);
  if (/^conhost\.exe$/i.test(proc.Name)) return true;
  for (const client of CLIENTS) {
    // 只认本面板前台的启动脚本直接起的那一个，范围不扩大到它的后代（后代仍走下面各条命令行白名单）
    if (client.startedBy && matchesClient(client, proc) && foreground.includes(proc.ParentProcessId) && client.startedBy.test(parent?.Name)) return true;
    if (isClientHelper(client, proc, byPid)) return true;
  }
  if (/\.agents\/(?:mcp\/|bin\/(?:rea\.mjs[" ]+mcp\b|[^/" ]*statusline))/i.test(command)) return true;
  if (isHelperServer(proc, parent)) return true;
  if (isDispatchChild(proc, byPid)) return true;
  // claude-mem 的 MCP 服务装在 .agents 之外，不在上面那条路径白名单里。接了它的话每个窗口都挂着一个，关窗一律卡在
  // 「有后台任务或进程无法确认」（2026-12-18 实测）。它随窗口一起退出，不是工作负载。
  if (/\bnode(?:\.exe)?[" ]/i.test(command) &&
      /\/claude-mem\/mcp-server\.mjs(?:[" ]|$)/i.test(command)) return true;
  if (/\s-m\s+wechat_mcp(?:\s|$)/i.test(command)) return true;
  // cua_driver 的桌面 MCP 服务也装在 .agents 之外（<安装处>/cua-driver/<版本>/cua-driver.exe
  // mcp --direct），由客户端以 stdio 拉起、随窗口退出。不放行就每个接了它的窗口都卡在
  // 「有后台任务或进程无法确认」，接管和关窗都做不了（2026-12-22 实测，挡住过一次接管）。
  // 卡全路径、参数和父进程，同程序的别的子命令照旧拦住。
  if (/^cua-driver\.exe$/i.test(proc.Name) &&
      /^"?[^"]*\/cua-driver\/[^/"]+\/cua-driver\.exe"?\s+mcp\s+--direct\s*$/i.test(command) &&
      parent && isClientExe(parent)) return true;
  // bin/rea.mjs mcp 会再起一个装好的 REA 本体
  const reaServer = /\.agents\/packages\/rea\/[^/]+\/[^"]*rea\.mjs(?:[" ]|$)/i;
  return /\bnode(?:\.exe)?[" ]/i.test(command) && reaServer.test(command) && /\.agents\/bin\/rea\.mjs\b/i.test(slashed(parent));
}

// 本进程、它的祖先和它起的进程。窗口关自己时，正在跑的这次工具调用不算后台活。
export function ownProcesses(processes, pid = process.pid) {
  const byPid = new Map(processes.map(p => [p.ProcessId, p]));
  const own = new Set();
  for (let p = byPid.get(pid), n = 0; p && n < 80 && !own.has(p.ProcessId); n++, p = parentOf(p, byPid)) own.add(p.ProcessId);
  const below = new Set([pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of processes) {
      if (!below.has(p.ProcessId) && below.has(parentOf(p, byPid)?.ProcessId)) { below.add(p.ProcessId); own.add(p.ProcessId); grew = true; }
    }
  }
  return own;
}

// Only exact, positively identified infrastructure is ignored. Unknown native
// clients, descendants or unobservable process roots keep the pane open.
export function inspectProcessTree(info, processes, { skip = new Set() } = {}) {
  const shell = info?.shell_pid;
  const foreground = (info?.foreground_processes || []).map(p => p.pid);
  if (!Number.isInteger(shell) || shell <= 0 || !foreground.length ||
      foreground.some(pid => !Number.isInteger(pid) || pid <= 0 || pid === shell)) return null;
  const byPid = new Map(processes.map(p => [p.ProcessId, p]));
  const chains = foreground.map(pid => branch(pid, byPid, shell));
  if (chains.some(chain => !chain.length) || !byPid.get(shell)?.CreationDate) return null;
  const roots = new Set(chains.flat().map(p => p.ProcessId));
  const workloads = [];
  const viaEntry = entryLayers(processes, byPid, shell, roots);
  // cmd → npm 脚本 → 客户端，或 cmd 直接起原生程序。只放行核实的那一条链。
  const wrapped = foreground.some(pid => wrapperShell.test(byPid.get(pid)?.Name));
  for (const client of wrapped ? CLIENTS : []) {
    const { proc, layers } = foregroundClient(info, processes, client.id);
    if (!proc || !layers.length) continue;
    for (const p of [proc, ...layers]) viaEntry.add(p.ProcessId);
  }
  const again = relaunched(processes, byPid, [...roots, ...viaEntry]);
  const held = new Map(); // 算在跑的活：进程 → 记进清单的那一项
  for (const proc of processes) {
    if (roots.has(proc.ProcessId) || viaEntry.has(proc.ProcessId) || again.has(proc.ProcessId) || skip.has(proc.ProcessId) || !branch(proc.ProcessId, byPid, shell).length) continue;
    if (isInfrastructure(proc, byPid, foreground)) continue;
    if (!proc.CreationDate) return null;
    // unreadable：命令行读不到所以认不出，和「认出来是别的进程」分开记
    const item = {pid:proc.ProcessId,created:proc.CreationDate,name:proc.Name,...(proc.CommandLine === null && {unreadable:true})};
    workloads.push(item);
    held.set(proc, item);
  }
  // top：它往上最靠外的那个也算在跑的活，一棵进程树记到一处。中间隔着常驻服务也接着往上找。
  for (const [proc, item] of held) {
    for (let p = parentOf(proc, byPid), n = 0; p && n < 80; n++, p = parentOf(p, byPid)) {
      const above = held.get(p);
      if (above) item.top = {pid:above.pid,created:above.created};
    }
  }
  if (chains.flat().some(p => !p.CreationDate)) return null;
  return {roots:[...roots].sort((a, b) => a - b).map(pid => [pid, byPid.get(pid).CreationDate]),workloads};
}
export function idleProcessTree(info, processes) {
  const snapshot=inspectProcessTree(info,processes);
  return snapshot && !snapshot.workloads.length ? snapshot.roots : null;
}

// 普通权限的进程（调度起的窗口巡查）读不到管理员进程的 CommandLine，白名单会把窗口自带的 MCP 服务
// 全认成后台进程（2026-12-23 实测）。缺的那些用「受限查询」权限再读一次，拿到的是同一条命令行。
// 读不到的仍然留空，照旧按认不出处理。
export const PROCESS_LIST = `$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}
$list = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate)
$blank = @($list | Where-Object { -not $_.CommandLine -and $_.ProcessId -gt 4 })
if ($blank.Count) {
  try {
    Add-Type -Namespace HerdrWindow -Name Native -MemberDefinition @'
[DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
[DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr handle, int infoClass, IntPtr buffer, int length, out int needed);
public static string CommandLine(uint pid) {
  IntPtr handle = OpenProcess(0x1000, false, pid);
  if (handle == IntPtr.Zero) return null;
  IntPtr buffer = Marshal.AllocHGlobal(0x10040);
  try {
    int needed;
    if (NtQueryInformationProcess(handle, 60, buffer, 0x10040, out needed) != 0) return null;
    return Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), (ushort)Marshal.ReadInt16(buffer) / 2);
  } finally { Marshal.FreeHGlobal(buffer); CloseHandle(handle); }
}
'@
    foreach ($p in $blank) { $p.CommandLine = [HerdrWindow.Native]::CommandLine($p.ProcessId) }
  } catch {}
}
$list | ConvertTo-Json -Compress`;

// 单窗检查仍从同一次系统快照取全部父子关系。只对目标树补读命令行和序列化，
// 包含分离的共享服务端。这里只按 PID 多取，启动时间和父链仍由 inspectProcessTree 核。
export function processQuery(roots) {
  if (!roots?.length || !roots.every(pid => Number.isSafeInteger(pid) && pid > 0)) return PROCESS_LIST;
  const scope = `$children = @{}
foreach ($p in $list) {
  $parent = [int]$p.ParentProcessId
  if (!$children.ContainsKey($parent)) { $children[$parent] = [Collections.ArrayList]::new() }
  [void]$children[$parent].Add([int]$p.ProcessId)
}
$seen = @{}
$queue = [Collections.Queue]::new()
foreach ($id in @(${roots.join(',')})) { $queue.Enqueue([int]$id) }
while ($queue.Count) {
  $id = $queue.Dequeue()
  if ($seen.ContainsKey($id)) { continue }
  $seen[$id] = $true
  foreach ($child in $children[$id]) { $queue.Enqueue($child) }
}
$list = @(foreach ($p in $list) { if ($seen.ContainsKey([int]$p.ProcessId)) { $p } })
`;
  return PROCESS_LIST.replace('$blank =', () => scope + '$blank =').replace('$list | ConvertTo-Json', 'ConvertTo-Json -InputObject $list');
}

export function windowsProcessTree(roots) {
  if (process.platform !== 'win32') return null;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', processQuery(roots)],
    { encoding: 'utf8', windowsHide: true, timeout: 6000, maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const processes = JSON.parse(r.stdout);
  return Array.isArray(processes) && processes.length ? processes : null;
}

// 收空窗用的严格版：前台恰好一个，就是 PowerShell 自己，下面什么进程都没有（conhost 也不行）。
export function emptyShell(info, processes) {
  const front = info?.foreground_processes, shell = info?.shell_pid;
  if (!Number.isSafeInteger(shell) || front?.length !== 1 || front[0].pid !== shell || !/^p(?:wsh|owershell)\.exe$/i.test(front[0].name)) return null;
  return { roots: [shell], workloads: processes.filter(p => p.ParentProcessId === shell).map(p => ({ pid: p.ProcessId, name: p.Name })) };
}

// 只剩命令行的面板：前台都是 shell 自己。它下面除了 conhost 还有什么，都算在跑的活。
export function shellProcesses(info, processes) {
  const shell = info?.shell_pid;
  const foreground = (info?.foreground_processes || []).map(p => p.pid);
  if (!Number.isInteger(shell) || shell <= 0 || !foreground.length || foreground.some(pid => pid !== shell)) return null;
  const byPid = new Map(processes.map(p => [p.ProcessId, p]));
  const root = byPid.get(shell);
  if (!root?.CreationDate) return null;
  const below = new Set([shell]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of processes) {
      if (!below.has(p.ProcessId) && below.has(parentOf(p, byPid)?.ProcessId)) { below.add(p.ProcessId); grew = true; }
    }
  }
  below.delete(shell);
  const workloads = [...below].map(pid => byPid.get(pid)).filter(p => !/^conhost\.exe$/i.test(p.Name || ''));
  return { roots: [[shell, root.CreationDate]], workloads: workloads.map(p => ({ pid: p.ProcessId, name: p.Name })) };
}
export function bareShellTree(info, processes) {
  const found = shellProcesses(info, processes);
  return found && !found.workloads.length ? found.roots : null;
}
