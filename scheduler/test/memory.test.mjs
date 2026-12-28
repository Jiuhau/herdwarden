// 内存门槛：可用物理内存低于阈值时排队新任务先等，恢复后自动开跑；设 0 关闭；读不到放行。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';

let e, s, freeFn = () => 4096, n = 0;
const open = (extra = {}) => new Scheduler({ ...e.settings, ...extra }, { notifier: new RecordingNotifier(), freeMemoryMB: () => freeFn() }).start();
before(async () => {
  // 把 tickMs 设很大，验证没有外部事件时 memoryCheckMs 定时器也会自己醒来重查
  e = await makeEnv({ tickMs: 60_000, memoryCheckMs: 120, minFreeMemoryMB: 2048, releaseMinutes: 0.005 });
  e.quota();
  s = await open();
}, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const job = (prompt, extra = {}) => ({ requestId: 'mem-' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '内存测试' + n, category: 'general', prompt, cwd: e.work, client: 'claude', account: 'c-one', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...extra });
const status = (id) => s.view({ id }).status;
const ended = (id, ms = 30_000) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);

test('可用内存低于 2GB 时新任务不开跑且显示在等内存，不影响在跑任务；恢复后无事件也自动开跑', async () => {
  freeFn = () => 4096;
  const running = await s.dispatch(job('SLOW 4'));
  await until(() => status(running.id).code === 'running', 20_000, '先跑起来');

  freeFn = () => 1500;
  const queued = await s.dispatch(job('ECHO 等内存后开跑'));
  assert.equal(queued.status.code, 'queued');
  assert.equal(queued.status.label, '在等内存');
  assert.match(queued.status.held, /1500 MB.*2048 MB/);
  assert.equal(queued.runs, 0);
  assert.equal(s.health().memoryWait?.free, 1500);
  assert.equal(s.health().memoryWait?.limit, 2048);

  await sleep(400);
  assert.equal(status(running.id).code, 'running', '在跑的任务不被内存门槛停掉');
  assert.equal(s.store.lastRun(queued.id), undefined, '内存低时不开跑');

  // 恢复到 2048 MB 以上，不主动调 pump()，由定时器自己醒来重查开跑
  freeFn = () => 2048;
  const r = await ended(queued.id);
  assert.equal(r.reason, 'done');
  assert.equal(s.health().memoryWait, null);
  assert.equal((await ended(running.id)).reason, 'done');
});

test('读不到可用内存时放行：抛错、null、NaN、负数均照常开跑', async () => {
  const cases = [
    () => { throw new Error('模拟读内存失败'); },
    () => null,
    () => Number.NaN,
    () => -1,
  ];
  for (const fn of cases) {
    freeFn = fn;
    const t = await s.dispatch(job('ECHO 读不到放行'));
    assert.equal((await ended(t.id)).reason, 'done');
    assert.equal(s.health().memoryWait, null);
  }
});

test('设 0 关闭内存门槛：可用内存很低也立刻开跑', async () => {
  await s.stop(); s = null;
  freeFn = () => 0;
  s = await open({ minFreeMemoryMB: 0 });
  const t = await s.dispatch(job('ECHO 关门槛照跑'));
  assert.equal((await ended(t.id)).reason, 'done');
  assert.equal(s.health().memoryWait, null);
});
