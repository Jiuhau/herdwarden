#!/usr/bin/env node
// 中控台按 plugin.json 跑的入口：装、卸、启动、停止。程序本体在管家的安装目录，按位置记录去找，不在插件目录里原地跑。
//   node console-plugin/entry.mjs install|uninstall|start|stop
// 以「下一步：」「还留着：」开头的行，中控台会显示给用户；没做成时它原样显示最后打印的 20 行、每行 300 字，
// 所以原因和怎么办放在最后，令牌、密钥、邮箱这些在打印前涂掉。
import '../scripts/lib/node-version.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildName, readRecord } from '../src/build.mjs';
import { announced, pageDir } from '../src/running.mjs';
import { fixedToken, oldPageSteps } from '../scripts/lib/console.mjs';
import { install, locate } from '../scripts/install.mjs';
import { uninstall } from '../scripts/uninstall.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

/** 涂掉邮箱、常见写法的密钥，和长串的字母数字。路径里的一段、版本号不会这么长。 */
const masked = (text) => text.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '（邮箱）').replace(/\b(?:sk|pk|ghp|gho|xox[a-z])[-_][\w-]{8,}/gi, '（密钥）')
  .replace(/\b(Bearer\s+|(?:token|secret|password|api[-_]?key)["']?\s*[:=]\s*)["']?[^\s"',;\u0080-\uffff]{6,}/gi, '$1（密钥）')
  .replace(/[A-Za-z0-9_-]{32,}/g, (x) => (/\d/.test(x) && /[A-Za-z]/.test(x) ? '（密钥）' : x));
for (const name of ['log', 'error']) { const print = console[name]; console[name] = (...args) => print.call(console, masked(args.join(' '))); }

/** 端口和令牌位置按自己这份 plugin.json：中控台认的就是它。 */
function serverEnv() {
  const { api } = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  return { ...process.env, HERDWARDEN_CONSOLE_PORT: /:(\d+)$/.exec(api.url)[1], HERDWARDEN_CONSOLE_TOKEN_FILE: fixedToken };
}

const ACTIONS = {
  async install() {
    const { target, home } = await install({ source: ROOT, via: 'console' });
    if (!fs.existsSync(path.join(home, 'config.json'))) {
      console.log(`下一步：把派活工具和网关接到你的 AI 上。先看会改什么：node "${path.join(target, 'bin', 'herdr-setup.mjs')}"，确认后加 --apply`);
    }
  },
  async uninstall() {
    const { target } = locate(), record = readRecord(target), script = path.join(target, 'scripts', 'uninstall.mjs');
    if (!record) return;
    await ACTIONS.stop();
    if (record.via === 'console') await uninstall({ apply: true, fromConsole: true, removeData: process.env.AGENT_CONSOLE_KEEP_DATA === '0' });
    else console.log(`还留着：Herdwarden 的程序（${target}），它不是从中控台装的。要一起卸：${fs.existsSync(script) ? `node "${script}"` : '到解开的安装包里跑 node scripts/uninstall.mjs'}，确认后加 --apply`);
  },
  /** 放到后台，等它占到端口就退。它起来就退出的话，把原因说出来：中控台只看得到这条命令打印的。 */
  async start() {
    const { target, home } = locate(), server = path.join(target, 'console-plugin', 'app', 'server.mjs'), record = readRecord(target);
    if (!record) throw new Error(`${target} 里没有装好的管家。怎么办：在中控台插件页重新装一次`);
    if (!fs.existsSync(server)) throw new Error([`装着的管家是 ${buildName(record)}，这一版没带页面，起不来`, ...oldPageSteps(home).map((x) => `下一步：${x}`)].join('\n'));
    const stateDir = pageDir(home), env = serverEnv(), log = path.join(stateDir, 'server.log'), crash = path.join(stateDir, 'start.log');
    fs.mkdirSync(stateDir, { recursive: true });
    const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }, from = read(log).length, out = fs.openSync(crash, 'w');
    const child = spawn(process.execPath, ['--no-warnings', server, 'serve'], { cwd: stateDir, env, detached: true, stdio: ['ignore', out, out], windowsHide: true });
    fs.closeSync(out);
    let gone = null;
    child.once('error', (e) => { gone = e.message; }).once('exit', (code) => { gone ??= code ?? 1; });
    const up = () => announced(stateDir, [stateDir, path.dirname(fixedToken)]);
    for (let i = 0; i < 200 && gone === null; i++) { if (up()?.pid === child.pid) { child.unref(); return; } await delay(100); }
    if (gone === null) { child.unref(); return; } // 太慢，起没起来由中控台的健康检查说了算
    const now = read(log), added = now.length < from ? now : now.slice(from); // 变短了是换了新日志
    const why = [...added.matchAll(/没启动起来 (.+)/g)].at(-1)?.[1] ?? /^\w*Error.*$/m.exec(read(crash))?.[0] ?? `退出码 ${gone}`;
    const port = env.HERDWARDEN_CONSOLE_PORT;
    if (!/EADDRINUSE/.test(why)) throw new Error(`页面接口一起来就退出了：${why}\n怎么办：照原因处理后再点启动；全部日志在 ${log}`);
    if (up()?.port === Number(port)) return; // 已经有一个在跑
    throw new Error(`页面接口起不来：端口 ${port} 被别的程序占着\n怎么办：在 PowerShell 里跑 Get-NetTCPConnection -LocalPort ${port} | Select-Object OwningProcess 看是哪个进程，关掉它再点启动`);
  },
  stop() {
    const server = path.join(locate().target, 'console-plugin', 'app', 'server.mjs');
    if (fs.existsSync(server)) spawnSync(process.execPath, [server, 'stop'], { env: serverEnv(), stdio: 'inherit', windowsHide: true, timeout: 20_000 });
  },
};

const action = ACTIONS[process.argv[2]];
// 中控台是在插件目录里跑这条命令的，先挪出去，它才换得掉、删得掉那个目录
process.chdir(os.tmpdir());
try {
  if (!action) throw new Error('用法：node console-plugin/entry.mjs install|uninstall|start|stop');
  await action();
} catch (e) { console.error(e.message); process.exitCode = 1; }
