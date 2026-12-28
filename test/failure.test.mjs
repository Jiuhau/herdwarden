import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGateway, pipeName } from '../src/gateway.mjs';
import { call, fakeHerdr, send } from './helpers/fake-herdr.mjs';
import { address, setup, waitFor } from './helpers/setup.mjs';

const allow = () => ({ action: 'forward' });

test('故障一：网关停了，调用方直接连不上，上游收不到任何东西', async (t) => {
  const { gate, herdr, gateway } = await setup(t, { decide: allow });
  await gateway.stop();
  await assert.rejects(call(gate, 'pane.close', { pane_id: 'w1:p1' }), { code: 'ENOENT' });
  assert.equal(herdr.requests.length, 0);
});

test('故障一：网关进程被强杀，正在等答复的写操作断开，不会重发', async (t) => {
  const real = address('herdr.sock'), gate = address('gateway.sock'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdwarden-kill-'));
  const policy = path.join(dir, 'allow.mjs');
  fs.writeFileSync(policy, 'export const decide = () => ({ action: "forward" });');
  const herdr = await fakeHerdr(real, { reply: () => true }); // 收下但不答
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/herdr-gateway.mjs', import.meta.url)),
    '--listen', gate, '--upstream', real, '--policy', policy], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  t.after(async () => { child.kill(); await herdr.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const pending = send(gate, '{"id":"k","method":"pane.close","params":{"pane_id":"w1:p1"}}\n').catch((e) => e.code);
  await waitFor(() => herdr.requests.length === 1);
  child.kill('SIGKILL');
  assert.ok(['', 'EPIPE', 'ECONNRESET'].includes(await pending));
  await delay(300);
  assert.equal(herdr.requests.length, 1);
  await assert.rejects(call(gate, 'pane.close'), { code: 'ENOENT' });
});

test('故障二：上游没开，写操作和查询都报错并说明没发出去', async (t) => {
  const { gate, real } = await setup(t, { upstream: false, decide: allow });
  for (const method of ['pane.close', 'pane.list']) {
    const { error } = await call(gate, method, { pane_id: 'w1:p1' });
    assert.equal(error.code, 'gateway_upstream_unavailable');
    assert.match(error.message, /没有发出去/);
  }
  const herdr = await fakeHerdr(real); // 上游回来后，之前失败的不会补发，新请求正常
  t.after(() => herdr.stop());
  await delay(200);
  assert.equal(herdr.requests.length, 0);
  assert.equal((await call(gate, 'ping')).result.type, 'pong');
});

test('故障三：上游收到请求后断开（没回或只回半行），报结果不确定，只发过一次', async (t) => {
  let half = false;
  const { gate, herdr } = await setup(t, { decide: allow, reply: (s) => {
    if (half) s.end('{"id":"r1","resu'); else s.destroy();
    return true;
  } });
  for (half of [false, true]) {
    const { id, error } = await call(gate, 'pane.close', { pane_id: 'w1:p1' });
    assert.equal(id, 'r1');
    assert.equal(error.code, 'gateway_upstream_interrupted');
    assert.match(error.message, /不确定.*没有重发.*不要直接重发/);
  }
  await delay(200);
  assert.equal(herdr.requests.length, 2);
});

test('故障三：客户端请求发到一半断开，半截请求不转发，网关继续工作', async (t) => {
  const { gate, herdr, logs } = await setup(t, { decide: allow });
  await new Promise((resolve) => {
    const s = net.connect(pipeName(gate), () => s.write('{"id":"h","method":"pane.close","par', () => setTimeout(() => s.destroy(), 50)));
    s.on('close', resolve);
  });
  await waitFor(() => logs.some((e) => e.event === 'client_closed_before_request'));
  assert.equal(herdr.requests.length, 0);
  assert.equal((await call(gate, 'ping')).result.type, 'pong');
});

test('地址冲突：不能指向自己，也不能抢已经在用的地址', async (t) => {
  const { gate, real } = await setup(t);
  assert.throws(() => createGateway({ listen: gate, upstream: gate }), /不能相同/);
  await assert.rejects(createGateway({ listen: gate, upstream: real }).start(), { code: 'EADDRINUSE' });
});
