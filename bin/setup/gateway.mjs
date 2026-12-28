// 网关入口：让用户照常敲 claude、codex、agy、kimi 就走网关。
// 做法：给每家生成一个同名小程序放进单独的目录，把这个目录排到用户 PATH 最前面。原程序不改不盖。
// 原来的启动脚本里已经接了网关的认出来不动；认不准的也不动。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { INSTALL, envKey } from '../../src/channel.mjs';
import { POINTER, dropPointer, readPointer, realFile, writePointer } from '../../src/pointer.mjs';
import { ENTRY_MARK, npmTarget } from '../../launcher/entry.mjs';
import { findProgram, same, writeFile } from './common.mjs';

export const ENTRY_DIR = path.join(INSTALL, 'build', 'entry');
const SOURCE = path.join(INSTALL, 'launcher', 'entry.cs');
const SCRIPT = path.join(INSTALL, 'launcher', 'entry.mjs');

const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const readText = (file) => {
  try { return fs.statSync(file).size < 1 << 19 ? fs.readFileSync(file, 'utf8') : ''; } catch { return ''; }
};

/** PATH 那一串拆成目录，%变量% 展开。 */
export function dirsOf(value, env) {
  return String(value ?? '').split(';').map((d) => d.replaceAll('"', '').replace(/%([^%]+)%/g, (all, name) => env[envKey(env, name.toUpperCase())] ?? all))
    .filter((d) => d && path.isAbsolute(d));
}

/** 三种命令行各自会先找到哪个文件。 */
const SHELLS = {
  命令提示符: ['.com', '.exe', '.bat', '.cmd'],
  PowerShell: ['.ps1', '.com', '.exe', '.bat', '.cmd'],
  'Git Bash': ['', '.exe'],
};
function resolve(client, dirs, extensions) {
  for (const dir of dirs) for (const extension of extensions) if (isFile(path.join(dir, client + extension))) return path.join(dir, client + extension);
  return null;
}

// 启动脚本里接了网关的几种写法
const HOOK = /(?:Enter|Exit)-Herdwarden|herdr-env\.(?:ps1|cmd|sh)|herdr-gate\.mjs|herdr-entry\.cmd|Herdwarden[\\/]+location\.json/;
const SWITCHED = /herdr-gate\.mjs|herdr-entry\.cmd|Herdwarden[\\/]+location\.json/;

