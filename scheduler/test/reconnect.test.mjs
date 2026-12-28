import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { makeEnv, until, sleep } from './env.mjs';
import { Engine } from '../lib/engine.mjs';
import { Accounts } from '../lib/accounts.mjs';

test('新连接能查同一后台会话、离线结果和待授权；历史不能替代实时取消事件', async t => {
  const e = await makeEnv(), a = new Accounts(e.settings);
  const engine = new Engine(e.settings, { accounts: a.usable(), data: a.registry() });
  t.after(async () => { await engine.stop(); e.clean(); });
  await engine.start();
  const ids = {};
  const pause = Number(process.env.SCHED_PROBE_MS || 2500);
  for (const [name, prompt] of Object.entries({ live: 'SLOW 180', ask: 'ASK', cancel: 'SLOW 180', fail: 'QUOTA', done: 'SLOW 2' })) {
    const agentId = ids[name] = randomUUID();
    await engine.create({ taskId: agentId, agentId, account: 'c-one', cwd: e.work, model: 'haiku', title: name, prompt });
  }
  await until(async () => (await engine.snapshot(ids.ask))?.pendingPermissions?.length);
  const before = await until(async () => { const snap = await engine.snapshot(ids.live); return snap.persistence?.sessionId && snap; });
  await until(async () => {
    const page = await engine.timeline(ids.cancel, { direction: 'tail', limit: 10, projection: 'projected' });
    return page.entries.some(e => e.item.type === 'assistant_message') && (await engine.snapshot(ids.cancel)).activeTurn;
  });
  await engine.cancel(ids.cancel);
  await until(async () => !(await engine.snapshot(ids.cancel)).activeTurn);
  const old = engine.client;
  const fresh = new old.constructor({ ...old.config });
  await old.close();
  await sleep(pause);
  engine.client = fresh;
  await fresh.connect();
  await fresh.fetchAgents({ includeBackground: true, subscribe: {} });
  for (const [key, id] of Object.entries(ids)) {
    const snap = await engine.snapshot(id);
    const page = await engine.timeline(id, { direction: 'tail', limit: 20, projection: 'projected' });
    t.diagnostic(JSON.stringify([key,snap?.status,snap?.pendingPermissions?.length,page.entries.map(i=>i.item.type)]));
    assert.equal(snap.id, id);
    if (key === 'live') {
      assert.ok(snap.activeTurn);
      assert.ok(before.persistence.sessionId);
      assert.equal(snap.persistence.sessionId, before.persistence.sessionId);
    }
    if (key === 'ask') assert.equal(snap.pendingPermissions.length, 1);
    if (key === 'done') assert.match(JSON.stringify(page.entries), /SLOW-DONE/);
    if (key === 'cancel' || key === 'fail') assert.ok(!snap.activeTurn);
  }
});
