#!/usr/bin/env node
// AI 与账号总登记（agents-registry.json）的读写入口。写入和完整校验只在这里；Python 侧 agents_registry.py 只读。
//
//   node bin/agents-registry.mjs list|get <id>|session <client> <会话编号>|validate [--json]
//   node bin/agents-registry.mjs add --data '<账号 JSON>'|update <id> --data '<要改的字段 JSON>'|set-dispatch <id> auto|named|off [--json]
//   node bin/agents-registry.mjs add-client --data '<客户端 JSON>'|remove-client <编号> [--json]
//   node bin/agents-registry.mjs set-schedule <id> --data '<时间规则 JSON>'   不带 --data 就打印写法
//
// 读：主文件坏了就用 .last-good，读取方不中断。写：校验 → 原子写入 → 复读，失败退回；上一版留在 .prev。
// 各家会话文件怎么摆写在各自的适配器里（src/agents），调用方用 sessionOwner / sessionFiles，不各拼目录。
// 客户端写了 capabilities.homeEnv 的，账号的 env 里要把它指到自己的 home；例外是 home 就是
// capabilities.defaultHome（客户端默认目录）的账号，可以不写，开它时不带这个变量。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { places } from '../../src/config.mjs';
import { heldAccounts, heldClients } from '../../src/multi-account.mjs';
import { isEntry } from '../lib/settings.mjs';
import { agentOf } from '../../src/agents/index.mjs';
import { MODES as DISPATCH, SCHEDULE_HELP, modeAt, nextChange, scheduleProblems, scheduleText } from '../../src/schedule.mjs';

// 在哪由 config.json 的 registry.file 定。没写时读可以退到公共目录里现成的那份，写不行（见 src/config.mjs 的 places）
export const REGISTRY_FILE = places().roster;
const registryFile = () => process.env.AGENTS_REGISTRY_FILE || REGISTRY_FILE;
const goodFile = (file) => file + '.last-good';
const prevFile = (file) => file + '.prev';

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SECRET_KEY = /token$|secret|password|passwd|credential|cookie|api_?key|email/i;
const SECRET_VALUE = /[\w.+-]+@[\w-]+\.[a-z]{2,}|\bsk-[\w-]{12,}|\beyJ[\w-]{20,}|-----BEGIN/i;
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isAbsolute = (value) => typeof value === 'string' && /^(?:[A-Za-z]:[\\/]|\/)/.test(value);
const isStrings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const samePath = (a, b) => path.win32.normalize(a).replace(/\\+$/, '').toLowerCase() ===
  path.win32.normalize(b).replace(/\\+$/, '').toLowerCase();

