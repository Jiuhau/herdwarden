import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeEnv, until } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { nextCron, Schedules } from '../lib/cron.mjs';
import { ensureToken, startApi } from '../lib/api.mjs';
import { call } from '../lib/client.mjs';

test('五段、本机时区、跨月、范围、周末、日与周、闰日', () => {
  const next = (expr, from, to) => assert.equal(nextCron(expr, new Date(from)), +new Date(to));
  next('*/15 1,23 * * *', '2026-01-31T23:55', '2026-02-01T01:00');
  next('0 8 * * 1-5', '2026-01-30T08:00', '2026-02-02T08:00');
  next('1-20/5 8 * * 7', '2026-02-01T08:05', '2026-02-01T08:06');
  next('0 8 1 * 1', '2026-01-31T00:00', '2026-02-01T08:00');
  next('0 0 29 2 *', '2096-03-01T00:00', '2104-02-29T00:00');
  for (const expr of ['* * *', '* * * * * *', '*/0 * * * *', '60 * * * *', '* 24 * * *',
    '0 1 31 2 *', '0 0 0 * *', '0 0 * 13 *', '* * * * 8', '* * * * 5-1', '1,,2 * * * *', 'NaN * * * *'])
    assert.throws(() => nextCron(expr, Date.now()), /Cron/);
});

async function fixture(t) {
  const e = await makeEnv({ linePort: null });
  let now = Date.now() + 500;
  const s = new Scheduler(e.settings, { now: () => now });
  s.schedules.wake.execute = async () => false;
  t.after(async () => { await s.stop({ detach: true }); e.clean(); });
  const job = { action: 'add', name: '巡检', category: 'dev', difficulty: 'easy', prompt: 'ECHO ok', cwd: e.work, expr: '* * * * *' };
  return { s, e, job, advance: ms => { now += ms; } };
}

test('休眠后仅派一次，排队、开跑及并发试跑都防重，重载后保留结果', async t => {
  const { s, job, advance } = await fixture(t);
  const { id } = s.cron(job);
  advance(600000);
  await s.schedules.tick();
  await s.schedules.tick();
  const list = () => s.cron({ action: 'list' })[0];
  const first = list();
  assert.equal(first.lastStatus, 'dispatched');
  assert.equal(first.status, 'queued');
  assert.ok(first.next > s.now());
  const run = () => s.cron({ action: 'run-now', id });
  assert.equal((await run()).lastStatus, 'overlap_skipped');
  const running = s.store.startRun(first.task);
  advance(60000);
  await s.schedules.tick();
  assert.equal(list().lastStatus, 'overlap_skipped');
  assert.equal(list().lastAt, s.now());
  assert.equal(s.list().length, 1);
  s.store.endRun(running, 'done');
  const [, skip] = await Promise.all([run(), run()]);
  assert.equal(skip.lastStatus, 'overlap_skipped');
  assert.equal(list().lastStatus, 'overlap_skipped');
  assert.notEqual(first.task, list().task);
  assert.equal(s.list().length, 2);
  assert.equal(new Schedules(s).command({ action: 'list' })[0].task, list().task);
});

test('CLI 经隔离 API 增改查、停启、试跑、删除，看板选号，非法表达式不落库', async t => {
  const { e, s, advance } = await fixture(t);
  const file = path.join(e.root, 'cli.json');
  fs.writeFileSync(file, JSON.stringify(e.settings));
  fs.writeFileSync(e.settings.board, JSON.stringify({ version: 2, lanes: [{ id: 'other', name: '其余的活', note: '' }],
    global: { lanes: { other: { steps: [{ ais: [{ account: 'c-two' }] }] } } } }));
  const api = await startApi(s, { port: e.settings.apiPort, token: ensureToken(e.settings.tokenFile) });
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, ['--import', './src/write-guard.mjs',
    'scheduler/cli.mjs', 'cron', ...args, '--json'], { cwd: path.resolve(import.meta.dirname, '../..'), windowsHide: true,
    env: { ...process.env, AGENT_TASK_ID: '', AGENT_SCHED_SETTINGS: file } })).stdout);
  try {
    const { id } = await cli('add', '--name', '巡检', '--category', '检查', '--difficulty', 'easy', '--cwd', e.work,
      '--prompt', 'ECHO ok', '--expr', '* * * * *');
    await assert.rejects(call(e.settings, 'cron', { action: 'update', id, expr: '99 * * * *' }), /Cron/);
    assert.equal((await cli('list'))[0].expr, '* * * * *');
    assert.equal((await cli('update', id, '--name', '检查')).name, '检查');
    assert.equal((await cli('disable', id)).enabled, false);
    advance(60000);
    await s.schedules.tick();
    assert.equal(s.list().length, 0);
    assert.equal((await cli('enable', id)).enabled, true);
    const result = await cli('run-now', id);
    assert.equal(result.lastStatus, 'dispatched');
    assert.equal(s.store.task(result.task).account, 'c-two');
    assert.equal((await cli('list'))[0].task, result.task);
    await cli('remove', id);
    assert.deepEqual(await cli('list'), []);
    const wake = args => call(e.settings, 'wakeup', args);
    assert.equal((await wake({ action: 'list' })).enabled, false);
    await wake({ action: 'set', account: 'c-one', enabled: true, time: '08:00' });
    assert.equal((await wake({ action: 'run-now', account: 'c-one' })).lastStatus, 'disabled');
    await wake({ action: 'global', enabled: true });
    const saved = new Schedules(s).wake.command({ action: 'list' });
    assert.ok(saved.enabled);
    assert.deepEqual(saved.accounts.filter(a => a.enabled).map(a => a.account), ['c-one']);
  } finally { await api.close(); }
});

