// 工作台后台任务：接管开窗和放回后台的先后，待处理里账号类事项不跟着任务类一起丢。调度和 Herdr 全是假的。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { test } from 'node:test';
import { Server } from '../app/server.mjs';
import { loadSettings } from '../app/settings.mjs';
import { SchedulerError, Tasks } from '../app/tasks.mjs';
import { REPO, sandbox } from './helpers.mjs';

const TASK = '11111111-2222-4333-8444-555555555555';

/** 停在某一步，测试说放行才往下走。 */
function gate() {
  let open, reached;
  const passed = new Promise((resolve) => { open = resolve; });
  const arrived = new Promise((resolve) => { reached = resolve; });
  return { open, arrived, pass: () => { reached(); return passed; } };
}

const settle = async () => { for (let i = 0; i < 20; i++) await turn(); };

async function workbench(t, { accounts = [], clients = [] } = {}) {
  const box = await sandbox(t);
  const registry = path.join(box.root, 'registry.json');
  fs.writeFileSync(registry, JSON.stringify({ clients, accounts }));
  const settings = { ...await loadSettings(box.env, path.join(REPO, 'console-plugin')), registry };
  const log = [], holds = {};
  let pane = false;
  const step = async (name) => {
    if (holds[name]) await holds[name].pass();
    log.push(name);
  };
  const tasks = new Tasks(settings, {
    herdr: async (args) => {
      const name = args.slice(0, 2).join(' ');
      await step(name);
      if (name === 'workspace list') return { workspaces: [{ workspace_id: 'w1', label: 'demo' }] };
      if (name === 'tab create') {
        pane = { pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: 'term1' };
        return { root_pane: { ...pane } };
      }
      if (name === 'pane get' && !pane) throw new SchedulerError('没有这个面板', 'pane_not_found');
      if (name === 'pane get') return { pane };
      if (name === 'pane read') return { read: { text: 'PS C:\\demo>' } };
      if (name === 'pane close') pane = false;
      if (name === 'pane list') return { panes: pane ? [pane] : [] };
      return {};
    },
  });
  t.after(() => tasks.close());
  tasks.call = async (op) => {
    await step(op);
    if (op === 'takeover') return { account: 'a1', sessionId: 's1', cwd: box.root, args: ['--resume', 's1'], line: 'resume s1', notes: [] };
    if (op === 'show') return { parent: 'main', name: '示例任务', account: 'a1', cwd: box.root, sessionId: 's1',
      runs: 1, status: { code: log.includes('takeover') ? 'taken-over' : 'running' } };
    if (op === 'takeover-release') return { id: TASK, sessionId: 's1', runs: 1, status: { code: 'stopped' } };
    return {};
  };
  return { tasks, log, holds, box };
}

const REGISTRY = { clients: [{ id: 'codex', label: 'Codex', capabilities: { homeEnv: 'CODEX_HOME' } }], accounts: [{ id: 'a1', client: 'codex', command: 'c1', home: 'x' }] };

// 放回后台一旦成了，调度就在后台接着跑这个会话，窗口那边绝不能再把同一个会话接起来。
for (const [when, stuck] of [['还在查任务', 'show'], ['还在找工作区', 'workspace list']]) {
  test(`接管开窗${when}时点放回后台：放回了就不再开窗接会话`, async (t) => {
    const { tasks, log, holds } = await workbench(t, REGISTRY);
    holds[stuck] = gate();
    await tasks.takeover({ task: TASK, open: true });
    await holds[stuck].arrived;
    assert.equal((await tasks.release({ task: TASK })).ok, true);
    holds[stuck].open();
    await tasks.opening;
    assert.ok(!log.includes('takeover'));
    assert.ok(!log.includes('agent start'), log.join(' → '));
    assert.ok(!log.includes('tab create'), log.join(' → '));
  });
}

