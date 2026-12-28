// 巡查照看交接：登记用真的，Herdr、关窗、投话是假的。
import '../test/guarded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTemporaryWindows } from '../bin/temporary-windows.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { settleOwed } from '../skills/handoff/scripts/successor-close.mjs';
import { listWindowRegistrations, removeWindowRegistration, writeWindowRegistration } from '../bin/window-identity.mjs';
import { TIMES, watchHandoffs } from './handoff-watch.mjs';
import { createNotices } from './notices.mjs';

const MIN = 60_000, DAY = 86_400_000;
const win = (n, tab = 1) => ({ paneId: 'w1:p' + n, terminalId: 't' + n, workspaceId: 'w1', tabId: 'w1:t' + tab, client: 'claude', sessionId: 'sess' + n });
const raw = (w) => ({ pane_id: w.paneId, tab_id: w.tabId, workspace_id: w.workspaceId, terminal_id: w.terminalId, agent: w.client, agent_status: 'idle',
  agent_session: { agent: w.client, kind: 'id', source: 'herdr:claude', value: w.sessionId } });
const old = win(1), next = win(2), bystander = win(9, 9);

function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-watch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const w = { root, now: Date.now(), sending: true, panes: new Map([old, next, bystander].map((x) => [x.paneId, raw(x)])), state: { sessions: {} }, rows: [], sent: [], closes: [],
    links: createHandoffLinks(path.join(root, 'links')), temporary: createTemporaryWindows(path.join(root, 'temporary')), result: { how: 'woke' }, close: { state: 'closed' }, lists: 0 };
  w.notices = createNotices({ root: path.join(root, 'notices'), now: () => w.now });
  const ids = { root: path.join(root, 'identity') };
  w.identities = { list: () => listWindowRegistrations(ids), remove: (record) => removeWindowRegistration(record, ids), add: (window) => writeWindowRegistration({ role: 'main', window, ...ids }),
    panes: () => listWindowRegistrations(ids).map((r) => r.window.paneId).sort() };
  w.request = { from: old, to: next, role: 'ordinary', handoff: 'C:/交接.md', name: '续2·试', ledgers: [] };
  w.offer = (from = old, to = next) => w.links.offer({ ...w.request, from, to });
  w.accept = () => { w.offer(); w.links.save({ ...w.request, acceptance: { offer: 'x' } }); };
  w.run = (after = 0) => {
    w.now += after;
    return watchHandoffs({ state: w.state, now: w.now, sending: () => w.sending, write: (row) => w.rows.push(row), links: w.links, notices: w.notices, temporary: w.temporary, identities: w.identities,
      deliver: async (args) => { w.sent.push(args); return w.result; },
      herdr: (group, verb, id) => {
        if (verb === 'list') { w.lists++; return { result: { panes: [...w.panes.values()] } }; }
        if (w.mute !== undefined) { w.mute++; throw Error('没回应'); }
        if (!w.panes.has(id)) throw Object.assign(Error('gone'), { code: 'pane_not_found' });
        return { result: { pane: w.panes.get(id) } };
      },
      deps: { reap: async (...args) => w.reap?.(...args) ?? null, settleOwed: w.settleOwed, closeAccepted: async (links, pane) => { w.closes.push(pane); if (w.close.state === 'closed') { w.panes.delete(pane); links.settle(pane); } return w.close; } } });
  };
  w.kinds = () => w.notices.list().map((n) => n.kind);
  return w;
}

test('没有交接、没有告知时不去问 Herdr', async (t) => {
  const w = world(t);
  await w.run(); // 头一遍要清登记
  const before = w.lists;
  await w.run(MIN);
  assert.equal(w.lists, before);
});

test('新旧窗口都不在了的未确认记录自动收场：待接的、没投成的都算；刚看不到的先等三分钟', async (t) => {
  const w = world(t), pairs = [[win(21, 2), win(22, 2)], [win(31, 3), win(32, 3)]];
  w.offer(...pairs[0]);
  w.links.savePending({ ...w.request, from: pairs[1][0], to: pairs[1][1], text: '首句', startedAt: 1, review: null });
  w.sending = false;
  await w.run(); await w.run(4 * MIN);
  assert.equal(w.links.open().length, 2, '只记录不动手');
  w.sending = true;
  w.state = { sessions: {} };
  await w.run(); await w.run(2 * MIN);
  assert.equal(w.links.open().length, 2, '可能只是 Herdr 在重启');
  await w.run(2 * MIN);
  assert.deepEqual(w.links.open(), []);
  for (const [from] of pairs) assert.equal(w.links.busy(from.paneId), false);
  assert.deepEqual(w.rows.filter((r) => r.kind === 'settled').map((r) => r.why), ['both-gone', 'both-gone']);
  assert.deepEqual(w.kinds(), [], '两边都没了，不用打扰用户');
});

