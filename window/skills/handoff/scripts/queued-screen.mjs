// 忙时排队的话有的客户端不写进会话记录，只画在输入框上方，这里从屏幕上认。怎么认在各家的 *-screen.mjs 里（window.queued）。
//   queuedOnScreen(client, screen, logged) → null（没有排队，或这家没写怎么认） | {texts} | {unread: true}
//     texts 是全文；unread 是看得出有排队、但读不全。logged 给出它自己日志里还没发出去的原文，有的客户端要拿来对
import { agentOf } from '../../../../src/agents/index.mjs';

export function queuedOnScreen(client, screen, logged = () => null) {
  const read = agentOf(client).window?.queued;
  return screen && read ? read(screen, logged) : null;
}
