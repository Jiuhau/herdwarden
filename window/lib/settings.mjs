// 窗口管理的位置和个人约定。只读管家数据目录里的 window.json，不往 config.json 加东西：
// 已经开着的 AI 窗口内存里是旧代码，每次派活都重读 config.json，多一个不认识的项就整个报错。
// 单独一个文件，旧代码只读它认识的项，什么时候写都安全。
//
// 每一项都可以不写：
//   agents      老写法。公共目录现在在 config.json 的 scheduler.agents 写，那边没写才认这里的
//   handoffs    交接根目录，默认 <数据目录>/handoffs
//   trustAllFolders  默认信任工作目录，默认 false，明确拒绝和过宽目录仍拦
//   projects    项目根目录：派窗没给工作目录时用 <projects>/<项目名>，默认 ~/projects
//   cache       窗口标题、待办提示的缓存目录，默认 <数据目录>/cache
//   notify      叫醒主窗的状态目录，默认 <数据目录>/notify-window
//   windowMap   窗口关系页的输出目录，默认 <数据目录>/window-map
//   herdr       老写法。Herdr 程序现在在 config.json 的 scheduler.herdr 写，那边没写才认这里的
//   bash        Git Bash，默认按 PATH 里的 git 推
//   guidance    派窗工具说明开头的几行分工约定
//   codexShared 多个 Codex 窗口共用一个 app-server 的桥接：{ wrapper, client, endpoints, endpointsEnv }，默认没有
//   codexFrame  给某些 Codex 任务附加的说明：{ prompt, cwd, text }（后两个是正则），默认没有
//   helpers     本机另外常驻、关窗时不算在干活的进程。每项是匹配命令行（反斜杠换成 /）的正则，
//               或 { command, parent }：父进程的命令行也对得上才算
//   programOpenings  别的程序往窗口里投话时用的开头。授权核对时这些不算用户说的
//   riskMinutes 关窗时向用户报过的风险多久内有效（分钟），默认 60，过期重新报
//
// 不认识的项忽略；内容坏了报错，不拿默认值顶替，免得台账写到别处。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { managerHome } from '../../src/channel.mjs';
import { loadConfig, places } from '../../src/config.mjs';
import { launcherCall } from '../../src/launcher.mjs';

export const WINDOW = fileURLToPath(new URL('..', import.meta.url));
export const QUOTA_CLI = fileURLToPath(new URL('../../quota/ai-pool.mjs', import.meta.url));
export const KEYS = ['agents', 'handoffs', 'projects', 'cache', 'notify', 'windowMap', 'herdr', 'bash', 'guidance', 'codexShared', 'codexFrame', 'helpers', 'programOpenings', 'riskMinutes', 'trustAllFolders'];
export const settingsFile = (env = process.env) => path.join(managerHome(env), 'window.json');

export function readSettings(env = process.env) {
  const file = settingsFile(env), home = managerHome(env);
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`窗口管理的设置 ${file} 读不了（${e.code ?? '不是合法的 JSON'}），改好再试`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`窗口管理的设置 ${file} 要写成对象`);
  const wrong = (name, want) => { throw new Error(`窗口管理的设置 ${file} 里 ${name} 要${want}`); };
  const place = (value, name) => {
    const full = typeof value === 'string' ? value.replace(/^~(?=$|[\\/])/, () => os.homedir()) : '';
    if (!path.isAbsolute(full)) wrong(name, '写绝对路径，可以用 ~ 开头');
    return path.normalize(full);
  };
  const at = (name, fallback) => (data[name] === undefined ? fallback : place(data[name], name));
  const words = (value, name) => (typeof value === 'string' && value ? value : wrong(name, '写非空文字'));
  const pattern = (value, name) => { try { return new RegExp(words(value, name), 'i'); } catch { return wrong(name, '写合法的正则'); } };
  const block = (name, fields, required) => {
    const value = data[name];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) wrong(name, '写成对象');
    for (const key of required) if (value[key] === undefined) wrong(name, `带 ${key}`);
    return Object.fromEntries(Object.entries(fields).filter(([key]) => value[key] !== undefined).map(([key, check]) => [key, check(value[key], `${name}.${key}`)]));
  };
  if (data.guidance !== undefined && !(Array.isArray(data.guidance) && data.guidance.every((x) => typeof x === 'string'))) wrong('guidance', '写文字数组');
  if (data.helpers !== undefined && !Array.isArray(data.helpers)) wrong('helpers', '写数组');
  const helpers = (data.helpers ?? []).map((item) => {
    const { command, parent } = typeof item === 'string' ? { command: item } : item ?? {};
    pattern(command, 'helpers');
    if (parent !== undefined) pattern(parent, 'helpers');
    return { command, parent: parent ?? null };
  });
  const openings = data.programOpenings ?? [];
  if (!Array.isArray(openings) || !openings.every((x) => typeof x === 'string' && x.trim().length >= 3)) wrong('programOpenings', '写文字数组，每条至少三个字');
  for (const name of ['agents', 'herdr']) at(name); // 只查写得对不对，用哪个由 places 定
  const { agents, herdr } = places(env);
  const trustAllFolders = data.trustAllFolders === undefined ? false : data.trustAllFolders;
  if (typeof trustAllFolders !== 'boolean') wrong('trustAllFolders', '写 true 或 false');
  const riskMinutes = data.riskMinutes ?? 60;
  if (!(Number.isFinite(riskMinutes) && riskMinutes > 0)) wrong('riskMinutes', '写大于 0 的分钟数');
  return {
    // 公共脚本目录：账号名单、档位表、停收标记、管家位置记录，以及不归本项目的几个脚本都在里面
    agents,
    // 交接根目录：任务正文、台账、回报、身份登记都在下面。窗口任务的编号就是这里的绝对路径
    handoffs: at('handoffs', path.join(home, 'handoffs')),
    projects: at('projects', path.join(os.homedir(), 'projects')),
    cache: at('cache', path.join(home, 'cache')),
    notify: at('notify', path.join(home, 'notify-window')),
    windowMap: at('windowMap', path.join(home, 'window-map')),
    herdr,
    bash: at('bash', null),
    guidance: data.guidance ?? null,
    helpers,
    programOpenings: openings.map((x) => x.trim()),
    riskMinutes,
    trustAllFolders,
    codexShared: block('codexShared', { wrapper: place, client: place, endpoints: place, endpointsEnv: words }, ['wrapper', 'client', 'endpoints']),
    codexFrame: block('codexFrame', { prompt: words, cwd: pattern, text: pattern }, ['prompt']),
  };
}