test('Herdr 重启时窗口短暂消失、清单是空的，都不收场', async (t) => {
  const w = world(t), all = new Map(w.panes);
  w.offer();
  w.panes = new Map(); await w.run(); await w.run(10 * MIN);
  w.panes = new Map([[bystander.paneId, raw(bystander)]]); await w.run(MIN);
  w.panes = new Map([...all].map(([id, pane]) => [id, { ...pane, terminal_id: 'new-' + id }])); await w.run(MIN);
  w.panes = new Map([[bystander.paneId, raw(bystander)]]); await w.run(MIN);
  assert.equal(w.links.open().length, 1);
});

test('续窗没接手就没了：请求作废、旧窗能重新交接、重新收到提醒，并告诉用户', async (t) => {
  const w = world(t);
  w.offer();
  w.state.sessions['claude/sess1'] = { epoch: 2, detected: 3, handled: { send: 3 } };
  assert.equal(w.links.busy(old.paneId), true);
  w.panes.delete(next.paneId);
  await w.run(); await w.run(4 * MIN);
  assert.equal(w.links.busy(old.paneId), false);
  assert.deepEqual(w.state.sessions['claude/sess1'], { epoch: 3 });
  assert.deepEqual(w.notices.pending(), []);
  assert.deepEqual(w.kinds(), ['handoff-lost']);
  assert.ok(w.panes.has(old.paneId));
});

test('续窗一直不接：五分钟催一次，再五分钟告诉用户，两边都不关；接手关掉后告知撤掉', async (t) => {
  const w = world(t);
  w.offer();
  await w.run(4 * MIN);
  assert.deepEqual([w.sent.length, w.kinds()], [0, []]);
  await w.run(2 * MIN);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].sessionId, next.sessionId);
  assert.match(w.sent[0].text, /auto_handoff\.mjs"? receive w1:p1/);
  await w.run(2 * MIN);
  assert.deepEqual([w.sent.length, w.kinds()], [1, []], '只催一次');
  await w.run(4 * MIN);
  assert.deepEqual([w.sent.length, w.kinds()], [1, ['handoff-waiting']]);
  assert.deepEqual([w.closes, w.panes.size], [[], 3]);
  w.links.save({ ...w.request, acceptance: { offer: 'x' } });
  await w.run(MIN);
  assert.deepEqual([w.closes, w.kinds()], [[old.paneId], []]);
});

test('续窗一直在忙催不进去：不催，二十分钟后告诉用户；首句没投成的到点也告诉用户', async (t) => {
  const w = world(t);
  w.offer();
  w.panes.get(next.paneId).agent_status = 'working';
  await w.run(10 * MIN);
  assert.deepEqual([w.sent.length, w.kinds()], [0, []]);
  await w.run(11 * MIN);
  assert.deepEqual([w.sent.length, w.kinds()], [0, ['handoff-waiting']]);
  const g = world(t);
  g.links.savePending({ ...g.request, text: '首句', startedAt: 1 });
  await g.run(21 * MIN);
  assert.deepEqual([g.sent.length, g.kinds()], [0, ['handoff-failed']]);
});

test('续窗输入框里有字催不进去：每遍再试，日志只记一条，二十分钟后告诉用户；字清掉就催进去', async (t) => {
  const w = world(t), nudges = () => w.rows.filter((r) => r.how === 'nudge').map((r) => r.result);
  w.offer();
  w.result = { how: 'toast', detail: '主窗正忙、有草稿或在等选择' };
  await w.run(6 * MIN); await w.run(MIN); await w.run(MIN);
  assert.deepEqual([w.sent.length, nudges(), w.kinds()], [3, ['toast'], []]);
  await w.run(13 * MIN);
  assert.deepEqual(w.kinds(), ['handoff-waiting']);
  w.result = { how: 'woke' };
  await w.run(MIN); await w.run(MIN);
  assert.deepEqual([w.sent.length, nudges()], [5, ['toast', 'woke']]);
});

