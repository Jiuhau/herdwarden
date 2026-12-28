#!/usr/bin/env node
// 安装向导：第一次装好后把本机该接的一次接好。只检查缺什么，不替用户装别人的软件。
//   node bin/herdr-setup.mjs           预演：缺什么、会改哪个文件、加什么、怎么撤。什么都不写
//   node bin/herdr-setup.mjs --apply   做
//     --skip accounts,mcp,entry,integration,autostart   不要哪项写哪项
//   node bin/herdr-setup.mjs undo [--apply]
//                                      只拿掉向导自己加的；后来改过的留着并说明
//   node bin/herdr-setup.mjs add <客户端> --id 编号 --home 账号目录 [--label 名字] [--command 启动命令名] [--dispatch auto|named] [--apply [--agree]]
//                                      同一家再加一个账号，顺带给它登记派活工具和状态集成
//   node bin/herdr-setup.mjs agree <客户端> [--apply]    看说明；加 --apply 同意这一家自动挑号、换号
//   node bin/herdr-setup.mjs revoke <客户端>             撤销同意
// 已经有账号名单就不动它；已经有配置文件不改；已经接好的不动，认不准的也不动。账号名单写法见 window/bin/agents-registry.mjs。
// --path-file 只给测试用：拿一个 JSON 文件代替注册表里的 PATH。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { tag } from '../src/brand.mjs';
import { agentList } from '../src/agents/index.mjs';
import { configFile, loadConfig, places } from '../src/config.mjs';
import { halfMoved, replaceFile } from '../src/pointer.mjs';
import { agree, agreeCommand, agreedAt, heldClients, revoke, RISK } from '../src/multi-account.mjs';
import { isMain } from '../launcher/entry.mjs';
import { filePath, findProgram, leaveSessionDirs, openRecord, redirected, registryPath, sha } from './setup/common.mjs';
import { autostartItems, autostartUndo, checks, integrationItems, integrationUndo } from './setup/extras.mjs';
import { gatewayItems, gatewayUndo } from './setup/gateway.mjs';
import { mcpItems, mcpUndo } from './setup/mcp.mjs';

export { findProgram };

// 每家怎么装、资料写什么在各自的适配器里（src/agents 的 setup）
const CLIENTS = Object.fromEntries(agentList.filter((a) => a.setup).map((a) => [a.id, { label: a.label, ...a.setup }]));

const slash = (file) => file.replaceAll('\\', '/');

/** 一家的启动入口：账号目录等环境变量由调度给，这里只管转到真程序。 */
function launcher(client, program, home) {
  const { extension, launcher: own } = CLIENTS[client];
  return [extension, own?.(program, home) ?? `@echo off\r\nchcp 65001 >nul\r\n"${program.replaceAll('%', '%%')}" %*\r\n`];
}

export function plan({ env = process.env, home = os.homedir() } = {}) {
  const config = loadConfig(env), launchers = path.join(config.home, 'launchers');
  const found = Object.fromEntries(Object.keys(CLIENTS).map((id) => [id, findProgram(id, env)]).filter(([, file]) => file));
  const files = {};
  const registry = { schema: 1, clients: [], accounts: [] };
  for (const [id, program] of Object.entries(found)) {
    const { label, capabilities, models, modelSource, quota } = CLIENTS[id];
    registry.clients.push({ id, label, capabilities: { dispatch: true, ...capabilities, programs: [slash(program)] }, models, modelSource });
    const [extension, body] = launcher(id, program, home), entry = path.join(launchers, id);
    files[entry + extension] = body;
    const account = slash(path.join(home, CLIENTS[id].home));
    // id 不能叫 claude、codex：和后台底座内置的名字重了
    registry.accounts.push({ id: `main-${id}`, client: id, label: `${label} 默认账号`, command: null, launcher: slash(entry), home: account, args: [],
      env: capabilities.homeEnv && CLIENTS[id].defaultEnv !== false ? { [capabilities.homeEnv]: account } : {}, route: 'direct', quotaSource: quota, dispatch: 'auto', confirmRule: null,
      access: { rules: false, skills: false, hooks: false, mcp: [] } });
  }
  const herdr = findProgram('herdr', env);
  // 有名单（自己的，或公共目录里现成的）就不再另写一份，也不用自己的启动入口
  const read = places(env).roster, roster = fs.existsSync(read) ? read : null;
  const settings = { ...(roster ? { registry: { file: slash(roster) } } : {}),
    scheduler: { ...(roster ? {} : { launchers }), ...(herdr ? { herdr } : {}), check: { entries: [] } } };
  return { found, herdr, registry, files, settings, roster, borrowed: roster !== null && roster !== config.registry.file, registryFile: config.registry.file, configFile: configFile(env) };
}