// 返回问题列表，空数组表示通过。
export function problems(data) {
  const out = [];
  if (!isObject(data) || data.schema !== 1) return ['schema 必须是 1'];
  if (!Array.isArray(data.clients) || !Array.isArray(data.accounts)) return ['clients 和 accounts 必须是数组'];
  const clients = new Map();
  for (const client of data.clients) {
    const at = `clients[${client?.id ?? '?'}]`;
    if (!isObject(client) || !ID.test(client.id || '')) { out.push(`${at} id 无效`); continue; }
    if (clients.has(client.id)) out.push(`${at} 重复`);
    clients.set(client.id, client);
    if (typeof client.label !== 'string' || !client.label) out.push(`${at} 缺 label`);
    if (!isObject(client.capabilities)) out.push(`${at} capabilities 必须是对象`);
    else if (!isStrings(client.capabilities.efforts ?? [])) out.push(`${at} efforts 必须是字符串数组`);
    if (!Array.isArray(client.models) || client.models.some((m) => !isObject(m) || typeof m.id !== 'string' || !isStrings(m.efforts)))
      out.push(`${at} models 每项要有 id 和 efforts`);
    if (typeof client.modelSource !== 'string' || !client.modelSource) out.push(`${at} 缺 modelSource`);
    if (client.modelSource === 'static' && !client.models?.length) out.push(`${at} 静态模型清单不能为空`);
  }
  const ids = new Set(), homes = [];
  for (const account of data.accounts) {
    const at = `accounts[${account?.id ?? '?'}]`;
    if (!isObject(account) || !ID.test(account.id || '')) { out.push(`${at} id 无效`); continue; }
    if (ids.has(account.id)) out.push(`${at} 重复`);
    ids.add(account.id);
    if (!clients.has(account.client)) out.push(`${at} client 未登记：${account.client}`);
    if (typeof account.label !== 'string' || !account.label) out.push(`${at} 缺 label`);
    if (account.command !== null && (typeof account.command !== 'string' || !account.command)) out.push(`${at} command 要写命令名或 null`);
    if (!DISPATCH.includes(account.dispatch)) out.push(`${at} dispatch 只能是 ${DISPATCH.join('/')}`);
    if (account.schedule !== undefined) {
      const bad = scheduleProblems(account.schedule);
      if (account.dispatch === 'off') bad.push('停用的账号不能带时间规则');
      if (!bad.length && account.schedule.text !== scheduleText(account.schedule)) bad.push('说明和规则对不上，用 set-schedule 写');
      out.push(...bad.map((b) => `${at} schedule ${b}`));
    }
    if (account.launcher === null ? account.dispatch !== 'off' : !isAbsolute(account.launcher))
      out.push(`${at} launcher 要绝对路径，只有停用的账号可以是 null`);
    if (!isAbsolute(account.home)) out.push(`${at} home 要绝对路径`);
    else {
      const twin = homes.find((item) => samePath(item.home, account.home));
      if (twin) out.push(`${at} 和 ${twin.id} 用了同一个 home`);
      homes.push(account);
    }
    if (!isStrings(account.args)) out.push(`${at} args 必须是字符串数组`);
    if (!isObject(account.env) || Object.values(account.env).some((v) => typeof v !== 'string')) out.push(`${at} env 必须是字符串键值`);
    else {
      const capabilities = clients.get(account.client)?.capabilities, key = capabilities?.homeEnv;
      if (key && !usesDefaultHome(account, capabilities) && (!account.env[key] || !isAbsolute(account.home) || !samePath(account.env[key], account.home)))
        out.push(`${at} env.${key} 必须和 home 一致`);
    }
    if (typeof account.route !== 'string' || !account.route) out.push(`${at} 缺 route`);
    for (const field of ['quotaSource', 'confirmRule'])
      if (account[field] !== null && (typeof account[field] !== 'string' || !account[field])) out.push(`${at} ${field} 要写名字或 null`);
    const access = account.access;
    if (!isObject(access) || ['rules', 'skills', 'hooks'].some((k) => typeof access[k] !== 'boolean') || !isStrings(access.mcp))
      out.push(`${at} access 要有 rules/skills/hooks 布尔值和 mcp 数组`);
  }
  for (const client of clients.values()) {
    const auto = data.accounts.filter((a) => a?.client === client.id && a.dispatch !== 'off');
    if (auto.length && !client.capabilities?.dispatch) out.push(`clients[${client.id}] 不支持派活，账号只能是 off`);
  }
  (function scan(value, where) {
    if (typeof value === 'string' && SECRET_VALUE.test(value)) out.push(`${where} 疑似密钥或邮箱，不能写进登记`);
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      if (!Array.isArray(value) && SECRET_KEY.test(key)) out.push(`${where}.${key} 疑似凭证字段，不能写进登记`);
      scan(item, `${where}.${key}`);
    }
  })(data, 'registry');
  return out;
}

const parse = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
function checked(file) {
  let data;
  try { data = parse(file); } catch (e) { return { data: null, errors: [e.code === 'ENOENT' ? '文件不存在' : '不是合法 JSON'] }; }
  const errors = problems(data);
  return { data: errors.length ? null : data, errors };
}

let cached = null;
// { data, degraded, errors }：degraded 表示主文件坏了，正在用上一份好的。
export function loadRegistry(file = registryFile()) {
  let stamp = null;
  try { const s = fs.statSync(file); stamp = `${file}|${s.mtimeMs}|${s.size}`; } catch {}
  if (stamp && cached?.stamp === stamp) return cached.result;
  const main = checked(file);
  let result = { data: main.data, degraded: false, errors: main.errors };
  if (!main.data) {
    const good = checked(goodFile(file));
    if (!good.data) throw new Error(`总登记不可用：${main.errors[0]}；上一份好的也不可用：${good.errors[0]}`);
    result = { data: good.data, degraded: true, errors: main.errors };
  } else cached = { stamp, result };
  return result;
}

