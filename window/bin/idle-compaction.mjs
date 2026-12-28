// 窗口闲着的时候，客户端可能自己压缩一次上下文。这件事让 Herdr 的 state_change_seq 动了一次，却不算
// 完成一轮（completion_seq 不动），于是 editorBlocker 一直判「窗口状态尚未稳定」，发消息、重连、巡查
// 投话、交接和关窗全都卡住，要等用户下一次说话才恢复（2026-12-26 真机：w4:pPQ 空闲压缩后重连等了 30 分钟）。
//
// 只有客户端自己的会话记录证明「最后一件事就是这次压缩、压缩已经结束、之后没有新的一轮」时，才补上
// 完成编号当它稳定。怎么认写在各家适配器里（window.idleCompacted），没写的客户端一律不放行。
// 放行的只是编号这一条：在干活、刚翻状态、有草稿、停在审批或菜单上，照旧由 editorBlocker 和输入框判断拦住。
import fs from 'node:fs';
import { agentOf } from '../../src/agents/index.mjs';
import { captureCursor } from './dispatch-native-evidence.mjs';
import { paneIdentity } from './window-identity.mjs';

// 压缩后重新挂上的附件可能很大，要看到压缩边界之前得多读一些（和 native-turn 一个数）。
const TAIL_BYTES = 8 * 1024 * 1024;

/** 会话记录末尾的若干行。读不到、读的时候文件在变、不是整行结尾，一律返回 null。 */
function tail(child, env) {
  const cur = captureCursor(child, env);
  if (!cur?.offset) return null;
  let fd;
  try {
    fd = fs.openSync(cur.file, 'r');
    const st = fs.fstatSync(fd, { bigint: true });
    const len = Math.min(TAIL_BYTES, cur.offset), buf = Buffer.alloc(len);
    if (String(st.dev) + '/' + String(st.ino) !== cur.identity || Number(st.size) !== cur.offset ||
        fs.readSync(fd, buf, 0, len, cur.offset - len) !== len || buf[len - 1] !== 10) return null;
    const rows = buf.toString('utf8').split('\n');
    if (len < cur.offset) rows.shift(); // 头一行多半是半截
    const end = fs.fstatSync(fd, { bigint: true });
    if (end.size !== st.size || end.mtimeNs !== st.mtimeNs) return null;
    return { rows, at: new Date(Number(st.mtimeMs)).toISOString() };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** 这个面板是不是停在「空闲压缩完」上：是就给证据，不是（或这家客户端没写这项）给 null。 */
export function idleCompactedWindow(agent, env = process.env) {
  const child = paneIdentity(agent);
  if (!child?.sessionId) return null;
  const own = agentOf(child.client).window;
  if (!own?.idleCompacted) return null; // 这家还不支持
  const sample = tail(child, env);
  if (!sample) return null;
  let found;
  try { found = own.idleCompacted(child, sample.rows); } catch { return null; }
  return found ? { ...found, at: sample.at } : null;
}

/**
 * 编号对不上只是因为空闲压缩时，补上完成编号；别的情况原样返回。
 * 判断条件和 editorBlocker 里那一条一一对应：Herdr 说闲着、没有 interactive_ready、编号对不上。
 */
export function withIdleCompaction(agent, { env = process.env, compacted = idleCompactedWindow } = {}) {
  if (!['idle', 'done'].includes(agent?.agent_status)) return agent;
  if (agent.interactive_ready === true || agent.interactive_ready === false) return agent; // 已经稳定，或客户端还没就绪
  if (!Number.isSafeInteger(agent.state_change_seq) || agent.state_change_seq === agent.completion_seq) return agent;
  const evidence = compacted(agent, env);
  return evidence ? { ...agent, completion_seq: agent.state_change_seq, idle_compacted: evidence } : agent;
}
