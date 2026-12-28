#!/usr/bin/env node
// 跑窗口管理的测试。先造一份副本用户目录，装好这一版，测试全在里面跑，正式目录只读。
//   node window/test/run.mjs                 全部
//   node window/test/run.mjs auto_handoff    只跑名字里带这几个字的
//   --keep 留下副本，方便看现场；--jobs 1 一次只跑一个文件（默认 2）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cleanEnv, dropHome, makeHome, REPO, writeSettings } from './sandbox.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { keep: { type: 'boolean' }, jobs: { type: 'string', default: '2' } } });
// 副本不能放在真实用户目录里（见 cleanEnv），所以放仓库里，自带忽略
const base = path.join(REPO, '.sandbox'), home = path.join(base, String(process.pid));
fs.mkdirSync(base, { recursive: true });
fs.writeFileSync(path.join(base, '.gitignore'), '*\n');
try {
  const agents = makeHome(home);
  // 账号名单换成虚构的那份，测试结果不随本机登记变
  for (const tail of ['.last-good', '.prev']) fs.rmSync(path.join(agents, 'agents-registry.json' + tail), { force: true });
  fs.copyFileSync(path.join(REPO, 'window', 'test', 'registry.json'), path.join(agents, 'agents-registry.json'));
  const install = writeSettings(home);
  const window = path.join(install, 'window');
  const files = fs.readdirSync(window, { recursive: true }).filter((name) => name.endsWith('.test.mjs'))
    .filter((name) => !positionals.length || positionals.some((word) => name.includes(word))).map((name) => path.join(window, name));
  if (!files.length) throw new Error('没有对得上的测试');
  const r = spawnSync(process.execPath, ['--no-warnings', '--import', pathToFileURL(path.join(install, 'src', 'write-guard.mjs')).href, '--test', `--test-concurrency=${values.jobs}`, '--test-timeout=600000', ...files],
    { env: cleanEnv(home), cwd: home, stdio: 'inherit', windowsHide: true });
  process.exitCode = r.status ?? 1;
  // 总闸拦过的单独算失败：调用的地方可能把报错接住了，测试看着是过的
  const blocked = path.join(home, 'blocked.log');
  if (fs.existsSync(blocked)) { console.error('测试碰到了真实的东西，总闸拦下了这些：\n' + fs.readFileSync(blocked, 'utf8')); process.exitCode = 1; }
} finally { if (values.keep) console.log(home); else dropHome(home); }