// ---- 查询。registry 参数只给测试用，平时读总登记。----
const dataOf = (registry) => registry ?? loadRegistry().data;
export const accounts = (registry) => dataOf(registry).accounts;
export const clients = (registry) => dataOf(registry).clients;
export const account = (id, registry) => accounts(registry).find((a) => a.id === id) || null;
export const client = (id, registry) => clients(registry).find((c) => c.id === id) || null;
export const clientOf = (id, registry) => account(id, registry)?.client ?? null;
export const accountsOf = (clientId, registry) => accounts(registry).filter((a) => a.client === clientId);
export const dispatchClients = (registry) => clients(registry).filter((c) => c.capabilities.dispatch).map((c) => c.id);
// 此刻的派活权限，设了时间规则的按时间算。dispatch 字段表示基础派活权限，不随时间变。
// 同家有多个自动账号、用户还没同意自动挑号时，排第一以外的按点名才用算。
export const permissionNow = (id, registry, now) => {
  const mode = modeAt(account(id, registry), now);
  return mode === 'auto' && heldAccounts(accounts(registry)).has(id) ? 'named' : mode;
};
// 这家还没同意多账号自动挑号、换号
export const rotationHeld = (clientId, registry) => heldClients(accounts(registry)).has(clientId);
export { modeAt, nextChange };
// 没点名账号时用哪个：该客户端里第一个「自动」的号。
export const defaultAccount = (clientId, registry) => accountsOf(clientId, registry).find((a) => a.dispatch === 'auto')?.id ?? null;
// 原生配置和手动启动使用登记顺序，不受派活权限影响。
export const primaryAccount = (clientId, registry) => accountsOf(clientId, registry)[0]?.id ?? null;
export const manualOnly = (id, registry) => permissionNow(id, registry) === 'named';
export const canonicalClient = (name, registry) =>
  clients(registry).find((c) => c.id === name || c.capabilities.aliases?.includes(name))?.id ?? name;
// 所有客户端档位的并集，按总登记里最长的那份排序。
export function effortLevels(registry) {
  const lists = clients(registry).map((c) => c.capabilities.efforts ?? []).sort((a, b) => b.length - a.length);
  return [...new Set(lists.flat())];
}
// 能传档位的客户端都认的档位：任务文件和命令行里写的档位按这份校验，不管最后落到哪家。
export function commonEfforts(registry) {
  const lists = clients(registry).filter((c) => c.capabilities.effortFlag).map((c) => c.capabilities.efforts);
  return (lists[0] ?? []).filter((level) => lists.every((list) => list.includes(level)));
}
// 登记里位于用户目录下的账号目录，跟着当前进程的用户目录走（测试会把它换成临时目录）。
export function accountHome(value, { home = os.homedir(), registry } = {}) {
  const item = typeof value === 'string' ? account(value, registry) : value;
  if (!item) return null;
  const under = /^[a-z]:[\\/]users[\\/][^\\/]+[\\/](.+)$/i.exec(item.home)?.[1];
  const inside = path.normalize(item.home).toLowerCase().startsWith(path.normalize(home + '/').toLowerCase());
  return under && !inside ? path.join(home, under) : path.normalize(item.home);
}

// ---- 会话文件 ----
export const agyDataDir = agentOf('agy').sessions.dataDir;
// agy 状态栏脚本不分账号，ctx-/runtime-/named- 缓存统一写在默认号目录，文件名带会话编号。
export const agyCacheDir = (options = {}) => path.join(agyDataDir(accountHome(primaryAccount('agy', options.registry), options)), 'cache');
const validSession = (id) => /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id || '');
export const sessionFiles = (clientId, home, id) => (validSession(id) && agentOf(clientId).sessions?.files(home, id)) || [];

