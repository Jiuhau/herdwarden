#!/usr/bin/env node
// 从正开着的窗口现采一份样本，给 compare.mjs --samples 用。只读：读面板清单、屏幕、前台进程和系统进程表，不发话、不按键。
//   node window/test/compare/collect.mjs <存到哪个文件>
// 屏幕里有对话内容，命令行里有本机路径：只能存在仓库以外，比完就删，不许提交。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realHerdr } from '../../../src/channel.mjs';
import { readPointer } from '../../../src/pointer.mjs';
import { windowsProcessTree } from '../../core/processes.mjs';
import { REPO, repoint } from '../sandbox.mjs';

/** herdr(参数…) 返回原文；list() 返回系统进程表；install、agents 换成占位，新旧两版载入时各填自己的目录。 */
export function collect({ herdr, list, install, agents }) {
  const json = (...args) => JSON.parse(herdr(...args)).result, out = { screens: {}, trees: {} }, all = list() ?? [];
  const own = (text) => [[install, '{ROOT}'], [agents, '{AGENTS}']].filter(([dir]) => dir).reduce((now, [dir, name]) => repoint(now, dir, name), text);
  for (const { pane_id: id, agent } of json('pane', 'list').panes) {
    const name = `现采 ${id} ${agent ?? '命令行'}`;
    out.screens[name] = herdr('pane', 'read', id, '--source', 'visible', '--lines', '40', '--ansi');
    const info = json('pane', 'process-info', '--pane', id)?.process_info;
    if (!info?.shell_pid) continue;
    // 只留这个面板下面的，别的进程和它无关
    const below = new Set([info.shell_pid]);
    for (let grew = true; grew;) { grew = false; for (const proc of all) if (below.has(proc.ParentProcessId) && !below.has(proc.ProcessId)) { below.add(proc.ProcessId); grew = true; } }
    out.trees[name] = { info: { shell_pid: info.shell_pid, foreground_processes: (info.foreground_processes ?? []).map(({ pid, name: exe }) => ({ pid, name: exe })) },
      list: all.filter((proc) => below.has(proc.ProcessId)).map((proc) => ({ ...proc, CommandLine: proc.CommandLine && own(proc.CommandLine) })) };
  }
  return out;
}

/** 样本存哪：仓库里不行。 */
export function outside(file) {
  const full = path.resolve(file), roots = [REPO, spawnSync('git', ['-C', REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', windowsHide: true }).stdout?.trim()].filter(Boolean);
  for (const root of roots.map((dir) => (path.basename(dir) === '.git' ? path.dirname(dir) : dir))) {
    if ((full.toLowerCase() + path.sep).startsWith(path.resolve(root).toLowerCase() + path.sep)) throw new Error('样本里有对话内容，不能存在仓库里，换个仓库以外的位置：' + full);
  }
  return full;
}

if (import.meta.main) {
  if (!process.argv[2]) { console.error('用法：node window/test/compare/collect.mjs <仓库以外的文件>'); process.exit(2); }
  const file = outside(process.argv[2]), real = realHerdr();
  const herdr = (...args) => {
    const r = spawnSync(real.bin, args, { env: real.env, encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`herdr ${args.slice(0, 2).join(' ')} 没读成：${(r.stderr || r.error?.message || '').trim().slice(0, 200)}`);
    return r.stdout;
  };
  const got = collect({ herdr, list: windowsProcessTree, install: readPointer()?.install, agents: path.join(os.homedir(), '.agents') });
  fs.writeFileSync(file, JSON.stringify(got));
  console.log(`采了 ${Object.keys(got.screens).length} 屏、${Object.keys(got.trees).length} 棵进程树，存在 ${file}。里面有对话内容，比完删掉。`);
}