/** wrote(file, 类别) 记下这次新建的文件，卸载时只删这些。 */
export function apply(next, wrote = () => {}) {
  const done = [];
  const create = (file, body, kind) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { flag: 'wx' });
    wrote(file, kind);
  };
  if (next.roster) done.push(`账号名单已经有了，没动：${next.roster}`);
  else {
    for (const [file, body] of Object.entries(next.files)) if (!fs.existsSync(file)) create(file, body, 'launcher');
    create(next.registryFile, JSON.stringify(next.registry, null, 2) + '\n', 'roster');
    done.push(`写了账号名单：${next.registryFile}`);
  }
  if (fs.existsSync(next.configFile)) done.push(`配置文件已经有了，没动：${next.configFile}。后台派活要有 scheduler.check.entries（没有要查的写 []）`);
  else {
    create(next.configFile, JSON.stringify(next.settings, null, 2) + '\n', 'config');
    done.push(`写了配置：${next.configFile}`);
  }
  return done;
}

const STEPS = { accounts: '账号名单和配置', mcp: '派活工具 agent_control', entry: '网关入口', integration: 'Herdr 状态集成', autostart: '登录自启' };

/** 往现成的 config.json 里插一段 registry，别的字符不动。 */
function pointRoster({ configFile: file, roster }) {
  const text = fs.readFileSync(file, 'utf8'), at = text.indexOf('{') + 1;
  if (JSON.parse(text.replace(/^\uFEFF/, '')).registry !== undefined) throw new Error(`${file} 里已经有 registry 一段，自己加上 "file": "${slash(roster)}"`);
  const inserted = `\n  "registry": { "file": ${JSON.stringify(slash(roster))} }${/^\s*\}/.test(text.slice(at)) ? '' : ','}`, next = text.slice(0, at) + inserted + text.slice(at);
  JSON.parse(next.replace(/^\uFEFF/, ''));
  replaceFile(file, next);
  return { kind: 'text', key: 'config:registry', file, inserted };
}

/** 拿掉当初插的那一段。后来改过的留着。 */
async function textUndo({ file, inserted }, ctx) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (!text.includes(inserted)) return `后来改过，留着没动：${file}`;
  if (ctx.dry) return `会从 ${file} 里拿掉当初加的 registry 一段`;
  replaceFile(file, text.replace(inserted, () => ''));
  return `从 ${file} 里拿掉了当初加的 registry 一段`;
}

function accountItems(next, record, missing) {
  const items = [];
  const item = (key, name) => (items.push({ step: 'accounts', key, name }), items.at(-1));
  const roster = item('roster', '账号名单');
  const absent = missing.length ? `。里面没有 ${missing.join('、')}，派活派不到；名单是你的，向导不往里加` : '';
  if (next.roster) Object.assign(roster, { state: 'done', say: `已经有了，不改：${next.roster}${absent}` });
  else Object.assign(roster, { state: 'add', say: `写 ${next.registryFile}，再写 ${Object.keys(next.files).length} 个派活用的启动入口到 ${path.dirname(Object.keys(next.files)[0])}。撤销：删掉没改过的` });
  const config = item('config', '管家配置');
  if (fs.existsSync(next.configFile) && next.borrowed) {
    // 不写明的话，窗口那边读得到公共目录的名单，调度和额度读不到
    Object.assign(config, { state: 'add', say: `在 ${next.configFile} 里加 registry.file，指到 ${next.roster}，别的不动。撤销：删掉这一段` });
    config.apply = async () => pointRoster(next);
  } else if (fs.existsSync(next.configFile)) Object.assign(config, { state: 'done', say: `已经有了，不改：${next.configFile}` });
  else Object.assign(config, { state: 'add', say: `写 ${next.configFile}${next.roster ? `，账号名单指到 ${next.roster}` : ''}。撤销：没改过就删掉` });
  const write = async () => {
    apply(next, (file, kind) => record.put({ kind: 'file', key: `file:${file.toLowerCase()}`, file, what: kind, sha: sha(file) }));
    return null;
  };
  // 两项一次写完，写失败两项都算失败
  let writing;
  for (const each of items) if (each.state === 'add' && !each.apply) each.apply = () => (writing ??= write());
  return items;
}

