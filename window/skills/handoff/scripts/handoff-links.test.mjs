import '../../../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHandoffLinks } from './handoff-links.mjs';
import { createReportStore } from '../../../hooks/dispatch-reports.mjs';
import { oldTask } from '../../../test/old-child.mjs';

function isolated(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'links-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const identity = (n) => ({ paneId: `w8:p${n}`, tabId: 'w8:t1', workspaceId: 'w8', terminalId: `term-${n}`,
  client: 'codex', sessionId: `native-${n}` });

test('durable handoff edges work both ways by ID and only redirect a confirmed old departure', (t) => {
  const links = createHandoffLinks(path.join(isolated(t), 'links'));
  const first = identity(1), second = identity(2), third = identity(3), handoff = 'path';
  links.save({ from: first, to: second, role: 'main', handoff });
  links.save({ from: second, to: third, role: 'main', handoff });
  assert.equal(links.find(first.terminalId).length, 1);
  assert.equal(links.find(second.sessionId).length, 2);
  assert.throws(() => links.find('same title'), /不能按名字查/);
  assert.throws(() => links.save({ from: first, to: third, role: 'main', handoff }), /不覆盖/);
  assert.deepEqual(links.follow(first, () => 'unknown'), first);
  assert.deepEqual(links.follow(first, () => 'live'), first);
  assert.deepEqual(links.follow(first, w => w.paneId === third.paneId ? 'live' : 'gone'), third);
  const wrong = { ...first, sessionId: 'replacement' };
  assert.deepEqual(links.follow(wrong, () => 'gone'), wrong);
});

test('public ownership resolves to one active successor after the old identity leaves', (t) => {
  const dir = isolated(t), first = identity(1), next = identity(2);
  const links = createHandoffLinks(path.join(dir, 'links'));
  const task = path.join(dir, 'task.md'), ledger = path.join(dir, 'ledger.md');
  let old = 'live';
  const probe = (w) => w.paneId === first.paneId ? old : 'live';
  const store = createReportStore({ root: path.join(dir, 'reports'), resolveHandoff: w => links.follow(w, probe) });
  oldTask(path.join(dir, 'reports'), task, first, ledger);
  links.save({ from: first, to: next, role: 'main', handoff: task });
  assert.deepEqual(store.ownerOf(store.binding(task)), first);
  old = 'gone';
  assert.deepEqual(store.ownerOf(store.binding(task)), next);
});

// ---- 面板号换了主人 ----
test('面板号给新窗口用了：旧登记归档，新窗口能登记自己的；按编号追溯、顺着继任找人不受影响', (t) => {
  const root = path.join(isolated(t), 'links'), links = createHandoffLinks(root), handoff = 'path';
  const old = identity(1), next = identity(2), fresh = { ...identity(1), sessionId: 'native-fresh', terminalId: 'term-fresh' }, last = identity(3);
  links.save({ from: old, to: next, role: 'main', handoff });
  links.save({ from: next, to: fresh, role: 'main', handoff }); // 关掉的 p1 又被分给了第三个窗口
  assert.equal(links.linkOf(fresh), null);
  assert.deepEqual(links.follow(old, (w) => w.sessionId === fresh.sessionId ? 'live' : 'gone'), fresh);
  assert.equal(links.claim(fresh), 1);
  assert.equal(links.read(old.paneId), null);
  links.save({ from: fresh, to: last, role: 'main', handoff });
  assert.equal(links.read(old.paneId).from.sessionId, fresh.sessionId);
  assert.deepEqual(links.find(old.sessionId).map((l) => l.to.sessionId), [next.sessionId]);
  assert.equal(links.find(old.paneId).length, 3, '同一个面板号的两代都查得到');
  assert.deepEqual(links.follow(old, (w) => w.sessionId === last.sessionId ? 'live' : 'gone'), last, '同一个面板号隔一代再出现，不是循环');
  assert.equal(links.claim(fresh), 0);
  // 原来那个会话又回到这个面板：各归各的
  assert.equal(links.claim(old), 1);
  assert.equal(links.read(old.paneId).to.sessionId, next.sessionId);
  assert.equal(links.linkOf(fresh).to.sessionId, last.sessionId);
});

test('归档时欠着没移交的任务不丢，补完能清；别人没收场的请求和待办一起挪走', (t) => {
  const links = createHandoffLinks(path.join(isolated(t), 'links')), handoff = 'path';
  const old = identity(1), next = identity(2), fresh = { ...identity(1), sessionId: 'native-fresh' };
  links.save({ from: old, to: next, role: 'main', handoff });
  links.offer({ from: identity(4), to: next, handoff }); // 别的面板的，不该动
  links.saveTransfer(old.paneId, { offer: 'x', ids: ['a'], owed: true, from: old.sessionId, to: next, name: '续2', at: 1 });
  assert.equal(links.claim(fresh), 2);
  assert.equal(links.transfer(old.paneId), null);
  links.saveTransfer(fresh.paneId, { offer: 'y', ids: ['b'], owed: true, from: fresh.sessionId, to: next, name: '续3', at: 2 });
  assert.deepEqual(links.owed().map((d) => [d.pane, d.from]).sort(), [[old.paneId, old.sessionId], [old.paneId, fresh.sessionId]]);
  links.clearTransfer(old.paneId, old.sessionId);
  assert.deepEqual(links.owed().map((d) => d.from), [fresh.sessionId]);
  links.clearTransfer(old.paneId, fresh.sessionId);
  assert.deepEqual(links.owed(), []);
  assert.equal(links.review(identity(4).paneId).from.sessionId, 'native-4');

  // 没接手就没了的请求、没投成的待办
  const other = { ...identity(4), sessionId: 'native-other' };
  assert.equal(links.claim(other), 1);
  assert.deepEqual([links.review(other.paneId), links.open(), links.busy(other.paneId)], [null, [], false]);
  links.savePending({ from: identity(5), to: next, handoff });
  assert.equal(links.claim({ ...identity(5), sessionId: 'native-later' }), 1);
  assert.equal(links.pending(identity(5).paneId), null);
});

test('面板号以前的继任登记还在，新窗口发出的请求不算已接手', (t) => {
  const links = createHandoffLinks(path.join(isolated(t), 'links')), handoff = 'path';
  const old = identity(1), next = identity(2), fresh = { ...identity(1), sessionId: 'native-fresh' };
  links.savePending({ from: fresh, to: next, handoff });
  links.save({ from: old, to: next, role: 'main', handoff });
  assert.deepEqual(links.open().map((o) => [o.state, o.link]), [['sending', null]]);
});
