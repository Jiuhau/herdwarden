#!/usr/bin/env node
// 卸载：默认只说会撤什么，加 --apply 才动手。只撤管家自己装的和登记的，用户数据默认留着。
//   node scripts/uninstall.mjs                  预演
//   node scripts/uninstall.mjs --apply          卸载
//     --stop-tools    顺便结束各 AI 窗口里的派活工具进程。窗口还开着，但派不了活；网关也跟着停，经网关开的窗口里 Herdr 命令会报错
//     --remove-data   数据目录里管家自己的东西一起删，找不回来
// 有窗口或后台任务还在用就不动手，并列出是哪几个。--target、--home 同安装；--pointer、--path-file 只给测试用。
import './lib/node-version.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { undo } from '../bin/herdr-setup.mjs';
import { openRecord } from '../bin/setup/common.mjs';
import { tag } from '../src/brand.mjs';
import { buildName, readRecord, RECORD } from '../src/build.mjs';
import { dropPointer, FIXED_DIR, POINTER, readPointer } from '../src/pointer.mjs';
import { request } from '../src/running.mjs';
import { knownUpstreams, stopGateway } from '../src/supervisor.mjs';
import { locate, ready, schedulerDb } from './install.mjs';
import { consoleCall, findConsole, fixedToken, pluginRow } from './lib/console.mjs';
import { ID } from './lib/package.mjs';
import { describe, endProcess, fold, listProcesses, ownProcesses, withOwners } from './lib/processes.mjs';
import { registrations } from './lib/registered.mjs';
import { installTasks, removeTask } from './lib/scheduled.mjs';
import { blockedGateway, services } from './lib/services.mjs';

/** 数据目录里管家自己写的。别的一律不删。 */
const DATA = ['accounts.json', 'accounts.json.last-good', 'accounts.json.prev', 'config.json', 'window.json', 'console.json', 'name.json', 'setup.json',
  'launchers', 'quota', 'scheduler', 'paseo', 'console', 'gateways', 'handoffs', 'cache', 'notify-window', 'window-map'];
const SCHEDULER = new Set(['scheduler', 'guard', 'runtime']);
const inside = (file, dir) => (path.resolve(file) + path.sep).toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep);

/** 去掉空目录。返回还剩下的文件。 */
function prune(dir) {
  if (!fs.existsSync(dir)) return [];
  const left = fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => (item.isDirectory() ? prune(path.join(dir, item.name)) : [path.join(dir, item.name)]));
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  return left;
}

