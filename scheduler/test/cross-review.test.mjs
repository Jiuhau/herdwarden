import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeEnv, until } from './env.mjs';
import { createTools } from '../mcp.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';
import path from 'node:path';
import { Scheduler } from '../lib/core.mjs';
import { createControl } from '../agent-control.mjs';
import { Store } from '../lib/store.mjs';
import { parseReview, reviewConfig } from '../lib/cross-review.mjs';

const notifier = new RecordingNotifier();
let env, s, n = 0;
before(async () => {
  env = await makeEnv({ tickMs: 200, autoSwitch: false, minFreeMemoryMB: 0 });
  s = await new Scheduler(env.settings, { notifier }).start();
}, { timeout: 90000 });
after(async () => { await s?.stop({ force: true }); env?.clean(); });
const start = async (cross_review = true) => (await s.dispatch({
  parent: 'owner', parentClient: 'claude', requestId: 'job-' + ++n, name: '实现' + n, category: 'general',
  prompt: 'ECHO 原始成果', cwd: env.work, paths: [env.work], client: 'claude', model: 'haiku',
  effort: 'none', difficulty: 'easy', chosenBy: 'main', reason: '测试', cross_review,
})).id;
const end = task => until(() => {
  const r = s.result({ task });
  return r.reason && r;
}, 45000, task);

test('旧库自动补列，配置和回执校验', () => {
  const file = path.join(env.root, 'old.db');
  const db = new Store(file);
  db.db.exec('DROP INDEX pending_reviews; ALTER TABLE tasks DROP COLUMN cross_review; ALTER TABLE tasks DROP COLUMN review_of');
  db.close();
  const migrated = new Store(file);
  try { migrated.all('SELECT cross_review,review_of FROM tasks'); } finally { migrated.close(); }
  for (const value of [{ max_rounds: 4 }, { max_rounds: 0 }, { enabled: 1 }, { allow_skip: true }])
    assert.throws(() => reviewConfig(value));
  assert.equal(parseReview('REVIEW_VERDICT: PASS\nREVIEW_VERDICT: REVISE'), null);
  assert.equal(parseReview('REVIEW_VERDICT: REVISE'), null);
  assert.equal(parseReview('REVIEW_VERDICT: PASS\n====== el psy congroo ======').verdict, 'PASS');
  assert.equal(parseReview('REVIEW_VERDICT: PASS\n仍有必改项'), null);
});

test('统一入口接受布尔和对象，禁用保留原契约', async () => {
  const c = createControl({ windowTools: [], env: {}, background: { dispatch: a => a.cross_review } });
  const input = { request_id: 'm', name: '测试', category: 'dev', difficulty: 'easy', prompt: '测试',
    cwd: env.work, client: 'claude', model: 'haiku', effort: 'none', chosen_by: 'main', reason: '测试' };
  for (const cross_review of [true, false, { enabled: true, max_rounds: 3 }])
    assert.deepEqual(await c.invoke('dispatch', { ...input, cross_review }), cross_review);
  await assert.rejects(c.invoke('dispatch', { ...input, cross_review: { max_rounds: 4 } }), /cross_review/);
  assert.equal((await end(await start(false))).cross_review, undefined);
});

