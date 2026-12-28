// 换版兼容检查：装新版不会重启已经开着的常驻进程，它们启动时载入的是旧模块，用到才载入的却是新文件。
// 照着做一遍：先用基线把各进程启动时那批模块载入，再把文件换成现在的，然后载入「用到才载入」的那些，缺导出就会报错。
//   node scripts/compat-check.mjs [基线提交，默认 main]
// 只读仓库，在临时目录里做，不碰装好的那份。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url)), base = process.argv[2] ?? 'main';
const W = 'window/', H = W + 'skills/handoff/scripts/';
// 常驻的和活得久的进程：启动时载入哪些（写了 of 的取那个脚本自己的静态导入），之后还会载入哪些
const LONG_LIVED = {
  调度服务: { first: [W + 'bin/agents-registry.mjs', W + 'bin/dispatch-quota-consent.mjs'], later: [H + 'handoff-links.mjs', W + 'bin/codex-native-handoff.mjs'] }, // 叫醒窗口每次另起进程，不算,
  窗口里的工具进程: { first: [W + 'mcp/window-dispatch/caller-v2.mjs', W + 'mcp/window-dispatch/events.mjs', 'scheduler/mcp.mjs'], later: [H + 'handoff-links.mjs', W + 'bin/codex-native-handoff.mjs'] },
  进行中的交接: { of: H + 'auto_handoff.mjs', later: [W + 'bin/kimi-effort.cjs'] },
  进行中的派窗: { of: H + 'dispatch_window.mjs', later: [W + 'bin/dispatch-launch.mjs', W + 'bin/kimi-effort.cjs'] },
  // 中控台拉起的插件接口，常驻：只在找窗口关系缓存时载入一次 window-map 取 page；别的都另起进程
  中控台插件接口: { first: ['console-plugin/app/server.mjs'], later: [W + 'mcp/window-dispatch/window-map.mjs'], names: { [W + 'mcp/window-dispatch/window-map.mjs']: ['page'] } },
  // 插件是单独装的一份：管家换了新版、插件还是旧的，它每次新起的脚本要的导出都得在
  旧插件读窗口: { first: ['console-plugin/app/settings.mjs'], later: ['console-plugin/window/window-last.mjs'], names: { [W + 'mcp/window-dispatch/window-map.mjs']: ['snapshot', 'publishSnapshot'],
    [W + 'hooks/dispatch-reports.mjs']: ['runtimeHerdr'], [W + 'bin/window-identity.mjs']: ['paneIdentity'], [W + 'bin/agents-registry.mjs']: ['sessionOwner', 'canonicalClient', 'loadRegistry'] } },
  进行中的巡查: { of: W + 'patrol.mjs', later: [W + 'bin/dispatch-manual.mjs', W + 'hooks/dispatch-reports.mjs'] },
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-compat-')), kinds = ['src', 'scheduler', 'window', 'quota', 'launcher', 'console-plugin', 'package.json'];
const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { maxBuffer: 1 << 28, windowsHide: true });
const wanted = (name) => /\.(?:mjs|cjs|js|json|html)$/.test(name) && !/(?:^|\/)test\/|\.test\.mjs$/.test(name);
const lay = (dir, from) => { // from 为 null 时取工作树现在的内容
  const names = git(...(from ? ['ls-tree', '-r', '--name-only', '-z', from, '--'] : ['ls-files', '-co', '--exclude-standard', '-z', '--']), ...kinds).toString('utf8').split('\0').filter(wanted);
  const put = (name, data) => { const target = path.join(dir, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data); };
  if (!from) { for (const name of names) if (fs.existsSync(path.join(REPO, name))) put(name, fs.readFileSync(path.join(REPO, name))); return; }
  const out = execFileSync('git', ['-C', REPO, 'cat-file', '--batch'], { input: names.map((name) => `${from}:${name}\n`).join(''), maxBuffer: 1 << 28, windowsHide: true });
  for (let at = 0, i = 0; i < names.length; i++) {
    const end = out.indexOf(10, at), size = Number(out.toString('utf8', at, end).split(' ')[2]);
    put(names[i], out.subarray(end + 1, end + 1 + size));
    at = end + size + 2;
  }
};
const runner = `import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
const [old, now, plan] = process.argv.slice(2), { first, of, later, names = {} } = JSON.parse(plan), url = (name) => pathToFileURL(path.join(old, name)).href;
const own = of ? [...fs.readFileSync(path.join(old, of), 'utf8').matchAll(/^import\\s[^;]*?from\\s+'(\\.[^']+)'/gm)].map((m) => path.posix.join(path.posix.dirname(of), m[1])) : first;
for (const name of own) await import(url(name));
fs.cpSync(now, old, { recursive: true, force: true });
for (const name of later) await import(url(name));
for (const [name, wants] of Object.entries(names)) { const got = await import(url(name)); for (const want of wants) if (!(want in got)) throw Error(name + ' 少了 ' + want); }
console.log(own.length);`;
let bad = 0;
try {
  fs.writeFileSync(path.join(root, 'run.mjs'), runner);
  lay(path.join(root, 'now'), null); lay(path.join(root, 'base'), base);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|AGENT_|DISPATCH_|CLAUDE)/i.test(k))), HERDWARDEN_HOME: path.join(root, 'home') };
  for (const [name, plan] of Object.entries(LONG_LIVED)) {
    const old = path.join(root, 'old');
    fs.rmSync(old, { recursive: true, force: true });
    fs.cpSync(path.join(root, 'base'), old, { recursive: true });
    const r = spawnSync(process.execPath, ['--no-warnings', path.join(root, 'run.mjs'), old, path.join(root, 'now'), JSON.stringify(plan)], { env, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    if (r.status !== 0) bad++;
    console.log(`${r.status === 0 ? '通过' : '不行'}  ${name}${r.status === 0 ? `（启动时 ${r.stdout.trim()} 个，之后 ${plan.later.length} 个）` : '\n' + (r.stderr || r.error?.message || '').trim().split('\n').slice(0, 8).join('\n')}`);
  }
} finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
process.exitCode = bad ? 1 : 0;
