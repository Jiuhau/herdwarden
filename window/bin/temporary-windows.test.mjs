// 临时窗口：谁能不问用户就关。假 Herdr、临时目录，不碰真窗口。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manualActions, temporaryCloser } from './dispatch-manual.mjs';
import { createTemporaryWindows } from './temporary-windows.mjs';
import { createRiskLog } from '../core/risk-log.mjs';
import { createReportStore } from '../hooks/dispatch-reports.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';

const win = (n) => ({ paneId: 'w1:p' + n, terminalId: 't' + n, workspaceId: 'w1', tabId: 'w1:t' + n, client: 'codex', sessionId: 'sess' + n });
const main = (n) => ({ ...win(n), verified: true, role: 'main', canDispatch: true });
const opener = main(1), other = main(2), temp = win(3), plain = win(4);
const raw = (x) => ({ pane_id: x.paneId, workspace_id: x.workspaceId, tab_id: x.tabId, terminal_id: x.terminalId, agent: 'codex',
  agent_session: { agent: 'codex', source: 'herdr:codex', kind: 'id', value: x.sessionId },
  agent_status: 'idle', interactive_ready: true, focused: false, state_change_seq: 1, completion_seq: 1 });

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'temporary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const temporary = createTemporaryWindows(path.join(root, 'temporary'));
  const links = createHandoffLinks(path.join(root, 'links'));
  const store = createReportStore({ root: path.join(root, 'store') });
  temporary.write({ window: temp, owner: opener, task: path.join(root, '任务.md') });
  const panes = new Map([opener, other, temp, plain].map((x) => [x.paneId, raw(x)]));
  const f = { root, temporary, links, store, panes, closed: [], actor: opener, quote: '关掉那个窗口', draft: false, work: false };
  f.herdr = (what, verb, id) => {
    if (!panes.has(id)) throw Object.assign(Error('gone'), { code: 'pane_not_found' });
    if (verb === 'get') return { result: { [what]: panes.get(id) } };
    if (verb === 'close') { f.closed.push(id); panes.delete(id); return { ok: true }; }
    throw Error('unexpected ' + verb);
  };
  const probe = (x) => (panes.get(x.paneId)?.agent_session.value === x.sessionId ? 'live' : 'gone');
  f.deps = { temporary, links, pause: () => {}, sleep: async () => f.onpause?.(), background: { count: () => 0 }, registration: () => null,
    messages: () => [{ source: 'user', id: 'turn', text: f.quote, typed: f.quote, at: 0 }],
    riskLog: createRiskLog({ root: path.join(root, 'risks') }), toast: () => {}, tree: () => ({ roots: [1], workloads: f.work ? [2] : [] }),
    screen: () => (f.draft ? '› draft' : '›'), sample: () => ({ id: 'done', ended: true }),
    context: () => ({ herdr: f.herdr, store, actor: f.actor, probe }) };
  f.actions = manualActions(f.deps);
  f.close = (panesToClose = [temp.paneId], extra = {}) => f.actions.close_window({ panes: panesToClose, ...extra });
  f.auto = temporaryCloser({ ...f.deps, herdr: f.herdr, store });
  return f;
}

test('本窗开的临时窗口只填面板号就关，里面说过话、答完了也一样', async (t) => {
  const f = setup(t);
  f.quote = '帮我看看这个'; // 本会话没有要求关窗的话
  Object.assign(f.panes.get(temp.paneId), { state_change_seq: 9, completion_seq: 9, agent_status: 'done' });
  assert.deepEqual((await f.close()).results.map((x) => x.state), ['closed']);
  assert.deepEqual(f.closed, [temp.paneId]);
  assert.ok(f.temporary.read(temp.paneId).closedAt);
  assert.deepEqual((await f.close()).results.map((x) => x.state), ['absent'], '关掉以后再关也不用原话');
});

