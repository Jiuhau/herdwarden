// 从安装目录跑着的进程：各是什么、属于哪个窗口或后台任务、是不是旧版、怎么换新。只看不动。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AI_PROCESS, agentList } from '../../src/agents/index.mjs';
import { pipeName } from '../../src/gateway.mjs';
import { refuseReal } from '../../src/write-guard.mjs';
import { powershell } from './powershell.mjs';

// 以管理员身份开的窗口里，进程的命令行用普通权限从 WMI 查是空的，会被当成没人在用。这个系统接口只要最低的查询权限，查得到
const COMMAND_LINE = String.raw`using System;using System.Runtime.InteropServices;public static class HmProcess{
[DllImport("kernel32")]static extern IntPtr OpenProcess(int access,bool inherit,int pid);[DllImport("kernel32")]static extern bool CloseHandle(IntPtr h);
[DllImport("ntdll")]static extern int NtQueryInformationProcess(IntPtr h,int what,IntPtr data,int size,out int need);
public static string Command(int pid){IntPtr h=OpenProcess(0x1000,false,pid);if(h==IntPtr.Zero)return "";IntPtr data=IntPtr.Zero;
try{int size;NtQueryInformationProcess(h,60,IntPtr.Zero,0,out size);if(size<=0)return "";data=Marshal.AllocHGlobal(size);
if(NtQueryInformationProcess(h,60,data,size,out size)!=0)return "";return Marshal.PtrToStringUni(Marshal.ReadIntPtr(data,IntPtr.Size),(ushort)Marshal.ReadInt16(data)/2);}
finally{if(data!=IntPtr.Zero)Marshal.FreeHGlobal(data);CloseHandle(h);}}}`;

/** 全部进程：[{ pid, parent, name, command, at }]，at 是启动时间（毫秒）。查不出来就抛错，不当作没有。 */
export function listProcesses() {
  const script = `$all=@(Get-CimInstance Win32_Process|%{[pscustomobject]@{pid=$_.ProcessId;parent=$_.ParentProcessId;name=$_.Name;command=[string]$_.CommandLine;at=$(if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0})}})
$hidden=@($all|?{!$_.command -and $_.pid -gt 4});if($hidden.Count){Add-Type $env:HM_SOURCE;$hidden|%{$_.command=[HmProcess]::Command($_.pid)}}
ConvertTo-Json -Compress $all`;
  try { return JSON.parse(powershell(script, { HM_SOURCE: COMMAND_LINE })); }
  catch { throw new Error('查不到正在跑的进程，没有动'); }
}

