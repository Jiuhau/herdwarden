#!/usr/bin/env node
// 从解开的安装包装到本机，不用 git。只放文件、写位置记录、把空闲的旧网关换新；不改启动入口，不登记到各家 AI。
//   node scripts/install.mjs              安装或升级，上一版留在安装目录的 previous；已经是这一版就只核对
//   node scripts/install.mjs --check      核对已装文件和安装记录是否一致
//   node scripts/install.mjs --rollback   和上一版对调，再跑一次就换回来
//   node scripts/install.mjs --repair     装着的文件坏了、被改过，或换到一半断了电：照包里的重写。这时不能直接退回，先补齐再退
// 前两样以外都要从包里跑；--check、--rollback 用安装目录里的那份也行。体检用 doctor.mjs，卸载用 uninstall.mjs。
// 后台派活的底座正从安装目录跑、这次又要换掉它核对的文件时，拒绝安装。
// 位置沿用上次装的（位置记录和安装目录的 local.json）；头一次装在当前用户的本地目录，
// 要装到别处用 --target、--home。--pointer 只给测试用。
import './lib/node-version.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CODE, LOCKFILE } from '../scheduler/lib/fingerprint.mjs';
import { tag } from '../src/brand.mjs';
import { activeSince, buildId, buildName, readRecord, RECORD } from '../src/build.mjs';
import { halfMoved, POINTER, readPointer, writePointer } from '../src/pointer.mjs';
import { request } from '../src/running.mjs';
import { knownUpstreams, renewGateway } from '../src/supervisor.mjs';
import { refuseReal } from '../src/write-guard.mjs';
import { oldPageSteps } from './lib/console.mjs';
import { json, loadPackage, verify } from './lib/package.mjs';
import { blockedGateway, services } from './lib/services.mjs';
import { endProcess, listProcesses, oldProcesses, ownProcesses, renewSteps, withOwners } from './lib/processes.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const localData = () => process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

/** 装在哪、数据在哪。 */
export function locate({ target, home, pointer = POINTER } = {}) {
  const at = path.resolve(target ?? readPointer(pointer)?.install ?? path.join(localData(), 'Programs', 'Herdwarden'));
  let recorded;
  try { recorded = JSON.parse(fs.readFileSync(path.join(at, 'local.json'), 'utf8').replace(/^\uFEFF/, '')).home; } catch {}
  // local.json 里手写的优先：管家自己只认它
  const data = path.resolve(recorded ?? home ?? path.join(localData(), 'Herdwarden'));
  refuseReal('安装目录', at);
  refuseReal('数据目录', data);
  return { target: at, home: data, recorded: Boolean(recorded), pointer };
}

/** 动手前：隔离环境没指全就先停下。 */
export function ready(pointer) {
  if (pointer !== POINTER) return;
  const half = halfMoved();
  if (half?.missing === 'LOCALAPPDATA') throw new Error(`${half.say}。什么都没动`);
}

const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** 做一步写盘的事。杀毒软件常会占一两下，等一等再试；还不行就说人话。 */
function disk(file, act) {
  for (let i = 0; ; i++) {
    try { return act(); }
    catch (e) {
      if (LOCKED.has(e.code) && i < 5) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); continue; }
      throw new Error(LOCKED.has(e.code) ? `${file} 动不了，有程序正占着它，或者没有写它的权限` : `${file} 写不了（${e.code ?? e.message}）`);
    }
  }
}

/** 先写到旁边再改名，正在读的进程不会读到半个文件。没换成就把旁边那份删掉。 */
function put(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  try { disk(file, () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(temp, data); fs.renameSync(temp, file); }); }
  catch (e) { fs.rmSync(temp, { force: true }); throw e; }
}
const drop = (at) => disk(at, () => fs.rmSync(at, { recursive: true, force: true }));
const unchanged = (file, data) => { try { return fs.readFileSync(file).equals(data); } catch { return false; } };

