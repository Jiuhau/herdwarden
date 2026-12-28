// 管家自己的脚本用的放行通道：取真正的 Herdr 程序和地址，不受 AI 进程里的网关地址影响。
//
//   import { realHerdr } from '<安装目录>/src/channel.mjs';
//   const herdr = realHerdr();                       // { bin, socket, env }
//   spawnSync(herdr.bin, args, { env: herdr.env });
//
// 不在 AI 进程里（用户的终端、中控台）调用时，得到的就是原来的程序和地址，所以可以无条件使用。
// 只给管家脚本用。AI 直接敲 herdr 走的是薄命令，不会用到这里。
import './write-guard.mjs'; // 排第一：跑测试时先把写真实目录的路堵上
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const INSTALL = fileURLToPath(new URL('..', import.meta.url));
export const SHIM_DIR = path.join(INSTALL, 'build', 'shim');
const SHIM_MARK = '.herdwarden-shim';
const SIDECAR = 'gateway.json';

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const same = (a, b) => Boolean(a && b) && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** 环境变量名在 Windows 上不分大小写，普通对象里却分。 */
export const envKey = (env, name) => Object.keys(env).find((k) => k.toUpperCase() === name) ?? name;
export const isShimDir = (dir) => Boolean(dir) && fs.existsSync(path.join(dir, SHIM_MARK));
export const markShimDir = (dir) => fs.writeFileSync(path.join(dir, SHIM_MARK), '');

/** 管家数据目录。HERDWARDEN_HOME 临时覆盖安装目录的 local.json。 */
export function managerHome(env = process.env) {
  return path.resolve(env.HERDWARDEN_HOME || readJson(path.join(INSTALL, 'local.json'))?.home
    || path.join(env[envKey(env, 'LOCALAPPDATA')] || INSTALL, 'Herdwarden'));
}

/** 一个 Herdr 地址对应一个网关，目录名由地址算出来，谁算都一样。 */
export function gatewayFor(upstream, env = process.env) {
  const id = createHash('sha256').update(path.resolve(upstream).toLowerCase()).digest('hex').slice(0, 12);
  const dir = path.join(managerHome(env), 'gateways', id);
  return { dir, socket: path.join(dir, 'gateway.sock'), control: path.join(dir, 'control.sock'), sidecar: path.join(dir, SIDECAR), log: path.join(dir, 'gateway.log') };
}

function sidecarOf(socket) {
  return socket && path.basename(socket) === 'gateway.sock' ? readJson(path.join(path.dirname(socket), SIDECAR)) : null;
}

/** 当前环境指向的网关地址；没有就是 null。 */
export function gatewaySocket(env = process.env) {
  if (env.HERDWARDEN_GATEWAY) return env.HERDWARDEN_GATEWAY;
  return sidecarOf(env.HERDR_SOCKET_PATH) ? env.HERDR_SOCKET_PATH : null;
}

function realSocket(env) {
  const now = env.HERDR_SOCKET_PATH, side = sidecarOf(now);
  // Herdr 新建面板会注入自己的地址，那是最新的真地址，优先于继承来的旧记录
  if (now && !side && !same(now, env.HERDWARDEN_GATEWAY)) return now;
  if (now && side && !same(now, env.HERDWARDEN_GATEWAY)) return side.upstream; // 只传了地址、没传记录（如 Codex 的 MCP）
  if (env.HERDWARDEN_SOCKET) return env.HERDWARDEN_SOCKET;
  if (side?.upstream) return side.upstream;
  const appData = env[envKey(env, 'APPDATA')];
  if (!appData) throw new Error('找不到 Herdr 的地址：HERDR_SOCKET_PATH 和 APPDATA 都没有');
  return path.join(appData, 'herdr', ...(env.HERDR_SESSION ? ['sessions', env.HERDR_SESSION] : []), 'herdr.sock');
}

function searchPath(env) {
  for (const dir of (env[envKey(env, 'PATH')] ?? '').split(path.delimiter)) {
    if (!dir || isShimDir(dir)) continue;
    const file = path.join(dir, 'herdr.exe');
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function realBin(env) {
  const usable = (file) => file && path.isAbsolute(file) && !isShimDir(path.dirname(file)) && fs.existsSync(file);
  // Herdr 更新后旧版本目录可能没了，记录失效就往下找
  return [env.HERDR_BIN_PATH, env.HERDWARDEN_BIN, sidecarOf(env.HERDR_SOCKET_PATH)?.bin].find(usable) ?? searchPath(env);
}

/** 真正的 Herdr：程序、地址，和一份可以直接传给子进程的环境。找不到程序时 bin 是 null。 */
export function realHerdr(env = process.env) {
  const socket = realSocket(env), bin = realBin(env);
  return { bin, socket, env: { ...env, HERDR_SOCKET_PATH: socket, ...(bin && { HERDR_BIN_PATH: bin }) } };
}