function remove(file) {
  try { fs.rmSync(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
  catch (e) { throw new Error(`删不掉 ${file}（${e.code}），多半还有程序在用。关掉它再运行一次，会从这里接着卸`); }
}

/** 配置里写到数据目录外面的那几样，删数据时不碰，只说在哪。 */
function elsewhere(home) {
  let config;
  try { config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return []; }
  return [['额度数据', config.paths?.quota], ['任务库和任务记录', config.scheduler?.data], ['后台派活的底座', config.scheduler?.paseoRoot], ['账号名单', config.registry?.file]]
    .map(([what, file]) => [what, typeof file === 'string' ? file.replace(/^~(?=[\\/])/, () => os.homedir()) : null])
    .filter(([, file]) => file && !inside(file, home) && fs.existsSync(file));
}

const cut = (text) => (text.length > 140 ? text.slice(0, 139) + '…' : text);
/**
 * 还有谁占着、怎么办。没有占着的返回空。做完了只是留着等续接的任务进程不算：卸载时跟着调度停，调度没开就直接结束。
 * 中控台只显示最后 20 行、每行 300 字，所以占着的多了就几个并一行，「怎么办」放后面。
 */
function blocking(own, stopTools, target) {
  const held = own.filter((p) => !p.stoppable && !p.idle && !(stopTools && p.kind === 'tool' && !p.background));
  if (!held.length) return null;
  // 任务外壳已经列了的，它里面的派活工具不再重复列
  const shown = held.filter((p) => !(p.background && p.kind !== 'task' && held.some((x) => x.kind === 'task' && x.owner === p.owner)));
  const how = [];
  if (held.some((p) => p.background || p.kind === 'task')) how.push(own.some((p) => SCHEDULER.has(p.kind)) ? '后台任务：等它做完，或在中控台里停掉' : '后台任务：调度已经停了，等它自己做完；等不了就在任务管理器里按进程号结束它');
  if (held.some((p) => p.kind === 'tool' && !p.background)) how.push('窗口里的派活工具：关掉这些窗口。不想关就运行下面这句，只结束派活工具，窗口还开着',
    `  node "${path.join(target, 'scripts', 'uninstall.mjs')}" --apply --stop-tools`, `  这样卸完，${LOST}`);
  if (held.some((p) => p.kind === 'entry')) how.push('网关入口开的 AI：把这些 AI 退出来，它们占着要删的入口程序');
  if (held.some((p) => p.kind === 'other')) how.push('管家的其他命令：等它跑完');
  const rows = shown.map((p) => cut(describe(p))), lines = rows.length > 10 ? fold(rows) : rows;
  if (lines.length > 10) lines.splice(9, Infinity, `还有别的，一共 ${rows.length} 个`);
  return `下面这些还在用管家：\n${lines.map((x) => '  ' + x).join('\n')}\n怎么办：\n${how.map((x) => '  ' + x).join('\n')}`;
}

/** 强行结束派活工具再卸，开着的窗口会怎样。 */
const LOST = '那些窗口里派不了活；网关也停了，经网关开的窗口（包括你自己脚本开的）里 Herdr 命令会报错，要关掉重开';

/**
 * 卸载。parts 换掉查进程、查计划任务这几样，给测试用。
 * fromConsole 表示正由中控台卸，页面归它收拾。没动手前发现卸不了会抛错，什么都没改。
 */
export async function uninstall({ apply = false, stopTools = false, removeData = false, fromConsole = false, say = console.log, parts = {}, ...where } = {}) {
  const { 'path-file': pathFile, ...at } = where, { target, home, pointer } = locate(at), record = readRecord(target);
  if (!record) throw new Error(`${target} 里没有装着的管家`);
  const env = { ...process.env, HERDWARDEN_HOME: home }, list = parts.processes ?? listProcesses, upstreams = knownUpstreams(home);
  const look = async () => { const all = list(); return withOwners(ownProcesses(all, target), all, { upstreams, db: schedulerDb(home), ask: parts.ask }); };
  const tasks = (parts.tasks ?? installTasks)(target), wizard = openRecord(home).items, own = await look();
  const panel = parts.console === undefined ? findConsole() : parts.console;
  const blocked = blocking(own, stopTools, target);

  say(`${apply ? '卸载' : '会卸载'}：${buildName(record)}，在 ${target}`);
  if (!apply) {
    const lines = [wizard.length ? `安装向导接上的 ${wizard.length} 样（下面逐条列）` : null,
      ...tasks.filter((t) => t.ours).map((t) => `计划任务 ${t.folder}${t.name}`),
      own.some((p) => SCHEDULER.has(p.kind)) ? `停掉后台调度和底座（有任务在跑会停不下来，不强停）${own.some((p) => p.idle) ? '，做完了留着等续接的任务进程跟着结束' : ''}` : own.some((p) => p.idle) ? '结束做完了、留着等续接的任务进程' : null,
      own.some((p) => p.kind === 'gateway') ? '停掉网关' : null, own.some((p) => p.kind === 'page') ? '停掉中控台页面接口' : null,
      stopTools ? `结束各窗口里的派活工具进程：${LOST}` : null,
      `安装目录里装进去的 ${Object.keys(record.files).length} 个文件、上一版、生成的入口`, `位置记录 ${pointer}`,
      panel && !fromConsole ? '中控台里的页面' : null, removeData ? `数据目录里管家自己的东西：${home}` : null];
    say('会撤这些（这是预演，什么都没动）：\n' + lines.filter(Boolean).map((x) => '  ' + x).join('\n'));
  }
  if (apply) ready(pointer);
  if (apply && blocked) throw new Error(blocked + '\n什么都没动');

  // 网关、页面接口、调度都只按自己的记录找，并核对过是从这份安装起的
  const running = await services(home, own), of = (kind) => running.filter((x) => x.kind === kind);
  const mute = of('gateway').filter((x) => x.blocked).map((x) => { const { text, where, run } = blockedGateway(x, own, 0, target); return `${text}，停不了它。先${where}：${run('stop')}，再卸载（或整个卸载都在那里跑）`; });
  if (apply && mute.length) throw new Error(mute.join('\n') + '\n什么都没动');
  const undoWizard = async () => {
    const before = process.env.HERDWARDEN_HOME, failed = [];
    process.env.HERDWARDEN_HOME = home; // 向导按它找安装记录
    try {
      if (wizard.length && await undo({ apply, 'path-file': pathFile, failed })) throw new Error(`安装向导接上的有 ${failed.length} 样没撤成，程序还没删：\n${failed.slice(0, 10).map((x) => '  ' + cut(x.replace(/\s+/g, ' '))).join('\n')}\n弄好再运行一次，会接着卸`);
    } finally { if (before === undefined) delete process.env.HERDWARDEN_HOME; else process.env.HERDWARDEN_HOME = before; }
  };

  const left = [];
  if (!apply) {
    await undoWizard();
    if (blocked) say(blocked);
    for (const line of mute) say(line);
    leftovers(left, { target, home, removeData, tasks });
    for (const line of left) say(`还留着：${line}`);
    say(blocked || mute.length ? '先照上面处理，再加 --apply' : '确认后加 --apply');
    return { removed: false, blocked, left };
  }

  process.chdir(os.tmpdir()); // 别占着要删的目录
  await stopScheduler(of('scheduler')[0], own.filter((p) => SCHEDULER.has(p.kind)), { target, look, say }); // 有任务在跑它会拒绝，这时别的还一样没动
  for (const p of (await look()).filter((x) => x.idle || (stopTools && x.kind === 'tool' && !x.background))) endProcess(p, target, list);
  // 中控台会把停掉的接口拉起来，先留个标记让它等着
  const hold = panel?.pluginDir && !fromConsole ? path.join(panel.pluginDir, '.install', 'hold', ID) : null;
  if (hold) { fs.mkdirSync(path.dirname(hold), { recursive: true }); fs.writeFileSync(hold, ''); }
  /** 停掉页面接口和网关，等到没有一个管家的进程。还有就抛错，done 是这时已经做了什么。 */
  const settled = async (done) => {
    let rest = await look();
    for (const row of await services(home, rest)) {
      if (row.kind === 'page' && (await request(row, 'shutdown'))?.ok) say('停掉了中控台页面接口');
      if (row.kind === 'gateway' && await stopGateway(row.upstream, env)) say('停掉了网关');
    }
    for (let i = 0; rest.length && i < 25; i++) { await delay(200); if (i % 5 === 4) rest = await look(); }
    // 没记录或不肯停的页面接口是从安装目录跑的，直接结束；手工放的那份不从安装目录跑，留给中控台
    for (const p of rest.filter((x) => x.kind === 'page')) endProcess(p, target, list);
    rest = rest.filter((p) => p.kind !== 'page');
    if (rest.length) throw new Error(`${blocking(rest, false, target) ?? `这几样没停下来：\n${rest.slice(0, 10).map((p) => '  ' + cut(describe(p))).join('\n')}\n过一会儿再运行一次；还不行就在任务管理器里按进程号结束它`}\n${done}`);
  };
  try {
    // 先确认没有谁还占着，再撤登记、名单和配置：撤了才发现删不掉，就停在一半了
    await settled('只停了后台调度、网关和页面接口，登记、设置和程序都还在。处理完再运行一次，会接着卸；不卸了就用计划任务启动调度，网关下次开 AI 时自己起来');
    await undoWizard();
    for (const task of tasks.filter((t) => t.ours)) { (parts.removeTask ?? removeTask)(task); say(`去掉了计划任务 ${task.folder}${task.name}`); }
    await settled('登记和设置已经撤了，程序还没删。处理完再运行一次，会从这里接着卸');

    leftovers(left, { target, home, removeData, tasks });
    // 最可能还被占着的入口程序先删；认得出「装着管家」的那几样最后删，前面哪步断了还能再运行一次
    for (const name of ['build', 'previous', 'previous.new', ...Object.keys(record.files)]) remove(path.join(target, name));
    if (removeData) for (const name of DATA) remove(path.join(home, name));
    remove(fixedToken);
    const { install, home: _, version, clients, ...keep } = readPointer(pointer) ?? {};
    dropPointer(pointer, keep);
    for (const name of ['local.json', RECORD]) remove(path.join(target, name));
    const others = prune(target);
    if (others.length) left.push(`${target} 里不是管家放的 ${others.length} 个文件，如 ${others[0]}`);
    prune(path.dirname(fixedToken));
    if (removeData) prune(home);
    if (path.resolve(FIXED_DIR).toLowerCase() !== path.resolve(home).toLowerCase() && fs.existsSync(FIXED_DIR) && !fs.readdirSync(FIXED_DIR).length) fs.rmdirSync(FIXED_DIR);

    if (panel && !fromConsole) {
      try {
        if (pluginRow(panel)) {
          const done = consoleCall(panel, 'plugin', 'remove', ID, ...(removeData ? ['--remove-data'] : []));
          if (done.ok) say('中控台里的页面移掉了'); else left.push(`中控台里的页面，没移掉：${done.message}`);
        }
      } catch (e) { left.push(`中控台里的页面，没移掉（${e.message}）。在中控台的插件页移除「Herdwarden」`); }
    }
  } finally { if (hold) fs.rmSync(hold, { force: true }); }
  for (const line of left) say(`还留着：${line}`);
  say('卸完了');
  return { removed: true, blocked: null, left };
}

/** 停调度。row 是它自己的记录，seen 是调度、守护、底座的进程。没有记录就不发请求。 */
async function stopScheduler(row, seen, { target, look, say }) {
  if (!seen.length) return say('这份安装没有在跑的调度');
  if (!row) throw new Error(`后台调度的进程还在（${seen.map((p) => `${p.what} ${p.pid}`).join('、')}），但没有它自己记的端口，不去猜，什么都没动\n怎么办：是旧版起的，先 node "${path.join(target, 'scheduler', 'cli.mjs')}" restart 换成这一版；正在启动或只剩底座，用计划任务把它启动好。然后再运行一次`);
  const reply = await request(row, 'v1/shutdown', { force: false }, 180_000);
  if (!reply?.ok) throw new Error(`后台调度没停下来，什么都没动：${reply?.body?.error?.message ?? '它没有回应'}\n等在跑和排队的任务清空再运行一次`);
  for (let i = 0; i < 15 && (await look()).some((p) => SCHEDULER.has(p.kind) || p.background); i++) await delay(1000);
  return say('停掉了后台调度');
}

/** 撤不掉、要用户自己定的，写清在哪。 */
function leftovers(left, { target, home, removeData, tasks }) {
  for (const t of tasks.filter((x) => !x.ours)) left.push(`计划任务 ${t.folder}${t.name}，不是管家登记的，但它要跑 ${target} 里的程序。不要了就在「任务计划程序」里删`);
  const gone = new Set(openRecord(home).items.filter((x) => x.kind === 'mcp').map((x) => path.resolve(x.file).toLowerCase()));
  for (const { file, state } of registrations(home, target)) {
    if (state === 'ours' && !gone.has(path.resolve(file).toLowerCase())) left.push(`${file} 里手工登记的派活工具 agent_control，卸完它指向的程序就没了，自己删掉这一项`);
  }
  if (!removeData && fs.existsSync(home)) left.push(`数据目录 ${home}（设置、任务记录这些）。不要了就自己删，或卸载时加 --remove-data`);
  for (const [what, file] of elsewhere(home)) left.push(`${what} ${file}`);
}

if (import.meta.main) {
  const flag = { type: 'boolean' }, text = { type: 'string' };
  const { values } = parseArgs({ options: { apply: flag, 'stop-tools': flag, 'remove-data': flag, target: text, home: text, pointer: text, 'path-file': text } });
  const { target, home, pointer = POINTER, 'path-file': pathFile } = values;
  try {
    await uninstall({ apply: values.apply, stopTools: values['stop-tools'], removeData: values['remove-data'], target, home, pointer, 'path-file': pathFile });
  } catch (e) { console.error(tag('卸载', process.env, locate({ target, home, pointer }).home) + ' ' + e.message); process.exitCode = 1; }
}
