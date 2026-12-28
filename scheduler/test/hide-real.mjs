// 测试环境里找不到本机真的客户端和 Herdr：把放着它们的目录从 PATH 里去掉。
// 有的客户端启动器只写名字（quota/lib/sources 的 launcher），不去掉就会起到真的。
import fs from 'node:fs';
import path from 'node:path';

const REAL = ['claude', 'codex', 'agy', 'kimi', 'herdr'].flatMap((name) => ['', '.exe', '.cmd', '.bat', '.ps1'].map((ext) => name + ext));
export const holdsReal = (dir) => REAL.some((name) => fs.existsSync(path.join(dir, name)));

export function hideReal(env = process.env) {
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH')
    env[key] = env[key].split(path.delimiter).filter((dir) => path.isAbsolute(dir) && !holdsReal(dir)).join(path.delimiter);
}
