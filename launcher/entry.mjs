// 网关入口的正文：安装向导生成的 claude.exe、codex.exe、agy.exe、kimi.exe 都走这里。
//   node entry.mjs <客户端> <原样参数…>
// 找到原来的程序，带上网关环境启动它。原程序一个字节不改。
// 管家这边出任何错，AI 照常启动：Herdr 地址指到一个没人听的位置，命令会报错，但不会改走直连。
// 这个文件顶层只引 Node 自带的模块：安装目录缺了文件也要能把 AI 开起来。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENTRY_MARK = '.herdwarden-entry';
const SHIM_MARK = '.herdwarden-shim';
const DEAD = path.join(import.meta.dirname, 'gateway-unavailable.sock');

const envKey = (env, name) => Object.keys(env).find((k) => k.toUpperCase() === name) ?? name;
export const isOurs = (dir) => fs.existsSync(path.join(dir, ENTRY_MARK)) || fs.existsSync(path.join(dir, SHIM_MARK));

/** PATH 里原来的那个程序：跳过管家自己的目录。 */
export function findReal(client, env = process.env) {
  for (const dir of (env[envKey(env, 'PATH')] ?? '').split(path.delimiter).map((d) => d.replaceAll('"', ''))) {
    if (!path.isAbsolute(dir) || isOurs(dir)) continue;
    for (const extension of ['.exe', '.cmd', '.bat']) {
      const file = path.join(dir, client + extension);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

/** npm 生成的 .cmd 只是转手：直接起它指向的程序，参数不用再过一遍 cmd。认不出返回 null。 */
export function npmTarget(program, env = process.env) {
  let text;
  try { text = fs.readFileSync(program, 'utf8'); } catch { return null; }
  if (!/:find_dp0|%~dp0/i.test(text)) return null;
  // 带额外环境变量或解释器参数的写法不拆，照原样交给 cmd
  if ([...text.matchAll(/^\s*@?SET\s+"?([^=\s"]+)=/gim)].some((m) => !/^(dp0|_prog|PATHEXT)$/i.test(m[1]))) return null;
  const last = text.trim().split(/\r?\n/).at(-1);
  const found = last.match(/(?:"%_prog%"\s+|node\s+|& |^\s*)"%(?:dp0%|~dp0)\\?([^"%]+)"\s+%\*\s*$/i);
  if (!found) return null;
  const target = path.resolve(path.dirname(program), found[1]);
  if (!fs.existsSync(target)) return null;
  if (/\.exe$/i.test(target)) return { file: target, args: [] };
  if (!/\.[cm]?js$/i.test(target) && !/^#!.*\bnode\b/.test(fs.readFileSync(target, 'utf8').slice(0, 200))) return null;
  // 和垫片一样：旁边带了 node 用旁边的，否则用 PATH 里的
  const node = [path.dirname(program), ...(env[envKey(env, 'PATH')] ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d))]
    .map((dir) => path.join(dir, 'node.exe')).find((file) => fs.existsSync(file));
  return { file: node ?? process.execPath, args: [target] };
}