test('接了没关成：每遍接着试，关不掉五分钟后带原因告诉用户，条件满足就关并撤掉告知', async (t) => {
  const w = world(t);
  w.accept();
  w.close = { state: 'waiting', reason: '旧窗口输入框里有没发出去的字' };
  await w.run(); await w.run(2 * MIN);
  assert.deepEqual([w.closes.length, w.kinds()], [2, []]);
  await w.run(4 * MIN);
  assert.deepEqual(w.kinds(), ['handoff-open']);
  assert.match(w.notices.list()[0].text, /没发出去的字/);
  assert.deepEqual(w.notices.pending(), []);
  w.close = { state: 'closed' };
  await w.run(MIN);
  assert.deepEqual([w.panes.has(old.paneId), w.links.open(), w.kinds()], [false, [], []]);
});

test('旧窗接手后又收到输入：等它答完再让续窗重新核对；没核对隔几分钟再提，告诉用户以后不再提', async (t) => {
  const w = world(t);
  w.accept();
  w.close = { state: 'input', mark: 'a', ready: false };
  await w.run(); await w.run(MIN);
  assert.equal(w.sent.length, 0, '旧窗还在答，续窗这会儿核对会被拒');
  w.close.ready = true;
  await w.run(MIN);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /receive w1:p1/);
  await w.run(MIN);
  assert.equal(w.sent.length, 1, '不每分钟都提');
  await w.run(MIN);
  assert.equal(w.sent.length, 2);
  assert.notEqual(w.sent[0].key, w.sent[1].key, '同一个 key 会被当成重复的不送');
  for (let i = 0; i < 6; i++) await w.run(MIN);
  assert.deepEqual([w.sent.length, w.kinds()], [3, ['handoff-open']]);
  w.close = { state: 'input', mark: 'b', ready: true };
  await w.run(MIN);
  assert.equal(w.sent.length, 4, '又有新输入，重新提');
});

test('旧窗答了很久、已经告诉过用户了，答完照样提醒续窗；没送进去的下一遍再送', async (t) => {
  const w = world(t);
  w.accept();
  w.close = { state: 'input', mark: 'a', ready: false };
  await w.run(); await w.run(6 * MIN);
  assert.deepEqual([w.sent.length, w.kinds()], [0, ['handoff-open']]);
  assert.match(w.notices.list()[0].text, /还在回答/);
  w.close.ready = true;
  w.result = { how: 'toast' };
  await w.run(MIN);
  w.result = { how: 'woke' };
  await w.run(MIN); await w.run(MIN);
  assert.equal(w.sent.length, 2);
});

test('面板还在、会话没报出来：没接手和已接手的都不收场、不关、不收分屏，十分钟告诉用户，恢复了接着办', async (t) => {
  for (const stage of ['offer', 'accept']) for (const sides of [[old, next], [old], [next]]) {
    const w = world(t), all = new Map(w.panes);
    w.reap = async () => assert.fail('不收分屏');
    w[stage]();
    // 真 Herdr 重启以后的样子：面板号不变，终端号变了，会话要等客户端恢复才报出来
    for (const x of sides) w.panes.set(x.paneId, { ...raw(x), terminal_id: 'new-' + x.paneId, agent_session: undefined, agent: undefined, agent_status: 'unknown' });
    await w.run(); await w.run(4 * MIN); await w.run(4 * MIN);
    assert.deepEqual([w.links.open().length, w.closes, w.sent, w.kinds()], [1, [], [], []], stage);
    await w.run(3 * MIN);
    assert.deepEqual([w.links.open().length, w.closes, w.kinds()], [1, [], ['handoff-unsure']], stage);
    assert.match(w.notices.list()[0].text, stage === 'offer' ? /还没接手/ : /已经接手/);
    for (const [id, pane] of all) w.panes.set(id, { ...pane, terminal_id: 'new-' + id });
    w.reap = async () => null;
    await w.run(MIN);
    assert.ok(!w.kinds().includes('handoff-unsure'), '认得出来了就撤');
    assert.equal(w.links.open().length, stage === 'offer' ? 1 : 0, '已接手的接着关掉旧窗');
  }
});

