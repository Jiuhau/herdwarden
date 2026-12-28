// 副本用户目录：把公共目录和各家钩子拷一份，里面指向正式安装的地址换成副本里的，测试都在里面做，正式目录只读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { managerHome } from '../../src/channel.mjs';
import { readPointer } from '../../src/pointer.mjs';
import { WINDOW } from '../lib/settings.mjs';
import { cleanPath } from './isolation.mjs';
import { guardOption } from './real-guard.mjs';

export const REPO = path.resolve(WINDOW, '..');

const PARTS = ['bin', 'hooks', 'mcp/window-dispatch', 'skills/handoff', 'skills/handoff-receive'];
// 各家自己目录里的钩子会按绝对路径引用公共脚本，拷过来要改指副本
const CLIENT_FILES = ['.claude/hooks', '.gemini/config/hooks', '.gemini/antigravity-cli/statusline.js'];
// 大而不变的只联过去，不拷
const LINKS = ['mcp/window-dispatch/node_modules'];

const slash = (file) => file.replaceAll('\\', '/');

/** 把文字里写死的目录换成副本里的，三种斜杠写法都换。 */
export function repoint(text, from, to) {
  const forms = (dir) => [slash(dir), slash(dir).replaceAll('/', '\\\\'), slash(dir).replaceAll('/', '\\')];
  const target = forms(to);
  return forms(from).reduce((out, form, i) => out.replaceAll(form, target[i]), text);
}

/** source：正式用户目录；home：要造的副本。返回副本里的公共脚本目录。 */
export function makeHome(home, source = process.env.HERDWARDEN_TEST_SOURCE || os.homedir()) {
  const from = path.join(source, '.agents'), agents = path.join(home, '.agents');
  if (fs.existsSync(agents)) throw new Error(`${agents} 已经有了，换个空目录`);
  fs.mkdirSync(agents, { recursive: true });
  for (const part of PARTS.filter((name) => fs.existsSync(path.join(from, name)))) {
    fs.cpSync(path.join(from, part), path.join(agents, part), { recursive: true, preserveTimestamps: true,
      filter: (file) => !/[\\/](node_modules|__pycache__)$/.test(file) });
  }
  for (const name of fs.existsSync(from) ? fs.readdirSync(from) : []) {
    if (/\.(json|last-good)$/.test(name) && fs.statSync(path.join(from, name)).isFile()) fs.copyFileSync(path.join(from, name), path.join(agents, name));
  }
  for (const part of LINKS) {
    if (fs.existsSync(path.join(from, part))) fs.symlinkSync(path.join(from, part), path.join(agents, part), 'junction');
  }
  for (const part of CLIENT_FILES) {
    const file = path.join(source, part);
    if (fs.existsSync(file)) fs.cpSync(file, path.join(home, part), { recursive: true });
  }
  // 公共目录里剩下的脚本按安装目录引用管家，改指副本里装的那份（见 writeSettings）
  const installed = readPointer()?.install, scripts = PARTS.map((part) => path.join(agents, part)).filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => fs.readdirSync(dir, { recursive: true }).filter((name) => /\.(mjs|cjs|ps1|py)$/.test(name) && !/node_modules/.test(name)).map((name) => path.join(dir, name)));
  const own = (text) => (installed ? repoint(text, installed, path.join(home, 'install')) : text);
  for (const file of new Set(scripts)) { const text = fs.readFileSync(file, 'utf8'), next = own(text); if (next !== text) fs.writeFileSync(file, next); }
  const list = path.join(agents, 'hooks', 'hooks.json');
  const hooks = ['.claude/hooks', '.gemini/config/hooks'].map((dir) => path.join(home, dir)).filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).map((name) => path.join(dir, name)));
  for (const file of [list, ...hooks].filter((name) => fs.existsSync(name))) {
    let text = own(repoint(fs.readFileSync(file, 'utf8'), from, agents));
    if (file === list) for (const dir of ['.claude', '.gemini']) text = repoint(text, path.join(source, dir), path.join(home, dir));
    fs.writeFileSync(file, text);
  }
  return agents;
}

