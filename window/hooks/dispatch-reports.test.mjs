// 独立窗口交回来的结果只给对的人、只给一次。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { createReportStore, followHandoff } from './dispatch-reports.mjs';

const seat = (n) => ({ paneId: 'w1:p' + n, tabId: 'w1:t' + n, terminalId: 't' + n, workspaceId: 'w1', sessionId: 's' + n, client: 'codex', verified: true });
const live = () => 'live';
/** 1 号窗开了 2 号独立窗口，2 号写好了回报文件。successor 给出谁续了哪个窗。 */
function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const task = path.join(dir, '任务.md'), file = path.join(dir, '回报.md'), owner = seat(1), kid = seat(2);
  fs.writeFileSync(task, 'task');
  fs.writeFileSync(file, '一切正常');
  let next = null;
  const store = createReportStore({ root: path.join(dir, 'store'), resolveHandoff: (w) => next && w.sessionId === owner.sessionId ? next : w });
  store.prepareReturn(task, owner, kid);
  const publish = () => store.publish(task, { caller: kid, toPane: owner.paneId, from: '独立窗', file, summary: '看完了', disposition: 'done', probe: live });
  const take = (actor, probe = live) => store.take({ actor, probe, channel: 'mcp' });
  return { dir, task, owner, store, publish, take, handOver: (to) => { next = to; } };
}

test('身份没核上、或查不清窗口还在不在：不给也不签收，恢复后照样取得到', (t) => {
  const r = rig(t), { id } = r.publish().record;
  assert.deepEqual(r.take({ ...r.owner, verified: false }), []);
  for (const state of ['unknown', 'gone']) assert.deepEqual(r.take(r.owner, () => state), [], state);
  assert.deepEqual(r.take(seat(3)), [], '别的窗口');
  assert.equal(r.store.wasTaken(r.task, id), false);
  assert.deepEqual(r.take(r.owner).map((x) => x.bodyUtf8), ['一切正常']);
  assert.deepEqual(r.take(r.owner), []);
});

test('发起窗交接以后：只有续窗取得到，旧窗取不到', (t) => {
  const r = rig(t), next = seat(3);
  r.publish();
  r.handOver(next);
  assert.deepEqual(r.take(r.owner), []);
  assert.deepEqual(r.take(next).map((x) => x.summary), ['看完了']);
  r.handOver(null);
  assert.deepEqual(r.take(r.owner), [], '取过的不再给第二次');
});

test('六个进程同时交、同时取：只存一份，只交给一个', async (t) => {
  const r = rig(t), gate = path.join(r.dir, 'go');
  const code = `import fs from 'node:fs'; import path from 'node:path';
    import { createReportStore } from ${JSON.stringify(new URL('./dispatch-reports.mjs', import.meta.url).href)};
    const [dir, n] = process.argv.slice(1), task = path.join(dir, '任务.md'), live = () => 'live';
    const seat = (n) => ({ paneId: 'w1:p' + n, tabId: 'w1:t' + n, terminalId: 't' + n, workspaceId: 'w1', sessionId: 's' + n, client: 'codex', verified: true });
    const store = createReportStore({ root: path.join(dir, 'store'), resolveHandoff: (w) => w });
    fs.writeFileSync(path.join(dir, 'ready-' + n), '');
    while (!fs.existsSync(path.join(dir, 'go'))) await new Promise((ok) => setTimeout(ok, 2));
    const { fresh } = store.publish(task, { caller: seat(2), toPane: 'w1:p1', from: '独立窗', file: path.join(dir, '回报.md'), summary: '看完了', disposition: 'done', probe: live });
    console.log(JSON.stringify({ fresh, taken: store.take({ actor: seat(1), probe: live, channel: 'mcp' }).length }));`;
  const all = Array.from({ length: 6 }, (_, n) => promisify(execFile)(process.execPath, ['--no-warnings', '--input-type=module', '-e', code, r.dir, String(n)], { windowsHide: true, timeout: 60_000 }));
  // 都起来了再一起放行，才真的撞在一起
  for (let i = 0; i < 2000 && fs.readdirSync(r.dir).filter((f) => f.startsWith('ready-')).length < 6; i++) await new Promise((ok) => setTimeout(ok, 10));
  fs.writeFileSync(gate, '');
  const rows = (await Promise.all(all)).map((x) => JSON.parse(x.stdout));
  assert.equal(rows.filter((x) => x.fresh).length, 1);
  assert.equal(rows.reduce((sum, x) => sum + x.taken, 0), 1);
  assert.deepEqual(r.take(r.owner), []);
});