// 会话属于哪个账号。查不到返回 null；同一编号在多个账号里都有就抛错，不猜。
export function sessionOwner(clientId, id, options = {}) {
  const kind = canonicalClient(clientId, options.registry);
  if (!agentOf(kind).sessions) throw new Error(`不支持按会话查账号的客户端：${clientId}`);
  const hits = new Map();
  for (const item of accountsOf(kind, options.registry)) {
    const home = accountHome(item, options);
    for (const file of sessionFiles(kind, home, id)) {
      // 账号目录之间可能有联接，同一个真实文件只算第一个账号的。
      const real = fs.realpathSync.native(file).toLowerCase();
      if (!hits.has(real)) hits.set(real, { account: item.id, home, file });
    }
  }
  const owners = [...new Set([...hits.values()].map((hit) => hit.account))];
  if (owners.length > 1) throw new Error(`会话 ${id} 同时出现在 ${owners.join('、')}，无法判断账号`);
  return [...hits.values()][0] ?? null;
}

// 当前进程用的账号目录：客户端自己的环境变量优先，没有就是默认号。
export function currentHome(clientId, { env = process.env, ...options } = {}) {
  const key = client(clientId, options.registry)?.capabilities.homeEnv;
  return (key && env[key]) || accountHome(primaryAccount(clientId, options.registry), options);
}
// 会话所在的账号目录；查不到就用当前进程的目录，读取方自然读不到，不会误读别人的。
export const sessionHome = (clientId, id, options = {}) =>
  sessionOwner(clientId, id, options)?.home ?? currentHome(canonicalClient(clientId, options.registry), options);
// 账号就用客户端自己的默认目录（名单里写了 capabilities.defaultHome），又没设目录变量：
// 开它时不带这个变量。带了它，有的客户端会换一处读自己的设置。
function usesDefaultHome(item, capabilities) {
  const { homeEnv, defaultHome } = capabilities ?? {};
  if (!homeEnv || !defaultHome || homeEnv in item.env || typeof item.home !== 'string') return false;
  return path.resolve(item.home).toLowerCase() === path.resolve(defaultHome.replace(/^~/, () => os.homedir())).toLowerCase();
}
// 开某个账号时要带的环境变量。同家别的号才用的变量，若已继承进来就清空。
export function accountEnv(id, { env = process.env, ...options } = {}) {
  const { registry } = options, item = account(id, registry);
  if (!item) return {};
  const { capabilities } = client(item.client, registry), homeKey = capabilities.homeEnv, bare = usesDefaultHome(item, capabilities);
  const inherited = [...accountsOf(item.client, registry).flatMap((a) => Object.keys(a.env)), ...(bare ? [homeKey] : [])]
    .filter((key) => !(key in item.env) && env[key]);
  return { ...Object.fromEntries(inherited.map((key) => [key, ''])), ...item.env, ...(homeKey && !bare ? { [homeKey]: accountHome(item, options) } : {}) };
}

// ---- 写入 ----
/** 要改的是哪份。只认写明的位置：读的是公共目录退回来的那份时不写，免得改到别的程序的文件，或另写出半份来。 */
function writableFile() {
  if (process.env.AGENTS_REGISTRY_FILE) return process.env.AGENTS_REGISTRY_FILE;
  const { registry, roster } = places();
  if (registry !== roster) throw new Error(`没写：名单读的是公共目录里的 ${roster}，配置里没写明能改它。再运行一次安装向导，或在 config.json 里写上 "registry": { "file": "${roster.replaceAll('\\', '/')}" }`);
  return registry;
}
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, text, 'utf8'); fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withLock(file, action) {
  const lock = file + '.lock';
  for (let i = 0; ; i++) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age > 30_000) { fs.rmSync(lock, { force: true }); continue; }
      if (i >= 50) throw new Error('总登记正在被另一个命令修改，稍后再试');
      sleep(100);
    }
  }
  try { return action(); } finally { fs.rmSync(lock, { force: true }); }
}

