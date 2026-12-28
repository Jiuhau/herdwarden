import '../test/guarded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearNotice, createNotices, notice, noticesFor } from './notices.mjs';

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notices-')), clock = { now: 1e12 };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, clock, n: createNotices({ root: path.join(root, 'n'), now: () => clock.now }) };
}
const window = { paneId: 'w1:p1', sessionId: 's1', client: 'claude' };

test('同一件事只有一条，内容变了更新；解决了撤掉；记号跟着变', (t) => {
  const { n } = setup(t), empty = n.stamp();
  const id = n.put('close/a', { kind: 'handoff-open', text: '有草稿', window, name: '续2' });
  const one = n.stamp();
  assert.equal(one, empty, '自动关的旧窗不动铃铛');
  n.put('close/a', { kind: 'handoff-open', text: '有草稿', window, name: '续2' });
  assert.equal(n.stamp(), one, '没变化不让铃铛重读');
  assert.equal(n.put('close/a', { kind: 'handoff-open', text: '在忙', window, name: '续2' }), id);
  assert.deepEqual(n.pending(), []);
  assert.deepEqual(n.list().map(({ id: x, title, text, pane, session, name }) => ({ x, title, text, pane, session, name })),
    [{ x: id, title: '续窗已接手，旧窗口还没关掉', text: '在忙', pane: 'w1:p1', session: 's1', name: '续2' }]);
  n.clear('close/a');
  assert.deepEqual([n.list(), n.stamp()], [[], empty]);
});

test('按传进来的环境找记录：目录跟着那份设置走', (t) => {
  const { root } = setup(t), env = { HERDWARDEN_HOME: path.join(root, 'data') };
  noticesFor(env).put('a', { kind: 'reminder', text: '一', window });
  assert.equal(noticesFor(env).root, path.join(root, 'data', 'handoffs', '.window-notices'));
  fs.writeFileSync(path.join(root, 'data', 'window.json'), JSON.stringify({ handoffs: path.join(root, 'elsewhere') }));
  assert.deepEqual([noticesFor(env).root, noticesFor(env).list()], [path.join(root, 'elsewhere', '.window-notices'), []]);
});

test('用户点过「知道了」的不再冒出来，内容更新也不；认不出的编号不动', (t) => {
  const { n } = setup(t), id = n.put('a', { kind: 'reminder', text: '一', window });
  assert.equal(n.dismiss(id), true);
  n.put('a', { kind: 'reminder', text: '二', window });
  assert.deepEqual(n.list(), []);
  assert.equal(n.dismiss('../../x'), false);
});

test('发生过一次的三天后自己撤，跟着事情走的兜底两周', (t) => {
  const { n, clock } = setup(t);
  n.put('a', { kind: 'close-kept', text: '一', window }); n.put('b', { kind: 'handoff-open', text: '二', window });
  clock.now += 4 * 86_400_000;
  assert.deepEqual(n.list().map((x) => x.kind), ['handoff-open']);
  clock.now += 11 * 86_400_000;
  assert.deepEqual(n.list(), []);
});

test('记不上不影响正在办的事', (t) => {
  const { root } = setup(t);
  fs.writeFileSync(path.join(root, 'file'), '');
  const broken = createNotices({ root: path.join(root, 'file') });
  assert.equal(notice('a', { kind: 'reminder', text: '一' }, broken), null);
  assert.doesNotThrow(() => clearNotice('a', broken));
});

test('各类窗口事项只把需要用户动手的文案放进待处理，原文保留给 AI', t => {
  const { n } = setup(t);
  const cases = [
    ['startup', true], ['handoff-failed', true], ['handoff-waiting', true], ['handoff-broken', true],
    ['handoff-unsure', true], ['handoff-lost', true, 'lost-old'], ['handoff-lost', true, 'lost-next'],
    ['handoff-lost', true, 'lost'], ['handoff-lost', false, null], ['handoff-open', true, 'close'],
    ['handoff-open', false, null], ['reminder', true], ['reminder', false, null],
    ['quota-relay', true, 'held'], ['quota-relay', true, 'missing'], ['quota-relay', false],
    ['quota-wait', false], ['tell-undelivered', false], ['tell-undelivered', true, 'sender-gone'],
    ['close-risk', false], ['close-kept', true], ['close-unverified', true],
  ];
  const text = '面板 w1:p1 会话 s1 sample-account C:/交接/任务.md 续窗签收登记投递风险类别';
  for (const [i, [kind, visible, action]] of cases.entries()) {
    const before = n.stamp();
    const id = n.put(String(i), { kind, action, window, text, name: '甲',
      details: { fromName: '乙', oldName: 'w1:p1', nextName: 'C:/交接/任务.md', label: '公司号' } });
    const row = n.list().find(r => r.id === id);
    assert.equal(row.text, text);
    assert.equal(row.visible, visible, kind);
    assert.equal(n.stamp() !== before, visible, kind);
    const item = n.pending().find(r => r.id === id);
    assert.equal(Boolean(item), visible, kind);
    if (!item) continue;
    const copy = item.title + item.text;
    assert.doesNotMatch(copy, /w1:p1|s1|sample-account|[\\/]|续窗|签收|登记|投递|风险类别/);
    assert.ok(copy.includes('甲') && (item.text.match(/[。！？]/g) || []).length <= 2, copy);
    if (kind === 'quota-relay') assert.match(copy, /公司号/);
  }
});

test('旧记录只读，三条旧告知都留给 AI，铃铛不动', t => {
  const { n, clock } = setup(t);
  const before = n.stamp();
  for (const kind of ['quota-relay', 'tell-undelivered', 'close-risk']) {
    n.put(kind, { kind, window, text: '旧记录' });
  }
  const read = () => fs.readdirSync(n.root).map(file => fs.readFileSync(path.join(n.root, file), 'utf8'));
  const old = read();
  assert.equal(n.list().length, 3);
  assert.deepEqual(n.pending(), []);
  assert.equal(n.stamp(), before);
  clock.now += 4 * 86400000;
  assert.deepEqual(n.list(), []);
  assert.deepEqual(read(), old);
});

test('旧的交接、提醒按原来的情况判断', t => {
  const { n } = setup(t);
  n.put('a', { kind: 'handoff-open', text: '条件满足了会自动关，不用管' });
  n.put('b', { kind: 'handoff-open', text: '不会再自动关' });
  n.put('c', { kind: 'handoff-lost', text: '还在线上的话会再收到提醒，重新交接。' });
  n.put('d', { kind: 'reminder', text: '刚用「立即送」送进去' });
  assert.deepEqual(n.pending().map(r => r.kind), ['handoff-open']);
});
