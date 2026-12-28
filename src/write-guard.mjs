// 测试总闸：跑测试时，凡是要碰这台电脑上真东西的一律报错、不做。平时什么都不做。拦三样：
//   写真实目录里的文件；连正式的调度、页面接口、网关、Herdr（端口和管道）；起真的 AI 客户端、Herdr、adb 和装着的那份管家
//   （经 bash、cmd、PowerShell 套一层也算），用 taskkill 结束不是测试自己起的进程。
// 2026-12-25 有一条测试拿到了正式名单的路径，把它盖成了假数据，全机派活停了五分钟；同一天测试还往正式页面接口发过停止请求。
//
// 仓库里的代码载入时，下面几种情况自动带上这道闸，不靠跑测试的人记得加参数：
//   在 node --test 里（它给测试进程设 NODE_TEST_CONTEXT）；直接跑 *.test.mjs 或 smoke 里的脚本。
// npm test 几条命令都预先载入本文件（--import），不碰放行通道的测试也有闸。
// 装好的那份和解开的安装包只认明确的开关，不看上面那些：别的项目在 node --test 里起 AI 时，不能把它的派活和写文件也拦了。
// 明确的开关：环境变量 HERDWARDEN_WRITE_GUARD 写了值，或命令行带 --write-guard（给不继承环境变量的网关看护用）。
// 开了就把环境变量设上，由它起的进程都继承。自己配干净环境的测试，要把这个变量也带上。
// 真实目录按系统账号的用户目录认，测试改 USERPROFILE 骗不过它。只管 node 自己的函数，sqlite、Python 和 PowerShell 里做的不经过这里。
// 专线的端口不拦：底座自检本来就要连它看线路通不通，只是问一句。
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export const SWITCH = 'HERDWARDEN_WRITE_GUARD', FLAG = '--write-guard';
const PACKED = ['install.json', 'release.json'].some((name) => fs.existsSync(path.join(import.meta.dirname, '..', name)));
export const inTest = (env = process.env, argv = process.argv, packed = PACKED) => Boolean(env[SWITCH] || argv.includes(FLAG)
  || (!packed && (env.NODE_TEST_CONTEXT || /(?:\.test\.[cm]?js|[\\/]smoke[\\/][^\\/]+\.mjs)$/i.test(argv[1] ?? ''))));

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const tidy = (file) => path.resolve(String(file)).toLowerCase();

/** 这台电脑上的真东西：roots 不许写的目录，ports 正式服务的本机端口，pipes 正式调度的管道名里带的那串，install 装着的管家，programs 总登记里各家的程序名。 */
export function realThings(user = os.userInfo().homedir) {
  const at = (...parts) => path.join(user, ...parts), roots = ['.agents', '.claude', '.codex', '.gemini', '.kimi-code'].map((name) => at(name));
  const local = (...parts) => at('AppData', 'Local', ...parts), fixed = local('Herdwarden');
  roots.push(fixed, local('AgentConsole'), local('Programs', 'Herdwarden'), at('AppData', 'Roaming', 'herdr'), at('AppData', 'Roaming', 'Herdwarden'));
  const panel = readJson(local('AgentConsole', 'location.json')), datas = [path.join(fixed, 'scheduler')];
  roots.push(panel?.installDir, panel?.dataDir, panel?.pluginDir);
  const ports = [6801, 6802, 6840, 5037]; // 调度、页面、adb 的默认端口
  const programs = [];
  const install = readJson(path.join(fixed, 'location.json'))?.install;
  if (typeof install === 'string') {
    const home = readJson(path.join(install, 'local.json'))?.home ?? fixed, config = readJson(path.join(home, 'config.json')), page = readJson(path.join(home, 'console.json'));
    datas.push(config?.scheduler?.data ?? path.join(home, 'scheduler'));
    ports.push(config?.scheduler?.paseoPort, config?.scheduler?.apiPort, config?.scheduler?.deviceServer?.port, page?.port);
    roots.push(install, home, config?.scheduler?.data, config?.paths?.quota, config?.registry?.file, page?.consoleData, path.join(path.dirname(home), 'AgentConsole'));
    const roster = readJson(config?.registry?.file ?? path.join(home, 'accounts.json'));
    for (const account of roster?.accounts ?? []) { roots.push(account.home); programs.push(account.command, account.launcher); }
    for (const client of roster?.clients ?? []) programs.push(client.id, ...(client.capabilities?.programs ?? []));
  }
  const full = (list) => [...new Set(list.filter((x) => typeof x === 'string' && x).map((x) => tidy(x.replace(/^~(?=$|[\\/])/, () => user))))];
  return { roots: full(roots), ports: new Set(ports.filter(Number.isInteger)), install: typeof install === 'string' ? tidy(install) : null,
    programs: [...new Set(programs.filter((x) => typeof x === 'string' && x).map(baseOf))],
    pipes: full(datas).map((data) => createHash('sha256').update(data).digest('hex').slice(0, 12)) }; // 和 scheduler/lib/settings.mjs 的 instance 同一个算法
}
export const realRoots = (user) => realThings(user).roots;

