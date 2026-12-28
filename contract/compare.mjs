#!/usr/bin/env node
// 现有接口和基准逐项比对。一致返回 0，有差异列出来返回 1，读不到定义返回 2。
//   node contract/compare.mjs                      比对本仓库的调度、窗口管理和额度
//   node contract/compare.mjs --scheduler <目录>   比对别处的调度
//   node contract/compare.mjs --write              接口确实要改时重写基准
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { collect } from './collect.mjs';

const REPO = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const BASELINE = fileURLToPath(new URL('./baseline.json', import.meta.url));

// 这些数组只看有没有，不看次序：中间插一个，后面的不跟着报
const SETS = /(?:^| › )(?:commands|required)$/;

export function differences(want, got, at = '') {
  const container = (v) => v !== null && typeof v === 'object';
  if (SETS.test(at) && Array.isArray(want) && Array.isArray(got)) {
    return [...want.filter((x) => !got.includes(x)).map((x) => `${at}：少了 ${JSON.stringify(x)}`),
      ...got.filter((x) => !want.includes(x)).map((x) => `${at}：多了 ${JSON.stringify(x)}`)];
  }
  if (container(want) && container(got) && Array.isArray(want) === Array.isArray(got)) {
    return [...new Set([...Object.keys(want), ...Object.keys(got)])]
      .flatMap((key) => differences(want[key], got[key], at ? `${at} › ${key}` : key));
  }
  if (want === got) return [];
  const show = (v) => (v === undefined ? '没有' : JSON.stringify(v));
  return [`${at}：基准 ${show(want)}，现在 ${show(got)}`];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: {
    scheduler: { type: 'string', default: path.join(REPO, 'scheduler') },
    window: { type: 'string', default: path.join(REPO, 'window', 'mcp', 'window-dispatch') },
    bin: { type: 'string', default: path.join(REPO, 'window', 'bin') },
    write: { type: 'boolean' },
  } });
  try {
    const got = await collect({ scheduler: path.resolve(values.scheduler), windowDir: path.resolve(values.window),
      bin: path.resolve(values.bin), quota: path.join(REPO, 'quota', 'ai-pool.mjs') });
    const count = `工具 agent_control ${Object.keys(got.tools.agent_control).length}、agent_tasks ${Object.keys(got.tools.agent_tasks).length}、herdr_dispatch ${Object.keys(got.tools.herdr_dispatch).length}；命令行 ${got.cli.commands.length} 个命令、${Object.keys(got.cli.options).length} 个选项`;
    if (values.write) {
      fs.writeFileSync(BASELINE, JSON.stringify(got, null, 2) + '\n');
      console.log('已写基准：' + count);
    } else {
      const found = differences(JSON.parse(fs.readFileSync(BASELINE, 'utf8')), JSON.parse(JSON.stringify(got)));
      if (found.length) {
        console.log(`接口和基准有 ${found.length} 处差异：\n${found.join('\n')}`);
        process.exitCode = 1;
      } else console.log('接口和基准一致：' + count);
    }
  } catch (e) {
    console.error('[接口比对] ' + e.message);
    process.exitCode = 2;
  }
}