test('别的主窗开的、没标临时的，还是要用户原话', async (t) => {
  for (const [actor, target] of [[other, temp], [opener, plain]]) {
    const f = setup(t);
    f.actor = actor;
    const pre = await f.close([target.paneId]);
    assert.equal(pre.state, 'preview');
    await assert.rejects(f.close([target.paneId], { instruction: '用户没说过这句' }), /没有这句话/);
    assert.deepEqual(f.closed, []);
    assert.equal((await f.close([target.paneId], { instruction: f.quote })).results[0].state, 'closed');
  }
});

test('续窗能关交接前开的临时窗口；旧窗还活着时续窗不能', async (t) => {
  const f = setup(t), next = { ...main(5), tabId: opener.tabId };
  f.links.save({ from: opener, to: next, role: 'main', handoff: path.join(f.root, '交接.md') });
  f.panes.set(next.paneId, raw(next));
  f.actor = next;
  assert.equal((await f.close()).state, 'preview');
  f.panes.delete(opener.paneId);
  assert.equal((await f.close()).results[0].state, 'closed');
});

test('按会话认：Herdr 重启后终端号变了照样是那个临时窗口', async (t) => {
  const f = setup(t);
  Object.assign(f.panes.get(temp.paneId), { terminal_id: 'new' });
  assert.deepEqual((await f.close()).results.map((x) => x.state), ['closed']);
  // 登记没写上、启动状态里记着会话的也一样
  const g = unregistered(t, { child: temp });
  Object.assign(g.panes.get(temp.paneId), { terminal_id: 'new' });
  assert.deepEqual((await g.close()).results.map((x) => x.state), ['closed']);
});

test('会话或标签变过就不算临时窗口', async (t) => {
  for (const change of [{ tab_id: 'w1:t9' }, { agent_session: raw(win(9)).agent_session }]) {
    const f = setup(t);
    Object.assign(f.panes.get(temp.paneId), change);
    assert.equal((await f.close()).state, 'preview', JSON.stringify(change));
    assert.equal((await f.auto({ ...temp })).state, 'preserved');
    assert.deepEqual(f.closed, []);
  }
});

