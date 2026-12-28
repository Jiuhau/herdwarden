import '../../../test/guarded.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyEmptyComposer } from '../../../../src/agents/agy-screen.mjs';
import { agyHandoffDelivery } from './agy-handoff.mjs';
import { stripTerminalReplyNoise, windowNameCommand } from '../../../bin/window-naming.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listAgyCatalog, resolveAgyModel } from './agy_model.mjs';

const empty = '────────────────\n>\n────────────────\nGemini 4 Neon（high）';
const to = { paneId: 'w1:p2', tabId: 'w1:t1', workspaceId: 'w1', terminalId: 'term-agy', client: 'agy', sessionId: 'agy-fixture' };
const name = '续2·交接';
const text = '【自动交接】正文';
const input = content => ({ type: 'USER_INPUT', status: 'DONE', content });
const boot = input('只做启动命名。请运行 ' + windowNameCommand(name) + '。不要读取任务，不要执行其它操作，简短回复命名结果后停下。');
function fixture({ submit = () => {}, state = () => 'idle', combined = false, initial = boot } = {}) {
  let reads = 0, ms = 0, sends = 0;
  const log = combined ? [] : [initial, { type: 'PLANNER_RESPONSE', status: 'DONE' }];
  const run = agyHandoffDelivery({ to, name, combined, check() {}, clock: () => ms, wait: async n => { ms += n; },
    read: () => log,
    herdr: (group, command, pane, ...args) => {
      assert.equal(group, 'agent');
      assert.equal(pane, to.paneId);
      if (command === 'get') return { result: { agent: {
        pane_id: to.paneId, tab_id: to.tabId, workspace_id: to.workspaceId, terminal_id: to.terminalId, agent: 'agy',
        agent_session: { kind: 'id', source: 'herdr:antigravity_cli', agent: 'agy', value: to.sessionId },
        state_change_seq: 20, agent_status: state(++reads), interactive_ready: true, focused: false,
      } } };
      if (command === 'read') return empty;
      assert.equal(command, 'prompt');
      assert.deepEqual(args, [text]);
      sends++;
      submit(log);
    },
  });
  return { run: () => run.submit(text, { readyMs: 2000, receiptMs: 1500 }), sends: () => sends };
}

test('只剥离开头的已知终端应答，保留正文和普通数字', () => {
  const body = text + '26;2$y';
  for (const reply of ['\x1b[?2026;2$y', '[?2026;2$y', '2026;2$y', '26;2$y', '\x1b[4;8R', '\x1b[?1;2c']) {
    assert.equal(stripTerminalReplyNoise(reply + body), body);
  }
  for (const prefix of ['用户', ' ', '12;2$y', '26;1$y', '26;2$', '4;8R', '1;2c', '\x1b[?2026$p']) {
    assert.equal(stripTerminalReplyNoise(prefix + body), prefix + body);
  }
});

test('独立命名和合并首句只接受剥离应答后完全一致的输入', async () => {
  for (const combined of [false, true]) {
    const initial = input('26;2$y' + boot.content);
    const f = fixture({ combined, initial, submit: log => log.push(input('[?2026;2$y' + text)) });
    await f.run();
    const bad = fixture({ combined, initial, submit: log => log.push(input('26;2$y用户' + text)) });
    await assert.rejects(bad.run(), /不同或多条/);
  }
  const bad = fixture({ initial: input('26;2$y' + boot.content + '用户') });
  await assert.rejects(bad.run(), /启动命名不符/);
  assert.equal(bad.sends(), 0);
});

test('the active agy composer must be empty, not an old prompt or a draft', () => {
  assert.equal(agyEmptyComposer(empty), true);
  assert.equal(agyEmptyComposer(empty + '\n────────────────\n> draft\n────────────────\nGemini 4 Neon'), false);
  assert.equal(agyEmptyComposer('>\nGemini 4 Neon'), false);
});

test('wait until the naming turn is idle, then accept only the exact native input', async () => {
  const f = fixture({ state: reads => reads <= 2 ? 'working' : 'idle', submit: log => log.push(input(text)) });
  await f.run();
  assert.equal(f.sends(), 1);
});

