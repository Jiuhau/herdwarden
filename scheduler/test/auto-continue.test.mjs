// 快满续接不靠钩子：四家到线、没送到重试、和钩子不重复、开关、身份说明。全用假程序，用量由测试写进假的会话记录。
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { bandOf, bucketOf, recordUsage } from '../lib/context.mjs';
import { switchOn } from '../lib/switches.mjs';
import { registry } from '../lib/shared.mjs';
import { startApi, ensureToken } from '../lib/api.mjs';

let e, s, n = 0;
before(async () => { e = await makeEnv({ tickMs: 200, contextHookGraceMs: 1500 }); s = await new Scheduler(e.settings).start(); }, { timeout: 90_000 });
after(async () => { await s?.stop({ force: true }).catch(() => {}); e?.clean(); });
afterEach(async () => { for (const r of s.store.openRuns()) await s.stopTask({ task: r.task, why: '测试收尾' }); });

const PICK = { claude: { account: 'c-one', model: 'haiku', effort: 'none' }, codex: { account: 'x-one', model: 'gpt-fake', effort: 'medium' }, agy: { account: 'g-one', model: 'gemini-fake', effort: 'high' }, kimi: { account: 'k-one', model: 'k3', effort: 'none' } };
const home = (client) => path.join(e.root, 'home', PICK[client].account);
const go = async (client, prompt = 'LONG 原任务正文') => (await s.dispatch({ requestId: 'r' + ++n, parent: 'main-' + n, parentClient: 'claude', name: '任务' + n, category: 'general', prompt, cwd: e.work, client, chosenBy: 'main', reason: '测试', ...PICK[client] })).id;
const ended = (id, ms) => until(() => { const r = s.result({ task: id }); return r.reason && !s.store.openRun(id) && r; }, ms, '任务结束 ' + id);
const events = (id, kind) => s.store.all('SELECT data FROM events WHERE task=? AND kind=? ORDER BY seq', id, kind).map((r) => JSON.parse(r.data));
const session = (id) => until(() => s.store.openRun(id)?.phase === 'sent' && s.store.session(id), 20_000, '会话');

// ---- 各家会话记录的最小样子 ----
const varint = (v) => { const out = []; do { out.push((v & 127) | (v > 127 ? 128 : 0)); v = Math.floor(v / 128); } while (v); return Buffer.from(out); };
const num = (f, v) => Buffer.concat([varint(f * 8), varint(v)]), msg = (f, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([varint(f * 8 + 2), varint(b.length), b]); };
const put = (file, ...rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join('')); };
const WRITE = {
  claude: (h, id, used) => put(path.join(h, 'projects', 'fake', id + '.jsonl'), { type: 'assistant', message: { role: 'assistant', content: [], usage: { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: used - 1002, output_tokens: 9 } } },
    { type: 'assistant', isSidechain: true, message: { usage: { input_tokens: 7 } } }),
  codex: (h, id, used) => put(path.join(h, 'sessions', '2026', '12', '22', `rollout-2026-12-22T00-00-00-${id}.jsonl`), { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: used }, model_context_window: 828400 } } }),
  kimi: (h, id, used) => put(path.join(h, 'sessions', 'wd', id, 'agents', 'main', 'wire.jsonl'), { type: 'usage.record', agentId: 'main', usage: { inputOther: 400, output: 100, inputCacheRead: used - 500, inputCacheCreation: 0 } }, { type: 'usage.record', agentId: 'sub', usage: { inputOther: 1 } }),
  agy: (h, id, used, window = 1048576) => {
    const file = path.join(h, 'antigravity-cli', 'conversations', id + '.db'); fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file); db.exec('CREATE TABLE IF NOT EXISTS gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
    db.prepare('INSERT INTO gen_metadata(data) VALUES(?)').run(Buffer.concat([msg(1, msg(4, num(2, 1000), num(5, used - 1000))), msg(3, msg(13, msg(2, num(22, window))))])); db.close();
  },
};
const use = (client, id, used, ...rest) => WRITE[client](home(client), id, used, ...rest);
const hookOn = (client) => { const f = { claude: 'settings.json', codex: 'hooks.json', kimi: 'config.toml', agy: 'config/hooks.json' }[client], file = path.join(home(client), f); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '# context-watch.mjs session-opening.mjs'); return () => fs.rmSync(file); };

