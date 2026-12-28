#!/usr/bin/env node
// 体检：装着的管家好不好。只看不改。
//   node scripts/doctor.mjs            给人看的结论，不好的每条带怎么办
//   node scripts/doctor.mjs --json     给程序读，和中控台的体检一个样子：
//     { ok, version, commit, installed, installDir, dataDir, checks: [{ id, name, state, text, fix }], message }，id 是哪一组
// state：ok 好，bad 要处理，note 没装或没接、也可能是你不想要，不算不好。没有 bad 时退出码 0。
// --target、--home 同安装；--pointer、--path-file 只给测试用。
import './lib/node-version.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { launchersIn } from '../bin/herdr-setup.mjs';
import { filePath, findProgram, openRecord, redirected, registryPath, same } from '../bin/setup/common.mjs';
import { checks, integrationItems, paseoReady } from '../bin/setup/extras.mjs';
import { dirsOf } from '../bin/setup/gateway.mjs';
import { KEYS as CONSOLE_KEYS } from '../console-plugin/app/settings.mjs';
import { agentList } from '../src/agents/index.mjs';
import { activeSince, buildId, buildName, readRecord } from '../src/build.mjs';
import { loadConfig, places } from '../src/config.mjs';
import { POINTER, readPointer } from '../src/pointer.mjs';
import { knownUpstreams } from '../src/supervisor.mjs';
import { locate, schedulerDb } from './install.mjs';
import { findConsole, pluginRow } from './lib/console.mjs';
import { verify } from './lib/package.mjs';
import { describe, listProcesses, oldProcesses, ownProcesses, withOwners } from './lib/processes.mjs';
import { readRoster, registrations } from './lib/registered.mjs';
import { installTasks } from './lib/scheduled.mjs';
import { blockedGateway, services } from './lib/services.mjs';

// 少了这几样管家本身就没用；别的只影响用到它的那项功能
const NEEDED = new Set(['Node.js 24.2 以上', 'Herdr']);

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return e.code === 'ENOENT' ? null : undefined; } };