test('a write error with an exact native receipt still counts as a single delivery', async () => {
  const f = fixture({ submit: log => { log.push(input(text)); throw Error('ambiguous write'); } });
  await f.run();
  assert.equal(f.sends(), 1);
});

test('no native receipt or a partial input never causes an automatic second submission', async () => {
  for (const [submit, pattern] of [[() => {}, /未核到原生回执/], [log => log.push(input(text.slice(0, -1))), /不同或多条/]]) {
    const f = fixture({ submit });
    await assert.rejects(f.run(), pattern);
    assert.equal(f.sends(), 1);
  }
});

test('native model display labels select their exact catalog ID, including non-slug labels',()=>{
  const catalog=[['gemini-pro-orchestrator-neon','Orchestrator (Neon)'],
    ['gemini-pro-orchestrator','Orchestrator (Carbon)'],['gemini-4-neon-medium','Gemini 4 Neon (Medium)']];
  assert.deepEqual(resolveAgyModel('Orchestrator (Neon)',null,{catalog}).args,['--model','gemini-pro-orchestrator-neon']);
  assert.deepEqual(resolveAgyModel('Gemini 4 Neon (Medium)',null,{catalog}).args,['--model','gemini-4-neon','--effort','medium']);
  assert.throws(()=>resolveAgyModel('unknown',null,{catalog}),/不认模型/);
  assert.throws(()=>resolveAgyModel('Orchestrator (Neon)',null,{catalog:[...catalog,['another','Orchestrator (Neon)']]}),/不唯一/);
});

test('命名那句补投过一次的续窗照样能投；换了别的话还是不投', async () => {
  for (const [extra, ok] of [[boot, true], [input('随便说一句'), false]]) {
    const log = [boot, { type: 'PLANNER_RESPONSE', status: 'DONE' }, extra, { type: 'PLANNER_RESPONSE', status: 'DONE' }];
    const f = agyHandoffDelivery({ to, name, check() {}, read: () => log, herdr: (_, command) => (command === 'read' ? empty : { result: { agent: { pane_id: to.paneId, tab_id: to.tabId, workspace_id: to.workspaceId,
      terminal_id: to.terminalId, agent: 'agy', agent_session: { kind: 'id', source: 'herdr:antigravity_cli', agent: 'agy', value: to.sessionId }, agent_status: 'idle', interactive_ready: true, focused: false } } }) });
    if (ok) { f.ready(); assert.deepEqual(f.history().messages, []); } else assert.throws(() => f.ready(), /已有后续输入/);
  }
});

test('目录缓存按账号隔离，过期、缺型号、损坏都重查，失败不使用过期值', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let calls=0, ms=1000;
  const read=(id,requested='model')=>listAgyCatalog([id],{requested,cacheDir:()=>dir,now:()=>ms,
    run:()=>({status:++calls===6 ? 1 : 0,stdout:'model-high'})});
  read('a');read('a');assert.equal(calls,1);
  read('b');assert.equal(calls,2);
  read('a','other');assert.equal(calls,3);
  ms+=46*60_000;read('a');assert.equal(calls,4);
  for (const file of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir,file),'{');
  read('a');assert.equal(calls,5);
  ms+=46*60_000;assert.throws(()=>read('a'),/读不到模型列表/);
});

test('缺后台快照提示手动关，只有本轮结束后的空闲快照放行', async t => {
  const { default: agy } = await import('../../../../src/agents/agy-window.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quiet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ts = Date.now(), sessionId = 'fixture';
  const check = () => agy.quiet({ cacheDir: () => dir, sessionId, since: ts - 1, turnAt: ts });
  assert.match(check(), /缺少 agy 状态栏数据，旧窗要手动关/);
  const file = path.join(dir, 'runtime-fixture.json');
  const snap = { version: 1, sessionId, conversationId: sessionId, ts, known: true, backgroundIdle: true,
    taskCount: 0, runningSubagents: 0, agentState: 'idle' };
  for (const bad of [{ ts: ts - 1 }, { runningSubagents: 1 }, { taskCount: 1 }, { agentState: 'working' }]) {
    fs.writeFileSync(file, JSON.stringify({ ...snap, ...bad }));
    assert.equal(check(), false);
  }
  fs.writeFileSync(file, JSON.stringify(snap));
  assert.equal(check(), true);
});
