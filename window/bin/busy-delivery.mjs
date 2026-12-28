import { agentOf } from '../../src/agents/index.mjs';
import { paneIdentity, sameTerminal } from './window-identity.mjs';
import { hasReceipt, queuedReceipt } from './dispatch-native-evidence.mjs';

// 两个投递入口共用。提交过以后即使读屏、读记录或按键失败，也不能重发正文或重按。
export async function confirmDelivery({ target, cursor, marker, text, sentAt, whenBusy, readAgent, box,
  action, sleep, receipt = hasReceipt, queued = queuedReceipt, attempts = 24, interval = 500 }) {
  const { client, paneId } = target;
  const own = agentOf(client).window;
  const consumed = () => receipt(client, cursor, marker, text);
  const working = () => {
    const a = readAgent();
    return a?.agent_status === 'working' && sameTerminal(paneIdentity(a), target);
  };
  const waiting = (screen, push = false) => queued(client, cursor, marker, sentAt, screen, target, text, push);
  const push = whenBusy === 'now' && own?.pushKeys?.length;
  let confirmed = false, attempted = false;
  try {
    for (let i = 0; i < attempts; i++) {
      if (consumed()) return { confirmed: true, consumed: true };
      if (whenBusy && cursor) {
        if (!working()) {
          // 已经空闲就只查回执，此后再开始的可能是另一轮。
          whenBusy = false;
          if (text === undefined) break;
        } else if (waiting(box(paneId))) {
          confirmed = true;
          if (!push) break;
          // 再取一帧，不沿用刚才的排队状态。
          const screen = box(paneId);
          if (own.composer.whileBusy(screen) !== 'empty' || !waiting(screen, true) || !working()) break;
          if (consumed()) return { confirmed, consumed: true };
          attempted = true;
          action('pane', 'send-keys', paneId, ...own.pushKeys);
          return { confirmed, pushed: true };
        }
      }
      if (i + 1 < attempts) await sleep(interval);
    }
  } catch { /* 目标已变或证据不全，保持已提交状态 */ }
  return { confirmed, attempted };
}