test('后台任务现读提醒配置，单独设线不能晚于总线', async () => {
  const id = await go('claude', 'SLOW 60');
  const file = path.join(e.root, 'config.json');
  const old = s.env;
  s.env = { ...old, HERDWARDEN_HOME: e.root };
  try {
    const line = async () => {
      const { first, step } = (await s.context()).find(row => row.task === id);
      return { first, step };
    };
    assert.deepEqual(await line(), { first: 300_000, step: 50_000 });
    const limits = { first: 220_000, step: 12_000 };
    fs.writeFileSync(file, JSON.stringify({ scheduler: { contextReminders: limits } }));
    assert.deepEqual(await line(), limits);
    assert.deepEqual(bandOf({ client: 'agy' }, {}, limits), { first: 220_000, step: 80_000 });
    assert.equal(s.contextLine({ task: id, first: 400_000 }).first, 220_000);
    fs.writeFileSync(file, JSON.stringify({ scheduler: { contextReminders: { first: 180_000 } } }));
    assert.deepEqual(await line(), { first: 180_000, step: 50_000 });
  } finally {
    s.env = old;
    fs.rmSync(file, { force: true });
  }
});

test('四家的会话记录都读得出用量，档位和钩子一样', () => {
  const h = path.join(e.root, 'read'), read = (client, sessionId) => recordUsage({ client, home: h, sessionId, registry });
  for (const c of Object.keys(PICK)) { WRITE[c](h, 'sid-' + c, 123_456); assert.equal(read(c, 'sid-' + c).used, 123_456, c); WRITE[c](h, 'sid-' + c, 200_000); assert.equal(read(c, 'sid-' + c).used, 200_000, c); assert.equal(read(c, 'none'), null); }
  assert.equal(read('agy', 'sid-agy').window, 1048576);
  put(path.join(h, 'sessions', '2026', '12', '22', 'rollout-2026-12-22T00-00-00-sid-codex.jsonl'), { type: 'compacted' });
  assert.equal(read('codex', 'sid-codex'), null, '刚压缩过，旧数不算');
  const cap = { contextReminders: [{ model: 'gpt-6.1-sol', efforts: ['high', 'xhigh'], first: 300_000 }] }, first = (x) => bandOf(x, cap).first;
  assert.equal(first({ client: 'codex', model: 'gpt-6.1-sol', effort: 'high' }), 300_000);
  assert.equal(first({ client: 'codex', model: 'gpt-6.1-sol', effort: 'xhigh' }), 300_000);
  assert.equal(bandOf({ client: 'codex', model: 'x', effort: 'high' }, {
    contextReminders: [{ model: 'x', efforts: ['high'], first: 400_000 }],
  }).first, 300_000);
  assert.equal(first({ client: 'codex', model: 'gpt-6.1-sol', effort: 'medium' }), 300_000);
  assert.deepEqual(bandOf({ client: 'agy', window: 524_288 }), { first: 300_000, step: 80_000 });
  assert.deepEqual(bandOf({ client: 'agy' }), { first: 300_000, step: 80_000 });
  assert.deepEqual(bandOf({ client: 'agy', window: 1048576 }), { first: 300_000, step: 50_000 });
  assert.deepEqual([299_999, 300_000, 349_999, 350_000].map((u) => bucketOf(u, bandOf({ client: 'claude' }))), [-1, 0, 0, 1]);
});

for (const client of Object.keys(PICK)) test(`${client} 到线：调度提醒一次，写完续接换新会话做完，账号不变`, { timeout: 60_000 }, async () => {
  const id = await go(client), sid = await session(id);
  use(client, sid, 290_000); await sleep(900);
  assert.equal(events(id, 'context-reminded').length, 0, '没到线不提醒');
  use(client, sid, 310_000);
  const r = await ended(id, 40_000); assert.equal(r.reason, 'done', JSON.stringify([r, events(id, 'context-remind-failed')])); assert.match(r.text, /LONG-DONE/);
  const told = events(id, 'context-reminded'); assert.equal(told.length, 1); assert.equal(told[0].by, 'scheduler'); assert.equal(told[0].used, 310_000);
  assert.deepEqual(r.renewals, [`第 1 轮后换会话（账号没变：${PICK[client].account}）`]);
  assert.ok(!s.detail({ task: id }).messages.length, '提醒不算主窗插的话'); assert.ok(!JSON.parse(s.store.lastEvent(id, 'continued').data).tail.includes('主窗中途补充过'));
  assert.deepEqual(s.inbox({ parent: s.store.task(id).parent }).map((i) => i.kind), ['done'], '不打扰主窗');
});