/** 读出装着的一版的全部内容，内容和记录对不上就报错。 */
export function load(dir) {
  const record = readRecord(dir);
  if (!record) return null;
  verify(dir, record.files);
  return { record, files: Object.fromEntries(Object.keys(record.files).map((name) => [name, fs.readFileSync(path.join(dir, name))])) };
}

/** 写入一版并核对，一样的不重写。old 里多出来的文件删掉，只删安装记录里有的。 */
function write(dir, next, old) {
  for (const [name, data] of Object.entries(next.files)) if (!unchanged(path.join(dir, name), data)) put(path.join(dir, name), data);
  put(path.join(dir, RECORD), json(next.record));
  verify(dir, next.record.files);
  for (const name of Object.keys(old?.record.files ?? {})) if (!(name in next.files)) drop(path.join(dir, name));
}

/** 底座在跑时不许换它核对的文件：换了全部账号立刻停派。 */
function guardRuntime(next, current, target) {
  if (!current) return;
  const text = (version, name) => version.files[name]?.toString('utf8').replaceAll('\r\n', '\n');
  const changed = [...CODE, LOCKFILE].map((name) => 'scheduler/' + name).filter((name) => text(next, name) !== text(current, name));
  const running = changed.length && ownProcesses(listProcesses(), target).find((p) => p.kind === 'runtime');
  if (running) throw new Error(`底座（进程 ${running.pid}）正在用安装目录里的派活程序，这次要换掉它核对的 ${changed.slice(0, 3).join('、')}${changed.length > 3 ? ` 等 ${changed.length} 个文件` : ''}，换了全部账号会停派，没有安装。\n怎么办：`
    + '先暂停派活，等在跑和排队的任务都清空，运行 scheduler\\cli.mjs shutdown 停掉底座，再安装，最后用计划任务启动');
}

function replace(next, current, target) {
  guardRuntime(next, current, target);
  // 现在这版先放在旁边，换成了才顶掉 previous：没换成时，原来能退的那版还在
  const spare = path.join(target, SPARE), close = '\n怎么办：关掉占着它的程序（编辑器、开在安装目录里的终端），再运行一次';
  if (current) {
    try { drop(spare); write(spare, current); }
    catch (e) { fs.rmSync(spare, { recursive: true, force: true }); throw new Error(`没装成，什么都没动：${e.message}${close}`); }
  }
  next.record.activatedAt = new Date().toISOString();
  try { write(target, next, current); }
  catch (e) {
    if (!current) throw new Error(`没装成：${e.message}${close}`);
    try { write(target, current, next); }
    catch (x) { throw new Error(`没装成，原来那版也没恢复全：${x.message}\n怎么办：关掉占着它的程序，再${REPAIR}`); }
    try { drop(spare); } catch {} // 留着也不要紧，下次装会先清掉
    throw new Error(`没装成，已恢复原来那版：${e.message}${close}`);
  }
}

const SPARE = 'previous.new', REPAIR = '到解开的安装包里跑 node scripts/install.mjs --repair';
/** 换成以后，把换下来的那版存成 previous。上次断在换到一半时，补齐之后也从这里接上。 */
function keepPrevious(target, say) {
  const spare = path.join(target, SPARE), previous = path.join(target, 'previous');
  if (!fs.existsSync(spare)) return;
  try {
    let kept = null;
    try { kept = load(spare); } catch {} // 没写全的不要
    if (kept && buildId(kept.record) !== buildId(readRecord(target))) {
      const old = readRecord(previous);
      write(previous, kept, old && { record: old });
    }
    drop(spare);
  } catch (e) { say(`下一步：程序换好了，但换下来的那版没存好，现在还退不回去：${e.message}。关掉占着它的程序，再从安装包里装一次同一版，会补上`); }
}

