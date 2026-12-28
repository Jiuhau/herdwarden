import { agentOf } from '../../src/agents/index.mjs';
import { quotaOf } from '../../src/selection.mjs';
import { relayHistory, relayNote } from '../../src/relay-note.mjs';
import { reliable, threshold, soon, localTime, firstReset } from '../../src/relay-quota.mjs';
import { sameWindow } from '../bin/window-identity.mjs';
import { stillTemporary } from '../bin/temporary-windows.mjs';
import { isProgramText } from '../core/program-text.mjs';

const canOpen = o => {
  const w = agentOf(o.client).window;
  return w?.open && w.handoff;
};
const active = t => !['done','merged','stopped','taken-over','refused','failed','crashed','quota','unclear'].includes(t.status.code) || t.unread > 0;

// 前任链只认正式接手的关系。重置且读到新的有额度结果后，上一周期用过的号才能重新候选。
export function lineage(window, links, state, now) {
  const parent = [window.sessionId], files = new Set(), used = new Map();
  let here = window;
  for (;;) {
    const edge = links.find(here.sessionId).find(l => l.closes && sameWindow(l.to, here));
    if (!edge || parent.includes(edge.from.sessionId)) break;
    here = edge.from;
    parent.push(here.sessionId);
    for (const f of [edge.handoff, ...(edge.ledgers ?? [])]) if (f) files.add(f);
    const prev = state.sessions[here.client + '/' + here.sessionId]?.relay;
    if (prev?.account && (!prev.reset || prev.reset > now)) used.set(prev.account, prev.at);
  }
  return { parent, files: [...files], used };
}