test('提醒没送到：任务照跑，下次巡检再试，送到后不再发', { timeout: 60_000 }, async () => {
  const id = await go('claude', 'SLOW 60'), sid = await session(id), send = s.engine.send; let calls = 0;
  s.engine.send = async (...a) => { if (++calls < 3) throw new Error('假装没送到'); return send(...a); };
  try {
    use('claude', sid, 470_000);
    await until(() => calls === 1); assert.equal(s.view({ id }).status.code, 'running');
    await until(() => events(id, 'context-reminded').length); assert.equal(events(id, 'context-remind-failed').length, 2);
    const count = calls; await sleep(800); assert.equal(calls, count);
  } finally { s.engine.send = send; }
});

const unsent = () => s.health().alerts.filter((a) => /上下文提醒没送到/.test(a.message));

test('没送到的提示恢复就撤：几个任务各算各的，送到、回到线下、在写续接、任务结束都撤，别的意外错误不动', { timeout: 90_000 }, async () => {
  const send = s.engine.send, down = new Set(), agent = (id) => s.store.task(id).agent_id;
  s.engine.send = async (...a) => { if (down.has(a[0])) throw new Error('假装没送到'); return send(...a); };
  s.fault('别的意外', new Error('留着'));
  try {
    const ids = []; for (let i = 0; i < 4; i++) { const id = await go('claude', 'SLOW 60'); down.add(agent(id)); ids.push([id, await session(id)]); }
    const [[a], [b, sidB], [c], [d]] = ids, failed = (id) => events(id, 'context-remind-failed').length, sum = (...list) => list.reduce((x, id) => x + failed(id), 0);
    for (const [, sid] of ids) use('claude', sid, 470_000);
    await until(() => ids.every(([id]) => failed(id) === 5), 30_000, '都试满');
    assert.deepEqual(unsent().map((x) => x.count), [20], '同样的话合成一条');
    // 涨到下一档重新试：a 送到了，只撤它的
    down.delete(agent(a)); use('claude', ids[0][1], 520_000); await until(() => events(a, 'context-reminded').length, 20_000, '送到');
    assert.deepEqual(unsent().map((x) => x.count), [sum(b, c, d)], '没恢复的还在');
    use('claude', sidB, 100_000); await until(() => unsent()[0]?.count === sum(c, d), 20_000, 'b 回到线下');
    const { handoff } = s.store.task(c); fs.mkdirSync(path.dirname(handoff), { recursive: true }); fs.writeFileSync(handoff, '在写续接'); await until(() => unsent()[0]?.count === sum(d), 20_000, 'c 在写续接');
    await s.stopTask({ task: d }); assert.deepEqual(unsent(), []);
    assert.ok(s.health().alerts.some((x) => x.kind === 'error' && /别的意外/.test(x.message)), '别的照旧留 24 小时');
  } finally { s.engine.send = send; }
});

test('总登记写坏、底座拒收，试满次数以后修好：任务还在跑、也不再发，提示照样撤', { timeout: 60_000 }, async () => {
  const id = await go('claude', 'SLOW 60'), sid = await session(id), good = fs.readFileSync(e.settings.registry, 'utf8');
  try {
    fs.writeFileSync(e.settings.registry, '{半截'); use('claude', sid, 470_000);
    await until(() => events(id, 'context-remind-failed').length === 5, 30_000, '试满');
    assert.match(events(id, 'context-remind-failed')[0].why, /请排空后更新底座/);
    await sleep(600); assert.deepEqual(unsent().map((a) => a.count), [5], '没修好就一直在');
  } finally { fs.writeFileSync(e.settings.registry, good); }
  await until(() => !unsent().length, 10_000, '撤掉');
  assert.equal(s.view({ id }).status.code, 'running'); assert.equal(events(id, 'context-reminded').length, 0);
});

