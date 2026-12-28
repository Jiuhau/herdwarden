import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';
import { subagentsOf } from '../lib/subagents.mjs';

let e, s, notes, n = 0;
// releaseMinutes 调到 0.6 秒：要是错记成做完，等子代理的这几秒里进程一定会被收掉
before(async () => {
  e = await makeEnv({ tickMs: 300, releaseMinutes: 0.01, subagentStallMs: 7000, subagentGraceMs: 3000 });
  notes = new RecordingNotifier(); s = await new Scheduler(e.settings, { notifier: notes }).start();
}, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const go = async (prompt) => (await s.dispatch({ requestId: 'r' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试' })).id;
const ended = (id, ms = 30_000) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const waiting = (id, count) => until(() => { const x = s.detail({ task: id }).status; return x.waitingSubagents === count && x; }, 20_000, '在等子代理 ' + count);
const inbox = (id) => s.inbox({ all: true }).filter((i) => i.task === id);
const processes = async (id) => (await s.engine.host.taskProcesses(id)).length;

test('开了后台子代理就结束这一轮：不记做完、不通知、不收进程；交回后按最后那条回复收尾', { timeout: 60_000 }, async () => {
  const id = await go('SUB-BACK');
  const status = await waiting(id, 2);
  assert.equal(status.code, 'running');
  assert.equal(status.label, '在等子代理，还有 2 个');
  await sleep(1200);
  assert.ok(s.store.openRun(id));
  assert.deepEqual(inbox(id), []);
  assert.ok(await processes(id) > 0);
  await waiting(id, 1);
  const r = await ended(id);
  assert.equal(r.reason, 'done');
  assert.equal(r.text, 'SUB-DONE 汇总');
  assert.deepEqual(inbox(id).map((i) => i.kind), ['done']);
  await until(async () => (await processes(id)) === 0, 10_000, '做完后收进程');
});

test('子代理卡死到上限：记结果不明、告诉主窗、收掉进程', { timeout: 60_000 }, async () => {
  const id = await go('SUB-STUCK');
  await waiting(id, 1);
  const r = await ended(id);
  assert.equal(r.reason, 'unclear');
  assert.match(r.detail, /没动静也没交回/);
  assert.deepEqual(inbox(id).map((i) => i.kind), ['unclear']);
  assert.equal(await processes(id), 0);
});

test('子代理交回了但 AI 没接着干：过了宽限期记结果不明，不拿中间话当做完', { timeout: 60_000 }, async () => {
  const id = await go('SUB-SILENT');
  await waiting(id, 0);
  const from = Date.now();
  assert.ok(s.store.openRun(id));
  const r = await ended(id);
  assert.ok(Date.now() - from >= 2000);
  assert.equal(r.reason, 'unclear');
  assert.match(r.detail, /没见 AI 开新一轮/);
});

test('在等子代理时插话照常开新一轮，停止照常', { timeout: 60_000 }, async () => {
  const id = await go('SUB-STUCK');
  await waiting(id, 1);
  await s.message({ task: id, text: 'ECHO 追问', requestId: 'say-' + id });
  await until(() => s.store.lastEvent(id, 'subagents-wait', 'subagents-resumed').kind === 'subagents-resumed', 10_000, '新一轮');
  await waiting(id, 1);
  await s.stopTask({ task: id });
  assert.equal(s.result({ task: id }).reason, 'stopped');
  assert.equal(await processes(id), 0);
});

test('没开子代理的任务照旧：当场做完，不进等待', { timeout: 60_000 }, async () => {
  const id = await go('ECHO 照旧');
  const r = await ended(id);
  assert.equal(r.reason, 'done');
  assert.equal(r.text, 'FAKE-REPLY 照旧');
  assert.equal(s.store.lastEvent(id, 'subagents-wait'), undefined);
});

test('记成做完之后又自己开了一轮：到点不半路收进程，结果接在后面，补一条消息', { timeout: 60_000 }, async () => {
  // 3 秒收进程：晚到那一轮 1.5 秒开始、干 3 秒，跨过收进程的时间
  s.settings.releaseMinutes = 0.05;
  const id = await go('SUB-LATE');
  assert.equal((await ended(id)).text, '先交一版');
  await until(() => inbox(id).some((i) => i.kind === 'late-reply'), 20_000, '补发消息');
  const r = s.result({ task: id });
  assert.equal(r.reason, 'done');
  assert.match(r.text, /先交一版[\s\S]*LATE-EXTRA 晚到的结果/);
  s.settings.releaseMinutes = 0.01;
});

test('等子代理时调度重启：接回来接着等，不提前收尾', { timeout: 120_000 }, async () => {
  const id = await go('SUB-BACK');
  await waiting(id, 2);
  await s.stop({ detach: true });
  s = await new Scheduler(e.settings, { notifier: notes }).start();
  assert.ok(s.store.openRun(id));
  const r = await ended(id);
  assert.equal(r.reason, 'done');
  assert.equal(r.text, 'SUB-DONE 汇总');
});

// 下面三项把「没动静」的线压到 3 秒
const quietly = async (prompt) => {
  s.settings.quietMinutes = 0.05;
  try {
    const id = await go(prompt);
    let shown = false;
    await until(() => { shown ||= !!s.detail({ task: id }).status.quiet; return !s.store.openRun(id); }, 30_000, '任务结束');
    return { id, shown, result: s.result({ task: id }), alerts: inbox(id).filter((i) => i.kind === 'quiet').length };
  } finally { s.settings.quietMinutes = 15; }
};

test('主 AI 在等前台子代理、子代理一直在动：不提醒，列表也不显示没动静', { timeout: 60_000 }, async () => {
  const r = await quietly('FORE-BUSY');
  assert.equal(r.result.text, 'FORE-DONE');
  assert.equal(r.alerts, 0);
  assert.equal(r.shown, false);
});

test('前台子代理也静默够久：照常提醒一次', { timeout: 60_000 }, async () => {
  const r = await quietly('FORE-IDLE');
  assert.equal(r.result.text, 'FORE-DONE');
  assert.equal(r.alerts, 1);
  assert.equal(r.shown, true);
});

test('没开子代理的任务长时间没动静：照旧提醒', { timeout: 60_000 }, async () => {
  const r = await quietly('SLOW 8');
  assert.equal(r.alerts, 1);
  assert.equal(r.shown, true);
});

// Kimi、Antigravity 走不到引擎的子代理记录，直接读它们自己的文件
const temp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

test('Kimi：按主会话记录里开出、完成、取消的事件算还有几个', (t) => {
  const home = temp(t), main = path.join(home, 'sessions', 'wd_x', 'session_1', 'agents', 'main', 'wire.jsonl');
  const row = (type, extra) => JSON.stringify({ type, ...extra, time: 2000 });
  const read = () => subagentsOf({ client: 'kimi', home, sessionId: 'session_1', since: 1000, now: Date.now() })?.running.map((a) => a.id);
  assert.equal(read(), undefined);
  put(main, [row('subagent.spawned', { subagentId: 'agent-0', taskId: 't0' }), row('subagent.spawned', { subagentId: 'agent-1', taskId: 't1' }), row('subagent.spawned', { subagentId: 'agent-2', taskId: 't2' }),
    row('subagent.completed', { subagentId: 'agent-0' }), row('task.terminated', { info: { taskId: 't2' } })].join('\n'));
  assert.deepEqual(read(), ['agent-1']);
  fs.appendFileSync(main, '\n' + row('subagent.cancelled', { subagentId: 'agent-1' }));
  assert.deepEqual(read(), []);
});

test('Antigravity：交回消息到了才算结束；上一轮的登记不算', (t) => {
  const home = temp(t), data = path.join(home, 'antigravity-cli'), own = path.join(data, 'brain', 's1', '.system_generated');
  const read = (now = Date.now(), since = Date.now() - 60_000) => subagentsOf({ client: 'agy', home, sessionId: 's1', since, now }).running.map((a) => a.id);
  put(path.join(own, 'subagents', 'c1.json'), JSON.stringify({ conversationId: 'c1', state: 'SUBAGENT_STATE_ALIVE' }));
  put(path.join(data, 'conversations', 'c1.db'), '');
  assert.deepEqual(read(), ['c1']);
  assert.deepEqual(read(Date.now(), Date.now() + 60_000), []);
  put(path.join(own, 'messages', 'm1.json'), JSON.stringify({ sender: 'c1', timestamp: new Date().toISOString() }));
  assert.deepEqual(read(), []);
  // 中途发过消息、之后还在写
  put(path.join(own, 'messages', 'm1.json'), JSON.stringify({ sender: 'c1', timestamp: new Date(Date.now() - 600_000).toISOString() }));
  assert.deepEqual(read(), ['c1']);
});
