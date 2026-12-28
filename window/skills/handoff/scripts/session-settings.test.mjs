import '../../../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { nativeSessionSettings, handoffSettings } from './session-settings.mjs';

test('native settings come from the latest main session record, including older records behind a large tool result', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'session.jsonl');
  const read = (kind, ...records) => {
    fs.writeFileSync(file, [...records, {type:'tool_result', text:'x'.repeat(150000)}].map(r => JSON.stringify(r)).join('\n')+'\n');
    return nativeSessionSettings(kind, 'test-session', {file});
  };
  assert.deepEqual(read('codex', {type:'turn_context',payload:{model:'old',effort:'medium'}},
    {type:'turn_context',payload:{model:'gpt-6.2-sol',effort:'high'}}), {model:'gpt-6.2-sol',effort:'high'});
  assert.deepEqual(read('claude', {type:'api-request',querySource:'repl_main_thread',params:{model:'claude-opus-5-5',output_config:{effort:'max'}}},
    {type:'api-request',querySource:'subagent',params:{model:'other',output_config:{effort:'low'}}}), {model:'claude-opus-5-5',effort:'max',ctx:null});
  assert.deepEqual(read('kimi', {type:'profile.bind',agentId:'main',modelAlias:'kimi-code/kimi-for-coding',thinkingEffort:'high'},
    {type:'profile.bind',agentId:'child',modelAlias:'other',thinkingEffort:'low'}), {model:'kimi-code/kimi-for-coding',effort:'high'});
  const now = Date.now();
  fs.writeFileSync(path.join(dir,'ctx-test-session.json'), JSON.stringify({version:1, known:true, conversationId:'test-session',ts:now,model:'Gemini 4 Neon (High)',effort:'high',used:100}));
  assert.deepEqual(nativeSessionSettings('agy','test-session',{cache:dir,now}),{model:'Gemini 4 Neon (High)',effort:'high',ctx:100});
  assert.deepEqual(nativeSessionSettings('agy','test-session',{cache:dir,now:now+120001}),{});
});

test('actual session selection overrides a handoff recommendation and survives a same-client account change', () => {
  const actual = {model:'gpt-6.2-sol',effort:'high'};
  assert.deepEqual(handoffSettings('codex','codex',actual,{fallbackEffort:'medium'}),actual);
  assert.deepEqual(handoffSettings('codex','codex',{model:'gpt-6.2-sol',effort:'minimal'}),{model:'gpt-6.2-sol',effort:'minimal'});
  assert.deepEqual(handoffSettings('codex','codex',actual,{model:'gpt-6.3-astra',effort:'medium'}),{model:'gpt-6.3-astra',effort:'medium'});
  assert.deepEqual(handoffSettings('codex','claude',{model:'gpt-6.2-sol',effort:'ultra'}),{model:null,effort:'max'});
  assert.deepEqual(handoffSettings('claude','agy',{model:'opus',effort:'high'},{model:'gemini-4-neon-medium'}),{model:'gemini-4-neon-medium',effort:'medium'});
  assert.deepEqual(handoffSettings('codex','codex',{}, {fallbackEffort:'medium'}),{model:null,effort:'medium'});
});