test('MCP 派审、查询和签收，按看板跳过实现方', async () => {
  const background = createTools({ settings: env.settings, env: {},
    identify: async () => ({ sessionId: 'review-owner', client: 'claude' }),
    call: (op, args) => op === 'whose' ? {} : s[op === 'show' ? 'detail' : op](args),
  });
  const control = createControl({ windowTools: [], env: {}, background });
  const steps = ['c-one', 'k-one'].map(account => ({ ais: [{ account }] }));
  fs.writeFileSync(env.settings.board, JSON.stringify({ version: 2, lanes: [{ id: 'other', name: '其余的活', note: '' }],
    global: { lanes: { other: { steps } } } }));
  try {
    const job = { request_id: 'via-mcp', name: '看板测试', category: 'dev', difficulty: 'easy',
      prompt: 'ECHO 原始成果', cwd: env.work, client: 'claude', model: 'haiku', effort: 'none',
      chosen_by: 'main', reason: '测试', cross_review: true };
    const { task } = await control.invoke('dispatch', job);
    await end(task);
    const status = await control.invoke('tasks', { task });
    const r = await control.invoke('result', { task });
    assert.equal(status.cross_review.stage, 'approved');
    assert.deepEqual(status.cross_review, r.cross_review);
    assert.equal(s.detail({ task: r.cross_review.review_task_id }).account, 'k-one');
    assert.equal((await control.invoke('dispatch', job)).task, task);
    await assert.rejects(control.invoke('dispatch', { ...job, cross_review: false }), { code: 'DUPLICATE' });
  } finally { fs.rmSync(env.settings.board); }
});

test('开启互审一次 PASS，只交父任务', async () => {
  const task = await start(), r = await end(task);
  assert.equal(r.cross_review.stage, 'approved', JSON.stringify(r));
  assert.match(r.text, /原始成果[\s\S]*审阅通过/);
  const child = s.detail({ task: r.cross_review.review_task_id });
  assert.notEqual(child.client, 'claude');
  assert.equal(child.cwd, env.work);
  assert.match(child.prompt, /不得修改文件/);
  assert.equal(child.review_of, task);
  await until(() => notifier.sent.some(m => m.text.includes(r.name)));
  assert.equal(s.store.all('SELECT * FROM inbox WHERE task IN (?,?)', task, child.id).length, 1);
});

test('REVISE 原会话返修再 PASS', async () => {
  const task = await start({ enabled: true, criteria: 'MOCK_FIX', client: 'kimi' }), r = await end(task);
  assert.deepEqual(r.cross_review.history.map(h => h.verdict), ['REVISE', 'PASS'], JSON.stringify(r));
  assert.equal(r.cross_review.stage, 'approved');
  assert.equal(s.detail({ task }).runs, 2);
  assert.equal(s.store.get('SELECT count(DISTINCT agent) n FROM runs WHERE task=?', task).n, 1);
  assert.equal(s.store.all('SELECT * FROM inbox WHERE task=?', task).length, 1);
  assert.match(s.detail({ task }).messages[0].text, /补上边界测试/);
  assert.match(r.text, /原始成果/);
});

for (const [criteria, rounds] of [['MOCK_ALWAYS', 2], ['MOCK_BAD', 1], ['REFUSE', 1]]) {
  test(criteria + ' 安全收尾', async () => {
    const task = await start({ criteria, max_rounds: 1 }), r = await end(task);
    assert.equal(r.cross_review.stage, 'review_exhausted', JSON.stringify(r));
    assert.equal(r.cross_review.history.length, rounds);
    assert.match(r.text, /原始成果/);
  });
}

test('无异构账号时跳过并保留成果', async () => {
  const accounts = ['x-one', 'g-one', 'k-one'];
  try {
    for (const account of accounts) s.pause({ account, reason: '测试' });
    const r = await end(await start());
    assert.equal(r.cross_review.stage, 'review_skipped');
    assert.match(r.text, /原始成果[\s\S]*没有符合/);
  } finally { for (const account of accounts) s.unpause({ account }); }
});

test('审阅未完成不结单，父 stop 联动子任务', async () => {
  const task = await start({ criteria: 'LONG' });
  const child = await until(() => {
    const id = s.detail({ task }).cross_review.review_task_id;
    return id && s.store.openRun(id)?.phase === 'sent' && id;
  });
  assert.equal(s.result({ task }).reason, null);
  assert.equal(s.result({ task }).status.code, 'running');
  await s.stopTask({ task, by: 'owner' });
  assert.equal(s.result({ task: child }).reason, 'stopped');
  assert.equal(s.result({ task }).reason, 'stopped');
});