export async function relayPlan({ relay, window, agent, event, owner, state, st, links, now, row, busy, child, blocker, temporary, simulate, preview }) {
  const account = owner.account;
  const stop = (why, extra = {}) => ({ why, ...extra });
  if (simulate && !stillTemporary(temporary.read(window.paneId), window)) throw Error('只允许开窗时标为临时的窗口模拟额度用完');
  const q = quotaOf(row, { now, staleMs: relay.staleMs });
  const exhausted = event.kind === 'quota';
  if (!preview && !simulate && !exhausted && !threshold(q, now, 100)) return stop('没有可用的低额度读数');
  const chain = lineage(window, links, state, now);
  const policy = relay.policy(chain.parent, now);
  if (!policy.on && !preview) return stop('看板未开启额度接力');
  const low = threshold(q, now, policy.startBelow);
  if (!preview && !simulate && !exhausted && !low) return stop('没有低于提醒线');
  if (!preview && !simulate && (busy() || child || agent.agent_status === 'blocked' ||
      !['progress','done','quota'].includes(event.kind))) return stop('当前窗口不能接力');
  const key = simulate ? 'simulation' : exhausted ? event.id : 'low/' + (low?.at ?? 'unknown');
  const handled = st.relay?.key === key || st.events?.[event.id]?.send ||
    (!simulate && !exhausted && st.relay?.account === account && !st.relay.opening && st.relay.reset > now);
  if (!preview && handled) return stop('这一轮已处理');
  const data = await relay.snapshot(window.sessionId);
  // 读取调度清单需要跨进程。时间戳可能落在本遍巡查开始之后。
  now = relay.now?.() ?? now;
  const tasks = data.tasks.filter(active);
  const tried = st.relayTries?.key === key ? st.relayTries.accounts : [];
  if (tried.length >= 2) return stop('两个候选都没开成，等原账号恢复');
  const options = data.options;
  const exclude = [account, ...chain.used.keys(), ...tried];
  const picked = relay.pick({ category: 'other', difficulty: relay.difficulty?.(window) ?? 'hard', parent: chain.parent, options, exclude, now });
  const target = picked.list.find(t => {
    const o = options.find(o => o.account === t.account);
    return !exclude.includes(t.account) && canOpen(t) && reliable(o?.quota, now) && o.quota.state === 'ok' && !threshold(o.quota, now, policy.startBelow);
  });
  let transcript, cached;
  const recordOf = () => {
    if (transcript) return transcript;
    const cursor = relay.capture(window, owner);
    const history = relayHistory(window.client, window.sessionId, cursor?.file);
    history.users = history.users.filter(t => !isProgramText(t));
    return transcript = { cursor, history };
  };
  const draft = () => {
    if (cached) return cached;
    const { cursor, history } = recordOf();
    const files = [...new Set([...chain.files, ...relay.files(window), ...history.paths.filter(f => /(?:台账|交接).*\.md$/i.test(f))])];
    return cached = { cursor, history, body: relayNote({ cwd: agent.cwd, history, files, git: relay.git?.(agent.cwd),
      tasks: data.tasks.map(t => `${t.name}（${t.id}，${t.account}）${t.status.label}，未读 ${t.unread} 条`),
      unread: data.unread.map(m => `${m.task} · ${m.summary}`) }) };
  };
  const plan = { target, ...(preview && { body: draft().body, skipped: picked.skipped }) };
  const skip = why => stop(why, plan);
  if (!policy.on) return skip('看板未开启额度接力');
  if (child || busy()) return skip('子窗或正在交接');
  if (!canOpen(window) || !agent.cwd) return skip('缺工作目录或不支持自动交接');
  if (simulate ? event.kind !== 'done' : !['progress','done','quota'].includes(event.kind)) return skip('会话未就绪、已按停、掉线或记录不明');
  if (agent.agent_status === 'blocked') return skip('在等审批');
  const idle = ['idle','done'].includes(agent.agent_status);
  if (handled) return skip('这一轮已处理');
  if (!simulate) {
    if (!reliable(q, now)) return skip('没有新鲜可信的额度读数');
    if (exhausted) {
      if (!event.id || !Number.isFinite(event.at) || event.at > now || now - event.at > relay.maxAge) return skip('中断记录时间不可信或太早');
      if ((event.resetsAt && event.resetsAt <= now && !threshold(q, now)) || (q.observedAt > event.at && q.state === 'ok')) return skip('等待核实原账号是否已经恢复');
    } else {
      if (!low || low.left < 1) return skip('没有低于提醒线，或缺少额度中断记录');
      if (!(agent.agent_status === 'working' && event.kind === 'progress') && !tasks.length) return skip('没有没做完的事');
    }
  }
  const limit = exhausted ? threshold(q, now) ?? low : low;
  const reset = simulate ? null : Math.max(exhausted && event.resetsAt || 0, limit?.at ?? 0) || null;
  if (soon(reset, now, policy)) return skip('即将重置，等原账号恢复');
  if (((exhausted || simulate) && !idle) || blocker()) return skip('旧窗忙、等审批、身份变化或有草稿');
  const record = { account, key, reset, at: now, startBelow: policy.startBelow };
  if ((exhausted || simulate) && (target || !st.relayWaiting)) {
    const note = recordOf();
    if (!note.cursor || !note.history.readable || (!note.history.users.length && !tasks.length && !chain.files.length && !simulate))
      return skip('读不到可核对的未完任务或原会话');
  }
  if (!target) {
    const allowed = new Set(picked.skipped.map(o => o.account));
    const first = firstReset(options, now, o => canOpen(o) && allowed.has(o.account) && o.blocked === o.quota.reason && (o.permission === 'auto' || o.permission === 'named' && picked.scope === 'window') && !o.needsCompanyConfirm);
    const when = reset && (!first || reset < first.at) ? { account, at: reset } : first;
    return { ...plan, action: 'wait', why: '没有可接力的账号。' + (when ? `${when.account} 最早在 ${localTime(when.at)} 恢复。` : '还读不到恢复时间。') + '有额度后自动继续。' };
  }
  if (!exhausted && !simulate) return { ...plan, action: 'warn', record, why: `额度只剩 ${low.left}%` };
  const note = draft();
  return { ...plan, action: 'open', record, cursor: note.cursor, body: note.body, why: simulate ? '模拟额度用完' : '这一轮因额度用完中断' };
}

export function reminder(target, why) {
  const flags = ['--kind', target.client, '--account', target.account, '--model', target.model];
  if (target.effort && target.effort !== 'none') flags.push('--effort', target.effort);
  return `【额度接力】${why}，请立即按自动交接流程写好交接并开续窗。按看板选定的目标，在交接命令中加 ${flags.join(' ')}。投递后停止业务，等续窗接手，不自己关窗。`;
}
