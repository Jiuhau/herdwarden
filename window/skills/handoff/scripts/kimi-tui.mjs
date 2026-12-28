// Kimi 的按键是有副作用的。每次只操作已核验的原生会话，不根据窗口名或普通输出按键。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { agentOf } from '../../../../src/agents/index.mjs';
import { paneIdentity, sameTerminal, sameWindow } from '../../../bin/window-identity.mjs';

// 画面怎么认写在适配器的 window.tui 里；没写的那几家不走这里的按键
const tuiOf = (client) => agentOf(client).window?.tui;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function liveIdentity(pane, agent) {
  const live = paneIdentity(agent);
  return live?.paneId === pane ? live : null;
}

const matches = (pane, expected, agent) => sameTerminal(expected, liveIdentity(pane, agent));
const settled = (agent) => ['idle', 'done'].includes(agent?.agent_status) && agent.interactive_ready !== false;

// 两个进程可能同时看到同一个提示。用独占锁保护读取、按键和回读，不靠延迟猜谁先按。
function claimKimiInput(expected) {
  const id = createHash('sha256')
    .update(JSON.stringify([expected.paneId, expected.terminalId, expected.sessionId]))
    .digest('hex');
  const file = path.join(os.tmpdir(), `handoff-kimi-${id}.lock`);
  try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); }
  catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    process.removeListener('exit', release);
    fs.rmSync(file, { force: true });
  };
  process.once('exit', release);
  return release;
}

async function dismissLocked({
  pane, expected, readAgent, readScreen, sendKeys, sleep = defaultSleep,
  maxChecks = 6, checkIntervalMs = 500, waitCompactionMs = 0,
}) {
  if (!matches(pane, expected, readAgent())) return { detected: false, dismissed: false, reason: 'identity-changed' };
  const { readable, lines, modal: cacheModal, compacting } = tuiOf(expected.client);
  const screen = readScreen(pane);
  if (!readable(screen)) return { detected: false, dismissed: false, reason: 'screen-unavailable' };
  const modal = cacheModal(screen);
  if (!modal) return { detected: false, dismissed: false, reason: 'no-modal' };
  if (!modal.safe) return { detected: true, dismissed: false, reason: 'selection-changed' };
  const beforeKey = readScreen(pane);
  const selection = cacheModal(beforeKey);
  if (readable(beforeKey) && !selection) return { detected: true, dismissed: true, ready: true };
  if (!selection?.safe) return { detected: true, dismissed: false, reason: 'selection-or-screen-changed' };
  if (!matches(pane, expected, readAgent())) return { detected: true, dismissed: false, reason: 'identity-changed' };
  sendKeys(pane, 'enter');

  let vanished = false;
  for (let i = 0; i < maxChecks; i++) {
    await sleep(checkIntervalMs);
    if (!matches(pane, expected, readAgent())) return { detected: true, dismissed: false, reason: 'identity-changed' };
    const after = readScreen(pane);
    if (readable(after) && !cacheModal(after)) {
      vanished = true;
      break;
    }
  }
  if (!vanished) return { detected: true, dismissed: false, reason: 'still-visible' };
  if (waitCompactionMs > 0) {
    const deadline = Date.now() + waitCompactionMs;
    // Kimi restores the editor before its compaction starts; it allows up to 3 s for that transition.
    await sleep(Math.min(3_000, waitCompactionMs));
    do {
      const current = readAgent();
      if (!matches(pane, expected, current)) return { detected: true, dismissed: true, ready: false, reason: 'identity-changed' };
      const after = readScreen(pane);
      if (lines(after).slice(-8).some((line) =>
        /^(?:[✗!]\s+)?(?:Compact failed:|Compact did not start; message not sent\.)/i.test(line))) {
        return { detected: true, dismissed: true, ready: false, reason: 'compacting-failed' };
      }
      if (settled(current) && readable(after) && !compacting(after) && !cacheModal(after)) {
        return { detected: true, dismissed: true, ready: true };
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(checkIntervalMs, Math.max(0, deadline - Date.now())));
    } while (true);
    return { detected: true, dismissed: true, ready: false, reason: 'compacting-timeout' };
  }
  return { detected: true, dismissed: true, ready: true };
}

export async function dismissKimiCacheExpiredModal(options) {
  const { pane, readAgent, expected: bound } = options;
  const agent = readAgent();
  const expected = bound || liveIdentity(pane, agent);
  if (!tuiOf(agent?.agent)) return { detected: false, dismissed: false, reason: 'not-kimi' };
  if (!matches(pane, expected, agent)) return { detected: false, dismissed: false, reason: 'identity-changed' };
  const release = claimKimiInput(expected);
  if (!release) return { detected: false, dismissed: false, reason: 'input-busy' };
  try { return await dismissLocked({ ...options, expected }); }
  finally { release(); }
}

