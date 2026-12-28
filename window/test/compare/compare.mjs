#!/usr/bin/env node
// 改了认进程、读屏幕的规则，或者加了一家 AI，拿新旧两个版本把同一批样本判一遍，看结果一不一样。
//   node window/test/compare/compare.mjs <旧提交> [--samples <现采样本的文件>] [--all]
//   只读仓库，在临时目录里做，不碰真实窗口。有不一样的就列出来（--all 全列），退出码 1。
// 样本：samples.mjs 里编的和脱敏过的，加从它们派生的。真实窗口的屏幕里有对话内容，不进仓库：要比就先在本机跑
//   node window/test/compare/collect.mjs <仓库以外的文件>
// 现采一份，用 --samples 带上，比完删掉。
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { REPO, testSettings } from '../sandbox.mjs';
import { LOGGED, SCREENS, screensFrom, TREES, treesFrom } from './samples.mjs';

const CLIENTS = ['claude', 'codex', 'agy', 'kimi'];
const PARTS = ['src', 'window', 'scheduler', 'quota', 'launcher', 'package.json'];

/** 编的和现采的样本，连同派生的。extra 是 collect.mjs 存的那份。 */
export function samples(extra = { screens: {}, trees: {} }) {
  const all = (own, more, derive) => [...Object.entries(own), ...Object.entries(more)].flatMap(([name, item]) => [...derive(name, item)]);
  return { screens: all(SCREENS, extra.screens, screensFrom), trees: all(TREES, extra.trees, treesFrom), clients: CLIENTS, logged: LOGGED };
}

/** 比两个版本的目录。返回样本数、不一样的；judged 是新版对每个样本的判断，看样本有没有打到想打的规则。 */
export async function compare(before, after, extra) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'compare-rules-'))), at = (name) => path.join(dir, name);
  try {
    const set = samples(extra), manager = at('manager');
    fs.mkdirSync(manager);
    fs.writeFileSync(path.join(manager, 'window.json'), JSON.stringify({ agents: at('.agents'), handoffs: at('handoffs'), helpers: testSettings(dir).helpers }));
    fs.writeFileSync(at('samples.json'), JSON.stringify(set));
    const env = { ...process.env, USERPROFILE: dir, HOME: dir, HERDWARDEN_HOME: manager, AGENTS_REGISTRY_FILE: path.join(REPO, 'window', 'test', 'registry.json') };
    const run = async (root, name) => {
      const child = spawn(process.execPath, ['--no-warnings', path.join(import.meta.dirname, 'probe.mjs'), root, at('samples.json'), at(name)], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let error = '';
      child.stderr.on('data', (text) => { error += text; });
      if ((await once(child, 'close'))[0] !== 0) throw new Error(`${root} 这一版判不了：${error.trim().slice(-800)}`);
      return JSON.parse(fs.readFileSync(at(name), 'utf8'));
    };
    const [old, now] = await Promise.all([run(before, 'old.json'), run(after, 'new.json')]), different = [];
    for (const kind of ['screens', 'trees']) for (const [n, [name]] of set[kind].entries()) {
      for (const key of new Set([...Object.keys(old[kind][n]), ...Object.keys(now[kind][n])])) {
        if (!isDeepStrictEqual(old[kind][n][key], now[kind][n][key])) different.push({ name, key, old: old[kind][n][key], new: now[kind][n][key] });
      }
    }
    const judged = Object.fromEntries(['screens', 'trees'].map((kind) => [kind, Object.fromEntries(set[kind].map(([name], n) => [name, now[kind][n]]))]));
    return { screens: set.screens.length, trees: set.trees.length, processes: set.trees.reduce((sum, [, item]) => sum + item.list.length, 0), different, judged };
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}

/** 把一个提交放进目录里。 */
function checkout(ref, dir) {
  const parts = PARTS.filter((part) => execFileSync('git', ['-C', REPO, 'ls-tree', '--name-only', ref, part], { encoding: 'utf8', windowsHide: true }).trim());
  execFileSync('git', ['-C', REPO, 'archive', '-o', dir + '.tar', ref, ...parts], { windowsHide: true });
  fs.mkdirSync(dir);
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', dir + '.tar', '-C', dir], { windowsHide: true });
  return dir;
}

if (import.meta.main) {
  const { values, positionals: [ref] } = parseArgs({ allowPositionals: true, options: { samples: { type: 'string' }, all: { type: 'boolean' } } });
  if (!ref) { console.error('用法：node window/test/compare/compare.mjs <旧提交> [--samples <现采样本的文件>] [--all]'); process.exit(2); }
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'compare-old-')));
  try {
    const { different, ...count } = await compare(checkout(ref, path.join(dir, 'old')), REPO, values.samples && JSON.parse(fs.readFileSync(values.samples, 'utf8')));
    for (const item of values.all ? different : different.slice(0, 20)) console.log(`不一样  ${item.name}（${item.key}）\n  旧 ${JSON.stringify(item.old)}\n  新 ${JSON.stringify(item.new)}`);
    console.log(`屏幕 ${count.screens} 屏（每屏四家各判一遍），进程树 ${count.trees} 棵（单个进程判 ${count.processes} 次），不一样的 ${different.length} 处`);
    process.exitCode = different.length ? 1 : 0;
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}
