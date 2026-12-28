import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nativeTurnEnded, withNativeIdle } from './dispatch-native-idle.mjs';
import { quotaFailure } from './dispatch-quota-evidence.mjs';

const SESSION = 'session_fd8d48c5-ce09-4a68-a48f-433fe0c29509';
const ENDED_AT = Date.parse('2026-12-10T17:04:44.610Z');
const row = (type, data = {}) => ({ type, agentId: 'main', time: ENDED_AT, ...data });
// Tail recorded from the 2026-12-10 Kimi window that Herdr kept "working".
const realTail = [
  row('turn.prompt', { turnId: 12 }),
  row('context.append_loop_event', { event: { type: 'step.begin', turnId: '12', step: 210 } }),
  row('context.append_loop_event', { event: { type: 'step.end', turnId: '12', step: 210, finishReason: 'error' } }),
  row('turn.ended', { turnId: 12, reason: 'failed', error: { code: 'provider.api_error',
    message: "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
    name: 'APIProviderQuotaExhaustedError', details: { requestId: null, statusCode: 429 }, retryable: false } }),
  row('token_counting.turn_recorded', { turnId: 12, tokens: 442486 }),
  row('prompt.completed', { promptId: 'task:bash-j1nhkbwv:completed', reason: 'failed' }),
  row('file_history.checkpoint', { turnId: 12, phase: 'end', entries: {} }),
];
const idleScreen = [
  '   Error: [provider.api_error] You\'ve reached your 5-hour usage limit.',
  ' ╭──────────────────────────────╮',
  ' │ >                            │',
  ' ╰──────────────────────────────╯',
  ' K2.8 Preview（high） · 子·示例游戏·购买数量研究·Kimi · 5h 剩 0%',
  '                                    context: 43% (432k/1M)',
].join('\n');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'native-idle-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions', 'wd_fixture', SESSION, 'agents', 'main');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'wire.jsonl');
  const env = { ...process.env, KIMI_CODE_HOME: home };
  const write = (rows, ageMs = 60_000) => {
    fs.writeFileSync(file, [{ type: 'metadata', protocol_version: '1.5' }, ...rows].map(r => JSON.stringify(r)).join('\n') + '\n');
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
  };
  const agent = (over = {}) => ({ pane_id: 'w1:p54', tab_id: 'w1:t4A', workspace_id: 'w1', terminal_id: 'term_x', agent: 'kimi',
    agent_session: { agent: 'kimi', kind: 'id', source: 'herdr:kimi', value: SESSION },
    agent_status: 'working', interactive_ready: true, state_change_seq: 503, ...over });
  const child = { client: 'kimi', paneId: 'w1:p54', sessionId: SESSION };
  return { env, write, agent, child };
}

test('the recorded Kimi 5-hour usage-limit error is a provider quota terminal', t => {
  const { env, write, child } = fixture(t);
  write(realTail);
  assert.deepEqual(quotaFailure(child, env), { id: `kimi:${SESSION}:12:2026-12-10T17:04:44.610Z`, at: '2026-12-10T17:04:44.610Z' });
  assert.equal(nativeTurnEnded(child, env).reason, 'failed');
});

test('a stale Herdr "working" becomes idle only with an ended turn, a quiet log and a blank composer', t => {
  const { env, write, agent } = fixture(t);
  const read = () => idleScreen;
  write(realTail);
  const idle = withNativeIdle(agent(), { env, read });
  assert.equal(idle.agent_status, 'idle');
  assert.equal(idle.completion_seq, 503);
  assert.match(idle.native_idle.id, /:12$/);

  // Still writing, a draft, an interrupt prompt or an unready editor all keep "working".
  write(realTail, 1000);
  assert.equal(withNativeIdle(agent(), { env, read }).agent_status, 'working');
  write(realTail);
  assert.equal(withNativeIdle(agent(), { env, read: () => idleScreen.replace('│ >    ', '│ > 继续') }).agent_status, 'working');
  assert.equal(withNativeIdle(agent(), { env, read: () => idleScreen + '\n Press Esc again to interrupt' }).agent_status, 'working');
  assert.equal(withNativeIdle(agent({ interactive_ready: false }), { env, read }).agent_status, 'working');
  // A Herdr idle/blocked answer is never rewritten.
  assert.equal(withNativeIdle(agent({ agent_status: 'blocked' }), { env, read }).agent_status, 'blocked');
});

test('a new turn or step after the ended turn means the session is working again', t => {
  const { env, write, agent, child } = fixture(t);
  for (const later of [row('turn.prompt', { turnId: 13 }),
    row('context.append_loop_event', { event: { type: 'step.begin', turnId: '13', step: 1 } }),
    row('context.append_message', { message: { role: 'user', content: '继续' } })]) {
    write([...realTail, later]);
    assert.equal(nativeTurnEnded(child, env), null);
    assert.equal(withNativeIdle(agent(), { env, read: () => idleScreen }).agent_status, 'working');
  }
  // A normal completed turn also ends the turn (Herdr missed its hook).
  write([row('turn.prompt', { turnId: 3 }), row('turn.ended', { turnId: 3, reason: 'completed' })]);
  assert.equal(withNativeIdle(agent(), { env, read: () => idleScreen }).agent_status, 'idle');
});

test('another session or a missing log never upgrades the pane', t => {
  const { env, write, agent } = fixture(t);
  write(realTail);
  const other = agent({ agent_session: { agent: 'kimi', kind: 'id', source: 'herdr:kimi', value: 'session_other' } });
  assert.equal(withNativeIdle(other, { env, read: () => idleScreen }).agent_status, 'working');
  const unbound = agent({ agent_session: null });
  assert.equal(withNativeIdle(unbound, { env, read: () => idleScreen }).agent_status, 'working');
});