/** 换新空闲的网关，再说清还有谁在跑旧版、要做什么。只动从这份安装起的；查不到进程就都不动。 */
async function settle({ target, home }, say) {
  const record = readRecord(target), env = { ...process.env, HERDWARDEN_HOME: home }, left = [], urgent = [];
  try {
    const all = listProcesses(), own = await withOwners(ownProcesses(all, target), all, { upstreams: knownUpstreams(home), db: schedulerDb(home) });
    // 旧版 CPU 记录的采样进程：模块已经删了，谁也不会再收它，换新时自己结束掉
    const samplers = own.filter((p) => p.kind === 'sampler');
    if (samplers.length) {
      let ended = 0;
      for (const p of samplers) { try { if (endProcess(p, target, () => all)) ended++; } catch (e) { left.push(`旧的 CPU 采样进程（${p.pid}）没停掉：${e.message}`); } }
      if (ended) say(`停掉了 ${ended} 个旧版留下的 CPU 采样进程`);
    }
    for (const row of await services(home, own)) {
      const { kind, upstream } = row;
      if (kind !== 'gateway') continue;
      if (row.blocked) {
        const { old, text, where, run } = blockedGateway(row, own, activeSince(record), target);
        if (old !== false) left.push(`${text}。要换新，${where}：${run('renew')}`);
        else say(`${text}。启动时间在换上这一版之后，不用管`);
        continue;
      }
      try {
        const { state, active } = await renewGateway(upstream, { env, install: target, build: { id: buildId(record) } });
        if (state === 'renewed') say('网关换成这一版了');
        if (state === 'busy') left.push(`网关还是旧的：${active === null ? '数不出手上有没有请求' : `手上有 ${active} 个请求`}，没换。下次有 AI 启动时会再试，也可以等会儿自己跑：node "${path.join(target, 'bin', 'herdr-gatewayd.mjs')}" renew --upstream "${upstream}"`);
      } catch (e) { (e.stopped ? urgent : left).push(e.stopped ? e.message : `网关没换成新的：${e.message}`); }
    }
    const old = oldProcesses(own, activeSince(record), target);
    left.push(...renewSteps(old.filter((p) => !p.minor)));
    const minor = old.filter((p) => p.minor);
    if (minor.length) say(`另有 ${minor.length} 个旧版进程不用管（后台任务里的派活工具随任务结束，守护进程只管拉起调度）`);
  } catch (e) { left.push(e.message.replace('，没有动', '，不知道还有没有旧版在跑')); }
  if (urgent.length) say(`网关现在是停的：\n${urgent.map((x) => `下一步：${x}`).join('\n')}`);
  if (left.length) say(`下面这些还在跑旧版：\n${left.map((x) => `下一步：${x}`).join('\n')}`);
}

