// 给每家、每个账号目录登记派活工具 agent_control。有官方命令的用官方命令，没有的只往配置文件里加自己这一项。
import fs from 'node:fs';
import path from 'node:path';
import { agentOf } from '../../src/agents/index.mjs';
import { INSTALL } from '../../src/channel.mjs';
import { realFile } from '../../src/pointer.mjs';
import { findProgram, run, same, slash, writeFile } from './common.mjs';

export const NAME = 'agent_control';
const SCRIPT = slash(path.join(INSTALL, 'scheduler', 'agent-control.mjs'));
const OURS = /[\\/]agent-control\.mjs$/i;

const mcpOf = (client) => agentOf(client).mcp;
// 有官方命令的几家：参数怎么写在各自的适配器里
const add = (client) => mcpOf(client).add(NAME, SCRIPT), remove = (client) => mcpOf(client).remove(NAME);

/** 这个账号的登记写在哪个文件、能不能用官方命令、命令要带什么环境。没有 mcp 能力的客户端只算环境变量。 */
export function target(client, home, { userHome, env }) {
  const agent = agentOf(client), own = agent.mcp, setup = agent.setup;
  const standard = Boolean(setup?.home) && same(home, path.join(userHome, setup.home));
  const file = typeof own?.file === 'function' ? path.normalize(own.file(home, { standard, userHome })) : null;
  const homeEnv = own?.homeEnv ?? setup?.capabilities?.homeEnv;
  const childEnv = { ...env };
  if (homeEnv) {
    // 默认目录不带变量：设置了可能会让客户端换一处读自己的设置
    for (const key of Object.keys(childEnv)) if (key.toUpperCase() === homeEnv.toUpperCase()) delete childEnv[key];
    if (!standard) childEnv[homeEnv] = path.normalize(home);
  }
  const official = Boolean(own?.add) && (standard || !own.commandOnlyDefault);
  return { file, env: childEnv, official };
}

// BOM 留着，写回去还在
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** 没有返回 null。不是 UTF-8 的抛错：硬读进来再写回去，原来的中文会变成乱码。 */
function read(file) {
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return utf8.decode(bytes); } catch { throw new Error(`${file} 不是 UTF-8 编码，没把握，不改`); }
}
const parse = (text) => JSON.parse(text.replace(/^\uFEFF/, ''));

function tomlEntry(text) {
  const section = text.match(/^[ \t]*\[mcp_servers\.(?:agent_control|"agent_control")\][ \t]*\r?$([\s\S]*?)(?=^[ \t]*\[|(?![\s\S]))/m);
  if (!section) return /^[^#\n]*\bagent_control\b["']?\s*=/m.test(text) ? undefined : null;
  const list = section[1].match(/^[ \t]*args[ \t]*=[ \t]*\[([\s\S]*?)\]/m)?.[1] ?? '';
  return { args: [...list.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)].map((m) => (m[1] === undefined ? m[2] : JSON.parse(`"${m[1]}"`))) };
}

/** 现在登记的是什么：null 没登记，undefined 看不懂。 */
export function current(file) {
  const text = read(file);
  if (text === null || !text.trim()) return null;
  if (file.endsWith('.toml')) return tomlEntry(text);
  try {
    const data = parse(text), servers = data.mcpServers;
    if (servers === undefined) return null;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return undefined;
    return servers[NAME] ?? null;
  } catch { return undefined; }
}

const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])])) : value);

/**
 * 这一项现在的完整内容，撤销时整项一样才删。codex 的子表（如环境变量）算在内；
 * 它自己记的逐个工具授权（.tools.）不算改过。
 */
export function whole(file) {
  if (!file.endsWith('.toml')) return JSON.stringify(sorted(current(file)));
  const sections = (read(file) ?? '').split(/^(?=[ \t]*\[)/m).filter((s) => /^[ \t]*\[+mcp_servers\.(?:agent_control|"agent_control")(?=[.\]])/.test(s) && !/^[ \t]*\[+[^\]]*\.tools[.\]]/.test(s));
  return sections.map((s) => s.replaceAll('\r', '').trim()).join('\n');
}