test('一直送不到：试 5 次就停，任务不受影响', { timeout: 60_000 }, async () => {
  const id = await go('claude', 'SLOW 60'), sid = await session(id), send = s.engine.send; let calls = 0;
  s.engine.send = async () => { calls++; throw new Error('假装没送到'); };
  try { use('claude', sid, 470_000); await until(() => calls === 5); await sleep(900); assert.equal(calls, 5); assert.equal(s.view({ id }).status.code, 'running'); } finally { s.engine.send = send; }
});

test('底座收到了但回话丢了：不发第二遍', { timeout: 60_000 }, async () => {
  const id = await go('claude', 'SLOW 60'), sid = await session(id), send = s.engine.send; let calls = 0;
  s.engine.send = async (...a) => { calls++; await send(...a); await sleep(500); throw new Error('丢应答'); };
  try { use('claude', sid, 470_000); await until(() => events(id, 'context-reminded').length); await sleep(600); assert.equal(calls, 1); assert.equal(e.calls('c-one').filter((c) => c.user?.includes(id) && /到红线了/.test(c.user)).length, 1); } finally { s.engine.send = send; }
});

test('钩子还在：它提醒过就不再说；它没说调度才说，并在它的记录里占住这一档', { timeout: 90_000 }, async () => {
  const state = { claude: ['context-watch', (b) => ({ bucket: b, policy: 'background-v1' })], codex: ['context-watch-state', (b) => ({ key: 'x', at: 1, level: 300_000 + b * 50_000, policy: 'background-v1' })], kimi: ['hooks/context-watch-state', (b) => ({ lastLevel: 300_000 + b * 50_000, policy: 'background-v1' })] };
  for (const client of Object.keys(state)) {
    const off = hookOn(client), [dir, make] = state[client];
    try {
      const id = await go(client, 'SLOW 60'), sid = await session(id), file = path.join(home(client), dir, sid + '.json');
      use(client, sid, 310_000); await sleep(500);
      assert.equal(events(id, 'context-reminded').length, 0, '先等钩子');
      put(file, make(0));
      await until(() => events(id, 'context-reminded').length, 10_000, '认出钩子提醒过'); assert.equal(events(id, 'context-reminded')[0].by, 'hook');
      if (client === 'kimi') continue; // 打断型的一个会话只说一次
      use(client, sid, 360_000);
      await until(() => events(id, 'context-reminded').length === 2, 10_000, '下一档'); assert.equal(events(id, 'context-reminded')[1].by, 'scheduler');
      const st = JSON.parse(fs.readFileSync(file, 'utf8')); assert.equal(st.policy, 'background-v1'); assert.equal(st.by, 'scheduler');
      if (client === 'claude') assert.equal(st.bucket, 1);
      else { const f = fs.statSync(path.join(home(client), 'sessions', '2026', '12', '22', `rollout-2026-12-22T00-00-00-${sid}.jsonl`), { bigint: true }); assert.deepEqual([st.key, st.level], [`${f.dev}:${f.ino}`, 350_000]); assert.ok(JSON.stringify(st).length < 512); }
    } finally { off(); for (const r of s.store.openRuns()) await s.stopTask({ task: r.task }); }
  }
});

test('Kimi、agy 的钩子没出声：等过了由调度说一次，并占住这一档', { timeout: 60_000 }, async () => {
  for (const [client, file, want] of [['kimi', (id) => `hooks/context-watch-state/${id}.json`, { lastLevel: 300_000 }], ['agy', (id) => `antigravity-cli/cache/ctx-watch-${id}.json`, { bucket: 0, win: 1048576, model: null }]]) {
    const off = hookOn(client);
    try {
      const id = await go(client, 'SLOW 60'), sid = await session(id); use(client, sid, 310_000);
      await until(() => events(id, 'context-reminded').length, 10_000, client); const st = JSON.parse(fs.readFileSync(path.join(home(client), file(sid)), 'utf8'));
      for (const [k, v] of Object.entries({ ...want, policy: 'background-v1', by: 'scheduler' })) assert.equal(st[k], v, client + k);
    } finally { off(); }
  }
});