/** 调度的数据目录：配置写了听配置的。配置读不了就按默认位置。 */
export function schedulerData(home) {
  let data;
  try { data = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8').replace(/^\uFEFF/, '')).scheduler?.data; } catch {}
  return typeof data === 'string' ? path.normalize(data.replace(/^~(?=[\\/])/, () => os.homedir())) : path.join(home, 'scheduler');
}
export const schedulerDb = (home) => path.join(schedulerData(home), 'scheduler.sqlite');

/**
 * 装 source 这个包。via 记下第一次是怎么装的：从中控台装的（console），在中控台里卸掉时连程序一起卸。
 * 返回 { changed, target, home, record }。
 */
export async function install({ source = HERE, via = 'standalone', repair = false, say = console.log, ...where } = {}) {
  const place = locate(where), { target, home, pointer } = place;
  ready(pointer);
  const next = loadPackage(source), had = readRecord(target);
  next.record.via = had ? had.via ?? 'standalone' : via;
  let changed = true;
  if (repair && had) {
    guardRuntime(next, { files: Object.fromEntries([...CODE, LOCKFILE].map((name) => 'scheduler/' + name).filter((name) => fs.existsSync(path.join(target, name))).map((name) => [name, fs.readFileSync(path.join(target, name))])) }, target);
    next.record.activatedAt = new Date().toISOString();
    write(target, next, { record: had });
    say(`照包里的重写了：${buildName(next.record)}`);
  } else {
    let current;
    try { current = load(target); }
    catch (e) { throw new Error(`装着的这份不完整：${e.message}\n多半是上次换到一半断了（断电、被强行结束），或文件被改过。怎么办：${REPAIR}，照包里的重写`); }
    changed = buildId(current?.record) !== buildId(next.record);
    if (changed) { replace(next, current, target); say(`已安装：${show(next.record)}，在 ${target}`); }
    else say(`已经是这一版：${show(current.record)}`);
  }
  keepPrevious(target, say);
  fs.mkdirSync(home, { recursive: true });
  if (!place.recorded) put(path.join(target, 'local.json'), json({ home }));
  // 开关留着；原来的内容坏了就当全部没开
  point(place);
  await settle(place, say);
  return { changed, target, home, record: readRecord(target) };
}

function point({ target, home, pointer }) {
  const slash = (file) => file.replaceAll('\\', '/');
  writePointer(pointer, { ...readPointer(pointer), version: readRecord(target).version, install: slash(target), home: slash(home) });
}

export async function rollback({ say = console.log, ...where } = {}) {
  const place = locate(where), { target } = place, old = load(path.join(target, 'previous'));
  if (!old) throw new Error('没有上一版可退');
  ready(place.pointer);
  let current;
  try { current = load(target); }
  catch (e) { throw new Error(`装着的这份不完整，不能直接退回：${e.message}\n多半是上次换到一半断了（断电、被强行结束），或文件被改过。怎么办：先${REPAIR}，补齐以后再退`); }
  replace(old, current, target);
  keepPrevious(target, say);
  point(place);
  say(`已退回：${show(old.record)}`);
  if (!fs.existsSync(path.join(target, 'scripts', 'install.mjs'))) say('这一版还没带安装脚本，要再换回来，从安装包里跑 install.mjs --rollback');
  if (!(PAGE in old.files)) await stopPage(place, say); // 程序文件没了，在跑的那个撑不久，中控台也停不掉它
  await settle(place, say);
  say('配置没跟着退：给新版加过设置的，先对照 docs 里的说明看旧版认不认');
  if (PAGE in old.files) say('中控台里的页面在插件页另外退');
  else for (const line of oldPageSteps(place.home)) say(`下一步：${line}`);
}

const PAGE = 'console-plugin/app/server.mjs';
async function stopPage({ target, home }, say) {
  try {
    const page = (await services(home, ownProcesses(listProcesses(), target))).find((x) => x.kind === 'page');
    if (page && (await request(page, 'shutdown'))?.ok) say('停掉了中控台页面接口');
  } catch (e) { say(`中控台页面接口没停：${e.message}`); }
}

export function check(where = {}) {
  const { target } = locate(where), now = load(target);
  if (!now) throw new Error(`${target} 没有安装记录`);
  const old = readRecord(path.join(target, 'previous'));
  return `核对一致：${show(now.record)}；上一版：${old ? show(old) : '没有'}`;
}

const show = (record) => `${buildName(record)}，${Object.keys(record.files).length} 个文件`;

if (import.meta.main) {
  const flag = { type: 'boolean' }, text = { type: 'string' };
  const { values } = parseArgs({ options: { check: flag, rollback: flag, repair: flag, uninstall: flag, apply: flag, target: text, home: text, pointer: text } });
  const { target, home, pointer } = values, where = { target, home, ...(pointer && { pointer }) };
  try {
    if (values.uninstall) throw new Error('卸载用 uninstall.mjs，先预演，确认后加 --apply');
    if (values.check) console.log(check(where));
    else if (values.rollback) await rollback(where);
    else {
      const done = await install({ ...where, repair: values.repair });
      const run = (...file) => `node "${path.join(done.target, ...file)}"`;
      if (!fs.existsSync(path.join(done.home, 'config.json'))) console.log(`下一步：运行安装向导，先看它会改什么，确认后加 --apply：${run('bin', 'herdr-setup.mjs')}`);
      console.log(`体检：${run('scripts', 'doctor.mjs')}\n要在中控台里看额度、工作台、派活，在中控台的插件页选这个安装包`);
    }
  } catch (e) { console.error(tag('安装', process.env, locate(where).home) + ' ' + e.message); process.exitCode = 1; }
}
