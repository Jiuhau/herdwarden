import '../test/guarded.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {blankSession} from './blank-session.mjs';
import {sandboxRegistry, putTranscript} from './agents-registry.fixture.mjs';
import {accountsOf, primaryAccount} from './agents-registry.mjs';
import {codexNamingPrompt} from './window-naming.mjs';

const ID = '11111111-2222-3333-4444-555555555555';
function fixture(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'blank-session-'));
  t.after(() => fs.rmSync(folder, {recursive: true, force: true}));
  const keys = ['USERPROFILE', 'AGENTS_REGISTRY_FILE'], before = keys.map(key => [key, process.env[key]]);
  const sandbox = sandboxRegistry(folder);
  process.env.USERPROFILE = folder;
  process.env.AGENTS_REGISTRY_FILE = sandbox.file;
  t.after(() => { for (const [key, value] of before) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const options = {env: {}, home: folder, alive: pid => pid === 4321};
  const check = (client, extra = {}) => blankSession({client, sessionId: ID}, {...options, ...extra});
  const pidFile = (home, pid = 4321, sessionId = ID) => {
    fs.mkdirSync(path.join(home, 'sessions'), {recursive: true});
    fs.writeFileSync(path.join(home, 'sessions', pid + '.json'), JSON.stringify({pid, sessionId}));
  };
  const record = (client, rows) => {
    const file = putTranscript(sandbox.homes, client, primaryAccount(client), ID);
    fs.writeFileSync(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n');
    return file;
  };
  return {folder, sandbox, check, pidFile, record, claudeHome: sandbox.homes[primaryAccount('claude')]};
}
const claudeUser = content => ({type: 'user', sessionId: ID, message: {role: 'user', content}});

test('Claude 没有会话记录时，只有开着的进程登记才算正面证据', t => {
  const f = fixture(t);
  assert.equal(f.check('claude'), 'unknown', '什么都查不到不算空窗');
  f.pidFile(f.claudeHome, 4321, 'other-session');
  assert.equal(f.check('claude'), 'unknown');
  f.pidFile(f.claudeHome);
  assert.equal(f.check('claude'), 'blank');
  assert.equal(f.check('claude', {alive: () => false}), 'unknown', '进程不在了');
});
test('Claude 没登记的账号目录不算数', t => {
  const f = fixture(t), outside = path.join(f.folder, 'not-registered');
  f.pidFile(outside);
  assert.equal(f.check('claude', {env: {CLAUDE_CONFIG_DIR: outside}}), 'unknown');
  const file = path.join(outside, 'projects', 'p', ID + '.jsonl');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, '');
  f.pidFile(f.claudeHome);
  assert.equal(f.check('claude', {env: {CLAUDE_CONFIG_DIR: outside}}), 'unknown');
});
test('Claude 有记录文件时看里面有没有输入和回复', t => {
  const f = fixture(t);
  const cases = [
    ['blank', [{type: 'system', subtype: 'local_command'}, {type: 'custom-title'}, {...claudeUser('提醒'), isMeta: true}]],
    ['bootstrap', [claudeUser(codexNamingPrompt('next')), {type: 'assistant', message: {role: 'assistant', content: []}}]],
    ['used', [claudeUser(codexNamingPrompt('next')), claudeUser('改一下')]],
    ['used', [claudeUser([{type: 'image'}])]],
    ['used', [claudeUser(codexNamingPrompt('next')), claudeUser([{type: 'image'}])]],
    ['used', [claudeUser(codexNamingPrompt('next')), claudeUser([{type: 'document'}])]],
    ['used', [{type: 'assistant', message: {role: 'assistant', content: []}}]],
    ['used', [{type: 'queue-operation', operation: 'enqueue', content: '排队的话'}]],
    ['unknown', [{type: 'some-new-row'}]],
    ['unknown', ['{broken']],
  ];
  for (const [expected, rows] of cases) {
    f.record('claude', rows);
    assert.equal(f.check('claude'), expected, JSON.stringify(rows));
  }
});
test('同名记录不止一个算不知道', t => {
  const f = fixture(t);
  f.record('claude', [{type: 'system'}]);
  const other = path.join(f.claudeHome, 'projects', 'second', ID + '.jsonl');
  fs.mkdirSync(path.dirname(other), {recursive: true});
  fs.writeFileSync(other, '');
  assert.equal(f.check('claude'), 'unknown');
  assert.ok(accountsOf('claude').length);
});
test('Kimi 有记录但只有启动注入才算从没对话过', t => {
  const f = fixture(t);
  assert.equal(f.check('kimi'), 'unknown');
  const injected = {type: 'context.append_message', message: {role: 'user', origin: {kind: 'injection'}, content: []}};
  const prompt = text => ({type: 'turn.prompt', origin: {kind: 'user'},
    input: [{type: 'text', text: '<hook_result hook_event="UserPromptSubmit">x</hook_result>'}, {type: 'text', text}]});
  f.record('kimi', [{type: 'metadata'}, {type: 'profile.bind'}, injected]);
  assert.equal(f.check('kimi'), 'blank');
  f.record('kimi', [{type: 'metadata'}, prompt(codexNamingPrompt('next')), {type: 'context.append_loop_event'}, {type: 'usage.record'}]);
  assert.equal(f.check('kimi'), 'bootstrap');
  f.record('kimi', [{type: 'metadata'}, prompt('帮我看看')]);
  assert.equal(f.check('kimi'), 'used');
  f.record('kimi', []);
  assert.equal(f.check('kimi'), 'unknown');
});
test('Codex 和 Antigravity 只认得出「只有命名首句」，查不到或空记录不当空窗', t => {
  const f = fixture(t);
  const user = text => ({type: 'response_item', payload: {type: 'message', role: 'user', content: [{type: 'input_text', text}]}});
  assert.equal(f.check('codex'), 'unknown');
  f.record('codex', [{type: 'session_meta'}]);
  assert.equal(f.check('codex'), 'unknown');
  f.record('codex', [{type: 'session_meta'}, user('# AGENTS.md instructions\n规则'), user(codexNamingPrompt('next')),
    {type: 'response_item', payload: {type: 'function_call'}}, {type: 'event_msg', payload: {type: 'task_complete'}}]);
  assert.equal(f.check('codex'), 'bootstrap');
  f.record('codex', [{type: 'session_meta'}, user(codexNamingPrompt('next')), user('接着做')]);
  assert.equal(f.check('codex'), 'used');
  const db = path.join(f.sandbox.homes[primaryAccount('agy')], 'antigravity-cli', 'conversations', ID + '.db');
  fs.mkdirSync(path.dirname(db), {recursive: true});
  fs.writeFileSync(db, 'x');
  assert.equal(f.check('agy'), 'unknown');
  f.record('agy', [{type: 'USER_INPUT', content: '<USER_REQUEST>\n' + codexNamingPrompt('next') + '\n</USER_REQUEST>'},
    {type: 'PLANNER_RESPONSE'}]);
  assert.equal(f.check('agy'), 'bootstrap');
});
