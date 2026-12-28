// 有会话编号的窗口到底对话过没有。只认磁盘上的正面证据，拿不准一律 unknown（照旧当风险）。
//   blank     从没对话过
//   bootstrap 只有开窗命名那一句（和它的回复）
//   used      对话过
import fs from 'node:fs';
import os from 'node:os';
import {agentOf} from '../../src/agents/index.mjs';
import {accountHome, accountsOf, currentHome, sessionFiles} from './agents-registry.mjs';
import {claudeSessionRoots} from './claude-accounts.mjs';
import {isNamingBootstrap} from './window-naming.mjs';

// 一行记录说明什么（window.said）、空记录算不算从没对话过（window.blankLog），写在各家适配器里。
function readRecord(client, file) {
  if (fs.statSync(file).size > 8 * 1024 * 1024) return 'unknown';
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  const seen = rows.map(row => agentOf(client).window.said(row));
  const inputs = seen.filter(x => x?.text !== undefined);
  if (inputs.some(x => !isNamingBootstrap(x.text.trim()))) return 'used';
  if (inputs.length) return 'bootstrap';
  if (seen.includes('reply')) return 'used';
  if (seen.includes('unknown')) return 'unknown';
  // 没写 blankLog 的，从没对话过时磁盘上什么样没有核实过，空记录不当证据。
  return agentOf(client).window.blankLog?.(rows) ? 'blank' : 'unknown';
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

export function blankSession({client, sessionId} = {}, {env = process.env, home = os.homedir(), alive = processAlive} = {}) {
  const own = agentOf(client).window;
  if (!own?.said || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(sessionId || '')) return 'unknown';
  try {
    const registered = accountsOf(client).map(a => accountHome(a, {home}));
    const others = own.manyRoots ? claudeSessionRoots(null, {env, home}) : [currentHome(client, {env, home})];
    const collect = homes => new Set(homes.flatMap(dir => sessionFiles(client, dir, sessionId))
      .map(file => fs.realpathSync.native(file)));
    const known = collect(registered);
    const all = new Set([...known, ...collect(others)]);
    if (all.size > 1) return 'unknown';
    if (all.size) {
      const [file] = all;
      // 刚建的会话可能只有库文件，读不出对话过没有。
      if (!known.has(file) || !file.endsWith('.jsonl')) return 'unknown';
      return readRecord(client, file);
    }
    return own.registeredRunning?.(registered, sessionId, alive) ? 'blank' : 'unknown';
  } catch { return 'unknown'; }
}