// 主文件好就刷新 .last-good；坏了就留下坏的那份并退回。返回 { ok, restored, errors, broken }。
export function repairRegistry(file = writableFile()) {
  return withLock(file, () => {
    const main = checked(file);
    if (main.data) {
      const text = fs.readFileSync(file, 'utf8');
      let same = false;
      try { same = fs.readFileSync(goodFile(file), 'utf8') === text; } catch {}
      if (!same) writeAtomic(goodFile(file), text);
      return { ok: true, restored: false, errors: [] };
    }
    const good = checked(goodFile(file));
    if (!good.data) return { ok: false, restored: false, errors: main.errors };
    let broken = null;
    if (fs.existsSync(file)) { broken = `${file}.broken-${Date.now()}`; fs.copyFileSync(file, broken); }
    writeAtomic(file, fs.readFileSync(goodFile(file), 'utf8'));
    return { ok: true, restored: true, errors: main.errors, broken };
  });
}

export function writeRegistry(change, file = writableFile()) {
  repairRegistry(file);
  return withLock(file, () => {
    const before = fs.readFileSync(file, 'utf8');
    const next = change(structuredClone(parse(file)));
    const errors = problems(next);
    if (errors.length) throw new Error('未写入：' + errors.join('；'));
    const text = JSON.stringify(next, null, 2) + '\n';
    writeAtomic(prevFile(file), before);
    writeAtomic(file, text);
    const after = checked(file);
    if (!after.data) { writeAtomic(file, before); throw new Error('写入后复读没通过，已退回上一版：' + after.errors[0]); }
    writeAtomic(goodFile(file), text);
    return after.data;
  });
}
const replaceAccount = (id, edit) => (data) => {
  const i = data.accounts.findIndex((a) => a.id === id);
  if (i < 0) throw new Error(`没有这个账号：${id}`);
  data.accounts[i] = edit(data.accounts[i]);
  return data;
};
export const addAccount = (value, file) => writeRegistry((data) => {
  if (!isObject(value)) throw new Error('账号内容必须是 JSON 对象');
  if (data.accounts.some((a) => a.id === value.id)) throw new Error(`账号已存在：${value.id}`);
  data.accounts.push({ command: null, args: [], env: {}, quotaSource: null, dispatch: 'named', confirmRule: null, ...value });
  return data;
}, file);
export const updateAccount = (id, patch, file) => writeRegistry(replaceAccount(id, (old) => {
  if (!isObject(patch)) throw new Error('修改内容必须是 JSON 对象');
  if ('id' in patch && patch.id !== id) throw new Error('不能改账号 id');
  return { ...old, ...patch, ...(patch.access ? { access: { ...old.access, ...patch.access } } : {}) };
}), file);
export const setDispatch = (id, value, file) => {
  if (!DISPATCH.includes(value)) throw new Error(`派活权限只能是 ${DISPATCH.join('/')}`);
  // 选了固定的一档，时间规则停用；规则本身留在 lastSchedule，点回「自定义」可以原样恢复（用户 2026-12-19 定）
  return writeRegistry(replaceAccount(id, ({ schedule, ...old }) => ({ ...old, dispatch: value, ...(schedule ? { lastSchedule: schedule } : {}) })), file);
};
export const setSchedule = (id, value, file) => {
  const bad = scheduleProblems(value);
  if (bad.length) throw new Error('未写入：' + bad.join('；') + '\n' + SCHEDULE_HELP);
  const { rules, otherwise } = value;
  return writeRegistry(replaceAccount(id, (old) => ({ ...old, dispatch: old.dispatch === 'off' ? 'named' : old.dispatch,
    schedule: { rules, otherwise, text: scheduleText(value) } })), file);
};

/** 加一家客户端。原样写，不补默认字段：调用方要拿读回来的和自己传的逐字段对。 */
export const addClient = (value, file) => writeRegistry((data) => {
  if (!isObject(value)) throw new Error('客户端内容必须是 JSON 对象');
  const taken = data.clients.find((c) => c.id === value.id || c.capabilities?.aliases?.includes(value.id));
  if (taken) throw new Error(taken.id === value.id ? `客户端已存在：${value.id}` : `${value.id} 已经是 ${taken.id} 的别名`);
  data.clients.push(value);
  return data;
}, file);
/** 删一家客户端，名下还有账号的不删。返回删掉的那条。 */
export function removeClient(id, file) {
  let removed;
  writeRegistry((data) => {
    removed = data.clients.find((c) => c.id === id);
    if (!removed) throw new Error(`没有这个客户端：${id}`);
    const own = data.accounts.filter((a) => a.client === id).map((a) => a.id);
    if (own.length) throw new Error(`${id} 名下还有账号，没删：${own.join('、')}`);
    data.clients = data.clients.filter((c) => c !== removed);
    return data;
  }, file);
  return removed;
}

