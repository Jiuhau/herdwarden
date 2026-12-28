// 账号名单里的 launcher 怎么起：不带扩展名的是 bash 脚本，只有它要 Git Bash；.exe、.cmd、.ps1 直接起。
import fs from 'node:fs';
import path from 'node:path';
import { invocation } from '../launcher/entry.mjs';

const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** 这个启动入口实际是哪个文件。写的是不带扩展名的名字、又没有那个脚本时，找旁边的同名程序。 */
export function launcherFile(launcher) {
  const file = path.normalize(launcher);
  return [file, ...['.exe', '.cmd', '.ps1'].map((extension) => file + extension)].find(isFile) ?? file;
}

export const needsBash = (launcher) => process.platform !== 'win32' || !/\.(?:exe|com|cmd|bat|ps1)$/i.test(launcherFile(launcher));

/** 返回 { file, args, options }，直接交给 spawn。bash 是函数，用到才去找。 */
export function launcherCall(launcher, args, { env = process.env, bash, name = 'agent' }) {
  if (needsBash(launcher)) return { file: bash(), args: ['--noprofile', '--norc', '-c', 'exec "$@"', name, launcher, ...args], options: {} };
  const file = launcherFile(launcher);
  if (/\.ps1$/i.test(file)) return { file: 'pwsh.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], options: {} };
  return invocation(file, args, env);
}
