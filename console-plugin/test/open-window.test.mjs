import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWindow, pickWorkspace } from '../window/open-window.mjs';

const spaces = [{ workspace_id: 'w1', label: 'demo-game', focused: true }, { workspace_id: 'w4', label: 'scratch', focused: false }];
const job = { account: 'team-claude', name: '添加Agent·再加一个', text: '要求', cwd: 'C:/scratch' };

// A pretend Herdr: no real window is opened by these tests.
function fake(x = {}) {
  const calls = [], sent = [], trusted = [];
  const item = { id: 'team-claude', client: 'claude', launcher: 'C:/claude', dispatch: 'named', args: [], ...x.item };
  return { calls, sent, trusted, deps: {
    herdr: (...a) => {
      calls.push(a);
      if (a[0] === 'workspace') return { result: { workspaces: spaces } };
      if (a[0] === 'tab') return { result: { root_pane: { pane_id: 'w4:p9' } } };
      return { result: { agent: {} } };
    },
    accountOf: (id) => (id === item.id ? item : null), accountEnv: () => ({ CLAUDE_CONFIG_DIR: 'C:/v' }),
    getHerdrPane: () => ({ paneId: 'w4:p9', workspaceId: x.workspace ?? 'w4' }),
    startNamedWindow: async (o) => { o.start(['-n', o.name]); if (x.startFails) throw Error('没起来'); return { paneId: 'w4:p9' }; },
    submitDispatchedPrompt: (o) => { if (x.sendFails) throw Error('没送到'); sent.push(o.text); },
    agyArgs: (i) => [...i.args, '--model', 'gemini'], trust: (i, cwd) => trusted.push([i.id, cwd]),
  } };
}

test('opens in the folder\'s own workspace, as the chosen account, and delivers once', async () => {
  const f = fake();
  assert.deepEqual(await openWindow(job, f.deps), { paneId: 'w4:p9' });
  const tab = f.calls.find((c) => c[0] === 'tab');
  assert.equal(tab[tab.indexOf('--workspace') + 1], 'w4');
  for (const want of ['CLAUDE_CONFIG_DIR=C:/v', 'AI_POOL_ACCOUNT=team-claude', 'CLAUDE_CODE_SESSION_ID=', 'AGENT_TASK_ID=', 'DISPATCH_ROLE=', 'SSH_CONNECTION=']) assert.ok(tab.includes(want), want);
  const start = f.calls.find((c) => c[1] === 'start');
  assert.deepEqual(start.slice(start.indexOf('--') + 1), ['-n', job.name]);
  assert.deepEqual([f.sent, f.trusted], [['要求'], [['team-claude', 'C:/scratch']]]);
});

test('a second agy account keeps its own switches', async () => {
  const f = fake({ item: { client: 'agy', args: ['--gemini_dir=C:\\bd'] } });
  await openWindow(job, f.deps);
  const start = f.calls.find((c) => c[1] === 'start');
  assert.ok(start.includes('--gemini_dir=C:\\bd') && start.includes('gemini'));
  const down = fake({ item: { client: 'agy' } });
  down.deps.agyArgs = () => { throw Error('没登录'); };
  await assert.rejects(openWindow(job, down.deps), /没登录/);
  assert.equal(down.calls.length, 0); // no empty window left behind
});

test('a failure says which window it left behind, and never sends twice', async () => {
  for (const x of [{ startFails: true }, { sendFails: true }, { workspace: 'w1' }]) {
    const f = fake(x);
    await assert.rejects(openWindow(job, f.deps), (e) => e.paneId === 'w4:p9');
    assert.equal(f.sent.length, 0);
  }
  const missing = fake({ item: { launcher: '', dispatch: 'off' } });
  await assert.rejects(openWindow(job, missing.deps), /启动入口/);
  assert.equal(missing.calls.length, 0);
});

test('dispatch off still opens and delivers manually', async () => {
  const off = fake({ item: { dispatch: 'off' } });
  assert.deepEqual(await openWindow(job, off.deps), { paneId: 'w4:p9' });
  assert.deepEqual(off.sent, [job.text]);
});

test('workspace falls back to the one in view', () => {
  assert.equal(pickWorkspace(spaces, 'C:/elsewhere'), 'w1');
  assert.throws(() => pickWorkspace([], 'C:/x'), /没有工作区/);
});
