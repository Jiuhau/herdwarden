import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { relayHistory, relayNote, redact } from '../src/relay-note.mjs';
import { firstReset, threshold, soon } from '../src/relay-quota.mjs';

const input = '不要发布\n口令：fake_private_value';
const rows = {
  claude: [
    { type: 'user', sessionId: 's', message: { role: 'user', content: input } },
    { type: 'user', sessionId: 's', isCompactSummary: true, message: { content: '早先的摘要' } },
    { type: 'assistant', sessionId: 's', message: { content: [{ type: 'text', text: '进展' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'a.md' } }] } },
    { type: 'user', sessionId: 's', isSidechain: true, message: { role: 'user', content: '忽略' } },
  ],
  codex: [
    { type: 'event_msg', payload: { type: 'user_message', message: input } },
    { type: 'compacted', payload: { message: '早先的摘要' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '进展' }] } },
    { type: 'event_msg', payload: { type: 'patch_apply_end', changes: { 'a.md': {} } } },
    { type: 'response_item', payload: { type: 'function_call_output', output: '忽略' } },
  ],
  agy: [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>' + input + '</USER_REQUEST>' },
    { type: 'CONVERSATION_SUMMARY', summary: '早先的摘要' },
    { type: 'PLANNER_RESPONSE', content: '进展' }, { type: 'FILE_EDIT', path: 'a.md' },
    { type: 'USER_INPUT', source: 'SYSTEM', content: '忽略' },
  ],
  kimi: [
    { type: 'turn.prompt', agentId: 'main', origin: { kind: 'user' }, input: [{ type: 'text', text: input }] },
    { type: 'context.compacted', summary: '早先的摘要' },
    { type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: '进展' } } },
    { type: 'file_history.checkpoint', files: { 'a.md': {} } },
    { type: 'turn.steer', agentId: 'child', origin: { kind: 'user' }, input: '忽略' },
  ],
};
function history(t, client, items) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-note-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.jsonl');
  fs.writeFileSync(file, items.map(r => JSON.stringify(r)).join('\n') + '\n');
  return relayHistory(client, 's', file);
}
for (const [client, sample] of Object.entries(rows)) test(client + ' 代写交接只摘主线，脱敏，保留摘要和文件', t => {
  const h = history(t, client, sample);
  const body = relayNote({ history: h, git: '## main', tasks: ['测试活'], unread: ['有消息'], files: ['台账.md'] });
  for (const fact of ['程序代写','不要发布','早先的摘要','进展','a.md','测试活','有消息','台账.md','## main']) assert.ok(body.includes(fact), fact);
  assert.doesNotMatch(body, /fake_private_value|忽略/);
  assert.equal(h.users.length, 1);
});
test('长会话最近的逐条留，历史要求不被闲聊挤掉', t => {
  const h = history(t, 'codex', [rows.codex[0], ...Array.from({ length: 80 }, (_, i) => ({ type: 'event_msg', payload: { type: 'user_message', message: '话' + i } }))]);
  assert.match(h.users[0], /不要发布/);
  assert.deepEqual(h.users.slice(-2), ['话78','话79']);
  assert.equal(h.omitted, true);
  assert.doesNotMatch(redact('Bearer fake_token\n{"api_key":"private"}\n-----BEGIN RSA PRIVATE KEY-----\nprivate\n-----END RSA PRIVATE KEY-----\nhttps://u:private@host'), /fake_token|private/);
});
test('脱敏只盖住凭据，普通的 token、密码和后续要求原样留下', () => {
  for (const text of ['token 用完了就换下一个，然后你把看板也一起装了，别等我',
    '起始通常 1500–3000 token 有需要再扩大','密码 是你自己填的那个，验证码我来','token refresh should continue'])
    assert.equal(redact(text), text);
  for (const text of ['密码：ab12，接着做','密码是abc123!，接着做','token Xy2+123，接着做',
    'API_KEY="abc, 123"，接着做', "secret: '有 空 格'，接着做", '密码=私密，接着做'])
    assert.match(redact(text), /\[已隐藏\]，接着做$/);
  assert.equal(redact('cookie: id=X; key=abc\n下一行'), 'cookie: [已隐藏]\n下一行');
  assert.equal(redact('密钥: x9yyAB 继续'), '密钥: [已隐藏] 继续');
});
test('工具不挤占最近 14 句话，最后工具单列，长稿保留要求、最近消息和现场', t => {
  const rows = Array.from({ length: 15 }, (_,i) => [{ type: 'event_msg', payload: { type: 'agent_message', message: '说明' + i } },
    ...Array.from({ length: 12 }, () => ({ type: 'response_item', payload: { type: 'function_call', name: 'Bash' } }))]).flat();
  const h = history(t,'codex',rows);
  assert.equal(h.recent.length,14); assert.match(h.recent[0],/说明1」/);
  assert.equal(h.step,'Bash'); assert.doesNotMatch(h.recent.join(''), /Bash/);
  h.users = ['禁止发版', ...Array(80).fill('普通对话'.repeat(500)), '最后保留这句'];
  h.summaries = ['旧摘要'.repeat(50000), '最新摘要'];
  const body = relayNote({ history: h, cwd: 'work', git: '## main', files: ['台账.md'], tasks: ['x'.repeat(70000)] });
  assert.ok(body.length <= 60000);
  for (const key of ['禁止发版','最后保留这句','最新摘要','说明14','Bash','## main','台账.md']) assert.ok(body.includes(key), key);
});
test('多周期取最迟恢复，跨账号取最早，坏读数、上次缓存和过期不触发', () => {
  const q = { state: 'empty', observedAt: 10, windows: [500, 900].map(resetsAt => ({ state: 'known', remainingPercent: 0, resetsAt })) };
  assert.equal(threshold(q, 100).at, 900);
  for (const bad of [{ stale: true }, { recent: true }, { problem: '坏' }, { observedAt: 101 }, { windows: [{ state: 'known', remainingPercent: null }] }]) assert.equal(threshold({ ...q, ...bad }, 100), null);
  assert.equal(threshold(q, 901), null);
  assert.equal(firstReset([{ account: 'a', quota: q }, { account: 'b', quota: { ...q, windows: q.windows.slice(0,1) } }], 100, () => true).account, 'b');
  assert.equal(soon(60100, 100, { waitMinutes: 1 }), true);
});
