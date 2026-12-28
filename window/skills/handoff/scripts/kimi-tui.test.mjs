import '../../../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { detectKimiInterruptConfirm, hasKimiCacheExpiredModal, isKimiCompacting } from '../../../../src/agents/kimi-screen.mjs';
import { dismissKimiCacheExpiredModal, interruptKimiPane, sendPromptToPane } from './kimi-tui.mjs';

const LEGACY_MODAL_SCREEN = [
  ' ────────────────────────────────────────────────────────',
  '  Cache expired — The next message re-sends the entire history at full price',
  '',
  '   ❯ Compact and continue',
  '     Start a new session',
  '     Continue as-is',
  ' ────────────────────────────────────────────────────────',
].join('\n');

// Match the installed CacheHintDialog rather than only a simplified example.
const MODAL_SCREEN = [
  ' ─────────────────────────────────────────────────────────────────────────────────────────────',
  ' This session has been idle for 1h and is ~64.8k tokens.',
  ' ↑↓ navigate · Enter select · Esc cancel',
  '',
  ' Cache expired — the next message re-sends the entire history at full price.',
  '   ❯ Compact and continue    one-time compact cost · cheapest way to keep this topic',
  '     Start a new session      zero context cost · best for a new task',
  '     Continue as-is            full history kept · highest cost per turn',
  "     Don't ask me again",
  '',
  ' ─────────────────────────────────────────────────────────────────────────────────────────────',
].join('\n');

const NORMAL_KIMI_SCREEN = [
  ' ❯ 帮我检查脚本',
  ' ● 已完成。',
  ' ╭────────────────────────────────╮',
  ' │ >                              │',
  ' ╰────────────────────────────────╯',
].join('\n');

const kimiId = {
  paneId: 'w1:p9', tabId: 'w1:t9', workspaceId: 'w1',
  terminalId: 'term-k9', client: 'kimi', sessionId: 'session_kimi_9',
};
const makeAgent = (overrides = {}) => ({
  pane_id: kimiId.paneId,
  tab_id: kimiId.tabId,
  workspace_id: kimiId.workspaceId,
  terminal_id: kimiId.terminalId,
  agent: 'kimi',
  agent_status: 'idle',
  interactive_ready: true,
  agent_session: { kind: 'id', agent: 'kimi', source: 'herdr:kimi', value: kimiId.sessionId },
  ...overrides,
});

const noSleep = async () => {};

test('hasKimiCacheExpiredModal matches real modal and ignores quoted code or plain text', () => {
  assert.equal(hasKimiCacheExpiredModal(MODAL_SCREEN), true);
  assert.equal(hasKimiCacheExpiredModal(LEGACY_MODAL_SCREEN), true);
  assert.equal(hasKimiCacheExpiredModal(NORMAL_KIMI_SCREEN), false);
  assert.equal(hasKimiCacheExpiredModal("pane read 匹配 'Cache expired' 文本，选项 Compact and continue"), false);
  assert.equal(hasKimiCacheExpiredModal('Cache expired in redis key foo'), false);
  assert.equal(hasKimiCacheExpiredModal('Cache expired — The next message re-sends the entire history at full price'), false);
  assert.equal(hasKimiCacheExpiredModal(`${MODAL_SCREEN}\n${NORMAL_KIMI_SCREEN}`), false);
  assert.equal(hasKimiCacheExpiredModal(''), false);
});

test('detectKimiInterruptConfirm recognizes second-Esc and confirm prompts without false positives', () => {
  assert.equal(detectKimiInterruptConfirm('Press Esc again to interrupt'), 'esc');
  assert.equal(detectKimiInterruptConfirm('再按一次 Esc 中断'), 'esc');
  assert.equal(detectKimiInterruptConfirm('Interrupt current turn?\n❯ Yes\n  No\n↑↓ navigate · Enter select'), null);
  assert.equal(detectKimiInterruptConfirm('Interrupt current turn?\n  Yes\n❯ No\n↑↓ navigate · Enter select'), null);
  assert.equal(detectKimiInterruptConfirm('The help says press Esc again to interrupt'), null);
  assert.equal(detectKimiInterruptConfirm('Check whether the tool would interrupt a process and confirm'), null);
  assert.equal(detectKimiInterruptConfirm(NORMAL_KIMI_SCREEN), null);
});

test('detects rendered compaction and queue hints, not dialogue mentioning them', () => {
  assert.equal(isKimiCompacting('● Compacting context… · Tip: Context can be compacted on demand'), true);
  assert.equal(isKimiCompacting('2 queued · ↑ to edit · will send after compaction'), true);
  assert.equal(isKimiCompacting('The prompt will send after compaction finishes.'), false);
});

