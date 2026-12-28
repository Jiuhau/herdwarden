// 验收结论和能力统计：自动推断、返工和重派时记原因、补记更正作废、导入、连着旧调度时不耽误派活。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { makeEnv, until } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { OPS } from '../lib/api.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';
import { createTools, RESTART_NOTE } from '../mcp.mjs';

let e, s, n = 0;
before(async () => { e = await makeEnv({ tickMs: 300, autoSwitch: false }); s = await new Scheduler(e.settings, { notifier: new RecordingNotifier() }).start(); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const job = (prompt, x = {}) => ({ requestId: 'r' + ++n, parent: 'main-o', parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'main', reason: '测试', ...x });
const ended = (id) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, 30_000, '任务结束 ' + id);
const run = async (prompt, x) => { const t = await s.dispatch(job(prompt, x)); await ended(t.id); return t; };
const take = (id) => s.result({ task: id, ack: 'main-o' });
const of = (id) => s.outcomes({ task: id, pending: true })[0];
const is = (id, verdict, cause, source) => { const o = of(id); assert.deepEqual([o?.verdict, o?.cause, o?.source], [verdict, cause, source], JSON.stringify(o)); };
const again = async (id, x = {}, prompt = 'ECHO 再做') => { const r = await s.resume({ task: id, text: prompt, requestId: 'again' + ++n, ...x }); await ended(id); return r; };

test('做完且主窗取过结果、没返工：一次做成（没有异议）；没取过的还没结论', async () => {
  const { id } = await run('ECHO 好', { category: 'auto' });
  assert.equal(of(id).state, 'pending'); assert.equal(s.outcomes({ category: 'auto' }).length, 0);
  take(id); is(id, 'first_pass', null, 'auto'); assert.equal(of(id).verdictLabel, '一次做成（没有异议）');
  const [row] = s.outcomeStats({ category: 'auto' });
  assert.deepEqual([row.client, row.model, row.effort, row.dispatched, row.judged, row.firstPass, row.noObjection, row.smallSample, row.raiseEffort], ['claude', 'haiku', 'none', 1, 1, 1, 1, true, false]);
});

test('返工：不填原因照常执行、记未说明并提醒；事后能补；填了直接记；「没有问题」不算返工', async () => {
  const a = (await run('ECHO 一')).id; take(a);
  const r = await again(a); assert.match(r.reminder, /未说明/); is(a, 'reworked', 'unspecified', 'auto');
  s.setOutcome({ task: a, cause: 'ability', detail: '漏了一半', by: 'main-o' }); is(a, 'reworked', 'ability', 'confirmed'); assert.equal(of(a).detail, '漏了一半');
  const b = (await run('ECHO 二')).id; const rb = await again(b, { why: 'unclear_task', whyDetail: '没写清范围' }); assert.equal(rb.reminder, undefined); is(b, 'reworked', 'unclear_task', 'confirmed'); assert.equal(of(b).detail, '没写清范围');
  const c = (await run('ECHO 三')).id; take(c); await again(c, { why: 'none' }); assert.equal(of(c).state, 'pending'); take(c); is(c, 'first_pass', null, 'auto');
  await assert.rejects(s.resume({ task: c, requestId: 'bad', why: '乱填' }), { code: 'OUTCOME' });
  const d = (await run('ECHO 四')).id; await s.resume({ task: d, text: 'SLOW 4', requestId: 'slow' });
  assert.equal(s.setOutcome({ task: d, cause: 'ability' }).state, 'pending'); await ended(d); is(d, 'reworked', 'ability', 'confirmed');
});

test('换人重派：原任务记没做成，接上后来谁做成的；不填原因记未说明', async () => {
  const a = (await run('ECHO 甲', { category: 'retry' })).id; take(a);
  const b = await run('ECHO 乙', { category: 'retry', retryOf: a, why: 'ability', whyDetail: '编造结果', client: 'codex', model: 'gpt-fake', effort: 'medium' });
  assert.equal(b.reminder, undefined); is(a, 'failed', 'ability', 'confirmed');
  assert.deepEqual(of(a).doneBy, { client: 'codex', model: 'gpt-fake', effort: 'medium', task: b.id }); assert.equal(of(a).detail, '编造结果');
  const c = await run('ECHO 丙', { category: 'retry', retryOf: b.id }); assert.match(c.reminder, /未说明/); is(b.id, 'failed', 'unspecified', 'auto'); assert.equal(of(a).doneBy.task, c.id);
  const d = (await run('ECHO 丁', { category: 'retry' })).id; take(d); await run('ECHO 接着的新活', { category: 'retry', retryOf: d, why: 'none' }); is(d, 'first_pass', null, 'auto');
});

test('系统知道的外部结局自动记，不提醒；拒绝只进拒绝统计；没开跑就停的不计', async () => {
  const q = (await run('QUOTA', { category: 'ext' })).id; is(q, 'failed', 'external', 'auto');
  const k = (await run('CRASH', { category: 'ext' })).id; is(k, 'failed', 'external', 'auto');
  const redo = await run('ECHO 换一个', { category: 'ext', retryOf: q }); assert.equal(redo.reminder, undefined); is(q, 'failed', 'external', 'auto'); assert.equal(of(q).doneBy.task, redo.id);
  const r = await again(k); assert.equal(r.reminder, undefined); is(k, 'reworked', 'external', 'auto');
  const no = (await run('REFUSE', { category: 'ext' })).id; assert.equal(of(no), undefined);
  const other = await run('ECHO 拒了换人', { category: 'ext', retryOf: no }); assert.equal(other.reminder, undefined); assert.equal(of(no), undefined);
  assert.throws(() => s.setOutcome({ task: no, verdict: 'failed' }), { code: 'OUTCOME' });
  const part = (await run('REFUSE-PART', { category: 'ext' })).id; take(part); await run('ECHO 只做被拒的', { category: 'ext', retryOf: part }); is(part, 'first_pass', null, 'auto');
  const busy = await s.dispatch(job('SLOW 30', { category: 'ext', devices: ['ld7'] })), queued = await s.dispatch(job('ECHO 排队', { category: 'ext', devices: ['ld7'] }));
  assert.equal(queued.status.code, 'queued'); await s.stopTask({ task: queued.id });
  assert.equal(of(queued.id), undefined); assert.throws(() => s.setOutcome({ task: queued.id, verdict: 'failed' }), { code: 'OUTCOME' });
  await s.stopTask({ task: busy.id }); is(busy.id, 'failed', 'external', 'auto');
});

test('补记、更正、作废只能动本窗的；记过之后又返工，旧结论让位', async () => {
  const a = (await run('ECHO 记', { category: 'edit' })).id;
  assert.throws(() => s.setOutcome({ task: a, verdict: 'failed', by: 'main-别人' }), { code: 'OWNER' });
  assert.throws(() => s.setOutcome({ task: a, cause: 'ability' }), { code: 'OUTCOME' });
  assert.throws(() => s.setOutcome({ task: a, verdict: 'failed', cause: 'none' }), { code: 'OUTCOME' });
  s.setOutcome({ task: a, verdict: 'failed', cause: 'ability', detail: '做错了', doneBy: { client: 'codex', model: 'gpt-fake', effort: 'medium' }, by: 'main-o' });
  is(a, 'failed', 'ability', 'confirmed'); assert.equal(of(a).doneBy.model, 'gpt-fake');
  s.setOutcome({ task: a, cause: 'external' }); is(a, 'failed', 'external', 'confirmed');
  s.setOutcome({ task: a, verdict: 'first_pass' }); is(a, 'first_pass', null, 'confirmed');
  await again(a); is(a, 'reworked', 'unspecified', 'auto');
  s.setOutcome({ task: a, voidReason: '测试任务' }); assert.equal(of(a).state, 'void'); assert.equal(s.outcomeStats({ category: 'edit' }).length, 0);
  s.setOutcome({ task: a, verdict: 'reworked', cause: 'ability' }); is(a, 'reworked', 'ability', 'confirmed');
  const again2 = await run('ECHO 记过再重派', { category: 'edit', retryOf: a }); assert.equal(again2.reminder, undefined); is(a, 'failed', 'ability', 'confirmed');
});

test('导入旧记录：只看不写、先备份、可重复、不盖主窗确认的；推断和确认分开数；够次数提示加档', async () => {
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await run('ECHO 旧' + i, { category: 'imp', model: 'sonnet', effort: 'low' })).id);
  s.setOutcome({ task: ids[0], verdict: 'reworked', cause: 'ability' }); take(ids[5]);
  const row = (task, x = {}) => ({ task, verdict: 'failed', cause: 'ability', detail: '漏做', done_by: { client: 'claude', model: 'opus', effort: 'high' }, source: 'inferred', evidence: '原话', ...x });
  const rows = [row(ids[0]), row(ids[1]), row(ids[2], { verdict: 'reworked', done_by: null }), row(ids[3], { verdict: 'first_pass', cause: null }), row(ids[4], { cause: null }), row('没有的任务'), row(ids[5], { verdict: 'x' })];
  const backups = () => fs.readdirSync(e.settings.data).filter((f) => f.includes('before-outcome-import')).length;
  const plan = s.importOutcomes({ rows, plan: true }); assert.deepEqual([plan.added, plan.kept, plan.bad.length, plan.backup, backups()], [4, 1, 2, null, 0]);
  const done = s.importOutcomes({ rows }); assert.equal(done.added, 4); assert.ok(fs.existsSync(done.backup));
  assert.deepEqual([s.importOutcomes({ rows }).duplicate, backups()], [4, 1]);
  assert.equal(s.importOutcomes({ rows: [row(ids[1], { detail: '改过' })] }).updated, 1);
  is(ids[0], 'reworked', 'ability', 'confirmed'); is(ids[1], 'failed', 'ability', 'inferred'); is(ids[4], 'failed', 'unspecified', 'inferred'); assert.equal(of(ids[1]).evidence, '原话');
  const [r] = s.outcomeStats({ category: 'imp' });
  assert.deepEqual([r.dispatched, r.judged, r.firstPass, r.noObjection, r.reworked, r.failed, r.ability, r.abilityInferred, r.unspecified, r.confirmed, r.inferred, r.auto, r.rate, r.smallSample, r.raiseEffort],
    [6, 6, 2, 1, 2, 2, 3, 2, 1, 1, 4, 1, 50, false, true]);
  assert.deepEqual(s.outcomes({ category: 'imp', cause: 'ability', source: 'inferred' }).map((x) => x.task).sort(), [ids[1], ids[2]].sort());
  const sonnet = s.options({ category: 'imp' }).find((o) => o.account === 'c-one').models.find((m) => m.model === 'sonnet');
  assert.deepEqual(sonnet.outcomes, { ability: 3, judged: 6, raiseEffort: ['low'] });
  assert.equal(s.options().find((o) => o.account === 'c-one').models.find((m) => m.model === 'sonnet').outcomes, null);
});

