// 安装包里有什么、装到安装目录的是哪些。出包、安装、体检都照这一份。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 包根上的清单：{ id, version, commit, builtAt, files: { 名字: 摘要 } }，记着除它自己以外的每个文件。 */
export const RELEASE = 'release.json';
export const ID = 'herdwarden';
const INCLUDE = ['src/', 'bin/', 'launcher/', 'shim/', 'quota/', 'scheduler/', 'window/', 'console-plugin/',
  'scripts/install.mjs', 'scripts/uninstall.mjs', 'scripts/doctor.mjs', 'scripts/reconnect.mjs', 'scripts/lib/', 'package.json', 'README.md', 'README.en.md', 'README.ja.md', 'install.md', 'docs/', 'LICENSE'];
// scheduler 的测试要带：装好以后的 check-paseo 靠它们
const EXCLUDE = [/^(?:quota|console-plugin|window)\/test\//, /^window\/.*\.test\.mjs$/, /^window\/.*\.fixture\.mjs$/];
export const inPackage = (name) => INCLUDE.some((x) => name === x || (x.endsWith('/') && name.startsWith(x))) && !EXCLUDE.some((x) => x.test(name));
/** 页面脚本由中控台从插件目录里发，截图只给看包的人，都不用装进安装目录。 */
export const isInstalled = (name) => !name.startsWith('console-plugin/ui/') && !name.startsWith('docs/images/');

export const sha = (data) => createHash('sha256').update(data).digest('hex');
export const json = (value) => JSON.stringify(value, null, 2) + '\n';

export function verify(dir, files) {
  const bad = Object.entries(files).filter(([name, want]) => {
    try { return sha(fs.readFileSync(path.join(dir, name))) !== want; } catch { return true; }
  }).map(([name]) => name);
  if (bad.length) throw Object.assign(new Error(`${dir} 里有 ${bad.length} 个文件和清单对不上：${bad.slice(0, 10).join('、')}${bad.length > 10 ? ' 等' : ''}`), { bad });
}

/** 这个目录是解开的安装包就返回清单，不是返回 null。 */
export function readRelease(dir) {
  try {
    const release = JSON.parse(fs.readFileSync(path.join(dir, RELEASE), 'utf8'));
    return release.id === ID && release.version && release.commit && release.files ? release : null;
  } catch { return null; }
}

/** 读出包里要装的全部内容，对不上清单就报错。 */
export function loadPackage(dir) {
  const release = readRelease(dir);
  if (!release) throw new Error(`${dir} 不是安装包（没有 ${RELEASE}）。在源码仓库里先出包：node scripts/pack.mjs，再从解开的包里装`);
  verify(dir, release.files);
  const names = Object.keys(release.files).filter(isInstalled);
  const pick = (value) => Object.fromEntries(names.map((name) => [name, value(name)]));
  return { files: pick((name) => fs.readFileSync(path.join(dir, name))),
    record: { version: release.version, commit: release.commit, installedAt: new Date().toISOString(), files: pick((name) => release.files[name]) } };
}