test('dismissKimiCacheExpiredModal only sends Enter to verified kimi panes with an actual modal', async () => {
  const keys = [];
  let reads = 0;

  // Non-kimi: never reads screen or sends keys
  const nonKimi = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9',
    readAgent: () => makeAgent({ agent: 'codex' }),
    readScreen: () => { reads++; return MODAL_SCREEN; },
    sendKeys: (...a) => keys.push(a),
    sleep: noSleep,
  });
  assert.deepEqual(nonKimi, { detected: false, dismissed: false, reason: 'not-kimi' });
  assert.equal(reads, 0);
  assert.equal(keys.length, 0);

  // Kimi without modal: reads once, never sends keys
  const noModal = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9',
    expected: kimiId,
    readAgent: () => makeAgent(),
    readScreen: () => { reads++; return NORMAL_KIMI_SCREEN; },
    sendKeys: (...a) => keys.push(a),
    sleep: noSleep,
  });
  assert.deepEqual(noModal, { detected: false, dismissed: false, reason: 'no-modal' });
  assert.equal(reads, 1);
  assert.equal(keys.length, 0);

  // Kimi with modal: sends Enter once, re-reads until gone
  let dismissed = false;
  const ok = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9',
    expected: kimiId,
    readAgent: () => makeAgent(),
    readScreen: () => (dismissed ? NORMAL_KIMI_SCREEN : MODAL_SCREEN),
    sendKeys: (p, k) => { keys.push([p, k]); if (k === 'enter') dismissed = true; },
    sleep: noSleep,
  });
  assert.equal(ok.detected, true);
  assert.equal(ok.dismissed, true);
  assert.deepEqual(keys, [['w1:p9', 'enter']]);

  // A live re-read skips Enter if the prompt vanished or selection changed.
  keys.length = 0;
  let screenCalls = 0;
  const dedup = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9',
    expected: kimiId,
    readAgent: () => makeAgent(),
    readScreen: () => (++screenCalls === 1 ? MODAL_SCREEN : NORMAL_KIMI_SCREEN),
    sendKeys: (...a) => keys.push(a),
    sleep: noSleep,
  });
  assert.equal(dedup.dismissed, true);
  assert.equal(keys.length, 0);

  const unsafeScreen = MODAL_SCREEN.replace('❯ Compact and continue', '  Compact and continue')
    .replace('  Start a new session', '❯ Start a new session');
  const unsafe = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9', readAgent: () => makeAgent(),
    readScreen: () => unsafeScreen, sendKeys: (...a) => keys.push(a), sleep: noSleep,
  });
  assert.equal(unsafe.reason, 'selection-changed');
  assert.equal(keys.length, 0);

  const noIdentity = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9', readAgent: () => makeAgent({ agent_session: null }),
    readScreen: () => MODAL_SCREEN, sendKeys: (...a) => keys.push(a), sleep: noSleep,
  });
  assert.equal(noIdentity.reason, 'identity-changed');
  assert.equal(keys.length, 0);

  let replacement = false;
  const swap = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9', expected: kimiId,
    readAgent: () => replacement ? makeAgent({ agent: 'codex', terminal_id: 'term-other' }) : makeAgent(),
    readScreen: () => { replacement = true; return MODAL_SCREEN; },
    sendKeys: (...a) => keys.push(a), sleep: noSleep,
  });
  assert.equal(swap.reason, 'identity-changed');
  assert.equal(keys.length, 0);

  // Identity mismatch refuses to press keys
  const changed = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9',
    expected: kimiId,
    readAgent: () => makeAgent({ agent_session: { kind: 'id', agent: 'kimi', source: 'herdr:kimi', value: 'other' } }),
    readScreen: () => MODAL_SCREEN,
    sendKeys: (...a) => keys.push(a),
    sleep: noSleep,
  });
  assert.equal(changed.reason, 'identity-changed');
  assert.equal(keys.length, 0);

  // Stuck modal sends Enter at most once and reports still-visible
  const stuck = await dismissKimiCacheExpiredModal({
    pane: 'w1:p9',
    expected: kimiId,
    readAgent: () => makeAgent(),
    readScreen: () => MODAL_SCREEN,
    sendKeys: (p, k) => keys.push([p, k]),
    sleep: noSleep,
    maxChecks: 2,
  });
  assert.deepEqual(stuck, { detected: true, dismissed: false, reason: 'still-visible' });
  assert.deepEqual(keys, [['w1:p9', 'enter']]);
});

test('interruptKimiPane interrupts working kimi with single Esc and handles optional confirm prompt', async () => {
  // Single Esc stops Kimi immediately (matches Kimi 2.9.0 live behavior)
  const keys = [];
  let status = 'working';
  const fast = await interruptKimiPane({
    pane: 'w1:p9',
    expected: kimiId,
    readAgent: () => makeAgent({ agent_status: status }),
    readScreen: () => NORMAL_KIMI_SCREEN,
    sendKeys: (p, k) => { keys.push([p, k]); if (k === 'esc') status = 'done'; },
    sleep: noSleep,
  });
  assert.deepEqual(fast, { interrupted: true, ready: true, confirmed: false });
  assert.deepEqual(keys, [['w1:p9', 'esc']]);

  // Confirmation prompt fallback: sends confirm key once when still working after confirmAfterMs
  keys.length = 0;
  status = 'working';
  let polls = 0;
  const origNow = Date.now;
  let fakeNow = 1000;
  Date.now = () => (fakeNow += 500);
  try {
    const confirmed = await interruptKimiPane({
      pane: 'w1:p9',
      expected: kimiId,
      readAgent: () => makeAgent({ agent_status: status }),
      readScreen: () => keys.length === 1 ? 'Press Esc again to interrupt' : NORMAL_KIMI_SCREEN,
      sendKeys: (p, k) => {
        keys.push([p, k]);
        if (keys.length === 2 && k === 'esc') status = 'idle';
      },
      sleep: async () => { polls++; },
      confirmAfterMs: 1000,
      timeoutMs: 10_000,
    });
    assert.deepEqual(confirmed, { interrupted: true, ready: true, confirmed: true });
    assert.deepEqual(keys, [['w1:p9', 'esc'], ['w1:p9', 'esc']]);
    assert.ok(polls >= 2);
  } finally {
    Date.now = origNow;
  }
});

