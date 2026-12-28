// 安装向导各步共用的：加过什么的记录、用户 PATH 的读写、起外部命令。
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envKey, isShimDir } from '../../src/channel.mjs';
import { invocation, isOurs } from '../../launcher/entry.mjs';
import { replaceFile } from '../../src/pointer.mjs';

export { replaceFile as writeFile };

export const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
export const within = (file, dir) => path.resolve(file).toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep);
export const slash = (file) => file.replaceAll('\\', '/');

/**
 * fnm 给每个终端单开一个指向 Node 目录的链接，经它启动时 process.execPath 和 PATH 里都是这个链接。
 * 记下来的路径会跟着那个终端换版本、被清理，所以先换成链接后面的真实目录。
 * 别的链接（如 nvm-windows）位置固定、切版本靠它，不动。
 */
export function leaveSessionDirs() {
  const real = (file) => {
    if (!/[\\/]fnm_multishells[\\/]/i.test(file)) return file;
    try { return fs.realpathSync.native(file); } catch { return file; }
  };
  process.execPath = real(process.execPath);
  const key = envKey(process.env, 'PATH');
  process.env[key] = (process.env[key] ?? '').split(path.delimiter).map(real).join(path.delimiter);
}

/** PATH 里的第一个同名程序（.exe 或 .cmd），不算管家自己放进去的。 */
export function findProgram(name, env = process.env) {
  for (const dir of (env[envKey(env, 'PATH')] ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d) && !isOurs(d) && !isShimDir(d))) {
    for (const file of [`${name}.exe`, `${name}.cmd`]) {
      const full = path.join(dir, file);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

/** 起一个命令取输出。.cmd 也能起，参数原样。 */
export function run(program, args, env = process.env, timeout = 60_000) {
  const { file, args: argv, options } = invocation(program, args, env);
  return new Promise((ok, no) => {
    const child = execFile(file, argv, { env, encoding: 'utf8', windowsHide: true, timeout, ...options },
      (e, out, err) => e ? no(new Error((err || out || e.message).trim().slice(-400))) : ok(out));
    child.stdin?.end();
  });
}

/** 装过什么记在数据目录的 setup.json，卸载只认这里面的。每做成一项就写一次。 */
export function openRecord(home) {
  const file = path.join(home, 'setup.json');
  let items = [];
  try { items = JSON.parse(fs.readFileSync(file, 'utf8')).items; }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`安装记录读不出来，先看一眼再处理：${file}`); }
  const save = () => (items.length ? replaceFile(file, JSON.stringify({ schema: 1, items }, null, 2) + '\n') : fs.rmSync(file, { force: true }));
  return {
    file,
    get items() { return items; },
    get: (key) => items.find((x) => x.key === key),
    put(item) { const at = items.findIndex((x) => x.key === item.key); if (at < 0) items.push(item); else items[at] = item; save(); },
    drop(key) { items = items.filter((x) => x.key !== key); save(); },
  };
}

const powershell = (script, env) => new Promise((ok, no) => execFile('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference="Stop";[Console]::OutputEncoding=[Text.Encoding]::UTF8;' + script],
  { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, PSModulePath: undefined, ...env } },
  (e, out, err) => (e ? no(new Error((err || e.message).trim())) : ok(out.trim()))));

/** 注册表里存着的 PATH：新开的终端看到的就是它。写的时候保留原来的类型和没展开的 %变量%。 */
export const registryPath = {
  async read() {
    return JSON.parse(await powershell(`$raw=[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
$u=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
$m=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')
[pscustomobject]@{user=[string]$u.GetValue('Path','',$raw);machine=[string]$m.GetValue('Path','',$raw);documents=[Environment]::GetFolderPath('MyDocuments')}|ConvertTo-Json -Compress`));
  },
  // 第二句删一个本来就没有的变量，只为了让系统通知各程序环境变了
  async write(user) {
    await powershell(`$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
$kind=[Microsoft.Win32.RegistryValueKind]::ExpandString
if($k.GetValueNames() -contains 'Path'){$kind=$k.GetValueKind('Path')}
$k.SetValue('Path',$env:HS_PATH,$kind)
[Environment]::SetEnvironmentVariable('HERDWARDEN_PATH_PING',$null,'User')`, { HS_PATH: user });
  },
};

/** 测试用：一个 JSON 文件 { user, machine } 代替注册表。 */
export const filePath = (file) => ({
  async read() { return { user: '', machine: '', ...JSON.parse(fs.readFileSync(file, 'utf8')) }; },
  async write(user) { replaceFile(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), user }, null, 2)); },
});

/** 用户目录被环境变量指到别处时（测试、走查），PATH 和计划任务仍是真账号的，不能碰。 */
export const redirected = () => !same(os.homedir(), os.userInfo().homedir);