test('接管等晚到的提示符，等待中能查状态，重复点击只起一个客户端', async t => {
  const { tasks, log, holds } = await workbench(t, REGISTRY);
  let clock = 0;
  holds.wait = gate();
  tasks.shell = { now: () => clock, wait: async ms => { await holds.wait.pass(); clock += ms; } };
  const herdr = tasks.herdr;
  tasks.herdr = async args => {
    if (args[1] === 'read' && clock < 20_000) return { read: { text: 'PowerShell 7.5.4' } };
    return herdr(args);
  };
  await tasks.takeover({ task: TASK, open: true });
  await settle();
  assert.equal(tasks.takeovers[TASK].state, 'opening');
  assert.ok(!log.includes('agent start'));
  assert.equal((await tasks.show({ task: TASK })).task.status.code, 'running');
  assert.ok(!log.includes('takeover'));
  await assert.rejects(tasks.takeover({ task: TASK, open: true }), /接管/);
  holds.wait.open();
  await tasks.opening;
  assert.ok(clock >= 20_000 && clock < 21_000);
  assert.equal(log.filter(x => x === 'agent start').length, 1);
  assert.equal(tasks.takeovers[TASK].state, 'open');
});

test('接管等满90秒后收掉空面板，放回后台，显示原因并可重试', async t => {
  const { tasks, log } = await workbench(t, REGISTRY);
  let clock = 0, ready = false;
  tasks.shell = { now: () => clock, wait: async ms => { clock += ms; } };
  const herdr = tasks.herdr;
  tasks.herdr = async args => args[1] === 'read' && !ready ? { read: { text: 'PowerShell 7.5.4' } } : herdr(args);
  await tasks.takeover({ task: TASK, open: true });
  await tasks.opening;
  assert.equal(clock, 90_000);
  assert.ok(!log.includes('agent start'));
  assert.ok(log.includes('pane close'));
  assert.ok(!log.includes('takeover') && !log.includes('takeover-release'));
  assert.match(tasks.takeovers[TASK].error, /90 秒/);
  assert.equal(tasks.takeovers[TASK].paneId, null);
  const call = tasks.call;
  tasks.call = async (...args) => args[0] === 'list' ? [{ id: TASK, status: { code: 'running' } }] : call(...args);
  const [row] = (await tasks.snapshot()).tasks;
  assert.match(row.takeoverError, /90 秒/);
  ready = true;
  await tasks.takeover({ task: TASK, open: true });
  await tasks.opening;
  assert.equal(tasks.takeovers[TASK].state, 'open');
  assert.equal(tasks.takeovers[TASK].error, '');
  assert.equal(log.filter(x => x === 'agent start').length, 1);
});

test('接管期间面板换了、消失或已有同会话时立即停止，绝不关闭替换后的面板', async t => {
  for (const mode of ['replaced', 'gone', 'duplicate']) {
    const { tasks, log } = await workbench(t, REGISTRY);
    let clock = 0;
    tasks.shell = { now: () => clock, wait: async ms => { clock += ms; } };
    const herdr = tasks.herdr;
    tasks.herdr = async args => {
      if (args[1] === 'read' && mode !== 'duplicate') return { read: { text: 'PowerShell 7.5.4' } };
      if (args[1] === 'list' && args[0] === 'pane') return { panes: [{ agent_session: { value: 's1' } }] };
      if (args[1] === 'get' && clock >= 1000) {
        if (mode === 'gone') throw new SchedulerError('没有这个面板', 'pane_not_found');
        return { pane: { ...(await herdr(args)).pane, terminal_id: 'different' } };
      }
      return herdr(args);
    };
    await tasks.takeover({ task: TASK, open: true });
    await tasks.opening;
    assert.ok(clock <= 1000);
    assert.ok(!log.includes('agent start'));
    assert.equal(log.includes('pane close'), mode === 'duplicate');
    assert.ok(!log.includes('takeover'));
  }
});

