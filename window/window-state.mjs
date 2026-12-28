// Pure evidence rules shared by the console and the Herdr adapters. A terminal
// outcome ends a turn. Only transport failures can start the recovery protocol.
import { stripVTControlCharacters as plain } from 'node:util';
import { agentOf } from '../src/agents/index.mjs';
import { settle } from '../src/agents/common.mjs';
import { COVER } from '../src/agents/screen.mjs';

/** 这一行说没说明这一轮怎么收的。各家怎么认在各自的适配器里（window.outcome）。 */
export function turnState(child, row, now = Date.now()) {
  const own = agentOf(child.client).window;
  return settle(own?.outcome?.(row, child.sessionId), own?.at?.(row) ?? Date.parse(row.timestamp), now);
}

// Read only the last composer. A dim placeholder has a different terminal
// representation from a user who typed the exact same sentence.
export function composerState(client, screen) {
  const own = agentOf(client).window?.composer;
  if (!screen || !own) return 'unknown';
  const raw = screen.trimEnd().split(/\r?\n/).slice(-(own.scanRows ?? 10));
  const lines = raw.map(s => plain(s).trim());
  // 有的客户端输入框和上下横线都顶格（flush），正文里引用的一定缩进（2026-12-24 真机画面）
  const flush = n => /^\S/.test(plain(raw[n]));
  const i = lines.findLastIndex((s, n) => own.marker.test(s) && (!own.flush || flush(n)));
  if (i < 0 || lines.slice(i + 1).some(line => COVER.test(line) && !/\besc to cancel\b/i.test(line))) return 'unknown';
  return own.state?.({ raw, lines, at: i, flush }) ?? (own.blank.test(lines[i]) ? 'empty' : 'draft');
}

export function editorBlocker(agent, composer) {
  if (agent?.agent_status === 'working') return '仍在工作';
  if (agent?.agent_status === 'blocked') return '等待用户输入或审批';
  if (!['idle', 'done'].includes(agent?.agent_status)) return '窗口状态无法核实';
  if (agent.interactive_ready === false) return '客户端尚未就绪';
  if (agent.interactive_ready !== true &&
      (!Number.isSafeInteger(agent.state_change_seq) || agent.state_change_seq !== agent.completion_seq))
    return '窗口状态尚未稳定';
  if (composer === 'draft') return '输入框有草稿';
  if (composer === 'busy') return '客户端正在执行或等待交互';
  return ['empty', 'retry'].includes(composer) ? null : '输入框无法核实为空';
}