export async function interruptKimiPane({
  pane, expected: bound, readAgent, readScreen, sendKeys, sleep = defaultSleep,
  timeoutMs = 15_000, pollMs = 250, confirmAfterMs = 1200,
}) {
  const initial = readAgent();
  if (!initial) return { interrupted: false, ready: false, reason: 'unavailable' };
  if (!tuiOf(initial.agent)) return { interrupted: false, ready: settled(initial), reason: 'not-kimi' };
  const expected = bound || liveIdentity(pane, initial);
  if (!matches(pane, expected, initial)) return { interrupted: false, ready: false, reason: 'identity-changed' };
  if (initial.agent_status !== 'working') return { interrupted: false, ready: settled(initial), reason: 'not-working' };
  const { readable, modal: cacheModal, confirm, compacting } = tuiOf(expected.client);
  const before = readScreen(pane);
  if (!readable(before) || cacheModal(before) || confirm(before) || compacting(before)) {
    return { interrupted: false, ready: false, reason: 'input-not-safe' };
  }
  const current = readAgent();
  if (!matches(pane, expected, current)) return { interrupted: false, ready: false, reason: 'identity-changed' };
  if (current.agent_status !== 'working') return { interrupted: false, ready: settled(current), reason: 'not-working' };
  sendKeys(pane, 'esc');
  const startedAt = Date.now();
  let confirmed = false;

  for (;;) {
    await sleep(pollMs);
    const current = readAgent();
    if (!matches(pane, expected, current)) return { interrupted: false, ready: false, reason: 'identity-changed' };
    const after = readScreen(pane);
    if (settled(current) && readable(after) && !confirm(after) && !compacting(after)) {
      return { interrupted: true, ready: true, confirmed };
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) return { interrupted: false, ready: false, confirmed, reason: 'timeout' };
    if (!confirmed && elapsed >= confirmAfterMs) {
      const confirmKey = confirm(after);
      if (confirmKey && confirm(readScreen(pane)) === confirmKey) {
        if (!matches(pane, expected, readAgent())) return { interrupted: false, ready: false, reason: 'identity-changed' };
        sendKeys(pane, confirmKey);
        confirmed = true;
      }
    }
  }
}

export async function interruptBoundKimi(options) {
  if (!matches(options.pane, options.expected, options.readAgent())) {
    return { interrupted: false, ready: false, reason: 'identity-changed' };
  }
  const release = claimKimiInput(options.expected);
  if (!release) return { interrupted: false, ready: false, reason: 'input-busy' };
  try { return await interruptKimiPane(options); }
  finally { release(); }
}

export async function sendPromptToPane({
  pane, text, urgent = false, wait = false, expected: bound = null,
  readAgent, readScreen, sendKeys, submitPrompt, sleep = defaultSleep,
  modalOptions = {}, interruptOptions = {},
}) {
  const initial = readAgent();
  const seen = liveIdentity(pane, initial);
  const expected = bound || (seen?.sessionId ? seen : null);
  if (!seen || !seen.client || (expected && !sameWindow(expected, seen))) {
    throw Error(`面板 ${pane} 会话身份不可核验或已变化，取消发送`);
  }
  const client = seen.client, tui = tuiOf(client);
  let modalDismissed = false;
  let interrupted = {};
  let release = null;
  try {
    if (tui) {
      if (!expected) throw Error(`面板 ${pane} 缺少 Kimi 原生会话身份，未发送消息`);
      release = claimKimiInput(expected);
      if (!release) throw Error(`面板 ${pane} 正在处理另一条 Kimi 输入，未发送消息`);
      const dismiss = async () => {
        const modal = await dismissLocked({
          pane, expected, readAgent, readScreen, sendKeys, sleep, waitCompactionMs: 12_000, ...modalOptions,
        });
        if (modal.reason !== 'no-modal' && !modal.ready) {
          throw Error(`Kimi 面板 ${pane} 未确认可接收输入（${modal.reason}），未发送消息`);
        }
        modalDismissed ||= modal.dismissed;
      };
      await dismiss();
      if (urgent) {
        interrupted = await interruptKimiPane({ pane, expected, readAgent, readScreen, sendKeys, sleep, ...interruptOptions });
        if (!interrupted.ready) {
          throw Error(`Kimi 面板 ${pane} 未回到输入态（${interrupted.reason}），未发送消息`);
        }
        if (interrupted.interrupted) await dismiss();
      }
    }

    const current = readAgent();
    const live = liveIdentity(pane, current);
    const stillSame = expected ? sameWindow(expected, live) :
      live?.terminalId === seen.terminalId && live?.workspaceId === seen.workspaceId && live?.client === seen.client;
    if (!stillSame) throw Error(`提交前面板 ${pane} 会话身份已变化，未发送消息`);
    if (tui) {
      const screen = readScreen(pane);
      const checked = readAgent();
      if (!tui.readable(screen) || tui.modal(screen) || tui.compacting(screen) || tui.confirm(screen) ||
          (urgent && !settled(checked)) || !matches(pane, expected, checked)) {
        throw Error(`提交前 Kimi 面板 ${pane} 尚未可接收此消息，未发送消息`);
      }
    }
    // Herdr 的 --wait 会等当前轮结束，不能占锁挡住后来真正的紧急消息。
    if (wait && release) { release(); release = null; }
    submitPrompt(pane, text, { wait });
    return { pane, client, modalDismissed, interrupted: Boolean(interrupted.interrupted), interruptConfirmed: Boolean(interrupted.confirmed) };
  } finally { release?.(); }
}