test('接管启动回复超时不重发，保留可能已接上的窗口', async t => {
  const { tasks, log } = await workbench(t, REGISTRY);
  const herdr = tasks.herdr;
  tasks.herdr = async args => {
    const result = await herdr(args);
    if (args[1] === 'start') throw new SchedulerError('超时', 'TIMEOUT');
    return result;
  };
  await tasks.takeover({ task: TASK, open: true });
  await tasks.opening;
  assert.equal(log.filter(x => x === 'agent start').length, 1);
  assert.ok(!log.includes('takeover-release') && !log.includes('pane close'));
  assert.match(tasks.takeovers[TASK].error, /启动结果未确认/);
});

test('提示符出现后启动明确失败，先核实空面板已收掉再放回后台', async t => {
  const { tasks, log } = await workbench(t, REGISTRY);
  const herdr = tasks.herdr;
  tasks.herdr = async args => {
    const result = await herdr(args);
    if (args[1] === 'start') throw new SchedulerError('客户端启动失败', 'agent_kind_unknown');
    return result;
  };
  await tasks.takeover({ task: TASK, open: true });
  await tasks.opening;
  assert.ok(log.indexOf('pane close') >= 0 && log.indexOf('pane close') < log.indexOf('takeover-release'));
  assert.ok(log.indexOf('resume') > log.indexOf('takeover-release'));
  assert.match(tasks.takeovers[TASK].error, /客户端启动失败/);
});

test('接管开窗正在建面板时点放回后台：等面板建好，回答窗口还开着', async (t) => {
  const { tasks, log, holds } = await workbench(t, REGISTRY);
  holds['tab create'] = gate();
  await tasks.takeover({ task: TASK, open: true });
  await holds['tab create'].arrived;
  const released = tasks.release({ task: TASK }).then(() => '放回了', (error) => error.message);
  await settle();
  assert.ok(!log.includes('takeover-release'), '面板建到一半不能放回：' + log.join(' → '));
  holds['tab create'].open();
  assert.match(await released, /请先关闭窗口再放回后台/);
  await tasks.opening;
  assert.ok(!log.includes('takeover-release'));
  assert.ok(log.includes('agent start'));
});

test('放回后台做到一半又点接管：不会被前一次收尾删掉记录', async (t) => {
  const { tasks, holds } = await workbench(t, REGISTRY);
  await tasks.takeover({ task: TASK });
  holds['takeover-release'] = gate();
  const released = tasks.release({ task: TASK });
  await holds['takeover-release'].arrived;
  const again = tasks.takeover({ task: TASK });
  await settle();
  holds['takeover-release'].open();
  await released;
  await again;
  assert.equal(tasks.takeovers[TASK]?.state, 'manual');
});

test('待处理：调度收件读不到时账号类事项照样列出，任务类沿用上一次并带原因', async (t) => {
  const { tasks } = await workbench(t, { clients: REGISTRY.clients, accounts: [{ id: 'a1', client: 'codex', command: 'c1', dispatch: 'auto' }] });
  const rows = { a1: { id: 'a1', login: { auth: 'out' } } };
  let broken = false;
  tasks.call = async (op) => {
    if (op === 'health') return { ok: true, paused: {} };
    if (op === 'list') return [];
    if (op === 'inbox') {
      if (broken) throw new SchedulerError('调度程序没有及时回应', 'TIMEOUT');
      return [{ id: 7, kind: 'note', task: TASK, name: '示例任务', summary: '看一下', at: 1 }];
    }
    return {};
  };
  const first = await tasks.pending(rows);
  const accountIds = first.items.filter((i) => i.id !== 'note:7').map((i) => i.id);
  assert.ok(accountIds.length, '假账号应该产生一条账号类待处理');
  assert.ok(!first.message);
  broken = true;
  const second = await tasks.pending(rows);
  assert.deepEqual(second.items.map((i) => i.id), first.items.map((i) => i.id));
  assert.match(second.message, /调度程序没有及时回应/);
});

