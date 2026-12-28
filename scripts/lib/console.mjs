// 中控台在哪、它那边装着哪一版页面。位置只看它自己公布的 location.json，不猜目录，也不猜端口。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FIXED_DIR } from '../../src/pointer.mjs';
import { pageDir } from '../../src/running.mjs';
import { TOKEN } from '../../console-plugin/manifest.mjs';
import { refuseReal } from '../../src/write-guard.mjs';
import { ID } from './package.mjs';

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };

/** 没装中控台返回 null。 */
export function findConsole(env = process.env) {
  const found = readJson(path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AgentConsole', 'location.json'));
  return Array.isArray(found?.cli) && found.cli.length > 1 ? found : null;
}

/** 跑一条中控台命令，加 --json 读结果：装和移除是 { ok, changed, message, next }，列出是 { ok, plugins }。跑不了或读不懂就抛错。 */
export function consoleCall(where, ...args) {
  const [program, ...rest] = where.cli;
  refuseReal('中控台的命令行', rest[0]);
  const r = spawnSync(program, [...rest, ...args, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 600_000, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  try { return { code: r.status, ...JSON.parse(r.stdout) }; }
  catch { throw new Error(`中控台的命令没跑成：${(r.error?.message || r.stderr || r.stdout || '').trim().slice(-300)}`); }
}

/** 中控台里管家的页面：{ version, managed, … }；没装是 null。 */
export const pluginRow = (where) => consoleCall(where, 'plugin', 'list').plugins?.find((x) => x.id === ID) ?? null;

export const fixedToken = path.join(FIXED_DIR, ...TOKEN);

/**
 * 退回到程序里还没带页面的老版以后，怎么把当时手工放的旧页面放回去，返回给用户看的几步。
 * 旧页面每次换掉、移掉之前，它自己的安装命令都在 backups 里留了一份整的，那份里的安装命令能直接用。
 */
export function oldPageSteps(home, panel = findConsole()) {
  const backups = path.join(pageDir(home), 'backups');
  let names = [];
  try { names = fs.readdirSync(backups).sort().reverse(); } catch {}
  const script = names.map((name) => path.join(backups, name, 'plugin', ID, 'install.mjs')).find((file) => fs.existsSync(file) && fs.existsSync(path.join(file, '..', 'manager.json')));
  if (!script) return [`这一版没带页面，${backups} 里也没有旧页面的备份：中控台的额度、工作台、派活三页会停着，要用就再装新版`];
  return [`这一版没带页面，中控台的额度、工作台、派活三页要换回旧的。先移掉新页面，设置和数据都留着：在中控台的插件页移除它${panel ? `，或在 PowerShell 里跑 & ${[...panel.cli.map((x) => (/\s/.test(x) ? `"${x}"` : x)), 'plugin', 'remove', ID].join(' ')}` : ''}`,
    `再把旧页面放回去：node "${script}" install --apply。然后在中控台的插件页按 F5`];
}