test('有草稿、被聚焦、在干活、有后台进程或任务都不关，核查完才变的也不关', async (t) => {
  const cases = {
    draft: (f) => { f.draft = true; },
    focused: (f) => { f.panes.get(temp.paneId).focused = true; },
    working: (f) => { f.panes.get(temp.paneId).agent_status = 'working'; },
    process: (f) => { f.work = true; },
    'late-draft': (f) => { f.onpause = () => { f.draft = true; }; },
    'late-focus': (f) => { f.onpause = () => { f.panes.get(temp.paneId).focused = true; }; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const f = setup(t);
    arrange(f);
    // 没带用户的话：主窗自己收临时窗口，照实回原因，不叫它去问用户
    const [r] = (await f.close()).results;
    assert.equal(r.state, 'preserved', name);
    assert.ok(r.next.startsWith('这是你开的临时窗口，这次没关成的原因是：' + r.reasons.join('，') + '。不用问用户'), r.next);
    assert.deepEqual(f.closed, [], name);
  }
  const f = setup(t);
  f.actions = manualActions({ ...f.deps, background: { count: () => 1 } });
  assert.match((await f.close()).results[0].next, /后台任务/);
  assert.deepEqual(f.closed, []);
});

test('和别的窗口一起关：临时的直接关，别的照老规矩', async (t) => {
  const f = setup(t);
  const pre = await f.close([temp.paneId, plain.paneId]);
  assert.deepEqual([pre.state, pre.targets.map((x) => x.paneId), pre.results.map((x) => x.state)], ['preview', [plain.paneId], ['closed']]);
  assert.deepEqual(f.closed, [temp.paneId]);
  // 带着原来的整张名单执行也行
  const r = await f.close([temp.paneId, plain.paneId], { instruction: f.quote });
  assert.deepEqual(r.results.map((x) => x.state), ['absent', 'closed']);
});

test('没有临时登记或登记读不懂，按老规矩', async (t) => {
  const f = setup(t);
  fs.writeFileSync(path.join(f.root, 'temporary', encodeURIComponent(temp.paneId) + '.json'), '{');
  assert.equal((await f.close()).state, 'preview');
  assert.deepEqual(f.closed, []);
});

test('保留时说得清是哪一类', async (t) => {
  const tree = (workloads) => () => ({ roots: [1], workloads });
  const cases = {
    'process-query': { tree: () => null },
    'process-query ': { tree: tree([{ pid: 2, name: 'node.exe', unreadable: true }]) },
    process: { tree: tree([{ pid: 2, name: 'ping.exe' }]) },
    'scheduler-query': { background: { list: () => ({ ok: false, reason: '没响应' }) } },
    tasks: { background: { list: () => ({ ok: true, value: [{ name: '查一下', unread: 1, status: { code: 'done' } }] }) } },
    draft: { screen: () => '› draft' },
  };
  for (const [kind, extra] of Object.entries(cases)) {
    const f = setup(t);
    const auto = temporaryCloser({ ...f.deps, ...extra, herdr: f.herdr, store: f.store });
    const r = await auto({ ...temp });
    assert.deepEqual([r.state, r.kinds], ['preserved', [kind.trim()]], kind);
  }
});

// 开窗中途失败、没来得及登记的窗口：状态文件里只有面板和终端，没有子窗会话
function unregistered(t, change = {}) {
  const f = setup(t);
  fs.rmSync(path.join(f.root, 'temporary'), { recursive: true });
  const { client, sessionId, ...anchor } = temp;
  const folder = path.join(f.root, 'fixture', '试窗');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '启动状态.json'), JSON.stringify({ temporary: true, independent: true, task: path.join(folder, '任务.md'),
    parent: opener, anchor: { ...anchor, client: null, sessionId: null }, child: null, who: 'codex model（low，x）', ...change }));
  return f;
}

test('没登记上的临时窗口，凭启动状态认出来，开窗的主窗直接关', async (t) => {
  const f = unregistered(t);
  f.quote = '帮我看看这个';
  assert.deepEqual((await f.close()).results.map((x) => x.state), ['closed']);
  assert.ok(f.temporary.read(temp.paneId).closedAt);
  assert.deepEqual((await f.close()).results.map((x) => x.state), ['absent']);
});

test('启动状态对不上就不认', async (t) => {
  const cases = {
    'not-temporary': { temporary: false },
    'other-owner': { parent: other },
    'other-pane': { anchor: { ...temp, paneId: 'w1:p9' } },
    'other-terminal': { anchor: { ...temp, terminalId: 'new' } },
    'other-client': { who: 'claude（x）' },
    'other-child': { child: { ...temp, sessionId: 'someone' } },
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = unregistered(t, change);
    assert.equal((await f.close()).state, 'preview', name);
    assert.deepEqual(f.closed, [], name);
    assert.equal(f.temporary.read(temp.paneId), null, name);
  }
});

test('认出来的窗口在忙、有草稿、有后台进程照样不关', async (t) => {
  for (const arrange of [(f) => { f.draft = true; }, (f) => { f.work = true; },
    (f) => { f.panes.get(temp.paneId).agent_status = 'working'; }, (f) => { f.panes.get(temp.paneId).focused = true; }]) {
    const f = unregistered(t);
    arrange(f);
    assert.deepEqual((await f.close()).results.map((x) => x.state), ['preserved']);
    assert.deepEqual(f.closed, []);
  }
});

// 临时窗口自己做了自动交接：旧窗关掉，续窗在同一个标签里接着干
function succeed(f, from, n) {
  const next = { ...win(n), tabId: from.tabId };
  f.links.save({ from, to: next, role: 'ordinary', handoff: path.join(f.root, '交接.md') });
  f.panes.delete(from.paneId);
  f.panes.set(next.paneId, raw(next));
  return next;
}

