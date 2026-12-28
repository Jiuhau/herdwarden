// 开窗和巡查互不等待。结果只说明命令有没有办完，是否能再开，以真实的交接登记和面板为准。
import { relayStatus, forgetRelay } from '../../scheduler/lib/relay-worker.mjs';
import { sameTerminal, sameWindow, paneIdentity } from '../bin/window-identity.mjs';
import { TIMES } from './handoff-watch.mjs';

const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
};

export function relayPanes(d, window) {
  const panes = d.herdr('pane', 'list')?.result?.panes;
  if (!Array.isArray(panes) || !panes.some(p => sameTerminal(paneIdentity(p), window))) throw Error('原窗口身份不明');
  return panes.filter(p => p.workspace_id === window.workspaceId && p.tab_id === window.tabId).map(p => ({
    pane: p.pane_id, terminal: p.terminal_id, session: paneIdentity(p)?.sessionId,
  }));
}

// accepted 已正式交接。pending 含正在开和待接手。held 有窗或身份不明。absent 才能释放。
export function openingState(d, window, record) {
  const { links } = d;
  if (links.find(window.sessionId).some(l => l.closes && sameWindow(l.from, window))) return 'accepted';
  const id = record.opening;
  const result = typeof id === 'string' ? relayStatus(d.dir, id) : null;
  if (result?.phase === 'running' && (alive(result.pid) || alive(result.worker))) return d.now() - result.at > 15 * 60000 ? 'held' : 'running';
  if ((!result || result.phase === 'starting') && d.now() - record.at < 30000) return 'running';
  if (links.busy?.(window.paneId)) {
    delete record.missingSince;
    return result?.phase === 'offered' ? 'pending' : 'held';
  }
  if (!record.before) return 'held';
  const panes = relayPanes(d, window);
  const opened = links.splits?.(window).filter(s => !s.withdrawn &&
    (s.at >= record.at || (typeof id === 'string' && s.handoff?.endsWith(id + '.md')))) ?? [];
  // 分屏后、登记前进程也可能被杀。新面板没有可核实的身份时，不能推断它是空的。
  if (panes.some(p => !record.before.some(old => old.pane === p.pane && (old.session && p.session ? old.session === p.session : old.terminal === p.terminal)))) {
    delete record.missingSince;
    return 'held';
  }
  if (opened.length) {
    const all = d.herdr('pane', 'list')?.result?.panes;
    if (!Array.isArray(all) || !all.length) return 'held';
    for (const s of opened) {
      const live = all.find(p => p.pane_id === s.paneId);
      if (live && (!s.sessionId || !paneIdentity(live)?.sessionId || paneIdentity(live).sessionId === s.sessionId)) {
        delete record.missingSince;
        return 'held';
      }
    }
  }
  // 曾经有过续窗时沿用巡查的消失宽限，避免把 Herdr 恢复中的窗口当成已关闭。
  if (opened.length || result?.phase === 'offered') {
    record.missingSince ??= d.now();
    if (d.now() - record.missingSince < TIMES.goneMs) return 'held';
  }
  return 'absent';
}

function relayDetails(d, record) {
  const account = d.data?.accounts?.find(a => a.id === record.target);
  const label = account?.label && account.label !== account.id ? account.label : account?.command;
  return { account: record.account, target: record.target, label: label !== account?.id ? label : null };
}

// 兼容已经发起的接力：会话身份在 sessions 的键里，原面板在开窗前的快照里。
// 正式登记（含归档）本身证明接过手，不要求旧窗或续窗仍然在线。
export function settleOpenings(d, state, all, write, failed) {
  let changed = false, notices;
  for (const [key, st] of Object.entries(state.sessions)) {
    const record = st.relay;
    if (!record?.opening || !d.sending()) continue;
    const [client, sessionId] = key.split('/');
    const paneId = record.before?.find(p => p.session === sessionId)?.pane;
    const matches = w => w?.sessionId === sessionId && w.client === client && (!paneId || w.paneId === paneId);
    const who = { client, session: sessionId, pane: paneId };
    try {
      const link = d.links.find(sessionId).find(l => l.closes && matches(l.from));
      if (!link && (record.missingReported || all.some(x => matches(x.window)))) continue;
      const id = 'relay-attempt/' + record.opening;
      notices ??= d.notices.all();
      const old = notices.find(n => n.key === id);
      const window = link?.from ?? old?.window ?? { client, sessionId, paneId };
      const name = old?.name ?? window.paneId ?? sessionId;
      const text = link
        ? `窗口「${name}」已从 ${record.account} 交给 ${record.target} 接着做。`
        : `窗口「${name}」已不在窗口清单里，没查到从 ${record.account} 交给 ${record.target} 的接手登记，请核对任务进度。`;
      d.notices.put(id, { kind: 'quota-relay', text, window, name, action: link ? null : 'missing',
        details: relayDetails(d, record) });
      if (link) {
        // 接手可能比开窗进程写回更快，等它退出再删，避免删掉后又被写回来。
        const result = relayStatus(d.dir, record.opening);
        if (result?.phase === 'running' && alive(result.worker)) continue;
        forgetRelay(d.dir, record.opening);
        delete record.opening;
        delete record.before;
        delete record.missingReported;
        delete record.reported;
        delete record.missingSince;
      } else record.missingReported = true;
      changed = true;
      write({ ...who, kind: 'relay', action: 'collect', result: link ? 'accepted' : 'missing' });
    } catch (error) { failed(error, 'relay-collect', who); }
  }
  return changed;
}

export function recoverOpening({ d, window, st, tell, write, who }) {
  const record = st.relay;
  let status;
  try { status = openingState(d, window, record); } catch { delete record.missingSince; status = 'held'; }
  const key = 'relay-attempt/' + record.opening;
  const whoChanged = `从 ${record.account} 交给 ${record.target ?? '下一账号'}`;
  // 本遍开头之后才接手的，留到下次统一更新告知并清理。
  if (status === 'accepted') return true;
  if (status === 'running') {
    if (record.reported && d.notices.all(false).some(n => n.key === key && n.action === 'held'))
      tell('quota-relay', key, `额度用完，${whoChanged}，正在开续窗。`);
    return true;
  }
  if (status === 'held' || status === 'pending') {
    if (status === 'held') tell('quota-relay', key, `${whoChanged}时续窗还在或暂时核不准。已保留现场，不会让两边一起做。`, 'held', relayDetails(d, record));
    else if (!record.reported || d.notices.all(false).some(n => n.key === key && n.action === 'held')) tell('quota-relay', key, `额度用完，${whoChanged}，正在等续窗接手。`);
    record.reported = true;
    return true;
  }
  if (typeof record.opening === 'string') forgetRelay(d.dir, record.opening);
  write({ ...who, kind: 'relay', action: 'collect', result: status });
  delete st.relay;
  const exhausted = st.relayTries?.accounts?.length >= 2;
  tell('quota-relay', key, `${whoChanged}没开成，已确认没有续窗。${exhausted ? '两个候选都没开成，等原账号恢复后继续。' : '改试下一候选，没有可用候选就等额度恢复。'}`);
  return false;
}