const identify = async () => ({ sessionId: 'main-o', client: 'claude', name: '主窗' });
const base = { name: 'mcp', category: 'mcp', difficulty: 'easy', client: 'claude', model: 'haiku', effort: 'none', chosen_by: 'main', reason: '测试' };

test('MCP：outcome 工具记、看、作废；派活名单带「能力不够」', async () => {
  const tools = createTools({ settings: e.settings, env: {}, identify, call: async (op, args) => s[OPS[op]](args) });
  const t = await tools.dispatch({ ...base, request_id: 'm1', cwd: e.work, prompt: 'ECHO x' }); await ended(s.outcomes({ category: 'mcp', pending: true })[0].task);
  const set = await tools.outcome({ action: 'set', task: t.task, verdict: 'failed', cause: 'ability', detail: '理解错' });
  assert.equal(set.verdict, '没做成'); assert.equal(set.cause, '模型能力不够'); assert.equal(t.outcome_note, undefined);
  assert.equal((await tools.outcome({ action: 'list', category: 'mcp' })).total, 1);
  assert.equal((await tools.outcome({ action: 'stats', category: 'mcp' })).rows[0].ability_rate, '100%');
  const options = await tools.options({ category: 'mcp', client: 'claude' }); assert.match(JSON.stringify(options), /haiku\[none\]·快手（能力不够 1）/); assert.equal(options.outcome_note, undefined);
  assert.equal((await tools.outcome({ action: 'void', task: t.task, void_reason: '试的' })).verdict, '已作废');
});

