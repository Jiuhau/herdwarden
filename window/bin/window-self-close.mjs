// 窗口自己关自己：close_window 收到「关本窗」、检查和授权都过了以后，后台起这个进程。
// 等本窗这一轮回复写完、回到空闲（连续两次看到空闲）再关。等的时候：
//   又有新的输入进来（用户的、别的窗口或程序投的）、输入框里有草稿、冒出用户没确认过的后台进程或任务、或超时：
//     不关，弹一次桌面通知说明原因，同时记进中控台读的告知（桌面通知可能被系统关着）；
//   面板已经没了或换了会话：什么都不做。
import { setTimeout as wait } from 'node:timers/promises';
import { displayName } from '../../src/brand.mjs';
import { closePane, POLICY } from '../core/close.mjs';
import { latestInput, windowMessages } from '../core/consent.mjs';
import { createInspector, readPane, sameTarget } from '../core/inspect.mjs';
import { createRiskLog, forcedText } from '../core/risk-log.mjs';
import { createReportStore, runtimeHerdr } from '../hooks/dispatch-reports.mjs';
import { notice } from '../lib/notices.mjs';
import { isEntry } from '../lib/settings.mjs';
import { windowsToast } from '../lib/windows-toast.mjs';
import { inspectEditor } from './dispatch-readiness.mjs';
import { paneIdentity } from './window-identity.mjs';

const PROCESS = ['process', 'process-query'];

/**
 * 返回 gone、kept（带原因），或发了关闭命令以后的结果：closed、replaced、unverified。
 * confirmed：用户确认时具体是哪几个进程和任务，{ 类别: [编号] }。
 */
export async function selfClose({ window, name = window.paneId, lastInput, audit, confirmed, maxMs = 10 * 60_000 }, {
  herdr = runtimeHerdr(), sleep = wait, now = Date.now, editor = inspectEditor, messages = windowMessages,
  toast = windowsToast, record = notice, riskLog = createRiskLog(), work = (w, raw) => createInspector({ herdr, store: createReportStore() }).work(w, raw, POLICY.self) } = {}) {
  // 确认过的进程树。读得到读不到命令行分在两类里，是同一棵就都放过。
  const trees = PROCESS.flatMap(kind => confirmed?.[kind] ?? []).filter(x => x !== '?');
  const allowed = r => PROCESS.includes(r.kind) && r.items && r.items[0] !== '?' ? r.items.every(x => trees.includes(x))
    : audit?.kinds.includes(r.kind) && (!r.items || r.items.every(x => confirmed?.[r.kind]?.includes(x)));
  const tell = text => { try { toast(displayName(), text); } catch { /* 通知弹不出不影响结果 */ } };
  const seat = (name === window.paneId ? '' : '「' + name + '」') + '（面板 ' + window.paneId + '）';
  const put = (kind, text) => record('close/' + window.paneId + '/' + window.sessionId, { kind, text, window, name });
  const keep = reason => { const text = '窗口' + seat + '没有关：' + reason; tell(text); put('close-kept', text); return { state: 'kept', reason }; };
  const deadline = now() + maxMs;
  let idle = 0, seenWorking = false, blocked = null;
  // 一次快看：gone 面板没了或换了会话；wait 还要等；keep 不关了；都没有就是现在能关
  function glance() {
    let raw, agent;
    try {
      raw = readPane(herdr, window.paneId);
      if (!raw || !sameTarget(paneIdentity(raw), window)) return { gone: true };
      agent = herdr('agent', 'get', window.paneId)?.result?.agent;
      if (!sameTarget(paneIdentity(agent), window)) return { gone: true };
    } catch { return { wait: true }; } // 一时读不到，下一秒再看
    if (!['idle', 'done'].includes(agent.agent_status)) { seenWorking = true; return { wait: true }; }
    let latest;
    try { latest = latestInput(window, messages); } catch { return { wait: true }; } // 记录正在写，下一秒再读
    if (latest !== lastInput) return { keep: '等本轮写完的时候又有新消息进来，需要关就再说一次。' };
    let composer;
    try { ({ composer } = editor(agent)); } catch { /* 当读不出 */ }
    if (composer === 'draft') return { keep: '输入框里还有没发出去的字。' };
    // 读不出输入框就不能说没有草稿，接着等
    blocked = ['empty', 'retry'].includes(composer) ? null : '读不出输入框里有没有草稿';
    return blocked ? { wait: true } : { raw };
  }
  while (now() < deadline) {
    await sleep(1000);
    const seen = glance();
    if (seen.gone) return { state: 'gone' };
    if (seen.keep) return keep(seen.keep);
    if (seen.wait) { idle = 0; continue; }
    // 关窗那一轮先要写完：等它从「在干活」回到空闲；一直空闲（回复早已写完）也只多等两次确认。
    if (++idle < 2 || !seenWorking && idle < 3) continue;
    // 等的这段时间里可能又起了后台进程或任务。只放过用户确认时就在的那几个，同一类里多出来的照样拦。
    const risks = work(window, seen.raw).risks.filter(r => !allowed(r));
    const real = risks.filter(r => !['process-query', 'scheduler-query'].includes(r.kind));
    if (real.length) return keep(real.map(r => r.text).join('，') + '。需要关就再说一次。');
    if (risks.length) { blocked = risks.map(r => r.text).join('，'); idle = 0; continue; } // 一时查不了，接着等
    // 查进程要几秒，关之前再快看一眼
    const last = glance();
    if (last.gone) return { state: 'gone' };
    if (last.keep) return keep(last.keep);
    if (last.wait) { idle = 0; continue; }
    const closed = await closePane(window, { herdr, sleep });
    if (audit) {
      try { riskLog.audit({ ...audit, result: closed.state }); } catch { /* 记不上不影响结果 */ }
      const text = forcedText(closed.state, [seat]);
      tell(text); put(closed.state === 'closed' ? 'close-risk' : 'close-unverified', text);
    } else if (closed.state === 'unverified') {
      const text = '窗口' + seat + '的关闭命令发了，但没核实到退出。';
      tell(text); put('close-unverified', text);
    }
    return closed;
  }
  return keep('等了 ' + Math.round(maxMs / 60_000) + ' 分钟，' + (blocked || '窗口还没空下来') + '。');
}

if (isEntry(import.meta.url)) await selfClose(JSON.parse(Buffer.from(process.argv[2] || '', 'base64url').toString('utf8')));