// ---------- 接管记录从中控台目录搬到自己这边 ----------
const OTHER = '99999999-2222-4333-8444-555555555555';
async function records(t) {
  const box = await sandbox(t);
  const settings = await loadSettings(box.env, path.join(REPO, 'console-plugin'));
  const old = path.join(settings.consoleData, 'takeovers.json'), own = path.join(settings.stateDir, 'takeovers.json');
  /** 起一次接口：占到端口才算数，再读一遍记录。 */
  const start = async () => {
    const server = await new Server({ ...settings, port: 0 }, { collector: async () => ({}) }).start({ background: false });
    t.after(() => server.close());
    return server.tasks;
  };
  const lines = (tasks) => Object.fromEntries(Object.entries(tasks.takeovers).map(([id, item]) => [id, item.line]));
  return { settings, old, own, start, lines };
}
const OLD = JSON.stringify({ [TASK]: { state: 'manual', line: '旧的' } });

test('接管记录从中控台目录搬过来一次，旧文件留着，之后只读写自己的', async (t) => {
  const { old, own, start } = await records(t);
  assert.deepEqual((await start()).takeovers, {});
  assert.ok(!fs.existsSync(own)); // 没有旧的就不建
  fs.writeFileSync(old, OLD);
  const tasks = await start();
  assert.equal(tasks.takeovers[TASK].line, '旧的');
  tasks.forget(TASK);
  assert.equal(fs.readFileSync(old, 'utf8'), OLD);
  assert.deepEqual((await start()).takeovers, {}); // 搬过了，旧的不再搬回来
});

test('搬接管记录失败一次、期间又接管了别的任务：下次还是会把旧的搬齐', async (t) => {
  const { old, start, lines } = await records(t);
  fs.writeFileSync(old, OLD);
  const busy = () => { throw Object.assign(new Error('占用中'), { code: 'EBUSY' }); };
  const read = fs.readFileSync;
  const mocks = [t.mock.method(fs, 'copyFileSync', busy), t.mock.method(fs, 'readFileSync', (file, ...rest) => (file === old ? busy() : read(file, ...rest)))];
  const tasks = await start();
  tasks.set(OTHER, { state: 'manual', line: '新的' });
  for (const mock of mocks) mock.mock.restore();
  assert.deepEqual(lines(await start()), { [TASK]: '旧的', [OTHER]: '新的' });
});

test('自己这边的接管记录在、却一时读不出来：不当成空的，不重搬旧的，也不盖掉；读得到了再补上', async (t) => {
  const { old, own, start, lines } = await records(t);
  fs.writeFileSync(old, OLD);
  const first = await start();
  first.set(TASK, { state: 'manual', line: '接管后的' });
  const kept = fs.readFileSync(own, 'utf8'), read = fs.readFileSync, logs = [];
  let locked = true, tries = 0;
  const mocks = [t.mock.method(console, 'error', (...args) => logs.push(args.join(' '))), t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === own && locked) { tries++; throw Object.assign(new Error('占用中'), { code: 'EBUSY' }); }
    return read(file, ...rest);
  })];
  const tasks = await start();
  assert.ok(tries >= 3, '先重试');
  assert.deepEqual(lines(tasks), {}, '没把旧位置的搬过来');
  tasks.set(OTHER, { state: 'manual', line: '新的' });
  assert.equal(read(own, 'utf8'), kept, '没读到之前不写回去');
  assert.equal(logs.filter((line) => /takeovers 接管记录读不出来.*EBUSY/.test(line)).length, 1, '留一条记录，不刷屏');
  locked = false;
  tasks.sync();
  for (const mock of mocks) mock.mock.restore();
  assert.deepEqual(lines(tasks), { [TASK]: '接管后的', [OTHER]: '新的' });
  assert.deepEqual(lines(await start()), { [TASK]: '接管后的', [OTHER]: '新的' });
});