/** 对象里各成员在原文里的起止位置。只用在已经能解析的 JSON 上。 */
function members(text, open) {
  const space = (i) => { while (/\s/.test(text[i])) i++; return i; };
  const quoted = (i) => { for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++; return i + 1; };
  const value = (i) => {
    if (text[i] === '"') return quoted(i);
    if (text[i] !== '{' && text[i] !== '[') { while (!/[\s,}\]]/.test(text[i])) i++; return i; }
    for (let depth = 0; ; i++) {
      if (text[i] === '"') i = quoted(i) - 1;
      else if (text[i] === '{' || text[i] === '[') depth++;
      else if ((text[i] === '}' || text[i] === ']') && !--depth) return i + 1;
    }
  };
  const list = [];
  let i = space(open + 1);
  while (text[i] !== '}') {
    const start = i, keyEnd = quoted(i), from = space(space(keyEnd) + 1), end = value(from);
    list.push({ key: JSON.parse(text.slice(start, keyEnd)), start, from, end });
    i = space(end);
    if (text[i] === ',') i = space(i + 1);
  }
  return { list, close: i };
}

const lineIndent = (text, at) => text.slice(text.lastIndexOf('\n', at) + 1).match(/^[ \t]*/)[0];

/** 往 mcpServers 里加一项，别的字符一个不动。返回新内容和插进去的那一段。 */
export function addServer(text, entry) {
  const top = members(text, text.indexOf('{')), servers = top.list.find((m) => m.key === 'mcpServers');
  const open = servers ? servers.from : text.indexOf('{');
  const [key, value] = servers ? [NAME, entry] : ['mcpServers', { [NAME]: entry }];
  const { list } = servers ? members(text, open) : top;
  const flat = !text.trim().includes('\n'), nl = text.includes('\r\n') ? '\r\n' : '\n';
  const unit = text.match(/\n([ \t]+)\S/)?.[1] ?? '  ';
  const indent = list.length ? lineIndent(text, list[0].start) : lineIndent(text, open) + unit;
  const body = `${JSON.stringify(key)}: ${flat ? JSON.stringify(value) : JSON.stringify(value, null, unit).replaceAll('\n', nl + indent)}`;
  let at, inserted;
  if (list.length) { at = list.at(-1).end; inserted = flat ? `,${body}` : `,${nl}${indent}${body}`; }
  else { at = open + 1; inserted = flat ? body : `${nl}${indent}${body}${/^\s*\n/.test(text.slice(at)) ? '' : nl + lineIndent(text, open)}`; }
  return { text: text.slice(0, at) + inserted + text.slice(at), inserted };
}

/** 拿掉自己那一项。没被别人动过就按当初插的那一段删，和原来一字不差。 */
export function removeServer(text, inserted) {
  const once = inserted && text.indexOf(inserted) >= 0 && text.indexOf(inserted) === text.lastIndexOf(inserted);
  if (once) {
    const out = text.replace(inserted, () => '');
    try { parse(out); return out; } catch {} // 后面又加了别的项时，逗号对不上，改按位置删
  }
  const servers = members(text, text.indexOf('{')).list.find((m) => m.key === 'mcpServers');
  const { list, close } = members(text, servers.from), i = list.findIndex((m) => m.key === NAME);
  if (i < 0) return text;
  const [from, to] = i > 0 ? [list[i - 1].end, list[i].end] : list.length > 1 ? [list[0].start, list[1].start] : [servers.from + 1, close];
  return text.slice(0, from) + text.slice(to);
}

const describe = (client, account) => `${account.label ?? client}（${account.home}）`;

