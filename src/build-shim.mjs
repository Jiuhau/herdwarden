// 用 Windows 自带的编译器生成薄命令 herdr.exe。已经有就不重做。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { INSTALL, SHIM_DIR, isShimDir, markShimDir } from './channel.mjs';

const SOURCE = path.join(INSTALL, 'shim', 'launch.cs');

function compiler() {
  const root = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const found = ['Framework64', 'Framework'].map((d) => path.join(root, d, 'v4.0.30319', 'csc.exe')).find((f) => fs.existsSync(f));
  if (!found) throw new Error('找不到 Windows 自带的 C# 编译器（.NET Framework 4），没法生成薄命令');
  return found;
}

/** 生成一个 exe，运行时等于 `node <script> 原样参数`。测试里的假 herdr 也用它做。 */
export function buildLauncher(exe, script) {
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  const r = spawnSync(compiler(), ['/nologo', '/utf8output', '/target:exe', '/optimize+', `/out:${exe}`, SOURCE], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`薄命令编译失败：${(r.stdout || r.stderr || r.error?.message || '').trim()}`);
  fs.writeFileSync(exe.replace(/\.exe$/i, '.launch'), `${process.execPath}\r\n${script}\r\n`);
}

const wanted = `${process.execPath}\r\n${path.join(INSTALL, 'bin', 'herdr-cli.mjs')}\r\n`;
function ready(dir) {
  try {
    return isShimDir(dir) && fs.existsSync(path.join(dir, 'herdr.exe'))
      && fs.readFileSync(path.join(dir, 'herdr.launch'), 'utf8') === wanted
      && fs.statSync(path.join(dir, 'herdr.exe')).mtimeMs >= fs.statSync(SOURCE).mtimeMs;
  } catch { return false; }
}

/** 保证薄命令可用，返回它所在的目录。几个入口同时调用时，先做好的算数。 */
export function ensureShim(dir = SHIM_DIR) {
  if (ready(dir)) return dir;
  const temp = `${dir}.${process.pid}`;
  try {
    buildLauncher(path.join(temp, 'herdr.exe'), path.join(INSTALL, 'bin', 'herdr-cli.mjs'));
    markShimDir(temp);
    if (ready(dir)) return dir;
    fs.mkdirSync(dir, { recursive: true });
    markShimDir(dir);
    for (const name of ['herdr.exe', 'herdr.launch']) {
      try { fs.renameSync(path.join(temp, name), path.join(dir, name)); }
      catch (e) { if (!fs.existsSync(path.join(dir, name))) throw e; } // 旧 exe 正在运行就先用着，下次再换
    }
    return dir;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