for (const [what, text] of [['空的', ''], ['半截的', '{"11111111-22']]) {
  test('自己这边的接管记录是' + what + '：照样从中控台目录搬', async (t) => {
    const { old, own, start, lines } = await records(t);
    fs.writeFileSync(old, OLD);
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, text);
    assert.deepEqual(lines(await start()), { [TASK]: '旧的' });
    assert.equal(JSON.parse(fs.readFileSync(own, 'utf8'))[TASK].line, '旧的');
  });
}

test('旧接口还占着端口时新接口不搬：旧接口之后记的也在', async (t) => {
  const { settings, old, own, start, lines } = await records(t);
  fs.writeFileSync(old, OLD);
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  t.after(() => holder.close());
  const late = new Server({ ...settings, port: holder.address().port }, { collector: async () => ({}) });
  t.after(() => late.close());
  await assert.rejects(late.start({ background: false }), { code: 'EADDRINUSE' });
  assert.ok(!fs.existsSync(own));
  fs.writeFileSync(old, JSON.stringify({ ...JSON.parse(OLD), [OTHER]: { state: 'manual', line: '后来的' } }));
  assert.deepEqual(lines(await start()), { [TASK]: '旧的', [OTHER]: '后来的' });
});

test('接管正在开窗时重启接口：窗口开成了，新接口看得到，存别的记录也不盖掉它', async (t) => {
  const { tasks, holds } = await workbench(t, REGISTRY);
  holds['tab create'] = gate();
  await tasks.takeover({ task: TASK, open: true });
  await holds['tab create'].arrived;
  tasks.close(); // 旧接口收到「停」，手上开到一半的窗口还会开完
  const next = new Tasks(tasks.settings, {});
  t.after(() => next.close());
  next.call = async (op) => (op === 'list' ? [{ id: TASK, status: { code: 'taken-over' } }] : { ok: true });
  assert.equal((await next.snapshot()).tasks[0].takeover.paneId, null);
  holds['tab create'].open();
  await tasks.opening;
  const seen = async () => (({ state, paneId }) => ({ state, paneId }))((await next.snapshot()).tasks[0].takeover);
  next.set(OTHER, { state: 'manual', line: '新的' });
  assert.deepEqual(await seen(), { state: 'open', paneId: 'w1:p1' });
  const saved = JSON.parse(fs.readFileSync(next.file, 'utf8'));
  assert.deepEqual([saved[TASK].paneId, saved[OTHER].line], ['w1:p1', '新的']);
});

test('任务带上难度的叫法，没填的给空值', async (t) => {
  const { tasks } = await workbench(t);
  tasks.call = async (op) => (op === 'list' ? [{ id: TASK, difficulty: 'hard', status: { code: 'done' } }, { id: 'old', status: { code: 'done' } }] : { ok: true });
  tasks.sync = () => {};
  assert.deepEqual((await tasks.snapshot()).tasks.map((x) => x.difficultyText), ['难', null]);
});

// ---------- 签收已关窗口的已结束任务未读提醒 ----------
test('签收：单任务签收只查全量未读收件并签收对应消息，没有未读时幂等返回 0', async (t) => {
  const { tasks } = await workbench(t);
  const calls = [];
  let unread = 2;
  tasks.windows = async () => ({ ok: true, source: 'live', payload: { items: [{ id: 'w1:p1', session: 'live-parent' }] } });
  tasks.call = async (op, args) => {
    calls.push([op, args]);
    if (op === 'show') return { id: TASK, parent: 'closed-parent', unread, status: { code: 'done' } };
    if (op === 'inbox') {
      assert.equal(args?.forUser, undefined);
      return [
        { id: 11, task: TASK, readAt: null, forUser: 0 },
        { id: 12, task: TASK, readAt: null, forUser: 1 },
        { id: 13, task: TASK, readAt: 100, forUser: 0 },
        { id: 14, task: OTHER, readAt: null, forUser: 0 },
      ];
    }
    if (op === 'ack') return { acked: args.ids.length };
    return {};
  };
  assert.deepEqual(await tasks.ack({ task: TASK }), { ok: true, count: 2 });
  assert.deepEqual(calls.find(([op]) => op === 'ack'), ['ack', { ids: [11, 12] }]);
  unread = 0;
  calls.length = 0;
  assert.deepEqual(await tasks.ack({ task: TASK }), { ok: true, count: 0 });
  assert.ok(!calls.some(([op]) => op === 'ack'));
});

