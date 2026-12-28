// 导出公开版：本机记录不带，给人看的文档和截图带上；公开的文档指向没带的文件就什么都不写。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { packaged } from './helpers/packaged.mjs';

// 导出要用 git，隔离环境的 PATH 里没有它
const gitDir = path.dirname(execFileSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0]);
const exportTo = (m, dir) => m.node([path.join(m.repo, 'scripts', 'export.mjs'), dir], { PATH: `${m.env.PATH};${gitDir}` });

test('公开版带上说明和截图，不带本机记录；链接指向没带的文件就不导出', (t) => {
  const m = packaged(t);
  m.commit({ 'docs/验证结果.md': (s) => `${s}\n本机记录\n` });
  const out = m.at('公开'), done = exportTo(m, out);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  for (const name of ['README.md', 'README.en.md', 'README.ja.md', 'docs/usage.md', 'docs/development.md', 'docs/设置文件.md', 'docs/images/quota.png']) assert.ok(fs.existsSync(path.join(out, name)), name);
  for (const name of ['docs/验证结果.md', 'docs/外部调用处.md', 'docs/外部依赖数据.md', 'docs/已知投话开头.txt', 'AGENTS.md']) assert.ok(!fs.existsSync(path.join(out, name)), name);

  m.commit({ 'README.md': (s) => `${s}\n[记录](docs/验证结果.md)\n` });
  const refused = exportTo(m, m.at('再来'));
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /README\.md → docs\/验证结果\.md/);
  assert.ok(!fs.existsSync(m.at('再来')));
});

// 不公开的记录也不写本机的用户目录。公开版里没有那几份，有什么查什么。
test('docs 里没有写死的用户目录', () => {
  const docs = fileURLToPath(new URL('../docs', import.meta.url));
  for (const name of fs.readdirSync(docs).filter((x) => x.endsWith('.md'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(docs, name), 'utf8'), /[A-Za-z]:[\\/]+Users[\\/]+\w/, name);
  }
});