export function main(argv) {
  const json = argv.includes('--json');
  const at = argv.indexOf('--data');
  const raw = at >= 0 ? argv[at + 1] : null;
  const [command, ...rest] = argv.filter((item, i) => item !== '--json' && (at < 0 || (i !== at && i !== at + 1)));
  const payload = () => {
    if (!raw) throw new Error('缺 --data');
    try { return JSON.parse(raw === '-' ? fs.readFileSync(0, 'utf8') : raw); } catch { throw new Error('--data 不是合法 JSON'); }
  };
  const print = (value, text) => console.log(json ? JSON.stringify(value, null, 2) : text ?? JSON.stringify(value, null, 2));
  const usage = () => { throw new Error('用法：list | get <id> | session <client> <会话编号> | validate | add --data <JSON> | update <id> --data <JSON> | set-dispatch <id> auto|named|off | set-schedule <id> --data <JSON> | add-client --data <JSON> | remove-client <id>，都可加 --json'); };
  const changed = (id, data) => print({ ok: true, account: data.accounts.find((a) => a.id === id) }, `已写入：${id}`);
  switch (command) {
    case 'list': {
      const { data, degraded, errors } = loadRegistry();
      print({ ...data, degraded, ...(degraded ? { errors } : {}) }, data.accounts.map((a) => `${a.id}\t${a.client}\t${a.label}\t${a.dispatch}\t${a.home}`).join('\n'));
      return 0;
    }
    case 'get': {
      if (!rest[0]) usage();
      const item = account(rest[0]);
      print(item, item ? undefined : `没有这个账号：${rest[0]}`);
      return item ? 0 : 1;
    }
    case 'session': {
      if (rest.length !== 2) usage();
      const hit = sessionOwner(rest[0], rest[1]);
      print(hit, hit ? `${hit.account}\t${hit.home}\t${hit.file}` : '查不到这个会话');
      return hit ? 0 : 1;
    }
    case 'validate': {
      const result = repairRegistry();
      print(result, result.restored ? `主文件有问题，已退回上一份好的。坏的留在 ${result.broken}：${result.errors.join('；')}`
        : result.ok ? '总登记通过校验' : '总登记有问题且没有可退回的版本：' + result.errors.join('；'));
      return result.ok && !result.restored ? 0 : 1;
    }
    case 'add': { const value = payload(); changed(value?.id, addAccount(value)); return 0; }
    case 'update': { if (!rest[0]) usage(); changed(rest[0], updateAccount(rest[0], payload())); return 0; }
    // ai-access 先不给内容跑一次 add-client 探测有没有这条命令：那样在 payload() 就报错，提示里不能出现 usage() 那种说法
    case 'add-client': {
      const value = payload(), client = addClient(value).clients.find((c) => c.id === value.id);
      print({ ok: true, client }, `已写入：${client.id}`);
      return 0;
    }
    case 'remove-client': {
      if (rest.length !== 1) usage();
      print({ ok: true, client: removeClient(rest[0]) }, `已删除：${rest[0]}`);
      return 0;
    }
    case 'set-dispatch': { if (rest.length !== 2) usage(); changed(rest[0], setDispatch(rest[0], rest[1])); return 0; }
    case 'set-schedule': {
      if (rest.length !== 1) usage();
      if (!raw) { print({ help: SCHEDULE_HELP }, SCHEDULE_HELP); return 0; }
      const item = setSchedule(rest[0], payload()).accounts.find((a) => a.id === rest[0]), next = nextChange(item);
      const when = next && new Date(next).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
      print({ ok: true, text: item.schedule.text, now: modeAt(item), nextChange: next }, `已写入 ${rest[0]}：${item.schedule.text}\n现在是 ${modeAt(item)}，${when ? '下次换档在北京时间 ' + when : '8 天内不换档'}`);
      return 0;
    }
    default: usage();
  }
}

if (isEntry(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: e.message }));
    else console.error(e.message);
    process.exitCode = 2;
  }
}
