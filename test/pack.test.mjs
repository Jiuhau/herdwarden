// 出包：清单、版本、摘要对得上，没提交的不进包，扫描没过就不出。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { missingOpenings, scan } from '../scripts/pack.mjs';
import { sha } from '../scripts/lib/package.mjs';
import { packaged } from './helpers/packaged.mjs';

const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((x) => x.isFile()).map((x) => path.relative(dir, path.join(x.parentPath, x.name)).replaceAll('\\', '/')).sort();

test('包里每个文件都在清单里、摘要对得上；同一个提交打两次一字节不差；版本随提交变大', (t) => {
  const m = packaged(t), one = m.release();
  const release = JSON.parse(fs.readFileSync(path.join(one.dir, 'release.json'), 'utf8')), plugin = JSON.parse(fs.readFileSync(path.join(one.dir, 'plugin.json'), 'utf8'));
  assert.deepEqual(files(one.dir), [...Object.keys(release.files), 'release.json'].sort());
  for (const [name, want] of Object.entries(release.files)) assert.equal(sha(fs.readFileSync(path.join(one.dir, name))), want, name);
  assert.deepEqual([release.version, plugin.version, release.commit], [one.version, one.version, m.git('rev-parse', 'HEAD').trim()]);
  assert.match(one.version, new RegExp(`^${JSON.parse(fs.readFileSync(path.join(m.repo, 'package.json'), 'utf8')).version.replaceAll('.', '\\.')}\\.\\d+$`));
  assert.ok(!files(one.dir).some((name) => /^(?:test|cutover|smoke|\.git)|console-plugin\/test|scripts\/pack/.test(name)));
  assert.equal(m.release().sha256, one.sha256);
  m.commit({ 'src/log.mjs': (s) => s + '// v2\n' });
  assert.ok(Number(m.release().version.split('.').at(-1)) > Number(one.version.split('.').at(-1)));
  // 别的解压程序也认：中控台用的是 Python 的
  assert.equal(execFileSync('python', ['-I', '-c', 'import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).testzip())', one.file], { encoding: 'utf8', windowsHide: true }).trim(), 'None');
});

test('有没提交的改动、扫描没过，都不出包', (t) => {
  const m = packaged(t);
  assert.throws(() => m.release({ check: () => { throw new Error('公开扫描没过'); } }), /公开扫描没过/);
  fs.appendFileSync(path.join(m.repo, 'src', 'log.mjs'), '// 没提交\n');
  assert.throws(() => m.release(), /有改动还没提交[\s\S]*src\/log\.mjs/);
  assert.ok(!fs.existsSync(m.at('dist')));
});

test('公开扫描：查得出私人路径；没有个人词表时明说没扫', (t) => {
  const m = packaged(t), before = process.env.APPDATA;
  process.env.APPDATA = m.at('没有词表');
  t.after(() => { process.env.APPDATA = before; });
  fs.writeFileSync(path.join(m.repo, 'src', 'leak.mjs'), `// ${['C:', 'Users', 'somebody', 'x'].join('\\')}\n`);
  assert.throws(() => scan(m.repo, ['src/leak.mjs']), /公开扫描没过[\s\S]*src\/leak\.mjs/);
  assert.match(scan(m.repo, ['src/log.mjs']), /没扫个人词/);
});

test('已知的外部投话开头没登记就提示；只提示，不替人改设置', (t) => {
  const m = packaged(t), settings = path.join(m.home, 'window.json');
  fs.rmSync(path.join(m.repo, 'docs', '已知投话开头.txt'), { force: true });
  assert.equal(missingOpenings(m.repo, m.home), null); // 没有清单就不提
  fs.writeFileSync(path.join(m.repo, 'docs', '已知投话开头.txt'), '# 注释\n【甲通知】\n[乙协调 \n');
  assert.match(missingOpenings(m.repo, m.home), /还没登记[\s\S]*【甲通知】[\s\S]*\[乙协调/);
  fs.mkdirSync(m.home, { recursive: true });
  fs.writeFileSync(settings, '{"programOpenings":["【甲通知】"]}');
  const half = missingOpenings(m.repo, m.home);
  assert.doesNotMatch(half, /【甲通知】/);
  assert.match(half, /\[乙协调/);
  assert.equal(fs.readFileSync(settings, 'utf8'), '{"programOpenings":["【甲通知】"]}');
  fs.writeFileSync(settings, '{"programOpenings":["【甲通知】","[乙协调 "]}');
  assert.equal(missingOpenings(m.repo, m.home), null);
});

test('给人看的文档进包，本机记录不进；截图不铺进安装目录', (t) => {
  const m = packaged(t), one = m.release(), inside = files(one.dir);
  for (const name of ['README.md', 'README.en.md', 'README.ja.md', 'install.md', 'docs/usage.md', 'docs/development.md', 'docs/设置文件.md', 'docs/images/quota.png']) assert.ok(inside.includes(name), name);
  for (const name of ['docs/验证结果.md', 'docs/外部调用处.md', 'docs/外部依赖数据.md', 'docs/已知投话开头.txt']) assert.ok(!inside.includes(name), name);
  m.ok(one.dir, 'install');
  assert.ok(fs.existsSync(path.join(m.target, 'docs', 'usage.md')) && !fs.existsSync(path.join(m.target, 'docs', 'images')));
});

test('包里的文档指向包外的文件：不出包，说出是哪一处', (t) => {
  const m = packaged(t);
  m.commit({ 'docs/usage.md': (s) => `${s}\n[记录](验证结果.md)\n` });
  assert.throws(() => m.release(), /没有出包[\s\S]*docs\/usage\.md → 验证结果\.md/);
});