test('签收：整组按 from 签收只消掉已结束任务，保留运行中和别的窗口的未读', async (t) => {
  const { tasks } = await workbench(t);
  const RUNNING = '22222222-2222-4333-8444-555555555555';
  const FAILED = '33333333-2222-4333-8444-555555555555';
  const acked = [];
  tasks.windows = async () => ({ ok: true, source: 'live', payload: { items: [{ id: 'w1:p1', session: 'live-parent' }] } });
  tasks.call = async (op, args) => {
    if (op === 'list') {
      return [
        { id: TASK, parent: 'gone', unread: 1, status: { code: 'done' } },
        { id: FAILED, parent: 'gone', unread: 1, status: { code: 'failed' } },
        { id: RUNNING, parent: 'gone', unread: 1, status: { code: 'running' } },
        { id: OTHER, parent: 'live-parent', unread: 1, status: { code: 'done' } },
      ];
    }
    if (op === 'inbox') {
      assert.equal(args?.forUser, undefined);
      return [
        { id: 1, task: TASK, readAt: null, forUser: 0 },
        { id: 2, task: FAILED, readAt: null, forUser: 0 },
        { id: 3, task: RUNNING, readAt: null, forUser: 0 },
        { id: 4, task: OTHER, readAt: null, forUser: 0 },
      ];
    }
    if (op === 'ack') { acked.push(...args.ids); return { acked: args.ids.length }; }
    return {};
  };
  assert.deepEqual(await tasks.ack({ from: 'gone' }), { ok: true, count: 2 });
  assert.deepEqual(acked, [1, 2]);
});

test('签收守卫：原窗口还在、读不到 live 清单、单任务未结束时均拒绝', async (t) => {
  const { tasks } = await workbench(t);
  let ackCalled = false;
  tasks.call = async (op) => {
    if (op === 'show') return { id: TASK, parent: 'live-parent', unread: 1, status: { code: 'done' } };
    if (op === 'ack') ackCalled = true;
    return {};
  };
  // 读不到 live 清单
  tasks.windows = async () => ({ ok: true, source: 'cache', payload: { items: [] } });
  await assert.rejects(tasks.ack({ task: TASK }), /无法读取窗口列表/);
  await assert.rejects(tasks.ack({ from: 'gone' }), /无法读取窗口列表/);
  tasks.windows = async () => null;
  await assert.rejects(tasks.ack({ from: 'gone' }), /无法读取窗口列表/);

  // 原窗口仍在
  tasks.windows = async () => ({ ok: true, source: 'live', payload: { items: [{ id: 'w1:p1', session: 'live-parent' }] } });
  await assert.rejects(tasks.ack({ task: TASK }), /原窗口仍打开/);
  await assert.rejects(tasks.ack({ from: 'live-parent' }), /原窗口仍打开/);

  // 单任务未结束（running/queued/permission/taken-over）
  for (const code of ['running', 'queued', 'permission', 'taken-over']) {
    tasks.call = async (op) => {
      if (op === 'show') return { id: TASK, parent: 'gone', unread: 1, status: { code } };
      if (op === 'ack') ackCalled = true;
      return {};
    };
    await assert.rejects(tasks.ack({ task: TASK }), /任务未结束/);
  }
  assert.equal(ackCalled, false);
});
