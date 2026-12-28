// 测试总闸：隔离环境里的 node 进程不许找到并操作真实的东西，碰到就报错、不做，并记进 <隔离目录>/blocked.log。
// 2026-12-25 有测试在配置的位置不能用时自己找到了真模拟器，连上了别人正在用的两台。
//
// 用法：NODE_OPTIONS=--import=<这个文件的地址>?root=<隔离目录>，guardOption(root) 给出这一段。由它起的 node 进程自动带上，
// 测试自己换了 NODE_OPTIONS 也补回来。没带 root 载入时什么都不做。管三件事：
//   起程序     只放行隔离目录里的、这份代码自己的，和 node、Windows 自带的、git、python 几样工具；工具的参数里也不许有真客户端、
//              别处的脚本、结束进程和桌面通知；传下去的位置（用户目录、Herdr 地址这些）不许指到隔离目录以外
//   连接       只能连隔离环境里自己开的管道和端口，和地址就在隔离目录里的管道
//   结束进程   只能结束隔离环境里自己起的
import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkPath, inside, INSTALLED, isGuarded, isSystem, RealThingError } from './isolation.mjs';

const CODE = path.resolve(import.meta.dirname, '..', '..');
export const guardOption = (root, code = CODE) => `--import=${pathToFileURL(path.join(code, 'window', 'test', 'real-guard.mjs')).href}?root=${encodeURIComponent(path.resolve(root))}`;

const keyOf = (env, name) => Object.keys(env).find((key) => key.toUpperCase() === name);
const PLACES = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'HERDR_SOCKET_PATH', 'HERDWARDEN_SOCKET', 'HERDWARDEN_GATEWAY', 'HERDWARDEN_HOME',
  'HERDR_BIN_PATH', 'HERDWARDEN_BIN', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'AI_POOL_DIR', 'AGENT_SCHED_CLI'];
