#!/usr/bin/env node
// 找出普通窗口里被官方安全机制直接拦下的回复，输出拒绝记录数组。只认客户端自己写下的拦截标记，AI 用文字婉拒的认不准，不在这里猜。
//   node scheduler/scan-blocks.mjs [从哪个时间起，毫秒]     只看这之后改动过的会话文件
import fs from 'node:fs';
import path from 'node:path';
import { agentOf } from '../src/agents/index.mjs';
import { loadConfig } from '../src/config.mjs';
import { registry as reg } from './lib/shared.mjs';

const GAP = 30 * 60_000; // 同一会话同一模型半小时内连着被拦，算一次
export const modelName = (client, model) => agentOf(client).blocks.model(model);

export function blocksIn(client, text) {
  const out = [], last = new Map(), kind = agentOf(client).blocks;
  for (const line of text.split('\n')) {
    if (!line.includes(kind.hint)) continue;
    let hit = null; try { hit = kind.read(JSON.parse(line)); } catch { continue; }
    if (!hit || !Number.isFinite(hit.at) || !hit.model || hit.model === '<synthetic>') continue;
    const model = modelName(client, hit.model), before = last.get(model); last.set(model, hit.at);
    if (before === undefined || hit.at - before > GAP) out.push({ at: hit.at, model });
  }
  return out;
}
const walk = (dir, depth) => { let list = []; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return list.flatMap((e) => e.isDirectory() ? (depth && e.name !== 'subagents' ? walk(path.join(dir, e.name), depth - 1) : []) : [path.join(dir, e.name)]); };

export function scan(since = 0, data = reg.loadRegistry(process.env.AGENTS_REGISTRY_FILE || loadConfig().registry.file).data) {
  return data.accounts.filter((a) => agentOf(a.client).blocks).flatMap((a) => {
    const kind = agentOf(a.client).blocks;
    return walk(path.join(reg.accountHome(a, { registry: data }), kind.dir), 5).filter((f) => kind.file.test(path.basename(f)) && fs.statSync(f).mtimeMs >= since).flatMap((f) => {
      const session = kind.session(f);
      return blocksIn(a.client, fs.readFileSync(f, 'utf8')).map((b) => ({ externalId: `block:${session}:${b.model}:${b.at}`, session, client: a.client, account: a.id, model: b.model, at: b.at,
        category: 'window', origin: 'window', scope: 'whole', reason: '官方安全机制直接拦下了这次回复，没有给出理由。' }));
    });
  });
}
if (import.meta.main) console.log(JSON.stringify(scan(Number(process.argv[2]) || 0)));