/** 顺着脚本里提到的脚本往下找接网关的代码，返回看过的命中内容。 */
function hooks(file, userHome, seen = new Set(), depth = 0) {
  const full = path.resolve(file);
  if (seen.has(full.toLowerCase()) || depth > 3 || /[\\/]node_modules[\\/]/i.test(full)) return [];
  seen.add(full.toLowerCase());
  const text = readText(full), dir = path.dirname(full), found = HOOK.test(text) ? [text] : [];
  for (const [token] of text.matchAll(/[^\s"'`()=<>|;,&]+\.(?:ps1|cmd|bat|mjs|sh)(?![\w.])/gi)) {
    const value = token.replace(/%~dp0|\$\{?PSScriptRoot\}?[\\/]?/gi, () => dir + path.sep)
      .replace(/^(?:%USERPROFILE%|\$env:USERPROFILE|\$\{?HOME\}?|~)(?=[\\/])/i, () => userHome)
      .replace(/^\/([a-z])\//i, '$1:/');
    for (const candidate of path.isAbsolute(value) ? [value] : [path.join(dir, value), path.join(userHome, value)]) {
      if (isFile(candidate)) found.push(...hooks(candidate, userHome, seen, depth + 1));
    }
  }
  return found;
}

/** 一个入口文件是什么：plain 原程序或 npm 的转手脚本，hooked 已经接了网关，unknown 认不出。 */
function classify(file, userHome) {
  if (/\.(exe|com)$/i.test(file)) return { kind: 'plain' };
  const found = hooks(file, userHome);
  if (found.length) return { kind: 'hooked', switched: found.some((text) => SWITCHED.test(text)) };
  if (/\.(cmd|bat)$/i.test(file)) return { kind: npmTarget(file) ? 'plain' : 'unknown' };
  const text = readText(file);
  return { kind: /\$basedir/.test(text) && /node_modules/.test(text) ? 'plain' : 'unknown' };
}

/** PowerShell 或 Git Bash 的配置里有没有盖过 PATH 的写法。 */
function overridden(client, bashProgram, userHome, documents) {
  const name = client.replace(/\W/g, '\\$&');
  for (const file of ['PowerShell', 'WindowsPowerShell'].flatMap((d) => ['Microsoft.PowerShell_profile.ps1', 'profile.ps1'].map((f) => path.join(documents, d, f)))) {
    if (new RegExp(`^\\s*(?:function\\s+(?:global:)?|(?:Set|New)-Alias\\s+(?:-Name\\s+)?)${name}(?=[\\s({]|$)`, 'im').test(readText(file))) return `${file} 里自己定义了 ${client}`;
  }
  const at = bashProgram && path.dirname(bashProgram).toLowerCase();
  for (const file of ['.bashrc', '.bash_profile', '.profile'].map((f) => path.join(userHome, f))) {
    const text = readText(file);
    if (new RegExp(`^\\s*(?:alias\\s+${name}=|(?:function\\s+)?${name}\\s*\\(\\))`, 'm').test(text)) return `${file} 里自己定义了 ${client}`;
    for (const [, value] of text.matchAll(/^\s*(?:export\s+)?PATH=(.*)$/gm)) {
      const before = value.split(/\$\{?PATH\}?/);
      if (before.length < 2 || !at) continue;
      const listed = before[0].replace(/["']/g, '').replace(/\$\{?HOME\}?|~/g, () => userHome.replaceAll('\\', '/'))
        .replace(/(^|:)\/([a-z])\//gi, '$1$2:/').split(/:(?![\\/])/).filter(Boolean);
      if (listed.some((d) => path.resolve(d).toLowerCase() === at)) return `${file} 把原程序所在目录排到了 PATH 前面`;
    }
  }
  return null;
}

function compiler() {
  const root = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const found = ['Framework64', 'Framework'].map((d) => path.join(root, d, 'v4.0.30319', 'csc.exe')).find((f) => fs.existsSync(f));
  if (!found) throw new Error('找不到 Windows 自带的 C# 编译器（.NET Framework 4），生成不了网关入口');
  return found;
}

const launchText = (client, program) => [process.execPath, SCRIPT, client, program].join('\r\n') + '\r\n';

export function buildEntry(client, program, dir = ENTRY_DIR) {
  fs.mkdirSync(dir, { recursive: true });
  writeFile(path.join(dir, ENTRY_MARK), '');
  const exe = path.join(dir, `${client}.exe`), temp = path.join(dir, `${client}.${process.pid}.exe`);
  const r = spawnSync(compiler(), ['/nologo', '/utf8output', '/target:exe', '/optimize+', `/out:${temp}`, SOURCE], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`网关入口编译失败：${(r.stdout || r.stderr || r.error?.message || '').trim()}`);
  try { fs.renameSync(temp, exe); }
  catch (e) { fs.rmSync(temp, { force: true }); throw new Error(`${exe} 换不掉（${e.code}），多半是这家 AI 还开着`); }
  writeFile(path.join(dir, `${client}.launch`), launchText(client, program));
  return exe;
}

/** 已生成的入口还对不对：Node 换了位置、源码更新了都要重做。 */
function stale(client) {
  const exe = path.join(ENTRY_DIR, `${client}.exe`), [node, script] = readText(path.join(ENTRY_DIR, `${client}.launch`)).split('\r\n');
  return !isFile(exe) || node !== process.execPath || script !== SCRIPT || fs.statSync(exe).mtimeMs < fs.statSync(SOURCE).mtimeMs;
}

const pointerOf = (ctx) => ctx.pointer ?? POINTER;

/** 开关文件没有给空的。有但读不懂就抛错：当成空的重写，安装位置和别的开关就丢了。 */
function switches(file) {
  const data = readPointer(file);
  if (!data && fs.existsSync(file)) throw new Error(`开关文件读不懂，没改：${file}`);
  return data ?? {};
}

/** 开关记成开，herdr-switch <客户端> off 能临时关掉。 */
function turnOn(ctx, client) {
  const file = pointerOf(ctx), data = switches(file), previous = data.clients?.[client];
  if (previous === true) return;
  writePointer(file, { ...data, clients: { ...data.clients, [client]: true } });
  ctx.record.put({ kind: 'switch', key: `switch:${client}`, client, previous: previous ?? null });
}

const UNSURE = (why) => ({ state: 'unsure', say: `${why}，没把握，不改` });

/** 一家现在是什么情况。paths 是新终端会看到的 PATH。 */
export function detect(client, ctx, paths) {
  const machine = dirsOf(paths.machine, ctx.env), user = dirsOf(paths.user, ctx.env), dirs = [...machine, ...user];
  const forms = Object.fromEntries(Object.entries(SHELLS).map(([shell, extensions]) => [shell, resolve(client, dirs, extensions)]));
  const found = Object.entries(forms).filter(([, file]) => file);
  if (!found.length) return UNSURE('新开的终端按 PATH 找不到它');
  const ours = found.filter(([, file]) => same(path.dirname(file), ENTRY_DIR));
  if (ours.length === found.length) return { state: 'ours' };
  const original = resolve(client, dirs.filter((d) => !same(d, ENTRY_DIR)), SHELLS.命令提示符);
  if (ctx.record.get(`entry:${client}`)) {
    if (user.some((d) => same(d, ENTRY_DIR))) return { state: 'unsure', say: `装过，但现在 PATH 里排在前面的是 ${found[0][1]}，没改` };
    // 只有 PATH 写成过（记录里有）才算用户拿掉的；上次没写成的往下走，重新补上
    if (ctx.record.get('path')) return { state: 'unsure', say: '装过之后你把入口目录从 PATH 拿掉了，不重新加。要重装先运行 undo --apply' };
  }
  const switchFile = pointerOf(ctx);
  if (!readPointer(switchFile) && fs.existsSync(switchFile)) return UNSURE(`开关文件 ${switchFile} 读不懂`);
  if (readPointer(switchFile)?.clients?.[client] === false) {
    return { state: 'unsure', say: `${client} 的开关被你关着，不接。要接先运行 herdr-switch.mjs ${client} on` };
  }
  const override = overridden(client, forms['Git Bash'], ctx.userHome, paths.documents || path.join(ctx.userHome, 'Documents'));
  if (override) return UNSURE(override);
  const kinds = found.map(([shell, file]) => ({ shell, file, ...classify(file, ctx.userHome) }));
  if (kinds.every((k) => k.kind === 'hooked')) {
    if (kinds.some((k) => k.switched) && readPointer(switchFile)?.clients?.[client] !== true) {
      return { state: 'unsure', say: `启动脚本里有接网关的代码但开关没开，不改。要开：herdr-switch.mjs ${client} on` };
    }
    return { state: 'done', say: `已接好，不改（${kinds[0].file} 这条启动链里已经接了网关）` };
  }
  if (kinds.some((k) => k.kind !== 'plain')) {
    const list = kinds.map((k) => `${k.shell} 走 ${k.file}（${{ plain: '原程序', hooked: '已接网关', unknown: '认不出的脚本' }[k.kind]}）`);
    return UNSURE(list.join('；'));
  }
  const system = found.find(([, file]) => machine.some((d) => same(d, path.dirname(file))));
  if (system) return UNSURE(`${system[1]} 在系统 PATH 里，改用户 PATH 盖不过它`);
  if (!original) return UNSURE('命令提示符里找不到可以转交的原程序');
  return { state: 'add', program: original };
}

const inUser = (paths, env) => dirsOf(paths.user, env).some((d) => same(d, ENTRY_DIR));

/** 要做的事。clients 是本机找到的几家。ctx.paths 为 null 表示不能动 PATH。 */
export async function gatewayItems(ctx, clients) {
  if (!ctx.paths) return clients.map((client) => ({ step: 'entry', key: `entry:${client}`, name: client, state: 'unsure', say: '用户目录是临时指定的，系统 PATH 仍是真账号的，不碰' }));
  const paths = await ctx.paths.read(), items = [];
  // 加过又被拿掉的 PATH 不再加回去：没有它入口不起作用，新的也不生成
  const removed = Boolean(ctx.record.get('path')) && !inUser(paths, ctx.env);
  let need = false;
  for (const client of clients) {
    const item = { step: 'entry', key: `entry:${client}`, name: client };
    items.push(item);
    const now = detect(client, ctx, paths);
    if (now.state === 'ours') {
      if (!ctx.record.get(item.key) || !stale(client)) { item.state = 'done'; item.say = '已装过，不改'; continue; }
      const program = findProgram(client, ctx.env);
      if (!program) { Object.assign(item, UNSURE('PATH 里找不到原程序')); continue; }
      item.state = 'add';
      item.say = `入口过时了（Node 换了位置或管家升级过），重新生成 ${path.join(ENTRY_DIR, client + '.exe')}`;
      item.apply = async () => ({ kind: 'entry', key: item.key, client, exe: buildEntry(client, program) });
    } else if (now.state === 'add' && removed) {
      item.state = 'unsure';
      item.say = '装过之后你把入口目录从 PATH 拿掉了，不重新加。要重装先运行 undo --apply';
    } else if (now.state === 'add') {
      need = true;
      item.state = 'add';
      item.say = `生成 ${path.join(ENTRY_DIR, client + '.exe')}，转给原程序 ${now.program}（原程序不动）。撤销：删掉它`;
      item.apply = async () => {
        const record = { kind: 'entry', key: item.key, client, exe: buildEntry(client, now.program) };
        turnOn(ctx, client);
        return record;
      };
    } else Object.assign(item, now);
  }
  if (need && !inUser(paths, ctx.env)) {
    items.push({ step: 'entry', key: 'path', name: '用户 PATH', state: 'add',
      say: `把 ${ENTRY_DIR} 加到最前面，新开的 PowerShell、命令提示符、Git Bash 生效。撤销：从 PATH 里拿掉这一个`,
      apply: async () => {
        // 一个入口都没生成就不动 PATH
        if (!ctx.record.items.some((x) => x.kind === 'entry')) throw new Error('没有生成任何入口，PATH 没动');
        const { user } = await ctx.paths.read();
        await ctx.paths.write(user ? `${ENTRY_DIR};${user}` : ENTRY_DIR);
        return { kind: 'path', key: 'path', dir: ENTRY_DIR };
      } });
  }
  return items;
}

export async function gatewayUndo(record, ctx) {
  if (record.kind === 'path') {
    if (!ctx.paths) throw new Error('用户目录是临时指定的，不碰系统 PATH');
    const { user } = await ctx.paths.read();
    const kept = user.split(';').filter((part) => !dirsOf(part, ctx.env).some((d) => same(d, record.dir)));
    if (kept.length === user.split(';').length) return `用户 PATH 里本来就没有 ${record.dir}`;
    if (ctx.dry) return `会从用户 PATH 里拿掉 ${record.dir}`;
    await ctx.paths.write(kept.join(';'));
    return `从用户 PATH 里拿掉了 ${record.dir}`;
  }
  if (record.kind === 'switch') {
    const file = pointerOf(ctx), data = switches(file);
    if (data.clients?.[record.client] !== true) return `${record.client} 的开关后来改过，留着没动`;
    if (ctx.dry) return `会还原 ${record.client} 的开关`;
    const clients = { ...data.clients };
    if (record.previous === null) delete clients[record.client]; else clients[record.client] = record.previous;
    const next = { ...data, clients };
    if (!Object.keys(clients).length) delete next.clients;
    // 链接是用户建的：里面空了也只写空内容，不删链接
    if (Object.keys(next).length || realFile(file) !== file) writePointer(file, next); else dropPointer(file);
    return `${record.client} 的开关还原了`;
  }
  if (ctx.dry) return `会删掉网关入口 ${record.exe}`;
  const dir = path.dirname(record.exe);
  try { fs.rmSync(record.exe, { force: true }); }
  catch (e) { throw new Error(`删不掉 ${record.exe}（${e.code}），多半是这家 AI 还开着，关掉后再运行一次`); }
  fs.rmSync(path.join(dir, `${record.client}.launch`), { force: true });
  try { if (fs.readdirSync(dir).every((name) => name === ENTRY_MARK)) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return `删掉了网关入口 ${record.exe}`;
}