test('假上游完成定时派活，结果直接进用户待处理', { timeout: 90000 }, async t => {
  const e = await makeEnv({ tickMs: 300, linePort: null });
  const s = new Scheduler(e.settings);
  t.after(async () => { await s.stop({ force: true }); e.clean(); });
  s.schedules.wake.execute = async () => false;
  await s.start();
  const { id } = s.cron({ action: 'add', name: '检查', prompt: 'ECHO ok', category: 'dev', difficulty: 'easy',
    expr: '0 1 1 1 *', cwd: e.work });
  const r = await s.cron({ action: 'run-now', id });
  assert.equal(r.lastStatus, 'dispatched');
  const note = await until(() => s.inbox({ forUser: true }).find(x => x.task === r.task));
  assert.equal(note.kind, 'done');
  assert.equal(s.cron({ action: 'list' })[0].status, 'done');
});

test('轻唤醒双重同意、每日一次、已激活、线路、停用、过期、冷却均不发送', async t => {
  const { s, e, advance } = await fixture(t);
  const wake = s.schedules.wake, sent = [];
  wake.execute = async ({ account }) => { sent.push(account.id); return true; };
  let up = true;
  wake.lineFor = () => ({ peek: async () => up });
  const account = 'c-one', time = new Date(s.now()).toTimeString().slice(0, 5);
  const set = (id, enabled) => s.wakeup({ action: 'set', account: id, time, enabled });
  const run = async (id = account) => (await s.wakeup({ action: 'run-now', account: id })).lastStatus;
  assert.ok(s.wakeup({ action: 'list' }).accounts.every(a => !a.enabled));
  assert.throws(() => set(account, 'true'), /开关/);
  set(account, true);
  assert.equal(await run(), 'disabled');
  s.wakeup({ action: 'global', enabled: true });
  assert.equal(await run('c-two'), 'disabled');
  assert.equal(await run(), 'window_active');
  set('c-off', true);
  assert.equal(await run('c-off'), 'unavailable');
  const quota = JSON.parse(fs.readFileSync(e.settings.quota));
  Object.assign(quota.accounts[account].windows[0], { remainingPercent: 100, resetsAt: null });
  fs.writeFileSync(e.settings.quota, JSON.stringify(quota));
  up = false;
  assert.equal(await run(), 'line_down');
  wake.lineFor = () => ({ peek: async () => { set(account, false); return true; } });
  assert.equal(await run(), 'disabled');
  s.wakeup({ action: 'time', account, time });
  assert.equal(await run(), 'disabled');
  set(account, true);
  wake.lineFor = () => ({ peek: async () => up });
  assert.deepEqual(sent, []);
  up = true;
  wake.tick();
  await Promise.all(wake.active.values());
  wake.tick();
  assert.equal(wake.active.size, 0);
  assert.deepEqual(sent, [account]);
  assert.equal(await run(), 'cooldown');
  advance(6 * 3600000);
  assert.equal(await run(), 'quota_unknown');
  quota.accounts[account].observedAt = s.now();
  fs.writeFileSync(e.settings.quota, JSON.stringify(quota));
  let failures = 0;
  wake.execute = async () => { failures++; throw new Error('timeout'); };
  assert.equal(await run(), 'failed');
  assert.equal(await run(), 'cooldown');
  assert.equal(failures, 1);
  assert.deepEqual(sent, [account]);
});
