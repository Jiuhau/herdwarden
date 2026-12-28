// 同一个旧窗之前几次交接失败分出来的面板，接手成功后由续窗收掉。逐个核实，核不准就留着并说明原因。
// 能不能关用公共检查（window/core/），这里只管登记：是不是当初分出来的那个面板，关掉以后销账。
import {paneIdentity} from '../../../bin/window-identity.mjs';
import {closePane, POLICY} from '../../../core/close.mjs';
import {readPane} from '../../../core/inspect.mjs';

export async function closeLeftovers({links, from, keep, herdr, wait, inspector}) {
  const entries = links.splits(from).filter(entry => !keep.includes(entry.paneId));
  if (!entries.length) return null;
  const closed = [], kept = [];
  for (const entry of entries) {
    const pane = entry.paneId;
    try {
      const raw = readPane(herdr, pane);
      if (!raw) { links.dropSplit(from, entry); continue; }
      const w = paneIdentity(raw);
      if (!w || !w.client && raw.agent || !w.sessionId && raw.agent_session) throw Error('客户端身份无法核实');
      if (!sameSplit(entry, w, from)) throw Error('面板里的会话、终端或标签已变化');
      const seen = await inspector.settle(w, {...POLICY.leftover, agySince: entry.at});
      if (seen.risks.length) throw Error(seen.reasons.join('，'));
      const result = await closePane(w, {herdr, sleep: wait});
      if (result.state !== 'closed') throw Error('关闭后未确认退出' + (result.reason ? '：' + result.reason : ''));
      links.dropSplit(from, entry);
      closed.push(pane);
    } catch (e) { kept.push({pane, reason: e.message}); }
  }
  return closed.length || kept.length ? {closed, kept} : null;
}

/**
 * 这个面板是不是当初分出来的那个。面板、标签、工作区要一样，再加一条：终端没变，或会话对得上；
 * 当时还没有会话编号的，要旧窗自己的终端号也变过（说明 Herdr 重启过，面板号原样保留）才认。
 */
export const sameSplit = (entry, live, from) => Boolean(live) && ['paneId', 'tabId', 'workspaceId'].every(key => entry[key] === live[key]) &&
  (entry.sessionId && live.sessionId ? entry.sessionId === live.sessionId
    : entry.terminalId === live.terminalId || Boolean(from) && entry.fromTerminal !== from.terminalId && (!live.client || !entry.kind || live.client === entry.kind));