const inside = (file, root) => file === root || file.startsWith(root + path.sep);
/** 落在哪个真实目录里；没有返回 null。中间经过联接的，按联接后面的真实位置再认一次。 */
export function realRootOf(file, roots) {
  const full = tidy(file);
  let real = full;
  for (let dir = path.dirname(path.resolve(String(file))); ; dir = path.dirname(dir)) {
    try { real = tidy(path.join(fs.realpathSync.native(dir), path.relative(dir, path.resolve(String(file))))); break; }
    catch { if (dir === path.dirname(dir)) break; }
  }
  return roots.find((root) => inside(full, root) || inside(real, root)) ?? null;
}

export class RealPathError extends Error {}
const refuse = (what, file, root) => { throw new RealPathError(`测试想${what}真实目录里的文件，拦下了，没有写：${file}（在 ${root} 里）`); };

// 每个会写盘的函数，要查的是第几个参数
const WRITES = { writeFile: [0], appendFile: [0], truncate: [0], unlink: [0], rm: [0], rmdir: [0], mkdir: [0], mkdtemp: [0], chmod: [0], utimes: [0],
  rename: [0, 1], copyFile: [1], cp: [1], link: [1], symlink: [1] };

/** 把这道闸装到一个 fs 上。 */
export function guardFs(target, roots) {
  const check = (name, args, positions) => {
    for (const i of positions) {
      const file = args[i] instanceof URL ? path.resolve(args[i].pathname.replace(/^\/(?=[A-Za-z]:)/, '')) : args[i];
      if (typeof file !== 'string' && !Buffer.isBuffer(file)) continue; // 已经打开的文件
      const root = realRootOf(file, roots);
      if (root && !(name === 'mkdir' && fs.existsSync(String(file)))) refuse(name === 'rm' || name === 'unlink' || name === 'rmdir' ? '删' : '写', file, root);
    }
  };
  const writes = (flags) => (typeof flags === 'number' ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0 : /[wa+]/.test(flags ?? 'r'));
  const wrap = (owner, key, name, positions, when = () => true) => {
    const original = owner?.[key];
    if (typeof original !== 'function' || original.guarded) return;
    owner[key] = function guarded(...args) { if (when(args)) check(name, args, positions); return original.apply(this, args); };
    Object.assign(owner[key], original, { guarded: true });
  };
  for (const [name, positions] of Object.entries(WRITES)) for (const [owner, key] of [[target, name], [target, name + 'Sync'], [target.promises, name]]) wrap(owner, key, name, positions);
  for (const [owner, key] of [[target, 'open'], [target, 'openSync'], [target.promises, 'open']]) wrap(owner, key, 'open', [0], (args) => writes(typeof args[1] === 'function' ? 'r' : args[1]));
  wrap(target, 'createWriteStream', 'open', [0]);
  return target;
}

const PIPE = /^\\\\[.?]\\pipe\\/i;
/** 这个地址是正式的哪一样；不是返回 null。target 是端口号或管道名。 */
export function realAddress(target, host, { roots, ports, pipes }) {
  if (typeof target === 'string' && PIPE.test(target)) {
    const name = target.replace(PIPE, '');
    if (path.win32.isAbsolute(name)) return realRootOf(name, roots) && `管道 ${name}`;
    return pipes.some((id) => name.toLowerCase().includes(id)) ? `调度管道 ${name}` : null;
  }
  const local = !host || /^(?:localhost|127\.|0\.0\.0\.0$|::1?$|::ffff:127\.)/i.test(host);
  return local && ports.has(Number(target)) ? `端口 ${target}` : null;
}