/** 删副本。先拆掉指向正式目录的联接，再删其余的，不会顺着删过去。 */
export function dropHome(home) {
  for (const part of LINKS) {
    const link = path.join(home, '.agents', part);
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
  }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const DIRTY = /^(?:HERDR|HERDWARDEN(?!_WRITE_GUARD$)|AGENTS?|CLAUDE|CLAUDECODE|AI|DISPATCH|CODEX|KIMI|ANTIGRAVITY|AGY|NODE)(?:_|$)/i;
// 这几个留着原来的，代码里没给地址时的默认值就是正在用的那个 Herdr
const MOVED = /^(?:APPDATA|LOCALAPPDATA|PATH)$/i;
/**
 * 干净的环境：用户目录、程序数据目录和临时目录都指到副本，PATH 里去掉真的客户端和 Herdr，去掉当前 AI 会话的身份，
 * 后台派活换成一个空的假命令行，node 进程都带上总闸（real-guard.mjs）。
 * 副本要放在真实用户目录之外：账号登记里用户目录下的路径会跟着当前用户目录走，放里面会被改写两次。
 */
export function cleanEnv(home, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !DIRTY.test(name) && !MOVED.test(name)));
  const temp = path.join(home, 'tmp'), cli = path.join(home, 'fake-scheduler.mjs'), install = path.join(home, 'install');
  const moved = { APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') }, bin = path.join(home, 'bin');
  for (const dir of [temp, bin, ...Object.values(moved)]) fs.mkdirSync(dir, { recursive: true });
  // 副本在仓库里，往上找仓库根会找到这个仓库：工作树放在主仓库外面时，找到的是另一个目录。在副本这一层挡住。
  fs.mkdirSync(path.join(home, '.git'), { recursive: true });
  if (!fs.existsSync(cli)) fs.writeFileSync(cli, "console.log(process.argv[2] === 'list' ? '[]' : JSON.stringify({ moved: 0, unread: 0 }));\n");
  return { ...env, USERPROFILE: home, HOME: home, TEMP: temp, TMP: temp, HERDWARDEN_HOME: path.join(home, 'manager'), AGENT_SCHED_CLI: cli,
    ...moved, PATH: cleanPath(bin), NODE_OPTIONS: guardOption(home, fs.existsSync(install) ? install : REPO), ...extra };
}


/** 测试要用到的可选配置，值都是假的；路径落在副本目录里。 */
export const testSettings = (home) => ({
  programOpenings: ['【外部通知】'],
  codexShared: { wrapper: path.join(home, 'codex-bridge', 'bin', 'codex-shared.mjs'), client: path.join(home, 'codex-bridge', 'client.mjs'),
    endpoints: path.join(home, 'codex-bridge', 'endpoints'), endpointsEnv: 'CODEX_SHARED_ENDPOINTS_DIR' },
  codexFrame: { prompt: '本地工程与离线验证说明。', cwd: '(?:^|[\\\\/])game-(?:alpha|beta)(?:[\\\\/]|$)', text: '逆向|内存修改' },
  helpers: ['^"?[^"]*/glow-helper/env/Scripts/python\\.exe"?\\s+-u\\s+"?[^"]*/glow-helper/server\\.py"?\\s*$',
    { command: '^"?[^"]*/python\\.exe"?\\s+-u\\s+"?[^"]*/glow-helper/server\\.py"?\\s*$', parent: '/glow-helper/env/Scripts/python\\.exe' }],
});

const installedHome = (install) => { try { return JSON.parse(fs.readFileSync(path.join(install, 'local.json'), 'utf8')).home; } catch { return managerHome(); } };

/** 副本里装一份管家，结构和正式安装一样：数据目录写在安装目录的 local.json，不靠环境变量。返回安装目录。 */
export function writeSettings(home, { handoffs = path.join(home, 'handoffs') } = {}) {
  const install = path.join(home, 'install');
  for (const part of ['src', 'launcher', 'quota', 'scheduler', 'window', 'package.json']) {
    fs.cpSync(path.join(REPO, part), path.join(install, part), { recursive: true, filter: (file) => !/[\\/](node_modules)$/.test(file) });
  }
  fs.writeFileSync(path.join(install, 'local.json'), JSON.stringify({ home: path.join(home, 'manager') }));
  const agents = path.join(home, '.agents'), manager = path.join(home, 'manager');
  fs.mkdirSync(manager, { recursive: true });
  fs.writeFileSync(path.join(manager, 'window.json'), JSON.stringify({ agents, handoffs, ...testSettings(home) }));
  // 分工、型号规则沿用本机的，位置换成副本里的
  let own = {};
  try { own = JSON.parse(fs.readFileSync(path.join(readPointer() ? installedHome(readPointer().install) : managerHome(), 'config.json'), 'utf8')); } catch { /* 没装过管家 */ }
  const { routing, avoidModels, prompts } = own;
  fs.writeFileSync(path.join(manager, 'config.json'), JSON.stringify({ routing, avoidModels, prompts,
    paths: { quota: path.join(home, 'quota') },
    registry: { file: path.join(agents, 'agents-registry.json'), reader: null },
    scheduler: { agents, data: path.join(home, 'scheduler') },
  }));
  // 虚构的名单里同家有两个自动号，当作用户已经同意；没同意时怎样在 multi-account.test.mjs 里测
  fs.mkdirSync(path.join(home, 'scheduler'), { recursive: true });
  fs.writeFileSync(path.join(home, 'scheduler', 'switches.json'), JSON.stringify({ autoContinue: true, autoResume: true, multiAccount: { claude: '2026-12-22T00:00:00.000Z', agy: '2026-12-22T00:00:00.000Z' } }));
  const fixed = path.join(home, 'AppData', 'Local', 'Herdwarden');
  fs.mkdirSync(fixed, { recursive: true });
  fs.writeFileSync(path.join(fixed, 'location.json'), JSON.stringify({ install: install.replaceAll('\\', '/') }));
  return install;
}