const ACTS = /ToastNotification|Stop-Process|\btaskkill\b|\.Kill\(|CloseMainWindow|SendKeys|Stop-Service|Restart-Service/i;
const SCRIPT = /\.(?:[cm]?js|ps1|py|cmd|bat|exe)$/i;

function resolveProgram(file, cwd, env) {
  const names = path.extname(file) ? [file] : [file, ...['.exe', '.com', '.cmd', '.bat'].map((ext) => file + ext)];
  const dirs = /[\\/]/.test(file) ? [cwd] : [cwd, ...String(env[keyOf(env, 'PATH')] ?? '').split(path.delimiter).filter(Boolean)];
  for (const dir of dirs) for (const name of names) { const full = path.resolve(dir, name); if (fs.statSync(full, { throwIfNoEntry: false })?.isFile()) return full; }
  return null;
}

/** 查一次要起的程序；不许就抛错。找不到的程序不拦，本来就起不来。 */
export function checkProgram({ file, args = [], cwd = process.cwd(), env = process.env, root, code = CODE, user = os.userInfo().homedir, own = () => false }) {
  const refuse = (why) => { throw new RealThingError(`测试要${why}，拦下了：${[file, ...args].join(' ').replace(/\s+/g, ' ').slice(0, 300)}`); };
  const ours = (target) => inside(target, root) || inside(target, code);
  for (const name of PLACES) {
    const value = env[keyOf(env, name)];
    if (!value || !path.isAbsolute(value) || ours(value) || inside(value, process.execPath)) continue; // 有的用例拿 node 冒充 Herdr
    if (fs.existsSync(value) || inside(value, user)) refuse(`把 ${name} 指到隔离目录以外的 ${value}`);
  }
  try { checkPath(env[keyOf(env, 'PATH')], root, code); } catch (error) { refuse('带着能找到真程序的 PATH 起程序（' + error.message + '）'); }
  const full = resolveProgram(String(file), cwd, env);
  if (!full) return;
  const tool = inside(full, process.execPath) || isSystem(full) || /^(?:git|bash|sh|pwsh|python)\.exe$/i.test(path.basename(full));
  if (!ours(full) && (isGuarded(full) || !tool)) refuse('起隔离目录以外的程序 ' + full);
  for (const arg of args.map(String)) {
    if (/^(?:powershell|pwsh|cmd|bash|sh|taskkill)(?:\.exe)?$/i.test(path.basename(full)) && ACTS.test(arg)) refuse('结束进程或在桌面上弹东西');
    // 整段命令拆开看，单个参数原样看
    for (const word of [arg, ...arg.split(/["'\s=]+/)]) {
      if (path.isAbsolute(word) && (isGuarded(word) || SCRIPT.test(word)) && !ours(word) && !isSystem(word) && !inside(word, process.execPath) && fs.existsSync(word)
        && (isGuarded(word) || !/^(?:git|bash|sh|pwsh|python)\.exe$/i.test(path.basename(word)))) refuse('用到隔离目录以外的程序 ' + word);
    }
  }
  if (/^taskkill(?:\.exe)?$/i.test(path.basename(full)) && !(args.some((arg) => /^\/pid$/i.test(arg)) && args.every((arg, i) => !/^\/pid$/i.test(args[i - 1]) || own(arg)) && !args.some((arg) => /^\/(?:im|fi)$/i.test(arg)))) refuse('结束不是自己起的进程');
}

/** 把总闸装到这个进程上。 */
export function install(root) {
  const marks = path.join(root, '.guard'), blocked = path.join(root, 'blocked.log'), option = guardOption(root);
  fs.mkdirSync(marks, { recursive: true });
  const markOf = (kind, id) => path.join(marks, kind + '-' + createHash('sha256').update(String(id).toLowerCase()).digest('hex').slice(0, 16));
  const mark = (kind, id) => fs.writeFileSync(markOf(kind, id), ''), marked = (kind, id) => fs.existsSync(markOf(kind, id)), own = (pid) => marked('pid', pid);
  const guard = (check) => { try { return check(); } catch (error) { if (error instanceof RealThingError) fs.appendFileSync(blocked, error.message + '\n'); throw error; } };

  const childEnv = (env) => {
    const key = keyOf(env, 'NODE_OPTIONS'), now = key ? env[key] ?? '' : '';
    return now.includes(option) ? env : { ...env, [key ?? 'NODE_OPTIONS']: `${option} ${now}`.trim() };
  };
  const spawnAsync = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function guarded(options) {
    const env = Object.fromEntries((options.envPairs ?? []).map((pair) => { const at = pair.indexOf('=', 1); return [pair.slice(0, at), pair.slice(at + 1)]; }));
    guard(() => checkProgram({ file: options.file, args: options.args?.slice(1), cwd: options.cwd ?? process.cwd(), env, root, own }));
    const result = spawnAsync.call(this, { ...options, envPairs: Object.entries(childEnv(env)).map(([name, value]) => `${name}=${value}`) });
    if (this.pid) mark('pid', this.pid);
    return result;
  };
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    const original = childProcess[name];
    childProcess[name] = function guarded(file, ...rest) {
      const args = name !== 'execSync' && (Array.isArray(rest[0]) || rest.length > 1) ? rest.shift() ?? [] : [], options = rest[0] ?? {}, env = options.env ?? process.env;
      const shell = name === 'execSync' || options.shell;
      guard(() => checkProgram({ file: shell ? process.env.ComSpec ?? 'cmd.exe' : file, args: shell ? [file, ...args] : args, cwd: options.cwd ? path.resolve(String(options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd)) : process.cwd(), env, root, own }));
      const next = { ...options, env: childEnv(env) };
      return name === 'execSync' ? original(file, next) : original(file, args, next);
    };
  }

  const { connect } = net.Socket.prototype, { listen } = net.Server.prototype;
  const target = (args) => {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0]; // net.connect 先把参数整理成一组再传进来
    return first && typeof first === 'object' ? first.path ?? first.port : first;
  };
  net.Socket.prototype.connect = function guarded(...args) {
    const to = target(args);
    // Herdr 和网关的管道名里就是地址文件的路径，认得出是不是隔离目录的
    const file = String(to).replace(/^[\\/]{2}[.?][\\/]pipe[\\/]/i, '');
    guard(() => { if (!marked('listen', to) && !(path.isAbsolute(file) && inside(file, root))) throw new RealThingError(`测试要连隔离环境以外的地址，拦下了：${to}`); });
    return connect.apply(this, args);
  };
  net.Server.prototype.listen = function guarded(...args) {
    const to = target(args);
    if (typeof to === 'string') mark('listen', to);
    this.prependOnceListener('listening', () => { const at = this.address(); mark('listen', typeof at === 'string' ? at : at?.port); });
    return listen.apply(this, args);
  };

  const { kill } = process;
  process.kill = function guarded(pid, signal) {
    if (signal !== 0 && pid !== process.pid) guard(() => { if (!own(pid)) throw new RealThingError(`测试要结束不是自己起的进程，拦下了：${pid}`); });
    return kill.call(process, pid, signal);
  };
  syncBuiltinESMExports(); // 具名导入的也换掉
  globalThis[INSTALLED] = root;
}

const asked = new URL(import.meta.url).searchParams.get('root');
if (asked) install(asked);
