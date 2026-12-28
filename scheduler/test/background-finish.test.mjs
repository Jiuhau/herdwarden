import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv, until, alive } from './env.mjs';
import { agentOf } from '../../src/agents/index.mjs';
import { createTools } from '../mcp.mjs';
import { Scheduler } from '../lib/core.mjs';

let e, s, offset = 0, n = 0;
before(async () => {
  e = await makeEnv({ tickMs: 300, subagentStallMs: 3600000, cleanupRetryMs: 400 });
  s = await new Scheduler(e.settings, { now: () => Date.now() + offset }).start();
}, { timeout: 90000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });
afterEach(async () => {
  for (const run of s.store.openRuns()) await s.stopTask({ task: run.task });
  offset = 0;
});

const status = task => s.detail({ task }).status;
const notices = task => s.inbox({ all: true }).filter(i => i.task === task && i.kind === 'background');
const advance = async ms => {
  offset += ms;
  await s.tick();
  await s.tick();
};
async function go(extra = '') {
  const task = (await s.dispatch({ requestId: 'bg-' + ++n, parent: 'main', parentClient: 'claude', name: '任务' + n, category: 'general',
    prompt: 'BG-FINISH ' + extra, cwd: e.work, client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试' })).id;
  const agent = s.store.task(task).agent_id;
  await until(() => s.store.openRun(task)?.terminal, 20000, '结束信号');
  const snap = await s.engine.snapshot(agent);
  assert.equal(snap.backgroundWork?.count, 1);
  assert.equal(snap.activeTurn, null);
  await s.tick();
  if (!extra.includes('BG-SUB')) await until(() => status(task).background, 4000, '识别后台命令');
  return { task, agent, pid: e.calls('c-one').findLast(c => c.child).child };
}

test('cd4982ba 常驻服务在跑，续接过宽限期后清掉服务，下一轮知道命令', async () => {
  const { task, pid } = await go('BG-CONTINUE');
  assert.ok(alive(pid));
  assert.match(e.calls('c-one').findLast(c => c.user).user, /交最后结果或写续接之前，先停掉自己起的后台服务和命令；真在等结果的除外/);
  await advance(20000);
  assert.ok(alive(pid));
  assert.equal(s.detail({ task }).runs, 1);
  await advance(11000);
  await until(() => s.result({ task }).reason === 'done', 8000, '自动续接');
  assert.equal(alive(pid), false);
  assert.match(e.calls('c-one').findLast(c => c.user).user, /续接说明：[\s\S]*dev-server/);
  assert.equal(s.detail({ task }).runs, 2);
});

test('d3a7d866 超时转后台，十分钟只提醒一次，主窗收下原报告并清进程', async () => {
  const { task, pid } = await go();
  await advance(590000);
  assert.equal(notices(task).length, 0);
  assert.ok(alive(pid));
  await advance(11000);
  await until(() => notices(task).length, 4000, '后台提醒');
  const [notice] = notices(task);
  assert.match(notice?.summary ?? '', /run-tests[\s\S]*10 分钟[\s\S]*报告已写完/);
  assert.match(status(task).label, /话说完了，还挂着后台命令/);
  assert.equal(s.detail({ task }).backgroundNotice, notice.summary);
  assert.equal(s.list().find(t => t.id === task).status.label, status(task).label);
  await advance(610000);
  assert.equal(notices(task).length, 1);
  assert.ok(alive(pid));
  await assert.rejects(s.collectResult({ task, notice: notice.id, by: 'other' }), { code: 'OWNER' });
  const tools = createTools({ settings: e.settings, env: {}, identify: async () => ({ sessionId: 'main' }),
    call: async (op, args) => op === 'whose' ? {} : op === 'result' ? s.result(args) : s.collectResult(args) });
  assert.equal((await tools.result({ task, notice: notice.id })).status, '做完');
  assert.equal(s.result({ task }).text, '报告已写完');
  assert.equal(status(task).code, 'done');
  assert.equal(alive(pid), false);
  assert.deepEqual(await s.engine.host.taskProcesses(task), []);
});

test('等测试跑完，禁止收中间话，命令退后自动醒来并交回新结果', async () => {
  const { task, pid } = await go('BG-WAIT');
  await advance(601000);
  await until(() => notices(task).length);
  assert.equal(status(task).background.collectable, false);
  await assert.rejects(s.collectResult({ task, notice: notices(task)[0].id, by: 'main' }), { code: 'STALE' });
  assert.ok(alive(pid));
  await until(() => s.result({ task }).reason, 12000, '新回复');
  assert.equal(s.result({ task }).text, '测试跑完，已核对');
  assert.equal(s.inbox({ parent: 'main' }).some(i => i.task === task && i.kind === 'background'), false);
});

test('后台服务和子代理同时在跑，续接不能抢先清进程', async () => {
  const { task, pid } = await go('BG-CONTINUE BG-SUB');
  await advance(610000);
  assert.equal(status(task).background, undefined);
  assert.equal(s.detail({ task }).runs, 1);
  assert.ok(alive(pid));
  assert.deepEqual(notices(task), []);
});

for (const [name, patch] of [
  ['授权', { pendingPermissions: [{ id: 'ask', kind: 'question' }] }],
  ['排队消息', { nextTurnPending: true }],
  ['新一轮', { activeTurn: { turnId: 'another' } }],
  ['等待代理交回', { waitingOn: 2 }],
  ['后台命令数量对不上', { backgroundWork: { count: 2 } }],
]) {
  test(name + '在最后一次核对时到达，旧提醒失效', async () => {
    const { task, pid } = await go();
    await advance(610000);
    await until(() => notices(task).length);
    const notice = notices(task)[0].id, snapshot = s.engine.snapshot;
    let calls = 0;
    s.engine.snapshot = async id => ({ ...await snapshot(id), ...(++calls >= 2 ? patch : {}) });
    try {
      await assert.rejects(s.collectResult({ task, notice, by: 'main' }), { code: 'STALE' });
      assert.ok(alive(pid));
      assert.equal(s.result({ task }).reason, null);
      assert.equal(status(task).background, undefined);
    } finally { s.engine.snapshot = snapshot; }
  });
}

test('新动静撤提醒，再安静十分钟才提醒，旧编号收不了', async () => {
  const { task, agent, pid } = await go();
  await advance(610000);
  await until(() => notices(task).length);
  const notice = notices(task)[0].id;
  s.engine.emit('stream', agent, { type: 'timeline' });
  await until(() => status(task).background);
  await advance(590000);
  assert.equal(notices(task).length, 1);
  await advance(11000);
  await until(() => notices(task).length === 2);
  assert.ok(notices(task)[0].readAt);
  await assert.rejects(s.collectResult({ task, notice, by: 'main' }), { code: 'STALE' });
  assert.ok(alive(pid));
});

test('只有文件，不能自动续接', async () => {
  const { task, pid } = await go();
  fs.writeFileSync(s.store.task(task).handoff, '还差验证\n【续接】');
  await advance(31000);
  await advance(31000);
  assert.ok(alive(pid));
  assert.equal(s.detail({ task }).runs, 1);
  const snapshot = s.engine.snapshot;
  s.engine.snapshot = async id => ({ ...await snapshot(id), waitingOn: 0, backgroundWork: { count: 1, runningCount: 0 } });
  try {
    await until(() => status(task).label.includes('已退出'));
    await advance(31000);
    await until(() => s.result({ task }).reason);
    assert.equal(s.result({ task }).reason, 'unclear');
    assert.equal(s.detail({ task }).runs, 1);
  } finally { s.engine.snapshot = snapshot; }
});

test('Codex 只认有回执的终端，按编号销账。两家 ACP 无此能力', () => {
  const file = path.join(e.root, 'fake-rollout.jsonl');
  const call = (name, id, args, output) => [
    { timestamp: '2026-12-26T04:55:00Z', type: 'response_item', payload: { type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: id, output } },
  ];
  const rows = [
    ...call('exec_command', 'a', { cmd: 'serve' }, 'Process running with session ID 11'),
    ...call('exec_command', 'b', { cmd: 'test' }, 'Process running with session ID 12'),
    ...call('write_stdin', 'c', { session_id: 12 }, 'Process exited with code 0'),
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '已交付' } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n'));
  const data = agentOf('codex').background.commands(file);
  assert.equal(data.text, '已交付');
  assert.deepEqual(data.running.map(c => [c.id, c.command]), [['11', 'serve']]);
  for (const client of ['kimi', 'agy']) assert.equal(agentOf(client).background.commands, undefined);
});

test('等结果优先于续接，先到的退出消息也不能让调度收下中间话', async () => {
  const { task, agent, pid } = await go('BG-CONTINUE BG-WAIT');
  await advance(31000);
  assert.ok(alive(pid));
  const snapshot = s.engine.snapshot;
  s.engine.emit('stream', agent, { type: 'timeline' });
  s.engine.snapshot = async id => ({ ...await snapshot(id), waitingOn: 0, backgroundWork: undefined });
  try {
    await until(() => status(task).label.includes('已退出'));
    await advance(610000);
    assert.ok(alive(pid));
    assert.equal(s.result({ task }).reason, null);
    assert.equal(s.detail({ task }).runs, 1);
  } finally { s.engine.snapshot = snapshot; }
  await until(() => s.result({ task }).reason, 12000);
  assert.equal(s.result({ task }).text, '测试跑完，已核对');
});

test('提醒后客户端记录出现排队消息，禁止收下旧结果', async () => {
  const { task, pid } = await go();
  await advance(610000);
  await until(() => notices(task).length);
  const file = path.join(e.root, 'home', 'c-one', 'projects', 'fake', s.store.session(task) + '.jsonl');
  fs.appendFileSync(file, JSON.stringify({ type: 'queue-operation', sessionId: s.store.session(task), operation: 'enqueue' }) + '\n');
  await assert.rejects(s.collectResult({ task, notice: notices(task)[0].id, by: 'main' }), { code: 'STALE' });
  assert.ok(alive(pid));
});

test('清进程失败时保留原报告和占用，巡检清干净后才记做完', async () => {
  const { task, pid } = await go();
  await advance(610000);
  await until(() => notices(task).length);
  const kill = s.engine.host.killTask;
  s.engine.host.killTask = async () => { throw new Error('假清理失败'); };
  try {
    await assert.rejects(s.collectResult({ task, notice: notices(task)[0].id, by: 'main' }), { code: 'ALIVE' });
    assert.ok(alive(pid));
    assert.equal(status(task).code, 'unverified');
    assert.equal(s.result({ task }).reason, null);
  } finally { s.engine.host.killTask = kill; }
  await until(() => s.result({ task }).reason, 10000);
  assert.equal(s.result({ task }).reason, 'done');
  assert.equal(s.result({ task }).text, '报告已写完');
  assert.equal(alive(pid), false);
});
