// 独立窗口（约定了回传、没有台账行）的活，什么时候还算没交接。真的回报登记、假 Herdr、临时目录。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInspector, paneList, settledTask } from './inspect.mjs';
import { POLICY } from './close.mjs';
import { createReportStore } from '../hooks/dispatch-reports.mjs';

const win = (n) => ({ paneId: 'w1:p' + n, terminalId: 't' + n, workspaceId: 'w1', tabId: 'w1:t' + n, client: 'codex', sessionId: 'sess' + n });
const raw = (x) => ({ pane_id: x.paneId, workspace_id: x.workspaceId, tab_id: x.tabId, terminal_id: x.terminalId, agent: 'codex',
  agent_session: { agent: 'codex', source: 'herdr:codex', kind: 'id', value: x.sessionId }, agent_status: 'idle', focused: false });
const owner = win(1), child = win(2);

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'independent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createReportStore({ root: path.join(root, 'store'), resolveHandoff: (w) => w });
  const f = { store, panes: [raw(owner), raw(child)], lists: 0, listFails: false };
  const herdr = (what, verb) => {
    if (what === 'pane' && verb === 'process-info') return { result: {} };
    assert.deepEqual([what, verb], ['pane', 'list']);
    f.lists++;
    if (f.listFails) throw Error('连不上');
    return { result: { panes: f.panes } };
  };
  f.task = (name, { temporary = false, reporter = child, report, taken = false } = {}) => {
    const dir = path.join(root, name), task = path.join(dir, '任务.md');
    fs.mkdirSync(dir);
    fs.writeFileSync(task, name);
    fs.writeFileSync(path.join(dir, '启动状态.json'), JSON.stringify({ task, independent: true, ...(temporary && { temporary }) }));
    store.prepareReturn(task, owner, reporter);
    if (report) {
      const file = path.join(dir, '回报.md');
      fs.writeFileSync(file, '结果');
      store.publish(task, { caller: { ...reporter, verified: true }, toPane: owner.paneId, from: name, file, summary: '摘要', disposition: report, probe: () => 'live' });
      if (taken) assert.equal(store.take({ actor: { ...owner, verified: true }, probe: () => 'live', task, channel: 'test' }).length, 1);
    }
    return task;
  };
  f.owed = (policy = POLICY.self) => createInspector({ herdr, store, tasks: () => ({ ok: true, value: [] }), processes: () => ({ roots: [], workloads: [] }) })
    .work(owner, raw(owner), policy).risks;
  f.settled = (task) => settledTask(store, store.binding(task), owner, paneList(herdr));
  f.close = () => { f.panes = f.panes.filter((p) => p.pane_id !== child.paneId); };
  return f;
}

test('本窗开的临时窗口已经关了：交过的、没交过的都不再拦', (t) => {
  const f = setup(t);
  f.task('交过', { temporary: true, report: 'done', taken: true });
  for (const name of ['没交一', '没交二', '没交三']) f.task(name, { temporary: true });
  f.close();
  assert.deepEqual(f.owed(), []);
  assert.equal(f.lists, 1, '几个窗口在不在，只拿一次面板清单');
});

test('结果交了也取走了：窗口还开着也不拦，不用问它在不在', (t) => {
  const f = setup(t);
  f.task('续窗', { report: 'done', taken: true });
  for (const policy of [POLICY.self, POLICY.named, POLICY.temporary, POLICY.takeover]) assert.deepEqual(f.owed(policy), []);
  assert.equal(f.lists, 0);
});

test('面板里已经换成别的窗口，也算临时窗口不在了', (t) => {
  const f = setup(t);
  f.task('换了人', { temporary: true });
  f.panes = [raw(owner), raw({ ...win(9), paneId: child.paneId })];
  assert.deepEqual(f.owed(), []);
});

test('接管清任务用同一套判断', (t) => {
  const f = setup(t);
  const taken = f.task('取走了', { report: 'done', taken: true }), temp = f.task('临时', { temporary: true }), kept = f.task('用户的窗口');
  assert.deepEqual([taken, temp, kept].map(f.settled), [true, false, false]);
  f.close();
  assert.deepEqual([taken, temp, kept].map(f.settled), [true, true, false]);
});

const blocked = (f, pattern) => {
  const risks = f.owed();
  assert.deepEqual(risks.map((r) => r.kind), ['unreported']);
  assert.match(risks[0].text, pattern);
};

test('交了 done 没签收：照拦，临时窗口关了也一样', (t) => {
  const f = setup(t);
  f.task('没取', { temporary: true, report: 'done' });
  f.close();
  blocked(f, /结果交了还没取/);
});

test('最后一次是 wait：取没取走都照拦', (t) => {
  for (const [taken, pattern] of [[false, /提了问题，还没取/], [true, /在等拍板，还没交最终结果/]]) {
    const f = setup(t);
    f.task('提问', { temporary: true, report: 'wait', taken });
    f.close();
    blocked(f, pattern);
  }
});

test('不是临时窗口、约定了回传、还没交：照拦，窗口不在了也一样', (t) => {
  const f = setup(t);
  f.task('用户的窗口');
  blocked(f, /还在等它交结果/);
  f.close();
  blocked(f, /还在等它交结果/);
});

test('临时窗口还开着、或核实不了在不在：照拦', (t) => {
  const cases = {
    还开着: () => {},
    清单读不到: (f) => { f.close(); f.listFails = true; },
    清单是空的: (f) => { f.panes = []; },
    // Herdr 重启后终端号会变，挪面板会换面板号：会话还在就是还开着
    换了终端号: (f) => { f.panes = [raw(owner), raw({ ...child, terminalId: 't99' })]; },
    挪了面板: (f) => { f.panes = [raw(owner), raw({ ...child, paneId: 'w1:p8' })]; },
    认不出会话: (f) => { f.panes = [raw(owner), { ...raw(child), agent_session: undefined }]; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const f = setup(t);
    f.task('临时', { temporary: true });
    arrange(f);
    assert.deepEqual(f.owed().map((r) => r.kind), ['unreported'], name);
  }
});
