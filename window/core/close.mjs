// 关窗：谁关、哪些风险算数（POLICY），和唯一一个发关闭命令的动作（closePane）。
import { setTimeout as wait } from 'node:timers/promises';
import { paneIdentity } from '../bin/window-identity.mjs';
import { readPane, sameTarget } from './inspect.mjs';

// ignore 里的类别不算风险，其余任何一条都不关。其他开关见 inspect.mjs：
//   strict        面板和客户端两处读数都要空闲、焦点一致
//   untalked      必须有「从没对话过」的证据，代替「本轮已结束」；状态只认 Herdr 报的，不拿会话记录推翻
//   shellLine     只剩命令行时：前台只有 PowerShell 自己、下面什么进程都没有，提示符后面不能有字
//   anyTask       名下只要有后台任务就算，做完了的也算
//   during        正在执行本次调用的窗口：状态、输入框留到写完再看，本次调用自己的进程不算
//   settledReports 台账已关、回报已取完的旧任务不算
export const POLICY = {
  // 用户点名关窗：正被聚焦不算，用户说关就是要关；别的有任何一条都不直接关，由用户看过风险后再关
  named: { ignore: ['focused', 'startup-prompt'] },
  // 本窗开的临时窗口、巡查回收临时窗口：程序自己决定关的，用户可能正在看，聚焦也算
  temporary: { ignore: ['startup-prompt'] },
  self: { during: true, ignore: ['focused'] },
  // 交接失败留下的空窗
  leftover: { strict: true, untalked: true, shellLine: true, anyTask: true },
  // 续窗接手后关旧窗：焦点由续窗接过去，任务和回报由交接流程核对并移交
  successor: { strict: true, ignore: ['focused', 'tasks', 'scheduler-query', 'unreported'] },
  // 用户指定接管：接管前只看它停稳没有（没停稳也接，只是留着不关），任务都接过来以后要关才看草稿和后台进程
  adopt: { ignore: ['focused', 'draft', 'process', 'tasks', 'scheduler-query', 'unreported'] },
  takeover: { ignore: ['focused'], settledReports: true },
};

/**
 * 发一次关闭命令，再回读到面板没了为止。不重发。
 * closed 面板没了；replaced 还在但已经是别的窗口；unverified 没核实到，reason 是命令报的错。
 */
export async function closePane(w, { herdr, sleep = wait, tries = 10, every = 250 }) {
  let failure;
  try { herdr('pane', 'close', w.paneId); } catch (e) { failure = e; }
  for (let n = 0; n < tries; n++) {
    try {
      const raw = readPane(herdr, w.paneId);
      if (!raw) return { state: 'closed' };
      if (!sameTarget(paneIdentity(raw), w)) return { state: 'replaced' };
    } catch (e) { failure ??= e; }
    await sleep(every);
  }
  return { state: 'unverified', ...(failure && { reason: failure.message }) };
}