test('连着重启前的旧调度：派活、续跑、插话、看名单照常成功，只说一句统计要等重启', async () => {
  const sent = [], receipt = { id: '01234567-aaaa', name: 'x', status: { label: '排队' }, account: 'c-one', model: 'haiku' };
  const old = { whose: { task: null }, dispatch: receipt, show: receipt, resume: { label: '续跑' }, say: { label: '续跑' }, options: [{ client: 'claude', account: 'c-one', available: true, quota: { windows: [] }, models: [{ model: 'haiku', efforts: [], refusals: null }] }] };
  const call = async (op, args) => { sent.push(op); if (!(op in old)) throw Object.assign(new Error('没有这个操作：' + op), { code: 'OP' }); return old[op]; };
  const tools = createTools({ settings: e.settings, env: {}, identify, call });
  const d = await tools.dispatch({ ...base, request_id: 'o1', cwd: e.work, prompt: 'x', retry_of: '01234567', why: 'ability' });
  assert.equal(d.task, '01234567'); assert.equal(d.outcome_note, RESTART_NOTE);
  assert.equal((await tools.dispatch({ ...base, request_id: 'o2', cwd: e.work, prompt: 'x' })).outcome_note, undefined);
  assert.deepEqual(await tools.resume({ task: '01234567', request_id: 'o3', why: 'ability' }), { resumed: true, outcome_note: RESTART_NOTE });
  assert.deepEqual(await tools.resume({ task: '01234567', request_id: 'o4' }), { resumed: true });
  assert.deepEqual(await tools.say({ task: '01234567', text: 't', request_id: 'o5', why: 'external' }), { delivered: '续跑', outcome_note: RESTART_NOTE });
  const o = await tools.options({ category: 'dev' }); assert.equal(o.accounts.length, 1); assert.equal(o.outcome_note, RESTART_NOTE);
  assert.ok(Array.isArray(await tools.options({})));
  for (const a of [{ action: 'stats' }, { action: 'list' }, { action: 'set', task: 'a', verdict: 'failed' }, { action: 'void', task: 'a', void_reason: 'x' }]) assert.deepEqual(await tools.outcome(a), { outcome_note: RESTART_NOTE });
});