/** 把连接和监听也拦上。socket、server 是 net.Socket 和 net.Server 的原型。 */
export function guardNet({ socket, server }, real) {
  const patch = (owner, key, what) => {
    const original = owner[key];
    if (original.guarded) return;
    owner[key] = function guarded(...args) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0]; // net.connect 传进来的是整理过的一组
      const at = first && typeof first === 'object' ? first : { [typeof first === 'string' && !/^\d+$/.test(first) ? 'path' : 'port']: first, host: typeof args[1] === 'string' ? args[1] : undefined };
      const hit = realAddress(at.path ?? at.port, at.host, real);
      if (hit) {
        const message = `测试想${what}正式的${hit}，拦下了`;
        console.error(message); // 连不上常被当成「没开着」吞掉，在这里先说一声
        throw new RealPathError(message);
      }
      return original.apply(this, args);
    };
    owner[key].guarded = true;
  };
  patch(socket, 'connect', '连');
  patch(server, 'listen', '占');
}

// 真程序的名字：写死的这几个，加上各家适配器里写的，再加总登记里的命令和入口。新接一家不用改这里
const PROGRAMS = /^(?:herdr|adb|claude|codex|agy|kimi)$/i;
/**
 * 适配器里写的编号和程序名（window.process.exe）。读源文件，不引模块：总闸要赶在所有模块前面装好，
 * 在别的模块正载入时去引它们，Node 会报内部错误；平时引又拖慢每条命令。认不认得全由 test/agents.test.mjs 对着适配器核。
 */