test('压缩后回落：再越线重新提醒；同一档不重复，调度重启后也不重复', { timeout: 60_000 }, async () => {
  const id = await go('claude', 'SLOW 60'), sid = await session(id), count = () => events(id, 'context-reminded').length;
  use('claude', sid, 310_000); await until(() => count() === 1); use('claude', sid, 330_000); await sleep(700); assert.equal(count(), 1);
  use('claude', sid, 60_000); await until(() => events(id, 'context-reset').length); use('claude', sid, 305_000); await until(() => count() === 2);
  await s.stop({ detach: true }); s = await new Scheduler(e.settings).start(); await sleep(1000); assert.equal(count(), 2); assert.equal(s.view({ id }).status.code, 'running');
});

test('关掉就不提醒；单设的提醒线只管这个会话；context 列得出两边的数', { timeout: 60_000 }, async () => {
  switchOn(e.settings, 'auto-continue', false);
  const id = await go('claude'), sid = await session(id);
  try { use('claude', sid, 310_000); await sleep(900); assert.equal(events(id, 'context-reminded').length, 0); } finally { switchOn(e.settings, 'auto-continue', true); }
  await ended(id, 30_000);
  const b = await go('claude'), sb = await session(b); use('claude', sb, 80_000);
  assert.throws(() => s.contextLine({ task: b, first: 5 }), { code: 'MISSING' });
  assert.equal(s.contextLine({ task: b, first: 400_000 }).first, 300_000);
  s.contextLine({ task: b, first: 200_000 });
  const row = (await s.context()).find((x) => x.task === b); assert.deepEqual([row.record, row.first, row.custom, row.reminded], [80_000, 200_000, true, null]);
  s.contextLine({ task: b, first: 70_000 });
  const r = await ended(b, 30_000); assert.equal(r.reason, 'done'); assert.equal(r.renewals.length, 1); assert.equal(events(b, 'context-reminded').length, 1);
});

test('身份说明：没装开场钩子写进正文，装着就不写；登记的任务正文不变', { timeout: 60_000 }, async () => {
  const said = (id) => e.calls('c-one').find((c) => c.user?.includes('ECHO ' + id)).user;
  const a = await go('claude', 'ECHO 甲甲'); await ended(a); assert.match(said('甲甲'), new RegExp(`【后台任务 ${a}】你由调度程序在后台运行`)); assert.ok(!said('甲甲').includes('herdr_dispatch'), '不再提停用的工具名'); assert.equal(s.detail({ task: a }).prompt, 'ECHO 甲甲');
  const off = hookOn('claude'); try { await ended(await go('claude', 'ECHO 乙乙')); assert.ok(!said('乙乙').includes('【后台任务')); } finally { off(); }
});

test('命令行：两个开关能看能改、不用重启；context、context-line、result 都接得上', { timeout: 60_000 }, async () => {
  const file = path.join(e.root, 'settings.json'); fs.writeFileSync(file, JSON.stringify(e.settings));
  const api = await startApi(s, { port: e.settings.apiPort, token: ensureToken(e.settings.tokenFile), onShutdown: async () => {} });
  const cli = async (...a) => (await promisify(execFile)(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '..', 'cli.mjs'), ...a], { windowsHide: true, env: { ...process.env, AGENT_SCHED_SETTINGS: file } })).stdout.trim();
  try {
    assert.match(await cli('auto-continue'), /：pi 开，claude 开，codex 开，agy 开，kimi 开$/); assert.match(await cli('auto-switch', 'off'), /：关$/); assert.equal(switchOn(e.settings, 'auto-switch'), false); assert.equal(switchOn(e.settings, 'auto-continue'), true); assert.match(await cli('auto-switch', 'on'), /：开$/);
    const id = await go('claude'), sid = await session(id); use('claude', sid, 80_000);
    assert.match(await cli('context'), /会话记录 80000，底座 .*线 300000/); assert.match(await cli('context-line', id, '70000'), /70000 就提醒/);
    await ended(id, 30_000); assert.match(await cli('result', id), /第 1 轮后换会话（账号没变：c-one）[\s\S]*LONG-DONE/);
  } finally { await api.close(); }
});