test('一整天都认不准才收场，一定留告知，哪边都不关；旧窗确定关了的已接手交接照常收场', async (t) => {
  const blank = (x) => ({ ...raw(x), agent_session: undefined });
  for (const stage of ['offer', 'accept']) {
    const w = world(t);
    w[stage]();
    for (const x of [old, next]) w.panes.set(x.paneId, blank(x));
    await w.run(); await w.run(23 * 60 * MIN);
    assert.equal(w.links.open().length, 1);
    await w.run(61 * MIN);
    assert.deepEqual([w.links.open(), w.closes, w.kinds(), w.panes.size], [[], [], ['handoff-lost'], 3], stage);
  }
  const g = world(t);
  g.reap = async () => assert.fail('续窗认不准，不收分屏');
  g.accept(); g.panes.delete(old.paneId); g.panes.set(next.paneId, blank(next));
  await g.run(); await g.run(4 * MIN);
  assert.deepEqual([g.links.open(), g.kinds()], [[], []]);
});

test('面板里已经是另一个会话，算原来的没了', async (t) => {
  const w = world(t);
  w.offer();
  w.panes.get(next.paneId).agent_session.value = 'other';
  await w.run(); await w.run(4 * MIN);
  assert.deepEqual([w.links.open(), w.kinds()], [[], ['handoff-lost']]);
});

test('有一份待接记录或欠账写坏了：别的照常照看，坏的记一条日志、告诉用户，修好了撤掉', async (t) => {
  const w = world(t), files = ['w1%3Ap71.json.review', 'w1%3Ap72.json.transfer'].map((name) => path.join(w.root, 'links', name));
  w.accept();
  fs.writeFileSync(files[0], '{"from":'); fs.writeFileSync(files[1], '');
  await w.run(); await w.run(MIN);
  assert.deepEqual(w.closes, [old.paneId]);
  assert.deepEqual(w.rows.filter((r) => r.step === 'handoff-record').map((r) => r.pane), ['w1:p71', 'w1:p72']);
  assert.deepEqual(w.kinds(), ['handoff-broken', 'handoff-broken']);
  for (const file of files) fs.rmSync(file);
  await w.run(MIN);
  assert.deepEqual(w.kinds(), []);
});

test('首句没投成：能续投的叫用户说「接着交接」，旧版没留核对记录的叫他关掉续窗重新交接', async (t) => {
  for (const [review, said, never] of [[{ from: old }, /接着交接/, /重新交接/], [undefined, /先把续窗关掉.*重新交接/, /接着交接/]]) {
    const w = world(t);
    w.links.savePending({ ...w.request, text: '首句', startedAt: 1, review });
    await w.run(21 * MIN);
    const [told] = w.notices.list();
    assert.equal(told.kind, 'handoff-failed');
    assert.match(told.text, said); assert.doesNotMatch(told.text, never);
  }
});

test('撤回时欠账一并清掉：调度恢复了也不把任务转给续窗，重新交接不受影响', async (t) => {
  const owe = (w) => w.links.saveTransfer(old.paneId, { offer: 'x', ids: ['a'], owed: true, from: old.sessionId, to: next, name: '续2·试', at: 1 });
  const w = world(t);
  w.accept(); owe(w);
  w.links.settle(old.paneId);
  assert.equal(w.links.owed().length, 1, '旧窗关了的正常收场，欠账要留着补');
  w.links.revoke(old.paneId);
  w.settleOwed = () => assert.fail('不该再补');
  await w.run();
  assert.deepEqual([w.links.owed(), w.links.transfer(old.paneId)], [[], null]);
  const g = world(t); // 接手登记之前断掉的，也可能留下一笔
  g.offer(); owe(g);
  g.links.settle(old.paneId);
  assert.deepEqual(g.links.owed(), []);
});

test('已接手、旧窗早关了的只收场；续窗没了旧窗还在的告诉用户、不关', async (t) => {
  const w = world(t);
  w.accept(); w.panes.delete(old.paneId);
  await w.run(); await w.run(4 * MIN);
  assert.deepEqual([w.links.open(), w.closes, w.kinds()], [[], [], []]);
  assert.ok(w.links.read(old.paneId), '继任关系还要用，不删');
  const g = world(t);
  g.accept(); g.panes.delete(next.paneId);
  await g.run(); await g.run(4 * MIN);
  assert.deepEqual([g.closes, g.kinds(), g.panes.has(old.paneId)], [[], ['handoff-lost'], true]);
  assert.equal(g.notices.pending().length, 1);
});