function context(values) {
  const config = loadConfig(), moved = redirected();
  return { env: process.env, userHome: os.homedir(), redirected: moved, config, record: openRecord(config.home), dry: !values.apply,
    paths: values['path-file'] ? filePath(values['path-file']) : moved ? null : registryPath };
}

/** 名单里各账号的启动入口。名单坏了这里不管，后面读它时会报。 */
export function launchersIn(roster) {
  try { return [...new Set(JSON.parse(fs.readFileSync(roster, 'utf8').replace(/^\uFEFF/, '')).accounts.map((a) => a.launcher).filter(Boolean))]; } catch { return []; }
}

async function setup(values) {
  const skip = new Set((values.skip ?? []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean));
  const unknown = [...skip].filter((x) => !Object.hasOwn(STEPS, x));
  if (unknown.length) throw new Error(`--skip 只认 ${Object.keys(STEPS).join('、')}，不认 ${unknown.join('、')}`);
  const next = plan(), ctx = { ...context(values), found: next.found, launchers: launchersIn(next.roster) };

  console.log('缺什么（只检查，不替你装）');
  for (const c of await checks(ctx)) console.log(c.ok ? `  有    ${c.name}${c.note ? `  ${c.note}` : ''}` : `  没有  ${c.name}${c.note ? `（${c.note}）` : ''}：${c.lost}。装法：${c.how}`);
  const names = Object.keys(next.found);
  if (!names.length) { console.log(`\nPATH 里没有 ${Object.keys(CLIENTS).join('、')} 中的任何一个，装好一家再运行`); return 1; }

  // 派活工具和状态集成按本机找到的家来：名单里没有的那几家（后装的）用默认账号目录
  let accounts = next.registry.accounts, missing = [];
  if (next.roster) {
    const { loadRegistry } = await import('../window/bin/agents-registry.mjs');
    const listed = loadRegistry(next.roster).data.accounts;
    const extra = accounts.filter((a) => !listed.some((x) => x.client === a.client));
    missing = extra.map((a) => a.client);
    accounts = [...listed, ...extra];
  }
  const registry = { accounts: accounts.filter((a) => next.found[a.client]) };
  const build = {
    accounts: () => accountItems(next, ctx.record, missing),
    mcp: () => mcpItems(ctx, registry),
    entry: () => gatewayItems(ctx, names),
    integration: () => integrationItems(ctx, registry),
    autostart: () => autostartItems(ctx),
  };

  console.log(values.apply ? '\n开始做' : '\n会做什么（这是预演，什么都没写。确认后加 --apply）');
  let failed = 0;
  for (const [step, title] of Object.entries(STEPS)) {
    console.log(`\n${title}（${step}）`);
    if (skip.has(step)) { console.log('  按 --skip 跳过'); continue; }
    let items;
    try { items = await build[step](); } catch (e) { failed++; console.log(`  没法检查，这项整个没动：${e.message}`); continue; }
    for (const item of items) {
      const line = (mark, text) => console.log(`  [${mark}] ${item.name}：${text}`);
      if (item.state !== 'add') line(item.state === 'done' ? '不改' : '没做', item.say);
      else if (!values.apply) line('会做', item.say);
      else {
        try {
          const record = await item.apply();
          if (record) ctx.record.put(record);
          line('做了', item.say);
        } catch (e) { failed++; line('失败', `${e.message}`); }
      }
    }
  }
  console.log(`\n默认五项都做：${Object.keys(STEPS).join('、')}。不要哪项加 --skip，比如 --skip entry,autostart`);
  console.log(`卸载还原：node "${path.join(import.meta.dirname, 'herdr-setup.mjs')}" undo（先看），加 --apply 执行`);
  if (values.apply && ctx.record.items.length) console.log(`加过什么记在 ${ctx.record.file}。新开的终端和 AI 窗口才用得上新设置`);
  return failed ? 1 : 0;
}

