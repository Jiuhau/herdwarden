#!/usr/bin/env node
// 登录 Windows 后自动启动调度程序：装、卸、看状态。不加 --apply 只说会做什么。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { parseArgs } from 'node:util';
import { PYTHON } from './lib/host.mjs';
import { WindowNotifier } from './lib/notify.mjs';
import { loadSettings } from './lib/settings.mjs';

const HELP = `用法：node scheduler/autostart.mjs <命令>
  status                看装没装
  install [--apply]     登录时自动启动，失败会隔一会儿再试
  uninstall [--apply]   去掉自动启动，不影响正在跑的`;
export const TASK = 'Agent-Scheduler-Autostart', MARK = 'Agent 中控台后台调度程序：登录时启动';
const CLI = path.join(import.meta.dirname, 'cli.mjs'), PYTHONW = path.join(path.dirname(PYTHON), 'pythonw.exe');

const powershell = (script, env = {}) => new Promise((ok, no) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference="Stop";[Console]::OutputEncoding=[Text.Encoding]::UTF8;' + script + ';exit 0'],
  { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, ...env } }, (e, out, err) => e ? no(new Error((err || e.message).trim())) : ok(out.trim())));
const READ = `$t=Get-ScheduledTask -TaskName $env:AT_NAME -ErrorAction SilentlyContinue;if($t){[pscustomobject]@{description=$t.Description;state=[string]$t.State;execute=$t.Actions[0].Execute;arguments=$t.Actions[0].Arguments;triggers=@($t.Triggers|Where-Object{$_}).Count}|ConvertTo-Json -Compress}`;
export async function status(name = TASK) { const out = await powershell(READ, { AT_NAME: name }); return out ? JSON.parse(out) : null; }
export const plan = (name = TASK, settingsFile) => ({ name, execute: PYTHONW, arguments: [path.join(import.meta.dirname, 'native', 'autostart.pyw'), process.execPath, ...(settingsFile ? [settingsFile] : [])].map((x) => `"${x}"`).join(' ') });
const foreign = (now, name) => { if (now && now.description !== MARK) throw new Error(`已有同名的计划任务 ${name}，不是这里装的，没动它`); };

// trigger 为假只登记不触发，给测试用
export async function install({ name = TASK, settingsFile, trigger = true, dir = import.meta.dirname } = {}) {
  if (trigger && /[\\/]\.worktrees[\\/]/.test(dir)) throw new Error('要从合并后的主目录装，不能从工作树装');
  const p = plan(name, settingsFile); foreign(await status(name), name);
  for (const f of [p.execute, process.execPath]) if (!fs.existsSync(f)) throw new Error('找不到 ' + f);
  // 调度、守护和底座保持正常档，免得忙时接口超时；后台任务及其子进程在 native/agentjob.py 里降为低于正常
  await powershell(`$u=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$s=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Priority 5
$x=@{TaskName=$env:AT_NAME;Description=$env:AT_MARK;Action=(New-ScheduledTaskAction -Execute $env:AT_EXE -Argument $env:AT_ARGS);Settings=$s;Principal=(New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited)}
if($env:AT_TRIGGER){$x.Trigger=New-ScheduledTaskTrigger -AtLogOn -User $u}
Register-ScheduledTask @x -Force|Out-Null`, { AT_NAME: name, AT_MARK: MARK, AT_EXE: p.execute, AT_ARGS: p.arguments, AT_TRIGGER: trigger ? '1' : '' });
  const now = await status(name);
  if (now?.arguments !== p.arguments || now.triggers !== Number(trigger)) throw new Error('装完读回来对不上：' + JSON.stringify(now));
  return now;
}
export async function uninstall({ name = TASK } = {}) {
  const now = await status(name); foreign(now, name);
  if (!now) return { removed: false };
  await powershell('Unregister-ScheduledTask -TaskName $env:AT_NAME -Confirm:$false', { AT_NAME: name });
  if (await status(name)) throw new Error('没去掉');
  return { removed: true };
}

// 登录后跑这个。开机时磁盘和网络可能还没好，多试几次；都不行就弹一次通知
export async function run(s, { delays = s.autostartDelaysMs, notifier = s.notifyModule ? new WindowNotifier(s.notifyModule) : null } = {}) {
  const file = path.join(s.data, 'logs', 'autostart.log'); fs.mkdirSync(path.dirname(file), { recursive: true });
  const log = (m) => fs.appendFileSync(file, `${new Date().toLocaleString('zh-CN', { hour12: false })} ${m}\n`);
  let why = '';
  for (const [i, ms] of delays.entries()) {
    if (ms) await new Promise((r) => setTimeout(r, ms));
    const r = await new Promise((ok) => execFile(process.execPath, ['--no-warnings', CLI, 'start'], { encoding: 'utf8', windowsHide: true, timeout: 180_000 }, (e, out, err) => ok({ ok: !e, text: (out + err).trim() || e?.message })));
    log(`第 ${i + 1} 次：${r.text}`);
    if (r.ok) return true;
    why = r.text;
  }
  await notifier?.toast({ title: '后台调度程序没启动', text: `登录后试了 ${delays.length} 次都没起来：${why}`, key: 'autostart-' + Date.now() }).catch((e) => log('通知没弹出来：' + e.message));
  return false;
}

if (import.meta.main) {
  const { values: v, positionals: [cmd] } = parseArgs({ allowPositionals: true, options: { apply: { type: 'boolean' } } });
  try {
    if (cmd === 'run') process.exitCode = await run(loadSettings()) ? 0 : 1;
    else if (cmd === 'status') { const t = await status(); console.log(t ? `已装，${t.state}。登录时运行：${t.execute} ${t.arguments}` : '没装'); }
    else if (cmd === 'install') { const p = plan(); if (v.apply) { await install(); console.log(`装好了，下次登录生效。现在就要用请跑 Start-ScheduledTask -TaskName ${TASK}`); } else console.log(`会登记计划任务 ${p.name}，登录时运行：\n${p.execute} ${p.arguments}\n确认要装加 --apply`); }
    else if (cmd === 'uninstall') { if (v.apply) console.log((await uninstall()).removed ? '已去掉' : '本来就没装'); else console.log(`会去掉计划任务 ${TASK}，加 --apply 执行`); }
    else { console.log(HELP); process.exitCode = cmd ? 2 : 0; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