const META = /([()\][%!^"`<>&|;, *?])/g;
const cmdArgument = (value) => `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`.replace(META, '^$1');

/** 怎么起一个程序，参数原样。 */
export function invocation(program, args, env = process.env) {
  if (!/\.(cmd|bat)$/i.test(program)) return { file: program, args, options: {} };
  const npm = npmTarget(program, env);
  if (npm) return { file: npm.file, args: [...npm.args, ...args], options: {} };
  const line = [program.replace(META, '^$1'), ...args.map(cmdArgument)].join(' ');
  return { file: env[envKey(env, 'COMSPEC')] || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
}

/** 网关没法接时的环境：和 herdr-env 几个脚本一样，指向没人听的地址，真地址留给管家脚本。 */
export function deadEnv(env) {
  const set = { HERDR_SOCKET_PATH: DEAD, HERDWARDEN_GATEWAY: DEAD };
  if (env.HERDR_SOCKET_PATH && env.HERDR_SOCKET_PATH !== env.HERDWARDEN_GATEWAY) set.HERDWARDEN_SOCKET = env.HERDR_SOCKET_PATH;
  const shim = path.join(import.meta.dirname, '..', 'build', 'shim');
  // 薄命令已经生成过就仍放在最前：直接敲 herdr 打到没人听的地址会另起一个服务
  if (fs.existsSync(path.join(shim, 'herdr.exe'))) {
    if (env.HERDR_BIN_PATH && path.dirname(env.HERDR_BIN_PATH) !== shim) set.HERDWARDEN_BIN = env.HERDR_BIN_PATH;
    set.HERDR_BIN_PATH = path.join(shim, 'herdr.exe');
    set[envKey(env, 'PATH')] = shim + path.delimiter + (env[envKey(env, 'PATH')] ?? '');
  }
  return { ...env, ...set };
}

/** 这个客户端该带的环境。 */
export async function managed(client, env = process.env) {
  // 只查额度、登录的那几次用不到 Herdr（quota/lib/sources/agy.mjs）
  if (env.HERDWARDEN_SKIP) return env;
  try {
    const { readPointer } = await import('../src/pointer.mjs');
    if (readPointer()?.clients?.[client] === false) return env; // herdr-switch <客户端> off
    const [{ tag }, { ensureShim }, { managedEnv }, { ensureGateway }] = await Promise.all(
      ['brand', 'build-shim', 'env', 'supervisor'].map((name) => import(`../src/${name}.mjs`)));
    const warn = (what) => (e) => console.error(`${tag()} ${what}，AI 里的 Herdr 命令会报错，不会改走直连：${e.message}`);
    try { ensureShim(); } catch (e) { warn('薄命令没准备好')(e); }
    const { set, real } = managedEnv(env);
    await ensureGateway(real).catch(warn('网关没接上'));
    const out = { ...env };
    for (const [name, value] of Object.entries(set)) { delete out[envKey(out, name)]; out[name] = value; }
    return out;
  } catch (e) {
    console.error(`[Herdwarden] 网关没接上，AI 照常启动，里面的 Herdr 命令会报错，不会改走直连：${e.message}`);
    return deadEnv(env);
  }
}

export async function main([client, fallback, ...args]) {
  // 外壳靠这个记号分清「还没起到 AI 就退了」和「AI 自己退了」。先从环境里拿掉，不传给 AI 和网关
  const mark = process.env.HERDWARDEN_STARTED;
  delete process.env.HERDWARDEN_STARTED;
  const unmark = () => { if (mark) fs.rmSync(mark, { force: true }); };
  const program = findReal(client) ?? (fs.existsSync(fallback) ? fallback : null);
  if (!program) { console.error(`[Herdwarden] 找不到原来的 ${client} 程序`); process.exit(9009); }
  const env = await managed(client);
  const { file, args: argv, options } = invocation(program, args, env);
  for (const signal of ['SIGINT', 'SIGBREAK']) process.on(signal, () => {}); // 控制台会直接通知子进程，这里等它自己结束
  // 记号写不下来就在这里抛错，由外壳直接开原程序，不会开两次
  if (mark) fs.writeFileSync(mark, '');
  let child;
  try { child = spawn(file, argv, { stdio: 'inherit', env, ...options }); }
  catch (e) { unmark(); throw e; }
  child.on('error', (e) => {
    if (!child.pid) unmark();
    console.error(`[Herdwarden] ${program} 启动失败：${e.code ?? e.message}`);
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(code ?? 1));
}

/** 这个模块是不是直接运行的那个。不用 import.meta.main：24.2 以前没有，脚本会一声不响什么都不做。 */
export function isMain(url) {
  try { return fs.realpathSync(process.argv[1]).toLowerCase() === fs.realpathSync(fileURLToPath(url)).toLowerCase(); }
  catch { return false; }
}

// 这里不能用顶层等待：窗口管理的 .cjs 会经 settings.mjs → launcher.mjs 把本模块 require 进去，带顶层等待的模块 require 不了
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch((e) => { console.error(e); process.exit(1); });