export const SETTINGS = readSettings();
export const { agents: AGENTS, handoffs: HANDOFFS } = SETTINGS;

/** 公共脚本目录里的数据文件。 */
export const agentsFile = (name) => path.join(AGENTS, name);

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** 模块是不是正被直接运行。 */
export function isEntry(url) {
  if (!process.argv[1]) return false;
  let started;
  try { started = fs.realpathSync(process.argv[1]); } catch { return false; }
  return same(started, fileURLToPath(url));
}

/** 另起进程、或把命令写给 AI 时用的脚本地址：装好的这一份。 */
export const publicScript = (name) => path.join(WINDOW, name);
/** 写进命令行的样子：正斜杠，路径里有空格时加引号。 */
export const scriptArg = (name) => {
  const file = publicScript(name).replaceAll('\\', '/');
  return /\s/.test(file) ? `"${file}"` : file;
};

// ---- 本机程序 ----
const pathDirs = (env) => (env.PATH ?? env.Path ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir));

/** 放行用的 Herdr 程序：不走 AI 进程里的薄命令。 */
export const herdrProgram = (env = process.env) => SETTINGS.herdr ?? (env.HERDR_BIN_PATH || 'herdr');

export function gitBash(env = process.env) {
  if (SETTINGS.bash) return SETTINGS.bash;
  if (process.platform !== 'win32') return 'bash';
  // Git 根目录同时有 cmd\git.exe 和 bin\bash.exe；PATH 里的 git 可能在 cmd、bin 或 ucrt64\bin
  const roots = pathDirs(env).filter((dir) => fs.existsSync(path.join(dir, 'git.exe'))).flatMap((dir) => [path.dirname(dir), path.dirname(path.dirname(dir))]);
  for (const root of [...roots, path.join(env.ProgramFiles || 'C:\\Program Files', 'Git')]) {
    const bash = path.join(root, 'bin', 'bash.exe');
    if (fs.existsSync(bash) && fs.existsSync(path.join(root, 'cmd', 'git.exe'))) return bash.replaceAll('\\', '/');
  }
  return 'bash';
}

/** 起账号名单里的启动入口。返回 [程序, 参数, 选项]；只有 bash 脚本才经 Git Bash。 */
export function launcherCommand(launcher, args, { name, env = process.env } = {}) {
  const call = launcherCall(launcher, args, { env, name, bash: () => gitBash(env) });
  return [call.file, call.args, call.options];
}

/** 额度命令。PATH 里有 ai-pool 这个短命令（bash 脚本）就经它（和手工敲的是同一份），没有就直接跑自带的。 */
export function quotaCommand(args, env = process.env) {
  const short = pathDirs(env).some((dir) => fs.existsSync(path.join(dir, 'ai-pool')));
  return short ? [gitBash(env), ['--noprofile', '--norc', '-c', 'exec ai-pool "$@"', 'ai-pool', ...args]]
    : [process.execPath, [QUOTA_CLI, ...args]];
}
/** 额度数据目录（pool.json、账本）。 */
export const quotaData = (env = process.env) => env.AI_POOL_DIR || loadConfig().paths.quota;

/** Codex 的 npm 包描述文件，用来找原生程序；找不到返回 null。 */
export function codexPackage(env = process.env) {
  const tail = ['node_modules', '@openai', 'codex', 'package.json'];
  const dirs = [...pathDirs(env), ...(env.APPDATA ? [path.join(env.APPDATA, 'npm')] : [])];
  return dirs.map((dir) => path.join(dir, ...tail)).find((file) => fs.existsSync(file)) ?? null;
}