// 撤的顺序和装的相反
const UNDO = { autostart: autostartUndo, integration: integrationUndo, path: gatewayUndo, switch: gatewayUndo, entry: gatewayUndo, mcp: mcpUndo, text: textUndo };
const ORDER = [...Object.keys(UNDO), 'file'];

/** values.failed 给一个数组的话，没撤成的几条也放进去。 */
export async function undo(values) {
  const ctx = context(values), records = [...ctx.record.items].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  if (!records.length) { console.log('没有向导加过的东西可撤'); return 0; }
  console.log(values.apply ? '开始撤' : '会撤什么（这是预演，什么都没动。确认后加 --apply）');
  const changed = (r) => fs.existsSync(r.file) && sha(r.file) !== r.sha;
  // 名单改过就还在用那几个启动入口
  const roster = records.find((r) => r.what === 'roster'), keepLaunchers = roster && changed(roster);
  let failed = 0;
  for (const record of records) {
    try {
      let said;
      if (record.kind !== 'file') said = await UNDO[record.kind](record, ctx);
      else if (!fs.existsSync(record.file)) said = `本来就没有了：${record.file}`;
      else if (changed(record)) said = `后来改过，留着没动：${record.file}`;
      else if (record.what === 'launcher' && keepLaunchers) said = `账号名单改过还在用它，留着：${record.file}`;
      else if (!values.apply) said = `会删掉 ${record.file}`;
      else { fs.rmSync(record.file); said = `删掉了 ${record.file}`; }
      console.log('  ' + said);
      if (values.apply) ctx.record.drop(record.key);
    } catch (e) { failed++; values.failed?.push(e.message); console.log(`  没撤成（记录留着，弄好再运行一次）：${e.message}`); }
  }
  return failed ? 1 : 0;
}

/** 同一家再加一个账号：启动入口、线路、接入了哪些（access）照这一家已有的第一个账号。command 是给人用的启动命令名，不写就没有。只算不写。 */
export function another(client, { id, home, label, command = null, dispatch = 'auto' }, registry) {
  const first = registry.accounts.find((a) => a.client === client), known = registry.clients.find((c) => c.id === client);
  if (!first || !known) throw new Error(`账号名单里还没有 ${client}，先运行不带参数的 herdr-setup`);
  if (!id || !home) throw new Error('要写 --id 编号 和 --home 账号目录');
  if (!path.isAbsolute(home)) throw new Error('--home 要写绝对路径');
  if (!['auto', 'named'].includes(dispatch)) throw new Error('--dispatch 只能是 auto 或 named');
  if (registry.accounts.some((a) => a.id === id)) throw new Error(`账号已存在：${id}`);
  if (command !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(command)) throw new Error('--command 只写命令名，如 codex2，不带路径和参数');
  const taken = command && registry.accounts.find((a) => a.command?.toLowerCase() === command.toLowerCase());
  if (taken) throw new Error(`启动命令名 ${command} 已经是 ${taken.id} 的`);
  const { homeEnv } = known.capabilities, dir = slash(home);
  return { id, client, label: label ?? `${known.label} ${id}`, command, launcher: first.launcher, home: dir, args: [], env: homeEnv ? { [homeEnv]: dir } : {},
    ...CLIENTS[client]?.another?.(dir), route: first.route, quotaSource: first.quotaSource, dispatch, confirmRule: null, access: structuredClone(first.access) };
}

