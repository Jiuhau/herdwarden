// Herdr's agent_status can stay "working" after a turn dies on a provider
// error (2026-12-10: Kimi stopped on a 5-hour quota error and Herdr kept it
// "working" for hours, so neither quota recovery nor stop could confirm idle).
// Upgrade a stale "working" to "idle" only when the native session log of the
// exact bound session proves the latest turn ended, the log has been quiet,
// and the pane shows a blank composer. Anything ambiguous stays "working".
import fs from 'node:fs';
import { agentOf } from '../../src/agents/index.mjs';
import {nativeSample} from './native-turn.mjs';
import { captureCursor } from './dispatch-native-evidence.mjs';
import { quotaFailure } from './dispatch-quota-evidence.mjs';
import { withIdleCompaction } from './idle-compaction.mjs';
import { restingPrompt, readComposer, visibleScreen } from './dispatch-readiness.mjs';
import { paneIdentity } from './window-identity.mjs';

const TAIL_BYTES = 1024 * 1024;
export const QUIET_MS = 20_000;

// Some clients write an explicit end for every terminal outcome, including provider
// errors that Herdr's hook never sees as completion (window.turnEnded in the adapter).
function explicitTurnEnd(child, env, ended) {
  const cursor = captureCursor(child, env);
  if (!cursor || cursor.offset <= 0) return null;
  let fd;
  try {
    fd = fs.openSync(cursor.file, 'r');
    const st = fs.fstatSync(fd, { bigint: true });
    if (Number(st.size) !== cursor.offset || String(st.dev) + '/' + String(st.ino) !== cursor.identity) return null;
    const start = Math.max(0, cursor.offset - TAIL_BYTES);
    const bytes = Buffer.alloc(cursor.offset - start);
    fs.readSync(fd, bytes, 0, bytes.length, start);
    const tail = bytes.toString('utf8');
    if (!tail.endsWith('\n')) return null;
    const rows = tail.split('\n');
    for (let i = rows.length - 2; i >= (start ? 1 : 0); --i) {
      if (!rows[i].trim()) continue;
      const found = ended(JSON.parse(rows[i]), child);
      if (found !== undefined) return found;
    }
  } catch { /* unreadable or malformed evidence is unknown */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}

// Latest bound turn has ended, by native evidence only. A provider quota
// terminal (all four clients) also proves the turn cannot continue.
export function nativeTurnEnded(child, env = process.env) {
  if (!child?.sessionId || !child.paneId) return null;
  const own = agentOf(child.client).window;
  if (own?.turnEnded) {
    const ended = explicitTurnEnd(child, env, own.turnEnded);
    if (ended) return ended;
  }
  const sample=nativeSample(child,env);
  if (sample?.failure) return sample.failure;
  if (own?.strictTurn) {
    // The stricter latest-row check wins over an older quota ledger entry.
    if (!['quota','provider_error','refused'].includes(sample?.outcome)) return null;
    return {id:sample.id,at:new Date(sample.at).toISOString(),
      reason:sample.quotaExhausted?'quota_exhausted':sample.outcome};
  }
  const quota = quotaFailure(child, env);
  return quota ? { ...quota, reason: 'quota_exhausted' } : null;
}

function quietSince(child, env, at, now, quietMs) {
  const cursor = captureCursor(child, env);
  if (!cursor) return Boolean(agentOf(child.client).window?.proofInDb) && now - Date.parse(at) >= quietMs; // evidence is in the client's DB
  try { return now - fs.statSync(cursor.file).mtimeMs >= quietMs && now - Date.parse(at) >= quietMs; }
  catch { return false; }
}

// Returns the agent unchanged, or a copy with agent_status 'idle' and
// native_idle evidence when Herdr's "working" is provably stale.
export function withNativeIdle(agent, options = {}) {
  const { read = visibleScreen, env = process.env, now = Date.now(), quietMs = QUIET_MS, ended = nativeTurnEnded } = options;
  // 闲着的窗口不用升级状态，但空闲压缩过的要补上完成编号，不然到处被当成「状态尚未稳定」
  if (agent?.agent_status !== 'working' || agent.interactive_ready === false) return withIdleCompaction(agent, options);
  const child = paneIdentity(agent);
  if (!child?.sessionId) return agent;
  const evidence = ended(child, env);
  if (!evidence || !quietSince(child, env, evidence.at, now, quietMs)) return agent;
  if (!restingPrompt(agent.agent,readComposer(agent.agent,agent.pane_id,read))) return agent;
  // Herdr only bumps completion_seq on a hook-reported completion; reuse the
  // state sequence so stability checks still compare two equal snapshots.
  return { ...agent, agent_status: 'idle', interactive_ready: true,
    completion_seq: Number.isSafeInteger(agent.completion_seq) ? agent.completion_seq : agent.state_change_seq, native_idle: evidence };
}

export function effectiveStatus(agent, options) {
  return withNativeIdle(agent, options)?.agent_status;
}