test('一遍里查几百份登记：同一个窗口只问一次，归属和逐份问的一样', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owners-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const id = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const at = (pane, n) => ({ paneId: 'w1:p' + pane, tabId: 'w1:t' + pane, terminalId: 'term-' + n, workspaceId: 'w1', sessionId: id(n), client: 'claude', verified: true });
  // 1→2→3 交接过两代；4 的面板后来给了别人（13 号会话），4 有继任 5；6 没交接过；7 有登记但前任还开着；8 的任务被 9 接管过
  const w = { a: at(1, 1), b: at(2, 2), c: at(3, 3), d: at(4, 4), e: at(5, 5), f: at(6, 6), g: at(7, 7), h: at(8, 8), i: at(9, 9) };
  const next = new Map([[w.a, w.b], [w.b, w.c], [w.d, w.e], [w.g, at(10, 10)]].map(([from, to]) => [from.sessionId, to]));
  const links = { follow(from, probe) { let now = from; while (next.has(now.sessionId) && probe(now) === 'gone') now = next.get(now.sessionId); return now; } };
  const gone = new Set([w.a, w.b, w.d, w.h].map((x) => x.sessionId));
  let asked = [];
  const probe = (x) => { asked.push(x.sessionId); return gone.has(x.sessionId) ? 'gone' : 'live'; };
  const root = path.join(dir, 'store');
  const store = createReportStore({ root, resolveHandoff: followHandoff(links), probe });
  const owners = [w.a, w.b, w.c, w.d, w.f, w.g, w.h];
  const reporter = at(20, 20), bindings = Array.from({ length: 350 }, (_, n) => {
    const task = path.join(dir, 'task' + n, '任务.md');
    store.prepareReturn(task, owners[n % owners.length], reporter);
    return store.binding(task);
  });
  for (const b of bindings.filter((b) => b.owner.sessionId === w.h.sessionId))
    store.adopt(b.task, { ledger: b.ledger, fromPane: w.h.paneId, next: { ...w.i, canDispatch: true, role: 'main' }, probe: (x) => (x.sessionId === w.h.sessionId ? 'gone' : 'live') });
  const one = bindings.map((b) => store.ownerOf(b).sessionId);
  const separately = asked.length;
  asked = [];
  const together = store.pass(() => bindings.map((b) => store.ownerOf(b).sessionId));
  assert.deepEqual(together, one);
  assert.equal(asked.length, new Set(asked).size, '同一个窗口问了两次');
  assert.ok(separately > 100 && asked.length <= Object.keys(w).length, `${separately} → ${asked.length}`);
  // 出了这一遍就重新问：中途退掉的窗口下一遍看得到
  gone.add(w.g.sessionId);
  assert.equal(store.pass(() => store.ownerOf(bindings[5])).sessionId, id(10));
  gone.delete(w.g.sessionId);
  // 先排除走不到本窗的：说走不到的，真实归属一定不是它
  for (const target of Object.values(w)) {
    asked = [];
    bindings.forEach((b, n) => { if (!store.mayOwn(b, target)) assert.notEqual(one[n], target.sessionId, target.paneId + ' 第 ' + n + ' 份'); });
    assert.deepEqual(asked, [], '排除这一步不问 Herdr');
    bindings.forEach((b, n) => { if (one[n] === target.sessionId) assert.equal(store.mayOwn(b, target), true); });
  }
  assert.equal(store.mayOwn(bindings[4], w.c), false, '没交接过的别人的任务直接排除');
  // 记录坏了不能当作走不到：照常查、照常报错
  const bad = bindings[4];
  const key = createHash('sha256').update(JSON.stringify([w.f.paneId, w.f.terminalId, w.f.workspaceId, w.f.client, w.f.sessionId])).digest('hex');
  const file = path.join(root, createHash('sha256').update(JSON.stringify([path.normalize(bad.task).toLowerCase()])).digest('hex'), 'adoptions', key + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{');
  assert.equal(store.mayOwn(bad, w.c), true);
  assert.throws(() => store.ownerOf(bad), SyntaxError);
});
