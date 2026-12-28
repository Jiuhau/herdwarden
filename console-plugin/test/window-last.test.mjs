import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digest, lastReply, sessionModel, talk } from '../window/window-last.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'last-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const write = (rows) => { const f = path.join(dir, 's.jsonl'); fs.writeFileSync(f, rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n'); return f; };

test('first line is what it said; only a question near the end counts as asking', () => {
  assert.deepEqual(digest('**改好了**，见 [说明](a.md)。\n\n- 别的\n\n要不要一起改？\n\n====== el psy congroo ======'), { said: '改好了，见 说明。', ask: '要不要一起改？' });
  assert.equal(digest('为什么会这样？\n因为甲。\n所以乙。\n已经修好。').ask, '');
  assert.equal(digest('打开 https://a.b/c?x=1 就行').ask, '');
  assert.equal(digest('```\n代码？\n```'), null);
});

test('each client is read from its own file format', () => {
  const at = '2026-12-17T10:00:00.000Z';
  const files = {
    claude: [{ type: 'user', message: { content: '问' }, timestamp: at }, { type: 'assistant', message: { content: [{ type: 'text', text: '好了' }] }, timestamp: at }, { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: '子代理' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }, '坏行{'],
    codex: [{ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好了' }] } }, { type: 'event_msg', payload: {} }],
    agy: [{ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: at, content: '好了' }, { type: 'GENERIC', source: 'MODEL', content: '工具输出' }],
    kimi: [{ type: 'context.append_loop_event', time: Date.parse(at), event: { type: 'content.part', part: { type: 'text', text: '好了' } } }, { type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'think', think: '想' } } }]
  };
  for (const [client, rows] of Object.entries(files)) assert.deepEqual(lastReply(client, write(rows)), { said: '好了', ask: '', at: Date.parse(at), answered: false }, client);
  assert.equal(lastReply('dsh', write([{}])), null);
});

test('a question already answered is not asked again, and long tool output does not hide the reply', () => {
  const say = { type: 'assistant', message: { content: [{ type: 'text', text: '行吗？' }] } };
  assert.equal(lastReply('claude', write([say])).ask, '行吗？');
  assert.equal(lastReply('claude', write([say, { type: 'user', message: { content: '行' } }])).ask, '');
  assert.equal(lastReply('claude', write([say, { type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(400000) }] } }])).ask, '行吗？');
});

test('turns keep what the user said and drop what programs put in', () => {
  const user = (content, x = {}) => ({ type: 'user', message: { content }, timestamp: '2026-12-17T10:00:00Z', ...x });
  const ai = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, timestamp: '2026-12-17T10:01:00Z' });
  const turns = talk('claude', write([user('第一句'), ai('答一'), user('[Image #3] 第二句', { origin: { kind: 'human' } }), user('又补一句'), user('<task-notification>x</task-notification>', { origin: { kind: 'task' } }),
    user('[Image: source: C:/a.png]', { isMeta: true }), ai('在做'), user('<task-notification>y'), ai('做好了')]));
  assert.deepEqual(turns.map((t) => [t.asked.map((a) => a.text), t.says.map((a) => a.text)]), [[['第一句'], ['答一']], [['[图] 第二句', '又补一句'], ['在做', '做好了']]]);
  const agy = talk('agy', write([{ type: 'USER_INPUT', created_at: '2026-12-17T10:00:00Z', content: '<USER_REQUEST>\n你好\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' }]));
  assert.equal(agy[0].asked[0].text, '你好');
});

test('Kimi request effort overrides the profile only for a matching, current session', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-readback-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const wire = path.join(root, 'agents/main/wire.jsonl');
  fs.mkdirSync(path.dirname(wire), { recursive:true });
  fs.mkdirSync(path.join(root,'logs'));
  const binding = { type:'profile.bind', agentId:'main', modelAlias:'local/k3', thinkingEffort:'high', time:Date.parse('2026-12-21T01:00:00Z') };
  fs.writeFileSync(wire, JSON.stringify(binding));
  const request = (time, alias) => fs.writeFileSync(path.join(root,'logs/kimi-code.log'),
    time + ' INFO  llm config  turnStep=0.1 provider=openai model=k3 modelAlias=' + alias + ' thinkingEffort=low systemPromptChars=20\n');
  request('2026-12-21T01:01:00Z','local/k3');
  assert.deepEqual(sessionModel('kimi',wire), {model:'local/k3', effort:'low'});
  request('2026-12-21T00:01:00Z','local/k3');
  assert.equal(sessionModel('kimi',wire).effort, 'high');
  request('2026-12-21T01:01:00Z','other/k3');
  assert.equal(sessionModel('kimi',wire).effort, 'high');
});