const words = (command) => (command.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((x) => x.replaceAll('"', ''));
const tidy = (file) => file.replaceAll('/', '\\').toLowerCase();
/** 跑的是哪个文件：程序自己，或解释器后面第一个不是开关的参数。命令行里只是提到的不算。 */
function subject(command) {
  const [program = '', ...rest] = words(command);
  return /(?:^|\\)(?:node|pythonw?)(?:\.exe)?$/i.test(program.replaceAll('/', '\\')) ? { file: rest.find((x) => !x.startsWith('-')) ?? '', rest } : { file: program, rest };
}

// stoppable：卸载时由管家自己停；其余的要用户关窗口或等任务结束
const KINDS = [
  { kind: 'tool', at: /^scheduler\\(?:agent-control|mcp)\.mjs$/, what: '派活工具' },
  { kind: 'scheduler', at: /^scheduler\\cli\.mjs$/, word: 'serve', what: '后台调度', stoppable: true },
  { kind: 'guard', at: /^scheduler\\cli\.mjs$/, word: 'guard', what: '后台调度的守护', stoppable: true },
  { kind: 'runtime', at: /^scheduler\\(?:runtime\.mjs|native\\jobhost\.py)$/, what: '后台派活的底座', stoppable: true },
  { kind: 'task', at: /^scheduler\\native\\agentjob\.py$/, what: '后台任务' },
  { kind: 'gateway', at: /^bin\\herdr-gateway(?:d)?\.mjs$/, what: '网关', stoppable: true },
  { kind: 'page', at: /^console-plugin\\app\\server\.mjs$/, word: 'serve', what: '中控台页面接口', stoppable: true },
  { kind: 'entry', at: /^(?:build\\entry\\[^\\]+\.exe|launcher\\entry\.mjs)$/, what: '网关入口开的 AI' },
  // 0.1.0.27x 的 CPU 记录留下的常驻采样进程。那个模块已经删了，页面接口被强行结束时它会变成孤儿一直跑，换新时顺手收掉
  { kind: 'sampler', at: /^src\\cpu-sampler\.py$/, what: 'CPU 采样（已删掉的旧模块留下的）', stoppable: true },
];
const MANUAL_PAGE = /[\\/]app[\\/]server\.mjs$/i;
/** 以前单独拷进中控台插件目录的那种接口：它旁边的 manager.json 记着用的是哪份管家。 */
function manualPage(file, install) {
  if (!MANUAL_PAGE.test(file)) return false;
  try { return tidy(path.resolve(JSON.parse(fs.readFileSync(path.join(file, '..', '..', 'manager.json'), 'utf8').replace(/^\uFEFF/, '')).manager)) === tidy(path.resolve(install)); } catch { return false; }
}

/** 和这份安装有关的进程，带上 kind、what、stoppable。 */
export function ownProcesses(all, install) {
  const root = tidy(path.resolve(install)) + '\\', out = [];
  for (const p of all) {
    if (p.pid === process.pid) continue;
    const { file, rest } = subject(p.command), full = tidy(file);
    if (rest.includes('serve') && !full.startsWith(root) && manualPage(file, install)) { out.push({ ...p, kind: 'page', what: '中控台页面接口（手工放的旧插件）', stoppable: true, manual: true }); continue; }
    if (!full.startsWith(root)) continue;
    const at = full.slice(root.length), hit = KINDS.find((k) => k.at.test(at) && (!k.word || rest.includes(k.word)));
    // 看护进程的命令行里写着它管的是哪个 Herdr
    const upstream = hit?.kind === 'gateway' && rest.includes('supervise') ? rest[rest.indexOf('--upstream') + 1] : undefined;
    if (hit) out.push({ ...p, kind: hit.kind, what: hit.what, stoppable: Boolean(hit.stoppable), ...(upstream && { upstream }) });
    else out.push({ ...p, kind: 'other', what: `管家的 ${at.replaceAll('\\', '/')}`, stoppable: false });
  }
  return out;
}

/**
 * 结束一个从这份安装起的进程。动手前重新查一遍：进程号还是同一个进程、还在跑这份安装里的程序才结束，不是就当它已经没了。
 * list 是查进程的函数。
 */
export function endProcess(p, install, list = listProcesses) {
  refuseReal('要结束的进程所在的安装', install);
  const now = ownProcesses(list(), install).find((x) => x.pid === p.pid && x.at === p.at && x.kind === p.kind);
  if (!now || now.manual) return false;
  try { process.kill(p.pid); } catch (e) {
    if (e.code !== 'ESRCH') throw new Error(`结束不了${describe(p)}（${e.code}）。${e.code === 'EPERM' ? '它是以管理员身份开的，用管理员身份的终端再运行一次' : '关掉那个窗口再运行一次'}`);
  }
  return true;
}

/** 自己到最上面的一串进程。进程号会被重用：父进程比它还晚启动的不算。 */
export function ancestry(p, all) {
  const byPid = new Map(all.map((x) => [x.pid, x])), chain = [p];
  for (let next = byPid.get(p.parent); next && next.at <= chain.at(-1).at && !chain.includes(next); next = byPid.get(next.parent)) chain.push(next);
  return chain;
}

/** 直接问 Herdr 一句，不起它的程序：没开着的话，起程序会另开一个服务。问不到返回 null。 */
export function askHerdr(upstream, method, params = {}, timeout = 3000) {
  return new Promise((resolve) => {
    let text = '';
    const s = net.connect(pipeName(upstream), () => s.write(JSON.stringify({ id: 'herdwarden', method, params }) + '\n'));
    s.setTimeout(timeout, () => s.destroy());
    s.on('data', (d) => { text += d; }).on('error', () => {});
    s.on('close', () => { try { resolve(JSON.parse(text).result ?? null); } catch { resolve(null); } });
  });
}

/** 每个面板下的进程号 → { pane, name }。 */
async function panePids(upstreams, ask) {
  const found = new Map();
  for (const upstream of upstreams) {
    const [panes, tabs] = [(await ask(upstream, 'pane.list'))?.panes, (await ask(upstream, 'tab.list'))?.tabs];
    const label = new Map((tabs ?? []).map((t) => [t.tab_id, t.label]));
    for (const pane of panes ?? []) {
      const info = (await ask(upstream, 'pane.process_info', { pane_id: pane.pane_id }))?.process_info;
      const where = { pane: pane.pane_id, name: label.get(pane.tab_id) || pane.terminal_title_stripped || pane.pane_id };
      for (const pid of [info?.shell_pid, ...(info?.foreground_processes ?? []).map((x) => x.pid)]) if (pid) found.set(pid, where);
    }
  }
  return found;
}

/**
 * 只读查一次任务库，不在旁边留东西。直接只读打开时，SQLite 会建 -wal、-shm 两个附属文件：
 * 两个都在（调度开着）才直接开；都不在就按「没人在写」读；只剩 -wal（没正常退出），搬到临时目录里读。
 */
async function queryTasks(db, sql) {
  const { DatabaseSync } = await import('node:sqlite'), beside = ['-wal', '-shm'].map((x) => fs.statSync(db + x, { throwIfNoEntry: false }));
  let copy = null, open = null;
  try {
    if (beside[0]?.size && !beside[1]) {
      copy = fs.mkdtempSync(path.join(os.tmpdir(), 'herdwarden-db-'));
      for (const x of ['', '-wal']) fs.copyFileSync(db + x, path.join(copy, 'tasks' + x));
    }
    const at = copy ? path.join(copy, 'tasks') : db;
    open = new DatabaseSync(copy || beside.every(Boolean) ? at : `${pathToFileURL(at).href}?immutable=1`, { readOnly: true });
    return open.prepare(sql).all();
  } finally { open?.close(); if (copy) fs.rmSync(copy, { recursive: true, force: true }); }
}

/** 任务库里的启动时间是 Windows 的 FILETIME（1601 年起，每单位 100 纳秒），换成毫秒。看不懂的和谁都对不上。 */
const startedMs = (value) => { try { return Number(BigInt(value) / 10_000n) - 11_644_473_600_000; } catch { return NaN; } };

/**
 * 查一个进程是哪个后台任务的外壳：{ name, idle }，不是返回 undefined。idle 是任务已经做完，进程只是留着等续接。
 * 进程号会被别的程序重用，所以启动时间也要对上。库读不了就当都不认识：不认识的按占用处理。
 */
async function taskShells(db) {
  if (!db || !fs.existsSync(db)) return () => undefined;
  try {
    const rows = (await queryTasks(db, `SELECT p.pid, p.started_at AS started, t.name, EXISTS(SELECT 1 FROM runs r WHERE r.task = t.id) AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.task = t.id AND (r.ended_at IS NULL OR r.retry_at IS NOT NULL)) AS idle
      FROM processes p JOIN tasks t ON t.id = p.task`)).map((row) => ({ pid: Number(row.pid), at: startedMs(row.started), name: row.name, idle: Boolean(row.idle) }));
    return (p) => rows.find((row) => row.pid === p.pid && Math.abs(row.at - p.at) <= 1);
  } catch { return () => undefined; }
}

// 共享服务脱离面板进程树，按本机监听地址找回连接它的前台客户端。
function sharedPanes(all, panes) {
  const clients = new Map(), servers = new Map();
  const adapters = agentList.filter((agent) => agent.sharedEndpoint);
  for (const process of all) {
    const agent = adapters.find((a) => a.window.process.exe.test(process.name));
    if (!agent) continue;
    const link = agent.sharedEndpoint(words(process.command).slice(1));
    if (!link) continue;
    if (link.server) {
      servers.set(process.pid, link.endpoint);
      continue;
    }
    const pane = ancestry(process, all).map((p) => panes.get(p.pid)).find(Boolean);
    if (!pane) continue;
    const connected = clients.get(link.endpoint) ?? new Set();
    connected.add(pane);
    clients.set(link.endpoint, connected);
  }
  return new Map([...servers].map(([pid, endpoint]) => [pid, clients.get(endpoint)]));
}

/** 给每个进程写上属于谁：owner 是给人看的话，background 表示它是某个后台任务的一部分，idle 表示那个任务已经做完。 */
export async function withOwners(own, all, { upstreams = [], db = null, ask = askHerdr } = {}) {
  const wanted = own.filter((p) => !p.stoppable);
  if (!wanted.length) return own;
  const panes = await panePids(upstreams, ask), taskOf = await taskShells(db);
  const shared = sharedPanes(all, panes);
  const shells = new Set(own.filter((p) => p.kind === 'task').map((p) => p.pid)); // 只认这份安装自己起的任务外壳
  return own.map((p) => {
    if (p.stoppable) return p;
    const chain = ancestry(p, all);
    const shell = chain.find(taskOf) ?? chain.find((x) => shells.has(x.pid));
    if (shell) {
      const task = taskOf(shell);
      return { ...p, background: true, idle: Boolean(task?.idle), owner: task ? `后台任务「${task.name}」${task.idle ? '（已做完，留着等续接）' : ''}` : '一个后台任务' };
    }
    const connected = chain.map((x) => shared.get(x.pid)).find(Boolean);
    if (connected?.size > 1) {
      const names = [...connected].map((x) => `「${x.name}」（${x.pane}）`).join('、');
      return { ...p, owner: `共享服务（连接窗口 ${names}，归属不唯一）` };
    }
    const pane = connected?.values().next().value ?? chain.map((x) => panes.get(x.pid)).find(Boolean);
    if (pane) return { ...p, pane: pane.pane, owner: `窗口「${pane.name}」（${pane.pane}）` };
    const ai = chain.slice(1).find((x) => AI_PROCESS.test(x.name)) ?? chain[1];
    return { ...p, owner: ai ? `${ai.name}（进程 ${ai.pid}，不在 Herdr 窗口里）` : '不知道是谁开的' };
  });
}

export const describe = (p) => `进程 ${p.pid}：${p.owner && p.kind !== 'task' ? `${p.owner}里的${p.what}` : p.kind === 'task' ? p.owner ?? p.what : p.what}`;

/** 旧版还在跑的，每条带怎么换新。网关另算（它自己带版本，见 src/supervisor.mjs）。since 是这一版换上去的时间。 */
export function oldProcesses(own, since, install) {
  const node = (file, ...args) => `node "${path.join(install, ...file.split('/'))}" ${args.join(' ')}`.trimEnd();
  return own.filter((p) => p.at && p.at < since).flatMap((p) => {
    if (p.kind === 'tool') return p.background ? [{ ...p, minor: true, how: '任务结束就没了，不用管' }]
      // 在 Herdr 窗口里的能替用户敲，不在的只能自己来
      : [{ ...p, how: p.pane ? `跑 ${node('scripts/reconnect.mjs')}，Claude 窗口空下来会替你重连；别家关掉窗口重开` : '在这个窗口里重连 agent_control（Claude 用 /mcp），或关掉窗口重开' }];
    if (p.kind === 'scheduler') return [{ ...p, how: `先看 ${node('scheduler/cli.mjs', 'restart', '--plan')}，说能重启就去掉 --plan 再跑一次，在跑的任务不停` }];
    if (p.kind === 'guard') return [{ ...p, minor: true, how: '它只管拉起调度，不急。哪天要停底座时，停掉再用计划任务启动就换了' }];
    if (p.kind === 'page') return [{ ...p, how: p.manual ? '先移掉手工放的旧插件，再在中控台的插件页选安装包' : `${node('console-plugin/entry.mjs', 'stop')}，中控台开着时会自己拉起新的` }];
    return []; // 底座的文件换了会拒绝安装，跑着的一定不旧；任务外壳同理
  });
}

/** 用顿号连成几行，每行不超过 size 个字。中控台一行只显示 300 字。 */
export function fold(items, size = 280) {
  const out = [];
  for (const item of items) {
    if (out.length && (out.at(-1) + '、' + item).length <= size) out[out.length - 1] += '、' + item;
    else out.push(item);
  }
  return out;
}

/** 旧版还在跑的，按「怎么换新」归成几条。中控台最多显示 10 条、每条 300 字，装不下就再起一条。 */
export function renewSteps(old) {
  const out = [];
  for (const [how, list] of Object.entries(Object.groupBy(old, (p) => p.how))) {
    let line = '';
    for (const p of list) {
      const one = describe(p);
      if (line && (line + '、' + one + how).length > 270) { out.push(`${line}还是旧版。${how}`); line = ''; }
      line += (line ? '、' : '') + one;
    }
    out.push(`${line}还是旧版。${how}`);
  }
  return out;
}