test('有别的进程正拿着锁在办的不碰', async (t) => {
  const w = world(t);
  w.accept();
  const unlock = w.links.lock(old.paneId);
  await w.run();
  assert.deepEqual(w.closes, []);
  unlock();
  await w.run(MIN);
  assert.deepEqual(w.closes, [old.paneId]);
});

test('欠着没移交的后台任务：调度恢复了就补，补完不再欠', async (t) => {
  const w = world(t);
  let up = false, held = [{ id: 'a', parent: old.sessionId }];
  w.links.saveTransfer(old.paneId, { offer: 'x', ids: ['a'], owed: true, from: old.sessionId, to: next, name: '续2·试', at: 1 });
  const moves = [];
  w.settleOwed = (links, debt, { probe }) => settleOwed(links, debt, { probe, deps: {
    list: () => { if (!up) throw Object.assign(Error('没响应'), { code: 'scheduler_offline' }); return held; },
    transfer: (args) => { moves.push(args); held = []; return { state: 'moved', moved: 1 }; } } });
  await w.run();
  assert.equal(w.links.owed().length, 1);
  up = true;
  await w.run(MIN);
  assert.deepEqual([w.links.owed(), moves.length, moves[0].to], [[], 1, next.sessionId]);
});

test('告知正文说清是哪个窗口：旧窗写它自己的名字，它已经不在了就写是谁的旧窗', async (t) => {
  const w = world(t);
  w.panes.set(old.paneId, { ...raw(old), terminal_title_stripped: '试' });
  w.offer(); await w.run(); w.panes.delete(next.paneId); await w.run(); await w.run(4 * MIN);
  assert.match(w.notices.list()[0].text, /续窗「续2·试」（面板 w1:p2）没接手就不在了.*旧窗「试」（面板 w1:p1）还开着/);
  const g = world(t);
  g.offer(); g.panes.set(old.paneId, { ...raw({ ...old, sessionId: 'someone-else' }), terminal_title_stripped: '别的窗口' });
  await g.run(); await g.run(4 * MIN);
  assert.match(g.notices.list()[0].text, /^「续2·试」的旧窗（面板 w1:p1）没等/);
});

test('过期登记定期清：面板确实不在了才清，还在的、当天的留着', async (t) => {
  const w = world(t), pane = (n) => ({ pane_id: 'w1:p' + n, tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: 't' + n });
  w.links.recordSplit(old, pane(71)); w.links.recordSplit(old, pane(9)); 
  for (const n of [81, 9]) w.temporary.write({ window: win(n, n), owner: old, task: 'x' });
  await w.run();
  assert.equal(w.links.allSplits().length, 2, '当天的不清');
  await w.run(2 * DAY);
  assert.deepEqual(w.links.allSplits().map(({ entry }) => entry.paneId), ['w1:p9']);
  assert.deepEqual(w.temporary.list().map((r) => r.window.paneId), ['w1:p9']);
  w.links.recordSplit(old, pane(72));
  await w.run(TIMES.sweepMs / 2 + 2 * DAY);
  assert.equal(w.links.allSplits().some(({ entry }) => entry.paneId === 'w1:p72'), false);
});

test('窗口身份登记：窗口没了、面板换了会话的隔一小时核两次才清；还开着的、说不准的、正在交接的留着', async (t) => {
  const w = world(t), swept = () => w.rows.filter((r) => r.kind === 'swept').map((r) => r.count);
  w.identities.add(bystander); // 还开着
  w.identities.add(win(61)); // 面板没了
  w.identities.add(win(62)); w.panes.set('w1:p62', raw({ ...win(62), sessionId: 'someone-else' })); // 面板换了会话
  w.identities.add(win(63)); w.panes.set('w1:p63', { ...raw(win(63)), agent_session: null }); // 还没报出会话
  w.identities.add(old); w.offer(old, next); w.panes.delete(old.paneId); // 旧窗没了，交接还没收场
  await w.run();
  assert.equal(w.identities.panes().length, 5, '当天的不清');
  await w.run(2 * DAY);
  assert.equal(w.identities.panes().length, 5, '头一次看到不在，先记着');
  w.panes.set(old.paneId, raw(old));
  await w.run(TIMES.sweepMs);
  assert.deepEqual(w.identities.panes(), ['w1:p1', 'w1:p63', 'w1:p9']);
  assert.deepEqual(swept(), [2]);
});