test('返工轮次：一个任务返几轮数几轮，逐条按先后给时间、原因和那句说明', async () => {
  const a = (await run('ECHO 轮', { category: 'rounds', difficulty: 'easy' })).id; take(a);
  await again(a, { why: 'unclear_task', whyDetail: '范围没写清' });
  await again(a, { why: 'ability', whyDetail: '漏了一半' });
  await again(a);
  const o = of(a);
  assert.deepEqual(o.reworks.map((r) => [r.via, r.causeLabel, r.detail]), [['resume', '任务没写清', '范围没写清'], ['resume', '模型能力不够', '漏了一半'], ['resume', '未说明', null]]);
  assert.ok(o.reworks.every((r, i) => r.at > 0 && (!i || r.at >= o.reworks[i - 1].at)), JSON.stringify(o.reworks));
  const b = (await run('ECHO 没返过', { category: 'rounds' })).id; take(b);
  assert.deepEqual(of(b).reworks, []);
  const [row] = s.outcomeStats({ category: 'rounds' });
  assert.deepEqual([row.dispatched, row.reworked, row.firstPass, row.rounds, row.ability], [2, 1, 1, 3, 1]);
  assert.deepEqual(s.outcomeStats({ category: 'rounds', byDifficulty: true }).map((r) => [r.difficulty, r.dispatched, r.rounds]).sort((x, y) => y[2] - x[2]), [['easy', 1, 3], [null, 1, 0]]);
  // 还在返工、没结论的任务，已经返过的轮数照样数
  await s.resume({ task: b, text: 'SLOW 4', requestId: 'slow-rounds', why: 'ability' });
  assert.deepEqual([s.outcomeStats({ category: 'rounds' })[0].pending, s.outcomeStats({ category: 'rounds' })[0].rounds], [1, 4]);
  await ended(b);
});

test('先因能力不够返过工，后来又以「没有问题」续跑做完：前面那次不被盖掉', async () => {
  const a = (await run('ECHO 先做', { category: 'keep' })).id; take(a);
  await again(a, { why: 'ability', whyDetail: '没提换号的影响' });
  await again(a, { why: 'none' }); take(a);
  is(a, 'reworked', 'ability', 'confirmed'); assert.equal(of(a).detail, '没提换号的影响');
  assert.deepEqual(of(a).reworks.map((r) => [r.causeLabel, r.detail]), [['模型能力不够', '没提换号的影响']]);
  assert.equal(s.outcomeStats({ category: 'keep' })[0].rounds, 1);
});