test('临时窗口交接一次、两次，续窗还算本窗开的：只填面板号就关，并补上登记', async (t) => {
  for (const panes of [[5], [5, 6]]) {
    const f = setup(t);
    f.quote = '帮我看看这个';
    const last = panes.reduce((from, n) => succeed(f, from, n), temp);
    assert.deepEqual((await f.close([last.paneId])).results.map((x) => x.state), ['closed'], String(panes));
    const record = f.temporary.read(last.paneId);
    assert.deepEqual([record.owner.sessionId, record.task, Boolean(record.closedAt)], [opener.sessionId, path.join(f.root, '任务.md'), true]);
  }
});

test('主窗自己交接过，临时窗口交接出的续窗照样能关', async (t) => {
  const f = setup(t), next = succeed(f, temp, 5);
  f.actor = { ...succeed(f, opener, 7), verified: true, role: 'main', canDispatch: true };
  assert.equal((await f.close([next.paneId])).results[0].state, 'closed');
});

test('续窗有草稿照旧不关；普通窗口交接出的、没有核验过交接关系的，还是要原话', async (t) => {
  const f = setup(t), next = succeed(f, temp, 5);
  f.draft = true;
  assert.equal((await f.close([next.paneId])).results[0].state, 'preserved');
  f.draft = false;
  const ordinary = succeed(f, plain, 8);
  assert.equal((await f.close([ordinary.paneId])).state, 'preview');
  const g = setup(t), stranger = { ...win(5), tabId: temp.tabId };
  g.panes.delete(temp.paneId);
  g.panes.set(stranger.paneId, raw(stranger));
  assert.equal((await g.close([stranger.paneId])).state, 'preview');
  assert.deepEqual([...f.closed, ...g.closed], []);
});

test('首句投到了但没接成、旧窗已经没了的续窗算得回来；旧窗还在、首句没投成、撤回过的不算', async (t) => {
  for (const [sent, oldGone, state, withdrawn] of [[true, true, 'closed'], [true, false, 'preview'], [false, true, 'preview'], [true, true, 'preview', true]]) {
    const f = setup(t), next = { ...win(5), tabId: temp.tabId };
    f.panes.set(next.paneId, raw(next));
    f.links.recordSplit(temp, raw(next), { sent, withdrawn, review: { from: temp, to: next } });
    if (oldGone) f.panes.delete(temp.paneId);
    const seen = await f.close([next.paneId]);
    assert.equal(seen.state ?? seen.results[0].state, state, JSON.stringify({ sent, oldGone }));
  }
});

test('巡查回收启动提示上的空窗，后台进程和有会话的草稿仍拦', async t => {
  const f = setup(t);
  const empty = { ...temp, sessionId: null };
  const pane = f.panes.get(temp.paneId);
  const session = pane.agent_session;
  pane.agent_session = null;
  const close = temporaryCloser({ ...f.deps, herdr: f.herdr, store: f.store,
    screen: () => 'Trust project folder?\nThis allows pi to load .pi settings and resources' });
  f.work = true;
  assert.equal((await close(empty)).state, 'preserved');
  f.work = false;
  pane.agent_session = session;
  f.draft = true;
  assert.equal((await f.auto(temp)).state, 'preserved');
  pane.agent_session = null;
  assert.equal((await close(empty)).state, 'closed');
});

test('临时启动记录只授权本窗同一终端的无会话空窗', async t => {
  const f = unregistered(t);
  f.quote = '帮我看看这个';
  const pane = f.panes.get(temp.paneId);
  pane.agent_session = null;
  f.deps.screen = () => 'Trust project folder?\nThis allows pi to load .pi settings and resources';
  f.actions = manualActions(f.deps);
  pane.terminal_id = 'other';
  assert.equal((await f.close()).state, 'preview');
  pane.terminal_id = temp.terminalId;
  assert.equal((await f.close()).results[0].state, 'closed');
});