test('窗口身份登记：中间又回来过的重新算；一遍清不完下一分钟接着；Herdr 答不上来就停', async (t) => {
  const w = world(t);
  w.identities.add(win(61));
  await w.run(2 * DAY);
  w.panes.set('w1:p61', raw(win(61))); await w.run(TIMES.sweepMs);
  w.panes.delete('w1:p61'); await w.run(TIMES.sweepMs);
  assert.deepEqual(w.identities.panes(), ['w1:p61'], '重新从头等');
  for (let n = 100; n < 100 + TIMES.drops + 5; n++) w.identities.add(win(n));
  await w.run(2 * DAY); await w.run(TIMES.sweepMs);
  assert.equal(w.identities.panes().length, 5);
  await w.run(MIN);
  assert.deepEqual(w.identities.panes(), []);
  for (let n = 200; n < 210; n++) w.identities.add(win(n));
  await w.run(2 * DAY);
  w.mute = 0; await w.run(TIMES.sweepMs);
  assert.equal(w.identities.panes().length, 10);
  assert.equal(w.mute, 3, '问三次都没回应就不再问');
});

test('清登记之前重读一遍：面板号刚登记给别的会话就不动', (t) => {
  const w = world(t);
  w.identities.add(win(61));
  const [stale] = w.identities.list();
  w.identities.add({ ...win(61), sessionId: 'fresh' });
  assert.equal(w.identities.remove(stale), false);
  assert.equal(w.identities.list()[0].window.sessionId, 'fresh');
});

test('告知说的窗口已经没了就撤掉；发生过一次的那种不动', async (t) => {
  const w = world(t);
  w.notices.put('reminder/claude/sess9', { kind: 'reminder', text: '一', window: bystander });
  w.notices.put('close/1', { kind: 'close-risk', text: '二', window: bystander });
  w.notices.put('close/2', { kind: 'close-kept', text: '三', window: bystander });
  w.notices.put('startup/w1:p9', { kind: 'startup', text: '四', window: { paneId: bystander.paneId } });
  await w.run();
  assert.deepEqual(w.kinds().sort(), ['close-kept', 'close-risk', 'reminder'], '启动提示点过了（会话出来了）就撤');
  w.panes.delete(bystander.paneId);
  await w.run(); await w.run(4 * MIN);
  assert.deepEqual(w.kinds(), ['close-risk']);
});

test('临时窗口交接没接成、旧窗已经没了：收场时续窗记成临时窗口', async (t) => {
  const w = world(t), owner = win(8, 8);
  w.temporary.write({ window: old, owner, task: 'x' });
  w.offer();
  w.links.recordSplit(old, raw(next), { sent: true, review: { ...w.request } });
  w.panes.delete(old.paneId);
  await w.run(); await w.run(4 * MIN);
  assert.deepEqual(w.links.open(), []);
  assert.equal(w.temporary.read(next.paneId)?.owner.sessionId, owner.sessionId);
});

test('旧窗没了、客户端没起来的空终端由巡查按收空窗那一份处理；旧窗还在的不动', async (t) => {
  const w = world(t), bare = (n) => ({ pane_id: 'w1:p' + n, tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: 't' + n });
  const gone = win(30), reaped = [];
  w.reap = ({ from, keep }) => { reaped.push([from.sessionId, keep]); return { closed: ['w1:p31'], kept: [] }; };
  for (const [from, n] of [[gone, 31], [old, 32]]) { w.links.recordSplit(from, bare(n), { kind: 'kimi' }); w.panes.set('w1:p' + n, { ...bare(n), agent_status: 'unknown' }); }
  w.links.recordSplit(gone, bare(33), { kind: 'kimi', sent: true });
  w.panes.set('w1:p33', { ...bare(33), agent_status: 'unknown' });
  await w.run();
  assert.deepEqual(reaped, [], '刚分出来的不收');
  await w.run(TIMES.sweepMs);
  assert.deepEqual(reaped, [['sess30', ['w1:p33']]]);
});