export async function doctor({ parts = {}, 'path-file': pathFile, ...where } = {}) {
  const { target, home, pointer } = locate(where), results = [];
  const put = (group) => ({
    ok: (name, text) => results.push({ id: group, name, state: 'ok', text, fix: '' }),
    bad: (name, text, fix) => results.push({ id: group, name, state: 'bad', text, fix }),
    note: (name, text, fix = '') => results.push({ id: group, name, state: 'note', text, fix }),
  });
  /** 一组查到一半出错，只算这一组没查成。 */
  const group = async (name, look) => {
    const say = put(name);
    try { await look(say); } catch (e) { say.bad('没查成', e.message, '照上面的原因处理后再体检一次'); }
  };
  const run = (...file) => `node "${path.join(target, ...file)}"`;
  const record = readRecord(target), env = { ...process.env, HERDWARDEN_HOME: home };
  process.env.HERDWARDEN_HOME = home;
  if (!record) {
    put('files').bad('安装记录', `${target} 里没有装着的管家`, '从安装包里跑 node scripts/install.mjs');
    return summary({ version: '', commit: '', installed: false, installDir: target, dataDir: home, checks: results });
  }

  await group('files', (say) => {
    try { verify(target, record.files); say.ok('文件', `${buildName(record)}，${Object.keys(record.files).length} 个文件和安装记录一致`); }
    catch (e) { say.bad('文件', e.message, '从同一版的安装包里跑 node scripts/install.mjs --repair'); }
    const old = readRecord(path.join(target, 'previous'));
    if (old) say.ok('上一版', `${buildName(old)}，要退回：${fs.existsSync(path.join(target, 'scripts', 'install.mjs')) ? run('scripts', 'install.mjs') : '从安装包里跑 node scripts/install.mjs'} --rollback`);
    const at = readPointer(pointer);
    if (!at) say.bad('位置记录', `${pointer} ${fs.existsSync(pointer) ? '读不懂' : '不在'}，启动脚本和中控台找不到管家`, '从安装包里再跑一次 node scripts/install.mjs');
    else if (!at.install || !same(at.install, target)) say.bad('位置记录', `${pointer} 指到 ${at.install ?? '空的'}，不是 ${target}`, '从安装包里再跑一次 node scripts/install.mjs');
    else say.ok('位置记录', pointer);
  });

  await group('processes', async (say) => {
    const all = (parts.processes ?? listProcesses)(), upstreams = knownUpstreams(home);
    const own = await withOwners(ownProcesses(all, target), all, { upstreams, db: schedulerDb(home), ask: parts.ask });
    for (const row of await services(home, own)) {
      const { kind, upstream, build } = row;
      if (kind !== 'gateway') continue;
      if (row.blocked) {
        const { old, text, where, run: command } = blockedGateway(row, own, activeSince(record), target);
        if (old === false && row.denied) say.note('网关', `${text}。启动时间在换上这一版之后，应该就是这一版`, `要看细节，${where}：${command('status')}`);
        else say.bad('网关', text, `${where}：${command(old === false ? 'status' : 'renew')}`);
        continue;
      }
      if (build === buildId(record)) say.ok('网关', '是装着的这一版');
      else say.bad('网关', '还是旧版，新的放行规则没生效', `${run('bin', 'herdr-gatewayd.mjs')} renew --upstream "${upstream}"，手上没请求时才会换`);
    }
    const old = oldProcesses(own, activeSince(record), target), rest = own.filter((p) => p.kind !== 'gateway' && !old.some((x) => x.pid === p.pid));
    for (const p of old) (p.minor ? say.note : say.bad)(describe(p), '还是旧版', p.how);
    const count = Object.entries(Object.groupBy(rest, (p) => p.what)).map(([what, list]) => `${what} ${list.length} 个`);
    if (rest.length) say.ok('其余进程', count.join('、') + '，都是这一版');
    if (!own.length) say.note('进程', '现在没有管家的进程在跑');
  });

  await group('settings', async (say) => {
    const file = (name) => path.join(home, name), config = loadConfig(env);
    const seen = readJson(file('config.json'));
    if (seen === null) say.note('config.json', '还没有，全用默认', `${run('bin', 'herdr-setup.mjs')} 预演，再加 --apply`);
    else if (config.warnings.length) say.bad('config.json', config.warnings.join('；'), `改 ${file('config.json')}，删掉或改对这几项`);
    else say.ok('config.json', '每一项都认识');

    const unknown = (data, keys) => Object.keys(data).filter((key) => !key.startsWith('_') && !keys.includes(key));
    const window = readJson(file('window.json'));
    if (window !== null) {
      try {
        const { KEYS, readSettings } = await import('../window/lib/settings.mjs'), extra = unknown(window ?? {}, KEYS);
        readSettings(env);
        if (extra.length) say.bad('window.json', `有不认识的项：${extra.join('、')}`, `改 ${file('window.json')}，删掉或改对`);
        else say.ok('window.json', '每一项都认识');
      } catch (e) { say.bad('window.json', e.message, `改好 ${file('window.json')}`); }
    }
    const page = readJson(file('console.json'));
    if (page === undefined) say.bad('console.json', '不是合法的 JSON，页面在用默认设置', `改好 ${file('console.json')}`);
    else if (page) {
      const extra = unknown(page, [...CONSOLE_KEYS, 'toolSource']);
      if (extra.length) say.bad('console.json', `有不认识的项：${extra.join('、')}`, `改 ${file('console.json')}，删掉或改对`);
      else if ('toolSource' in page) say.note('console.json', 'toolSource 不再起作用', '删掉它；要让「改提示词」指到源码目录就写 repo');
      else say.ok('console.json', '每一项都认识');
    }

    // 三项各有一个出处，老写法还认，但两处写得不一样要说
    const plain = (value) => (typeof value === 'string' ? value.replace(/^~(?=$|[\\/])/, () => os.homedir()) : null);
    for (const [key, what] of [['agents', '公共目录'], ['herdr', 'Herdr 程序']]) {
      const own = plain(seen?.scheduler?.[key]), other = plain(window?.[key]);
      if (own && other && !same(own, other)) say.bad(what, `config.json 写的是 ${own}，window.json 写的是 ${other}，用的是前一个`, `删掉 window.json 里的 ${key}`);
      else if (own && other) say.ok(what, `${own}（window.json 里那份一样，可以删）`);
      else say.ok(what, config.scheduler[key] ?? '没写，用 PATH 里的');
    }
    const { registry, roster } = places(env), override = process.env.AGENTS_REGISTRY_FILE;
    if (!same(registry, roster)) say.bad('账号名单', `窗口那边读 ${roster}，调度和额度读 ${registry}（不在）`, `${run('bin', 'herdr-setup.mjs')} 预演，再加 --apply，会把位置写进 config.json`);
    else if (override && !same(override, registry)) say.bad('账号名单', `环境变量 AGENTS_REGISTRY_FILE 指到 ${override}，和 config.json 的 ${registry} 不一样`, '去掉这个环境变量');
    else if (!fs.existsSync(registry)) say.note('账号名单', `${registry} 还没有`, `${run('bin', 'herdr-setup.mjs')} 预演，再加 --apply`);
    else if (!readRoster(home)) say.bad('账号名单', `${registry} 读不懂`, '用旁边的 .last-good 那份对照着改好');
    else say.ok('账号名单', `两边读的是同一份：${registry}`);

    // 派活看板：没有就照原来的分工派，坏了要说清楚
    const { boardFile, readBoard } = await import('../src/dispatch-board.mjs');
    const board = readBoard(boardFile(env));
    if (board.broken) say.bad('派活看板', board.problems.join('；'), '在中控台「派活」页重新排一次，会把它写好；现在照原来的分工派');
    else if (board.problems.length) say.note('派活看板', board.problems.join('；'), '在中控台「派活」页看一眼，能用的部分照常生效');
    else if (!board.board) say.ok('派活看板', '还没排，照配置里的分工派');
    else say.ok('派活看板', '读得懂，调度照它派');
  });

  const roster = readRoster(home), accounts = roster?.accounts ?? [];
  const found = Object.fromEntries(agentList.filter((a) => a.setup).map((a) => [a.id, findProgram(a.id)]).filter(([, file]) => file));
  const ctx = { env: process.env, userHome: os.homedir(), redirected: redirected(), dry: true, found, record: openRecord(home), launchers: launchersIn(places(env).roster),
    paths: pathFile ? filePath(pathFile) : redirected() ? null : registryPath };
  await group('needs', async (say) => {
    ctx.config = loadConfig(env);
    for (const c of await checks(ctx)) {
      const name = `${c.name}（${c.use}）`;
      if (c.ok) say.ok(name, c.note || '有');
      else (NEEDED.has(c.name) ? say.bad : say.note)(name, `没有${c.note ? `，${c.note}` : ''}：${c.lost}`, c.how);
    }
    if (!Object.keys(found).length) say.bad('AI 命令行', 'PATH 里一家都没有', '装好至少一家再用');
  });

  await group('registered', async (say) => {
    for (const r of registrations(home, target)) {
      const name = `派活工具 · ${r.account}`;
      if (r.state === 'ours') say.ok(name, r.file);
      else if (r.state === 'none') say.note(name, `${r.file} 里没登记，它的窗口派不了活`, `${run('bin', 'herdr-setup.mjs')} 预演，再加 --apply`);
      else if (r.state === 'missing') say.bad(name, `${r.file} 指到 ${r.script}，那个程序不在`, `删掉 ${r.file} 里的 agent_control，再跑 ${run('bin', 'herdr-setup.mjs')} --apply`);
      else if (r.state === 'elsewhere') say.bad(name, `${r.file} 指到另一份程序 ${r.script}`, `删掉这一项，再跑 ${run('bin', 'herdr-setup.mjs')} --apply`);
      else say.bad(name, `看不懂 ${r.file} 里的登记`, '打开看一眼 agent_control 那一项');
    }

    const entries = ctx.record.items.filter((x) => x.kind === 'entry'), added = ctx.record.get('path'), switches = readPointer(pointer)?.clients ?? {};
    for (const { client, exe } of entries) {
      const launch = exe.replace(/\.exe$/i, '.launch'), lost = [exe, launch].find((file) => !fs.existsSync(file))
        ?? fs.readFileSync(launch, 'utf8').split('\r\n').filter((line) => path.isAbsolute(line)).find((file) => !fs.existsSync(file));
      if (lost) say.bad(`网关入口 · ${client}`, `${lost} 不在，敲 ${client} 会起不来`, `${run('bin', 'herdr-setup.mjs')} --apply 会重做`);
      else if (switches[client] !== true) say.note(`网关入口 · ${client}`, '开关关着，没走网关', `要开：${run('bin', 'herdr-switch.mjs')} ${client} on`);
      else say.ok(`网关入口 · ${client}`, exe);
    }
    if (added && ctx.paths) {
      const { user } = await ctx.paths.read();
      if (dirsOf(user, process.env).some((dir) => same(dir, added.dir))) say.ok('用户 PATH', `有 ${added.dir}`);
      else say.bad('用户 PATH', `里面没有 ${added.dir}，敲 AI 的名字不经网关`, `要接回来：${run('bin', 'herdr-setup.mjs')} undo --apply，再不带 undo 跑一次`);
    }
    if (!entries.length) {
      const on = Object.keys(switches).filter((client) => switches[client] === true);
      say.note('网关入口', on.length ? `不是向导接的。开关开着的：${on.join('、')}，入口在你自己的启动脚本里` : '没接，AI 直接用 Herdr，误操作没人拦', on.length ? undefined : `${run('bin', 'herdr-setup.mjs')} 预演，再加 --apply`);
    }

    const tasks = (parts.tasks ?? installTasks)(target), ready = paseoReady(loadConfig(env).scheduler.paseoRoot).every(Boolean);
    for (const t of tasks) {
      const gone = [...t.command.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((file) => path.isAbsolute(file) && !fs.existsSync(file));
      if (gone.length) say.bad(`计划任务 ${t.name}`, `要跑的 ${gone.join('、')} 不在`, `删掉这个计划任务，再跑 ${run('bin', 'herdr-setup.mjs')} --apply`);
      else say.ok(`计划任务 ${t.name}`, t.ours ? '登录时启动后台调度' : '指向这份安装，不是管家登记的');
    }
    if (!tasks.some((t) => t.ours) && ready && !redirected()) say.note('登录自启', '没有，重启电脑后后台派活要自己起', `${run('bin', 'herdr-setup.mjs')} 预演，再加 --apply`);

    const integrations = await integrationItems({ ...ctx, config: loadConfig(env) }, { accounts });
    for (const x of integrations) {
      const name = `状态集成 · ${x.name}`;
      if (x.state === 'done') say.ok(name, '当前版本');
      else if (x.state === 'add' && x.old) say.bad(name, '是旧版', `${run('bin', 'herdr-setup.mjs')} --apply 会升级`);
      else say.note(name, x.state === 'add' ? '没装，Herdr 看不出这家在忙还是闲' : x.say, x.state === 'add' ? `${run('bin', 'herdr-setup.mjs')} --apply` : undefined);
    }
  });

  await group('page', (say) => {
    const at = parts.console === undefined ? findConsole() : parts.console;
    if (!at) return say.note('中控台', '没装，或者是还不会公布位置的旧版', '不用页面就不用管');
    const row = pluginRow(at), pack = 'plugin install <安装包>，或在插件页选安装包';
    if (!row) say.note('页面', '没装', `在中控台的插件页选安装包，或用它的命令行：${at.cli.map((x) => `"${x}"`).join(' ')} ${pack}`);
    else if (row.managed === false) say.bad('页面', `是手工放进去的旧插件（${row.version}）`, '先移掉它，再在插件页选安装包');
    else if (row.version !== record.version) say.bad('页面', `是 ${row.version}，程序是 ${record.version ?? '没带版本号的旧版'}`, '两边用同一个安装包：在插件页选程序这一版的包');
    else say.ok('页面', row.version);
  });

  return summary({ version: record.version ?? '', commit: record.commit, installed: true, installDir: target, dataDir: home, checks: results });
}

function summary(result) {
  const bad = result.checks.filter((x) => x.state === 'bad').length;
  return { ok: !bad, ...result, message: bad ? `有 ${bad} 处要处理（${result.installDir}）` : `都好（${result.installDir}）` };
}

const GROUPS = { files: '程序', processes: '在跑的', settings: '设置', needs: '前置软件', registered: '登记出去的', page: '中控台页面' };
const MARKS = { ok: '好', bad: '要处理', note: '提示' };
/** 给人看的几行。 */
export function report({ checks: list, message }) {
  const groups = Object.entries(Object.groupBy(list, (x) => GROUPS[x.id]));
  return [message, ...groups.flatMap(([group, rows]) => [group, ...rows.map((x) => `  [${MARKS[x.state]}] ${x.name}：${x.text}${x.fix ? `。${x.state === 'bad' ? '怎么办：' : ''}${x.fix}` : ''}`)])].join('\n');
}

if (import.meta.main) {
  const text = { type: 'string' };
  const { values: { json, pointer = POINTER, ...where } } = parseArgs({ options: { json: { type: 'boolean' }, target: text, home: text, pointer: text, 'path-file': text } });
  const result = await doctor({ ...where, pointer });
  console.log(json ? JSON.stringify(result, null, 2) : report(result));
  process.exitCode = result.ok ? 0 : 1;
}
