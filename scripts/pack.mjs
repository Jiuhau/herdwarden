#!/usr/bin/env node
// 出安装包：把已提交的文件打成一个 zip，它同时是中控台认的插件包。只有这一步用 git。
//   node scripts/pack.mjs [--out 目录] [--name 名字] [--port 端口]
// 包名 herdwarden-<版本>.zip，默认放仓库的 dist 目录。版本是 package.json 的版本号后面加一段提交数，每次提交都比上次大。
// --name、--port 写进包里：中控台显示的名字（默认 Herdwarden）和页面接口的端口（默认 6840）。
// 出包前先跑公开扫描，有命中就不出。
import './lib/node-version.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { manifest, PORT } from '../console-plugin/manifest.mjs';
import { managerHome } from '../src/channel.mjs';
import { readPointer } from '../src/pointer.mjs';
import { excluded, excludePatterns } from './export.mjs';
import { brokenLinks } from './lib/links.mjs';
import { ID, inPackage, json, RELEASE, sha } from './lib/package.mjs';
import { zip } from './lib/zip.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));

/** 查一遍要进包的文件。返回扫描说的话；有命中或跑不了就抛错。 */
export function scan(repo, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdwarden-scan-')), list = path.join(dir, 'names.txt');
  try {
    fs.writeFileSync(list, names.join('\n'));
    const r = spawnSync('python', ['-B', path.join(repo, 'scripts', 'scan.py'), '--only', list], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONUTF8: '1' } });
    if (r.error) throw new Error('出包前要跑公开扫描，要 Python 3.11 以上。装法：winget install Python.Python.3.13');
    const said = (r.stdout + r.stderr).trim();
    if (r.status !== 0) throw new Error(`公开扫描没过，没有出包：\n${said}`);
    return said;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** 取 HEAD 里这些文件的内容。换行只按 .gitattributes 转（批处理要 CRLF），不受这台机器的 git 设置影响。 */
function contents(repo, names) {
  const git = (args, input) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true, maxBuffer: 1 << 28, input });
  const eol = git(['check-attr', '-z', '--stdin', 'eol'], names.join('\0') + '\0').toString('utf8').split('\0'); // 三个一组：名字、eol、值
  const crlf = new Set(eol.flatMap((value, i) => (i % 3 === 2 && value === 'crlf' ? [eol[i - 2]] : [])));
  const out = git(['cat-file', '--batch'], names.map((name) => `HEAD:${name}\n`).join('')), files = {};
  let at = 0;
  for (const name of names) {
    const end = out.indexOf(10, at), size = Number(out.toString('utf8', at, end).split(' ')[2]), data = out.subarray(end + 1, end + 1 + size);
    files[name] = crlf.has(name) ? Buffer.from(data.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1') : Buffer.from(data);
    at = end + size + 2;
  }
  return files;
}

/** 打包。返回 { file, version, commit, count, size, scanned }。 */
export function pack({ repo = REPO, out = path.join(repo, 'dist'), name, port = PORT, check = scan } = {}) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { windowsHide: true, maxBuffer: 1 << 26 });
  const text = (...args) => git(...args).toString('utf8').trim();
  const dirty = text('status', '--porcelain', '--untracked-files=no');
  if (dirty) throw new Error(`有改动还没提交，包里不会有它们。先提交：\n${dirty}`);
  const patterns = excludePatterns(repo);
  const names = git('ls-tree', '-r', '--name-only', '-z', 'HEAD').toString('utf8').split('\0').filter((x) => x && inPackage(x) && !excluded(x, patterns));
  const scanned = check(repo, names);
  const files = contents(repo, names);
  const broken = brokenLinks(names, (x) => files[x]);
  if (broken.length) throw new Error(`包里的文档有链接指向包外，没有出包：\n${broken.join('\n')}`);
  const commit = text('rev-parse', 'HEAD'), date = new Date(Number(text('log', '-1', '--format=%ct')) * 1000);
  const version = `${JSON.parse(files['package.json']).version}.${text('rev-list', '--count', 'HEAD')}`;
  files['plugin.json'] = Buffer.from(json(manifest({ version, name, port })));
  files[RELEASE] = Buffer.from(json({ id: ID, version, commit, builtAt: date.toISOString(), files: Object.fromEntries(Object.entries(files).map(([x, data]) => [x, sha(data)])) }));
  const data = zip(files, date), file = path.join(out, `herdwarden-${version}.zip`);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(file, data);
  return { file, version, commit, count: Object.keys(files).length, size: data.length, sha256: sha(data), scanned };
}

/** 仓库外往窗口里投话的程序用的开头，清单是本机记录（公开版没有）。没登记的只提示，不替人改设置。 */
export function missingOpenings(repo, home) {
  const lines = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let known, have = [];
  try { known = lines(path.join(repo, 'docs', '已知投话开头.txt')).split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#')); }
  catch { return null; }
  const settings = path.join(home, 'window.json');
  try {
    const list = JSON.parse(lines(settings))?.programOpenings;
    if (Array.isArray(list)) have = list.map((x) => String(x).trim()).filter(Boolean);
  } catch (e) { if (e.code !== 'ENOENT') return `${settings} 读不了，没核对投话开头`; }
  const missing = known.filter((opening) => !have.some((x) => opening.startsWith(x)));
  return missing.length ? `下面这些已知来源还没登记，它们投进窗口的话会被当成你亲手打的：\n  ${missing.join('\n  ')}\n把这些开头写进 ${settings} 的 programOpenings（字符串数组）` : null;
}

/** 装着的那份的数据目录；没装过就是默认位置。 */
function installedHome() {
  try { return JSON.parse(fs.readFileSync(path.join(readPointer().install, 'local.json'), 'utf8')).home; } catch { return managerHome(); }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { out: { type: 'string' }, name: { type: 'string' }, port: { type: 'string' } } });
    const port = values.port === undefined ? PORT : Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口要写 1 到 65535 的整数');
    const done = pack({ out: values.out && path.resolve(values.out), name: values.name, port });
    const branch = execFileSync('git', ['-C', REPO, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
    console.log(`${done.scanned}\n出好了：${done.file}\n版本 ${done.version}（提交 ${done.commit.slice(0, 7)}${branch === 'main' ? '' : `，分支 ${branch}，不是 main`}），${done.count} 个文件，${(done.size / 1024).toFixed(0)} KB\nSHA-256 ${done.sha256}`);
    const hint = missingOpenings(REPO, installedHome());
    if (hint) console.log(hint);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
