import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { makeEnv, until, alive } from './env.mjs';
import { RuntimeClient, descriptor } from '../lib/runtime-client.mjs';

test('底座独立存活、单写、鉴权、补发回执与离线结果；外壳、worker、底座退出均清场', async t => {
  const e = await makeEnv(), s = e.settings;
  let client = new RuntimeClient(s);
  t.after(async () => { try { await client.stop(); } finally { t.diagnostic(fs.readFileSync(path.join(s.data,'logs/runtime.log'),'utf8').slice(-500)); e.clean(); } });
  await client.start();
  const other = new RuntimeClient(s), file = JSON.parse(fs.readFileSync(descriptor(s)));
  await assert.rejects(other.connect({ ...file, token: 'wrong' }), { code: 'AUTH' });
  await assert.rejects(other.connect({ ...file, instance: 'wrong' }), { code: 'PROTOCOL' });
  await assert.rejects(other.connect(file), { code: 'BUSY' });
  const taskId = randomUUID(), agentId = randomUUID();
  const spec = { taskId, agentId, run: 1, cwd: e.work, title: '实例', account: 'c-one', model: 'haiku',
    env: { AGENT_TASK_ID: taskId, AGENT_TASK_PARENT: 'test', AGENT_TASK_HANDOFF: path.join(s.data, 'handoffs', taskId, '1.md') }, prompt: 'SLOW 3' };
  await assert.rejects(client.create({ ...spec, env: { ...spec.env, PATH: 'x' } }), /模板/);
  await client.create(spec);
  const sid = await until(async () => (await client.snapshot(agentId))?.persistence?.sessionId);
  const procs = await client.host.taskProcesses(taskId);
  assert.ok(procs.length >= 3);
  const old = client;
  old.detach();
  await assert.rejects(old.call('shutdown'));
  await until(() => e.calls('c-one').some(x => x.child && !alive(x.child)));
  client = other;
  await client.start();
  assert.equal(client.generation, old.generation);
  assert.equal((await client.snapshot(agentId)).persistence.sessionId, sid);
  await client.create(spec);
  assert.equal(e.calls('c-one').filter(x => x.user).length, 1);
  await until(async () => (await client.events(agentId, 0)).some(x => JSON.parse(x.event).type === 'turn_completed'));
  for (const part of ['host', 'worker', 'runtime']) {
    const worker = client.host.started.child.pid, gen = client.generation;
    t.diagnostic(part);
    process.kill({ host: client.host.pid, worker, runtime: client.pid }[part]);
    await until(() => !client.up && !alive(worker) && !alive(client.host.pid) && !procs.some(p => alive(p.pid)));
    client = new RuntimeClient(s);
    await client.start();
    assert.notEqual(client.generation, gen);
  }
});