/** 要做的事。registry 是账号名单。 */
export function mcpItems(ctx, registry) {
  const items = [], seen = new Set();
  for (const account of registry.accounts) {
    const client = account.client;
    if (!mcpOf(client)) continue;
    const to = target(client, account.home, ctx), key = `mcp:${to.file.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = { step: 'mcp', key, name: describe(client, account) };
    items.push(item);
    const program = findProgram(client, ctx.env);
    let now;
    try { now = current(to.file); } catch (e) { item.state = 'unsure'; item.say = e.code ? `读不了 ${to.file}（${e.code}），不改` : e.message; continue; }
    if (now === undefined) { item.state = 'unsure'; item.say = `看不懂 ${to.file} 里现有的写法，没把握，不改`; continue; }
    if (now) {
      const script = now.args?.find?.((a) => OURS.test(a));
      if (script && fs.existsSync(script)) { item.state = 'done'; item.say = `已接好，不改（${to.file}，指向 ${script}）`; }
      else { item.state = 'unsure'; item.say = `${to.file} 里已经有个叫 ${NAME} 的登记，指的不是管家现有的程序，没把握，不改`; }
      continue;
    }
    if (ctx.record.get(key)) { item.state = 'unsure'; item.say = `装过之后被删掉了，不重新加。要重装先运行 undo --apply`; continue; }
    if (!program) { item.state = 'unsure'; item.say = 'PATH 里没有这家的程序，不登记'; continue; }
    item.state = 'add';
    const how = to.official ? `运行 ${client} ${add(client).join(' ')}，写进 ${to.file}` : `在 ${to.file} 的 mcpServers 里加 ${NAME} 一项，其余不动`;
    item.say = `${how}。撤销：${to.official ? `${client} ${remove(client).join(' ')}` : '删掉这一项'}`;
    item.apply = async () => {
      const entry = { command: 'node', args: [SCRIPT] };
      const record = { kind: 'mcp', key, client, home: account.home, file: to.file, script: SCRIPT, official: to.official };
      if (to.official) {
        // 命令报了错但已经写进去的，也要记下来，不然撤不掉
        let failed;
        try { await run(program, add(client), to.env); } catch (e) { failed = e; }
        if (!current(to.file)?.args?.includes(SCRIPT)) throw failed ?? new Error(`命令跑完了，但 ${to.file} 里没看到这一项`);
      } else {
        const text = read(to.file);
        if (text === null || !text.trim()) {
          writeFile(to.file, JSON.stringify({ mcpServers: { [NAME]: entry } }, null, 2) + '\n');
          record.created = text === null;
        } else {
          const next = addServer(text, entry);
          parse(next.text);
          writeFile(to.file, next.text);
          record.inserted = next.inserted;
        }
      }
      return { ...record, entry: whole(to.file) };
    };
  }
  return items;
}

/** 撤销一项。返回给人看的话；抛错表示这次没撤成，记录留着下次再来。 */
export async function mcpUndo(record, ctx) {
  const now = current(record.file);
  if (now === undefined) throw new Error(`看不懂 ${record.file} 现在的写法，先改好再撤`);
  if (now === null) return `派活工具本来就不在了：${record.file}`;
  if (whole(record.file) !== record.entry) return `派活工具这一项后来改过，留着没动：${record.file}`;
  if (ctx.dry) return `会拿掉派活工具：${record.file}`;
  if (record.official) {
    const program = findProgram(record.client, ctx.env);
    if (!program) throw new Error(`PATH 里没有 ${record.client}，没法用它的命令删 ${record.file} 里的 ${NAME}`);
    await run(program, remove(record.client), target(record.client, record.home, ctx).env);
    if (current(record.file) !== null) throw new Error(`命令跑完了，${record.file} 里还有 ${NAME}`);
  } else {
    const next = removeServer(read(record.file), record.inserted), data = parse(next);
    const empty = Object.keys(data).every((k) => k === 'mcpServers') && !Object.keys(data.mcpServers ?? {}).length;
    if (record.created && empty) fs.rmSync(realFile(record.file)); // 是链接的话只删建出来的那个文件
    else writeFile(record.file, next);
  }
  return `拿掉了派活工具：${record.file}`;
}