const label = (client) => CLIENTS[client]?.label ?? client;
/** 给刚登记的账号补上派活工具和状态集成。返回给人看的几行，没补成的写明原因。 */
async function connect(account, values) {
  const program = findProgram(account.client), ctx = { ...context(values), found: program ? { [account.client]: program } : {} };
  if (values.apply) fs.mkdirSync(account.home, { recursive: true }); // 有的客户端要目录先在才肯写设置
  const out = [], one = { accounts: [account] };
  for (const [step, build] of [['mcp', () => mcpItems(ctx, one)], ['integration', () => integrationItems(ctx, one)]]) {
    const say = (mark, text) => out.push(`  [${mark}] ${STEPS[step]}：${text}`);
    try {
      const items = await build();
      if (!items.length) say('没补', program ? '这家还不支持' : `PATH 里没有 ${account.client}`);
      for (const item of items) {
        if (item.state !== 'add') { say(item.state === 'done' ? '不改' : '没补', item.say); continue; }
        if (values.apply) { const record = await item.apply(); if (record) ctx.record.put(record); }
        say(values.apply ? '补上了' : '会做', item.say);
      }
    } catch (e) { say('没补成', `${e.message}。登录好以后运行 herdr-setup.mjs --apply 再补`); }
  }
  return out;
}
async function manage(command, client, values) {
  const reg = await import('../window/bin/agents-registry.mjs'), { data } = reg.loadRegistry();
  if (!data.clients.some((c) => c.id === client)) throw new Error(`写明哪一家：${data.clients.map((c) => c.id).join('、')}`);
  if (command === 'revoke') {
    revoke(client);
    const held = heldClients(data.accounts).get(client);
    return [`已撤销 ${label(client)} 的同意。${held ? `现在只自动用 ${held.first}，其余的点名才用` : '现在没有多个自动账号，没有变化'}`];
  }
  if (command === 'agree') {
    if (values.apply) { agree(client); return [RISK, '', `已记下：同意 ${label(client)} 多个账号自动挑号、换号。撤销：herdr-setup.mjs revoke ${client}`]; }
    const at = agreedAt(client);
    return [RISK, '', at ? `${label(client)} 已经在 ${at} 同意过` : `看过并同意 ${label(client)} 多个账号自动挑号、换号，再运行：${agreeCommand(client)} --apply`];
  }
  const account = another(client, values, data), held = () => heldClients([...data.accounts, account]).get(client);
  const out = [RISK, ''];
  if (!values.apply) {
    out.push(`会登记 ${account.id}（${label(client)}，账号目录 ${account.home}）。确认后加 --apply`);
    out.push(...await connect(account, values));
    if (held()) out.push(`只登记的话，仍然只自动用 ${held().first}，其余的点名才用。看过上面的说明、同意自动挑号和换号，再多加一个 --agree`);
    return out;
  }
  reg.addAccount(account);
  if (values.agree) agree(client);
  out.push(`已登记 ${account.id}。用它之前，先在账号目录 ${account.home} 里登录一次`);
  out.push(...await connect(account, values));
  if (values.agree) out.push(`已记下：同意 ${label(client)} 多个账号自动挑号、换号`);
  else if (held()) out.push(`现在只自动用 ${held().first}，其余的点名才用。看过上面的说明并同意，运行：${agreeCommand(client)} --apply`);
  return out;
}

const USAGE = '用法：herdr-setup.mjs [--apply] [--skip 项,项] | undo [--apply] | add <客户端> --id 编号 --home 目录 [--label 名字] [--command 启动命令名] [--dispatch auto|named] [--apply [--agree]] | agree <客户端> [--apply] | revoke <客户端>';

// 不用 import.meta.main：版本太旧时也要跑得起来，才能说出版本不够
if (isMain(import.meta.url)) {
  try {
    leaveSessionDirs();
    const text = { type: 'string' }, flag = { type: 'boolean' };
    const { values, positionals: [command, client, ...extra] } = parseArgs({ allowPositionals: true,
      options: { apply: flag, agree: flag, id: text, home: text, label: text, command: text, dispatch: text, skip: { type: 'string', multiple: true }, 'path-file': text } });
    if (values.apply || command === 'revoke') {
      const half = halfMoved();
      if (half) throw new Error(`${half.say}。什么都没动`);
    }
    if (!command) process.exitCode = await setup(values);
    else if (command === 'undo' && !client) process.exitCode = await undo(values);
    else {
      if (!['add', 'agree', 'revoke'].includes(command) || extra.length) throw new Error(USAGE);
      console.log((await manage(command, client, values)).join('\n'));
    }
  } catch (e) { console.error(tag('初始化') + ' ' + e.message); process.exitCode = 1; }
}