test('sessionModel reads actual model and effort from each client session file without guessing', () => {
  // Claude: latest non-sidechain non-synthetic assistant record; never borrows older effort.
  assert.deepEqual(sessionModel('claude', write([
    { type: 'assistant', message: { model: 'claude-opus-5-5' }, effort: 'medium' },
    { type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5' }, effort: 'low' },
    { type: 'assistant', message: { model: 'claude-opus-5-5' }, effort: 'high' },
    { type: 'assistant', message: { model: '<synthetic>' } },
  ])), { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(sessionModel('claude', write([
    { type: 'assistant', message: { model: 'claude-opus-5' }, effort: 'high' },
    { type: 'assistant', message: { model: 'claude-haiku-5-5' } },
  ])), { model: 'claude-haiku-5-5', effort: null });

  // Codex: latest turn_context payload.
  assert.deepEqual(sessionModel('codex', write([
    { type: 'turn_context', payload: { model: 'gpt-5.6-luna', effort: 'low' } },
    { type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'high' } },
  ])), { model: 'gpt-6.2-sol', effort: 'high' });
  assert.deepEqual(sessionModel('codex', write([
    { type: 'turn_context', payload: { model: 'gpt-6.1-sol', reasoning_effort: 'medium' } },
  ])), { model: 'gpt-6.1-sol', effort: 'medium' });

  // Antigravity: splits known effort suffix off PLANNER_RESPONSE model; skips .db files.
  assert.deepEqual(sessionModel('agy', write([
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-4-neon-medium' },
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'claude-sonnet-5-5-high' },
  ])), { model: 'claude-sonnet-5-5', effort: 'high' });
  assert.deepEqual(sessionModel('agy', write([
    { type: 'PLANNER_RESPONSE', source: 'MODEL', model: 'gemini-4-flash' },
  ])), { model: 'gemini-4-flash', effort: null });
  const dbFile = path.join(dir, 'empty.db');
  fs.writeFileSync(dbFile, 'SQLite format 3');
  assert.deepEqual(sessionModel('agy', dbFile), { model: null, effort: null });

  // Kimi: combines profile.bind/config.update/usage.record even across >256KB files.
  assert.deepEqual(sessionModel('kimi', write([
    { type: 'profile.bind', agentId: 'main', modelAlias: 'kimi-code/kimi-for-coding', thinkingEffort: 'high' },
    { type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: 'x'.repeat(300000) } } },
    { type: 'config.update', agentId: 'main', thinkingEffort: 'max' },
    { type: 'usage.record', model: 'kimi-code/k3' },
  ])), { model: 'kimi-code/k3', effort: 'max' });
  assert.deepEqual(sessionModel('kimi', write([
    { type: 'profile.bind', agentId: 'main', modelAlias: 'kimi-code/kimi-for-coding', thinkingEffort: 'high' },
    { type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: 'x'.repeat(300000) } } },
    { type: 'usage.record', model: 'kimi-code/kimi-for-coding' },
  ])), { model: 'kimi-code/kimi-for-coding', effort: 'high' });

  // Unsupported client or directory returns nulls safely.
  assert.deepEqual(sessionModel('dsh', dir), { model: null, effort: null });
  assert.deepEqual(sessionModel('claude', write([{ type: 'user', message: { content: 'hi' } }])), { model: null, effort: null });
});

test('经粘贴投进窗口的首句照样算用户说的话', () => {
  const file = write([{ type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' },
    message: { role: 'user', content: '\n\n<pasted_content id="ed65">\n【自动交接】续2\n</pasted_content id="ed65">\n' } }]);
  assert.deepEqual(talk('claude', file).flatMap((turn) => turn.asked.map((x) => x.text)), ['【自动交接】续2']);
});
