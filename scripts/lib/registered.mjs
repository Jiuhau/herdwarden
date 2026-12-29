// 名单里各账号登记的派活工具指到哪。只读，不走名单的正式读法：那边读坏了会用备份顶上，体检要看到原样。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { current, target as place } from '../../bin/setup/mcp.mjs';
import { findProgram } from '../../bin/setup/common.mjs';
import { agentOf } from '../../src/agents/index.mjs';
import { places } from '../../src/config.mjs';
import { mentions } from './scheduled.mjs';

/** 名单内容；没有或读不懂返回 null。 */
export function readRoster(home) {
  try { return JSON.parse(fs.readFileSync(places({ ...process.env, HERDWARDEN_HOME: home }).roster, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

/**
 * 每个登记文件一条：{ client, account, file, state, script }。
 * state：ours 指向 install，elsewhere 指向别处的一份，missing 指向的程序不在，none 没登记，unknown 看不懂或读不了。
 */
export function registrations(home, install) {
  const seen = new Set(), out = [];
  for (const account of readRoster(home)?.accounts ?? []) {
    if (!account || typeof account !== 'object') continue;
    if (typeof agentOf(account.client).mcp?.file !== 'function' || typeof account.home !== 'string') continue;
    const { file } = place(account.client, account.home, { userHome: os.homedir(), env: process.env });
    if (!file || seen.has(file.toLowerCase())) continue;
    seen.add(file.toLowerCase());
    let now;
    try { now = current(file); } catch { now = undefined; }
    const script = now?.args?.find?.((x) => /[\\/]agent-control\.mjs$/i.test(x)) ?? null;
    out.push({ client: account.client, account: account.label ?? account.id, file, script,
      state: now === null ? 'none' : !script ? 'unknown' : mentions(script, install) ? (fs.existsSync(path.resolve(script)) ? 'ours' : 'missing') : fs.existsSync(script) ? 'elsewhere' : 'missing' });
  }
  return out;
}

/** 名单里有、PATH 里也有程序的几家。 */
export const usable = (home) => [...new Set((readRoster(home)?.accounts ?? []).map((a) => a.client))].filter((client) => findProgram(client));