export function adapterPrograms(dir = path.join(import.meta.dirname, 'agents')) {
  const text = fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
  return { ids: [...text.matchAll(/\bid:\s*['"]([a-z0-9-]+)['"],\s*label:/g)].map((m) => m[1]),
    exes: [...text.matchAll(/\bexe:\s*\/((?:\\.|[^/\n])+)\/([a-z]*)/g)].map((m) => new RegExp(m[1], m[2])) };
}
let known = { ids: [], exes: [] };
const isProgram = (base, real) => PROGRAMS.test(base) || Boolean(real.programs?.includes(base)) || known.ids.includes(base) || known.exes.some((exe) => exe.test(base + '.exe'));
const baseOf = (word) => path.win32.basename(word).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
const isFile = (file) => Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile());
const inAny = (at, dirs) => dirs.some((dir) => inside(tidy(at), tidy(dir)));

// 这几个词后面跟着的才是要起的程序
const LEADS = /^(?:exec|call|start|start-process|saps|command|env|nohup|do|then|else|\.|\w+=.*)$/i;
/** 一段命令行里要起的每条命令：[[程序, ...参数], …]。只按引号和分隔符粗分，够认出直接写在里面的程序名。 */
function commandsIn(text, shell) {
  const out = [], source = String(text).trim();
  // cmd /c ""程序" 参数" 外面那层引号是 cmd 自己的
  const line = shell === 'cmd' && /^".*"$/s.test(source) && source.indexOf('"', 1) !== source.length - 1 ? source.slice(1, -1) : source;
  let words = [], word = '', quote = null, quoted = false, called = true;
  const push = () => { if (word || quoted) words.push({ text: word, quoted }); word = ''; quoted = false; };
  const close = (next) => {
    push();
    while (words.length > 1 && (LEADS.test(words[0].text) || !words[0].text)) { if (words[0].text === '.') called = true; words.shift(); }
    // PowerShell 里引号开头的只是一串字，前面有 & 或 . 才是要起它
    if (words.length && (shell !== 'powershell' || called || !words[0].quoted)) out.push(words.map((x) => x.text));
    words = []; called = next === '&';
  };
  if (shell === 'powershell') called = false;
  for (const c of line) {
    if (quote) { if (c === quote) quote = null; else word += c; } else if (c === '"' || (c === "'" && shell !== 'cmd')) { quote = c; quoted = true; } else if (/[;|&(){}\n\r]/.test(c)) close(c); else if (/\s/.test(c)) push(); else word += c;
  }
  close();
  return out;
}

/** 套了一层壳的，把里面要起的命令拆出来。不是壳返回 null。 */
function unwrap(base, args) {
  const list = args.map(String), after = (pattern) => list.findIndex((x) => pattern.test(x));
  if (/^(?:bash|sh)$/.test(base)) {
    const at = after(/^-[a-z]*c$/), first = list.findIndex((x) => !x.startsWith('-'));
    if (at < 0) return first < 0 ? [] : [list.slice(first)];
    const [script = '', , ...rest] = list.slice(at + 1);
    return [...commandsIn(script, 'bash').filter(([x]) => !/^\$[@1]$/.test(x)), ...(/\$[@1]/.test(script) && rest.length ? [rest] : [])];
  }
  if (base === 'cmd') {
    const rest = list.slice(after(/^\/[ck]$/i) + 1);
    return after(/^\/[ck]$/i) < 0 || !rest.length ? [] : [rest, ...commandsIn(rest.join(' '), 'cmd')];
  }
  if (/^(?:pwsh|powershell)$/.test(base)) {
    const file = after(/^-f(?:ile?)?$/i), encoded = after(/^-e(?:nc|c|ncodedcommand)?$/i), text = after(/^-c(?:ommand)?$/i);
    if (file >= 0) return [list.slice(file + 1)];
    if (encoded >= 0) return commandsIn(Buffer.from(list[encoded + 1] ?? '', 'base64').toString('utf16le'), 'powershell');
    return text < 0 ? [] : commandsIn(list.slice(text + 1).join(' '), 'powershell');
  }
  return null;
}

/** taskkill 和 PowerShell 的 Stop-Process 要结束谁：{ pids }；按名字、按条件挑，或进程号写的是变量，都是 null。 */
function killing(base, args) {
  if (!/^(?:taskkill|tskill|stop-process|spps|pkill|killall)$/.test(base)) return undefined;
  const list = args.map(String), numbers = list.filter((x) => /^\d+$/.test(x)).map(Number);
  const named = base !== 'stop-process' && base !== 'spps' ? list.some((x) => /^[/-]+(?:im|fi|s)$/i.test(x)) : list.some((x) => /^-(?:name|n|inputobject)$/i.test(x));
  return named || !numbers.length || /^(?:pkill|killall)$/.test(base) ? null : numbers;
}

/**
 * 要起的是不是真的客户端、Herdr、adb，或装着的那份管家，或要结束不是自己的进程；不是返回 null，是就返回哪一个。
 * free 是可以起的目录，mine(进程号) 说这个进程是不是测试自己的。
 */
export function realProgram(file, args, env, real, free, mine = () => false) {
  const word = String(file).replaceAll('"', ''), base = baseOf(word), allowed = (at) => inAny(at, free);
  const inner = unwrap(base, args);
  if (inner) {
    // 壳直接跑的脚本放在真实目录里，也是真东西（启动脚本就在那里）
    for (const [head, ...rest] of inner) {
      const at = head.replace(/^\/([a-z])\//i, '$1:/').replaceAll('"', '');
      if (path.win32.isAbsolute(at) && isFile(at) && !allowed(at) && realRootOf(at, real.roots ?? [])) return at;
      const hit = realProgram(at, rest, env, real, free, mine);
      if (hit) return hit;
    }
    return null;
  }
  const pids = killing(base, args);
  if (pids !== undefined) {
    if (!pids) return `${base} ${args.join(' ')}（不是按写明的进程号结束）`;
    const other = pids.find((pid) => !mine(pid));
    return other === undefined ? null : `${base} 进程 ${other}（不是测试自己起的）`;
  }
  if (isProgram(base, real)) {
    const search = env[Object.keys(env).find((k) => k.toUpperCase() === 'PATH')] ?? '';
    const found = path.isAbsolute(word) ? word : search.split(path.delimiter).filter(Boolean).flatMap((dir) => ['', '.exe', '.cmd', '.bat', '.ps1'].map((ext) => path.join(dir.replaceAll('"', ''), word + ext))).find(isFile);
    return found && !allowed(found) ? found : null;
  }
  const script = /^(?:node|pythonw?)$/i.test(base) ? args.find((x) => typeof x === 'string' && !x.startsWith('-')) : null;
  return script && real.install && path.isAbsolute(script) && inside(tidy(script), real.install) && !allowed(script) ? script : null;
}

/**
 * 一个进程是不是测试自己的：这个进程起的（或它的后代），或跑的就是 free 里的程序。已经没了的不用管。
 * 从装着的那份里跑自检时，free 里有真的安装目录，正式的调度也从那里跑：这种目录（roots 里的）还要是测试开始以后才起的。
 */
export function ownProcess(pid, all, free, { roots = [], self = process.pid, since = performance.timeOrigin } = {}) {
  const byPid = new Map(all.map((p) => [p.pid, p])), target = byPid.get(pid);
  if (!target) return true;
  for (let p = target, i = 0; p && i < 50; i++) {
    if (p.pid === self) return pid !== self;
    const parent = byPid.get(p.parent);
    p = parent && parent.at <= p.at ? parent : null; // 进程号会被重用，比孩子还晚的不是它父进程
  }
  const words = [...(target.command ?? '').matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  const dirs = free.filter((dir) => target.at >= since || !realRootOf(dir, roots));
  return [words[0], words.slice(1).find((x) => !x.startsWith('-'))].some((x) => x && path.isAbsolute(x) && inAny(x, dirs));
}

/** 把起程序也拦上。target 是 child_process；list 查全部进程，用没装闸的函数去查。 */
export function guardSpawn(target, real, free, list) {
  const children = new Map(), plain = target.execFileSync;
  const all = list ?? (() => JSON.parse(plain(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;ConvertTo-Json -Compress @(Get-CimInstance Win32_Process|%{[pscustomobject]@{pid=$_.ProcessId;parent=$_.ParentProcessId;command=[string]$_.CommandLine;at=$(if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0})}})"],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26, env: { ...process.env, PSModulePath: undefined } })));
  const mine = (pid) => { const child = children.get(pid); return Boolean(child && child.exitCode === null && child.signalCode === null) || ownProcess(pid, all(), free, { roots: real.roots }); };
  for (const key of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork', 'exec', 'execSync']) {
    const original = target[key], custom = original?.[promisify.custom];
    if (typeof original !== 'function' || original.guarded) continue;
    const check = (args) => {
      const words = Array.isArray(args[1]) ? args[1] : [], options = args.slice(1).find((x) => x && typeof x === 'object' && !Array.isArray(x)), env = options?.env ?? process.env;
      const line = key === 'exec' || key === 'execSync' || options?.shell;
      const [file, rest] = key === 'fork' ? ['node', [args[0]]] : line ? ['cmd', ['/c', [args[0], ...words].join(' ')]] : [args[0], words];
      const hit = realProgram(file, rest, env, real, free, mine);
      if (hit) throw new RealPathError(`测试想起真的程序或结束别人的进程，拦下了，没有做：${hit}`);
    };
    const keep = (made) => { if (made?.pid && typeof made.once === 'function') children.set(made.pid, made); return made; };
    target[key] = function guarded(...args) { check(args); return keep(original.apply(this, args)); };
    if (custom) Object.defineProperty(target[key], promisify.custom, { value: (...args) => { check(args); return custom(...args); } });
    target[key].guarded = true;
  }
}

let real = null;
/** 现在生效的真实目录；不在测试里是空的。 */
export const guardedRoots = () => real?.roots ?? [];

if (inTest()) {
  process.env[SWITCH] = '1';
  real = realThings();
  guardFs(fs, real.roots);
  guardNet({ socket: net.Socket.prototype, server: net.Server.prototype }, real);
  // 真的都装在别处；测试里的假程序在临时目录或这份代码里
  guardSpawn(childProcess, real, [os.tmpdir(), path.join(os.userInfo().homedir, 'AppData', 'Local', 'Temp'), path.resolve(import.meta.dirname, '..')]);
  syncBuiltinESMExports(); // 具名导入的也换掉
  known = adapterPrograms();
}

/** 要对它动手、要去问它的东西在真实目录里就报错。what 是叫什么。 */
export function refuseReal(what, file, limits = guardedRoots()) {
  const root = limits.length && typeof file === 'string' && file ? realRootOf(file, limits) : null;
  if (root) throw new RealPathError(`测试里${what}是真实的 ${file}（在 ${root} 里），拦下了，没有动`);
}

/**
 * 测试里算出来的写入位置落在真实目录就报错。places 是 { 叫什么: 路径 }。
 * 直接拿本机真实数据目录来读的（home 自己就是真的）不算，真要写时上面那道闸会拦。
 */
export function checkPlaces(home, places, limits = guardedRoots()) {
  if (!limits.length || realRootOf(home, limits)) return;
  for (const [name, file] of Object.entries(places)) {
    const root = file && realRootOf(file, limits);
    if (root) throw new RealPathError(`测试的数据目录是 ${home}，${name} 却指到真实目录 ${file}（在 ${root} 里），拦下了`);
  }
}
