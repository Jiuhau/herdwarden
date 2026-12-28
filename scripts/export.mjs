#!/usr/bin/env node
// 导出公开版的源码（安装包用 pack.mjs）：把已提交的文件复制到一个空目录，跳过 scripts/public-exclude.txt 里列的。不带历史，不建仓库，不推送。
//   node scripts/export.mjs <空目录>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokenLinks } from './lib/links.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const git = (...args) => execFileSync('git', ['-C', REPO, ...args], { windowsHide: true, maxBuffer: 1 << 26 });

/** 和 scripts/scan.py 一样的匹配：同名、目录前缀，或带 * 的通配。 */
export function excluded(name, patterns) {
  return patterns.some((p) => name === p || name.startsWith(p.replace(/\/+$/, '') + '/') || path.posix.matchesGlob(name, p));
}

export const excludePatterns = (repo = REPO) => fs.readFileSync(path.join(repo, 'scripts', 'public-exclude.txt'), 'utf8')
  .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

if (import.meta.main) {
  const target = process.argv[2] && path.resolve(process.argv[2]);
  if (!target) { console.error('用法：node scripts/export.mjs <空目录>'); process.exit(2); }
  if (fs.existsSync(target) && fs.readdirSync(target).length) { console.error(`${target} 不是空目录，没有写`); process.exit(2); }
  const patterns = excludePatterns();
  const names = git('ls-tree', '-r', '--name-only', '-z', 'HEAD').toString('utf8').split('\0').filter((name) => name && !excluded(name, patterns));
  const broken = brokenLinks(names, (name) => git('cat-file', 'blob', `HEAD:${name}`));
  if (broken.length) { console.error(`公开版的文档有链接指向不公开或不存在的文件，没有写：\n${broken.join('\n')}`); process.exit(1); }
  for (const name of names) {
    const file = path.join(target, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, git('cat-file', '--filters', `HEAD:${name}`));
  }
  console.log(`导出 ${names.length} 个文件到 ${target}（当前提交 ${git('rev-parse', '--short', 'HEAD').toString().trim()}）`);
}