test('concurrent watcher and wake attempts cannot both press Enter', async () => {
  const keys = [];
  let unblock;
  let screen = MODAL_SCREEN;
  const options = {
    pane: 'w1:p9', expected: kimiId, readAgent: () => makeAgent(),
    readScreen: () => screen, sendKeys: (...a) => keys.push(a),
    sleep: () => new Promise((resolve) => { unblock = resolve; }),
  };
  const first = dismissKimiCacheExpiredModal(options);
  const second = await dismissKimiCacheExpiredModal(options);
  assert.equal(second.reason, 'input-busy');
  await assert.rejects(sendPromptToPane({ ...options, text: '继续', submitPrompt: assert.fail }), /正在处理另一条/);
  screen = NORMAL_KIMI_SCREEN;
  unblock();
  assert.equal((await first).dismissed, true);
  assert.deepEqual(keys, [['w1:p9', 'enter']]);
});

test('no prompt without screen, valid session or completed compaction', async () => {
  const base = {
    pane: 'w1:p9', text: '继续', readAgent: () => makeAgent(), readScreen: () => null,
    sendKeys: assert.fail, submitPrompt: assert.fail, sleep: noSleep,
  };
  await assert.rejects(sendPromptToPane(base), /screen-unavailable/);
  await assert.rejects(sendPromptToPane({ ...base, urgent: true,
    readAgent: () => makeAgent({ agent_session: null, agent_status: 'working' }) }), /缺少 Kimi 原生会话身份/);
  let screen = MODAL_SCREEN;
  await assert.rejects(sendPromptToPane({
    ...base, readScreen: () => screen, sendKeys: () => { screen = 'Compacting context…'; },
    modalOptions: { waitCompactionMs: 1, checkIntervalMs: 1 }, sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }), /compacting-timeout/);
});

test('sendPromptToPane keeps default queueing when urgent=false and interrupts working kimi when urgent=true', async () => {
  const keys = [];
  const prompts = [];

  // Default (urgent=false): working kimi receives prompt directly without Esc
  const queued = await sendPromptToPane({
    pane: 'w1:p9',
    text: '普通消息',
    urgent: false,
    expected: kimiId,
    readAgent: () => makeAgent({ agent_status: 'working' }),
    readScreen: () => NORMAL_KIMI_SCREEN,
    sendKeys: (...a) => keys.push(a),
    submitPrompt: (p, t) => prompts.push([p, t]),
    sleep: noSleep,
  });
  assert.equal(queued.interrupted, false);
  assert.equal(keys.length, 0);
  assert.deepEqual(prompts, [['w1:p9', '普通消息']]);

  // Urgent (urgent=true): interrupts working kimi first, then sends prompt
  prompts.length = 0;
  let status = 'working';
  const urgent = await sendPromptToPane({
    pane: 'w1:p9',
    text: '立刻停手',
    urgent: true,
    expected: kimiId,
    readAgent: () => makeAgent({ agent_status: status }),
    readScreen: () => NORMAL_KIMI_SCREEN,
    sendKeys: (p, k) => { keys.push([p, k]); if (k === 'esc') status = 'done'; },
    submitPrompt: (p, t) => prompts.push([p, t]),
    sleep: noSleep,
  });
  assert.equal(urgent.interrupted, true);
  assert.deepEqual(keys, [['w1:p9', 'esc']]);
  assert.deepEqual(prompts, [['w1:p9', '立刻停手']]);

  // Idle kimi with Cache expired modal: dismisses modal before submitting
  keys.length = 0;
  prompts.length = 0;
  let hasModal = true;
  const recovered = await sendPromptToPane({
    pane: 'w1:p9',
    text: '继续执行',
    urgent: false,
    expected: kimiId,
    readAgent: () => makeAgent({ agent_status: 'idle' }),
    readScreen: () => (hasModal ? MODAL_SCREEN : NORMAL_KIMI_SCREEN),
    sendKeys: (p, k) => { keys.push([p, k]); if (k === 'enter') hasModal = false; },
    submitPrompt: (p, t) => prompts.push([p, t]),
    sleep: noSleep,
  });
  assert.equal(recovered.modalDismissed, true);
  assert.deepEqual(keys, [['w1:p9', 'enter']]);
  assert.deepEqual(prompts, [['w1:p9', '继续执行']]);
});
