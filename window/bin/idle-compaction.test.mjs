// 空闲时自动压缩过的窗口还收不收得到话。记录的行照 2026-12-26 真实卡住的那个 Claude 窗口（w4:pPQ）的
// 尾巴写，正文是编的。那次 Herdr 报 idle、state_change_seq 16、没有 completion_seq 也没有 interactive_ready，
// 重连等了 30 分钟都说「认不准输入框空不空」。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { idleCompactedWindow, withIdleCompaction } from './idle-compaction.mjs';
import { inputBlocker, inspectEditor } from './dispatch-readiness.mjs';
import { editorBlocker } from '../window-state.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
const own = { sessionId: SID, isSidechain: false };
const stamp = '2026-12-25T12:14:17.594Z';
// 压缩之前那一轮：正常答完，后面跟着钩子附件和两条收尾的系统行
const answered = (stop = 'end_turn') => [
  { type: 'assistant', ...own, message: { role: 'assistant', model: 'claude-opus-5', stop_reason: stop, content: [] }, timestamp: stamp },
  { type: 'attachment', ...own, attachment: { type: 'hook_success' }, timestamp: stamp },
  { type: 'system', ...own, subtype: 'stop_hook_summary', content: '', timestamp: stamp },
  { type: 'system', ...own, subtype: 'turn_duration', content: '', timestamp: stamp },
  { type: 'last-prompt', sessionId: SID }, { type: 'custom-title', sessionId: SID }, { type: 'api-request-route', sessionId: SID },
  { type: 'system', ...own, subtype: 'away_summary', content: '离开摘要', timestamp: stamp },
];
// 压缩本身：边界、摘要、重新挂上的附件，最后补一条「压完了」的提示
const compaction = (notice = true) => [
  { type: 'system', ...own, subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: { trigger: 'auto' }, timestamp: stamp },
  { type: 'user', ...own, isCompactSummary: true, message: { role: 'user', content: '（压缩摘要）' }, timestamp: stamp },
  { type: 'attachment', ...own, attachment: { type: 'compact_file_reference' }, timestamp: stamp },
  { type: 'attachment', ...own, attachment: { type: 'environment' }, timestamp: stamp },
  ...(notice ? [{ type: 'system', ...own, subtype: 'informational', content: 'Compacted while idle, before the prompt cache expired · turn 1', timestamp: stamp }] : []),
  { type: 'last-prompt', sessionId: SID }, { type: 'cost-state', sessionId: SID }, { type: 'api-request-route', sessionId: SID },
];
const said = () => ({ type: 'user', ...own, message: { role: 'user', content: '接着做' }, timestamp: stamp });

const RULE = '─'.repeat(100);
const screen = (text = '') => [RULE, '❯ ' + text, RULE, '  状态栏 · 上下文已用 4万', '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-compact-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'projects', 'D--demo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SID + '.jsonl');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home };
  const write = (rows) => fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const agent = (over = {}) => ({ pane_id: 'w4:pPQ', tab_id: 'w4:tEV', workspace_id: 'w4', terminal_id: 'term_66374f', agent: 'claude',
    agent_session: { agent: 'claude', kind: 'id', source: 'herdr:claude', value: SID },
    agent_status: 'idle', state_change_seq: 16, ...over });
  return { home, env, write, agent };
}

test('压缩完的空闲窗口：有证据才补上完成编号', (t) => {
  const { env, write, agent } = fixture(t);
  write([...answered(), ...compaction()]);
  assert.equal(editorBlocker(agent(), 'empty'), '窗口状态尚未稳定'); // 原样就是卡住的那一条
  const evidence = idleCompactedWindow(agent(), env);
  assert.equal(evidence?.kind, 'idle-compaction');
  const settled = withIdleCompaction(agent(), { env });
  assert.equal(settled.completion_seq, 16);
  assert.equal(editorBlocker(settled, 'empty'), null);
});

test('缺一样就不放行：压缩没完、压缩前没答完、压缩后又说了话、根本没压缩过', (t) => {
  const { env, write, agent } = fixture(t);
  const cases = {
    '压缩还没完（没有压完的提示）': [...answered(), ...compaction(false)],
    '压缩前那一轮没答完': [...answered('tool_use'), ...compaction()],
    '压缩完用户又说了话': [...answered(), ...compaction(), said()],
    '根本没压缩过': answered(),
  };
  for (const [name, rows] of Object.entries(cases)) {
    write(rows);
    assert.equal(idleCompactedWindow(agent(), env), null, name);
    assert.equal(withIdleCompaction(agent(), { env }).completion_seq, undefined, name);
  }
  // 面板上认不出会话的，连记录都不去读
  assert.equal(idleCompactedWindow(agent({ agent_session: null }), env), null, '没绑会话');
});

test('编号对得上、客户端没就绪、不是空闲：一律不去读记录', (t) => {
  const { env, write, agent } = fixture(t);
  write([...answered(), ...compaction()]);
  let reads = 0;
  const counted = (a) => { reads++; return idleCompactedWindow(a, env); };
  for (const over of [{ completion_seq: 16 }, { interactive_ready: true }, { interactive_ready: false },
    { agent_status: 'working' }, { agent_status: 'blocked' }, { state_change_seq: undefined }]) {
    const before = agent(over), after = withIdleCompaction(before, { env, compacted: counted });
    assert.equal(after, before, JSON.stringify(over));
  }
  assert.equal(reads, 0);
  // 这家客户端没写这项能力（kimi 的适配器里没有 idleCompacted）
  const kimi = agent({ agent: 'kimi', agent_session: { agent: 'kimi', kind: 'id', source: 'herdr:kimi', value: SID } });
  assert.equal(idleCompactedWindow(kimi, env), null);
});

test('这句话投不投得进去：压缩完照投，有草稿和没压完照旧不投', (t) => {
  const { home, env, write, agent } = fixture(t);
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = home; // inspectEditor 里走的是默认 env
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old; });

  write([...answered(), ...compaction()]);
  assert.deepEqual(inspectEditor(agent(), () => screen(), true), { composer: 'empty', blocker: null });
  assert.equal(inputBlocker(agent(), () => screen()), null);
  // 输入框里有没发出去的字：证据齐全也不投
  assert.equal(inputBlocker(agent(), () => screen('写到一半')), 'draft');
  // 压缩还没完：说「状态没稳定」，不说「认不准输入框」
  write([...answered(), ...compaction(false)]);
  assert.equal(inspectEditor(agent(), () => screen(), true).blocker, '窗口状态尚未稳定');
  assert.equal(inputBlocker(agent(), () => screen()), 'unsettled');
  assert.equal(inputBlocker(agent({ interactive_ready: false }), () => screen()), 'unsettled');
  // 真在干活、停在审批上的照旧
  assert.equal(inputBlocker(agent({ agent_status: 'blocked' }), () => screen()), 'approval');
  assert.notEqual(inputBlocker(agent({ agent_status: 'working' }), () => screen('写到一半')), null);
  assert.equal(env.CLAUDE_CONFIG_DIR, home);
});
