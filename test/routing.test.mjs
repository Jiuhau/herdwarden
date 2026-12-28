import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createGateway, pipeName } from '../src/gateway.mjs';
import { fileLog } from '../src/log.mjs';
import { FORWARDED, GUARDED } from '../src/methods.mjs';
import { call, fakeHerdr, send } from './helpers/fake-herdr.mjs';
import { address, setup, waitFor } from './helpers/setup.mjs';

test('转发：查询、状态上报、命名和其他写操作原样送达，答复原样返回', async (t) => {
  const { gate, herdr } = await setup(t);
  const methods = Object.values(FORWARDED).flat().filter((m) => !['ping', 'events.subscribe'].includes(m));
  await Promise.all(methods.map(async (method) => {
    assert.deepEqual(await call(gate, method, { pane_id: 'w1:p1' }), { id: 'r1', result: { type: 'ok', echo: method } });
  }));
  // 字段顺序、空格、中文、没见过的字段都不动
  const raw = '{ "params":{"label":"中文 名字","将来字段":1}, "method":"tab.rename","id":"x-1" }\n';
  await send(gate, raw);
  assert.equal(herdr.requests.at(-1).raw, raw);
});

test('转发：请求分多次到达、答复很大也完整', async (t) => {
  const big = '汉'.repeat(700_000);
  const { gate, herdr } = await setup(t, { reply: (s, r) => { s.end(JSON.stringify({ id: r.id, result: { text: big } }) + '\n'); return true; } });
  const bytes = Buffer.from('{"id":"慢","method":"pane.read","params":{"pane_id":"w1:p1"}}\n');
  const reply = await new Promise((resolve, reject) => {
    const parts = [];
    const s = net.connect(pipeName(gate), async () => {
      for (let i = 0; i < bytes.length; i += 7) { s.write(bytes.subarray(i, i + 7)); await delay(2); }
    });
    s.on('data', (d) => parts.push(d)).on('error', reject).on('close', () => resolve(Buffer.concat(parts).toString()));
  });
  assert.equal(JSON.parse(reply).result.text, big);
  assert.equal(herdr.requests[0].request.id, '慢');
});

test('订阅：长时间没动静也不断，事件按序送达，两边断开互相传递', async (t) => {
  const { gate, herdr } = await setup(t);
  const lines = [];
  let closed = false, buffer = '';
  const open = () => {
    const s = net.connect(pipeName(gate), () => s.write('{"id":"s","method":"events.subscribe","params":{"subscriptions":[{"type":"tab.created"}]}}\n'));
    s.on('data', (d) => { buffer += d; const all = buffer.split('\n'); buffer = all.pop(); lines.push(...all.map((l) => JSON.parse(l))); });
    s.on('error', () => {}).on('close', () => { closed = true; });
    return s;
  };
  const first = open();
  await waitFor(() => lines.length === 1);
  assert.equal(lines[0].result.type, 'subscription_started');
  await delay(1500);
  assert.equal(closed, false);
  for (let i = 0; i < 500; i++) herdr.emit({ event: 'tab.created', data: { i } });
  await waitFor(() => lines.length === 501);
  assert.deepEqual(lines.slice(1).map((l) => l.data.i), [...Array(500).keys()]);
  first.destroy(); // 客户端走了，上游那条也要收掉
  await waitFor(() => herdr.subscribers.size === 0);

  closed = false; lines.length = 0;
  open();
  await waitFor(() => lines.length === 1);
  for (const s of herdr.subscribers) s.destroy(); // 上游断了，客户端也要知道
  await waitFor(() => closed);
});

test('分流：几类写操作默认都拒绝，一个也不到上游', async (t) => {
  const { gate, herdr, logs } = await setup(t);
  await Promise.all(Object.values(GUARDED).flat().map(async (method) => {
    const { id, error } = await call(gate, method, { pane_id: 'w1:p1' });
    assert.equal(id, 'r1');
    assert.equal(error.code, 'gateway_denied');
    assert.match(error.message, /AI 不能直接/);
    assert.match(error.message, /agent_control|用户本人/);
  }));
  assert.equal(herdr.requests.length, 0);
  assert.equal(logs.filter((e) => e.event === 'denied').length, Object.values(GUARDED).flat().length);
});

test('分流：判断模块可以换；放行才转发，出错或乱答按拒绝', async (t) => {
  const answers = { 'pane.close': { action: 'forward' }, 'tab.close': undefined, 'workspace.close': { action: '好' } };
  const { gate, herdr } = await setup(t, { decide: async ({ method, params }) => {
    if (method === 'server.stop') throw new Error('坏了');
    assert.equal(params.pane_id, 'w1:p1');
    return answers[method];
  } });
  assert.equal((await call(gate, 'pane.close', { pane_id: 'w1:p1' })).result.type, 'ok');
  for (const method of ['tab.close', 'workspace.close', 'server.stop']) {
    assert.equal((await call(gate, method, { pane_id: 'w1:p1' })).error.code, 'gateway_denied');
  }
  assert.deepEqual(herdr.requests.map((r) => r.request.method), ['pane.close']);
});

test('未知方法：原样转发并记日志', async (t) => {
  const { gate, herdr, logs } = await setup(t);
  const raw = '{"id":"n","method":"future.magic","params":{"x":[1,2]}}\n';
  assert.equal(JSON.parse(await send(gate, raw)).result.echo, 'future.magic');
  assert.equal(herdr.requests[0].raw, raw);
  assert.ok(logs.some((e) => e.event === 'forwarded' && e.category === 'unknown' && e.method === 'future.magic'));
});

test('不合法的请求不转发；同一连接夹带的第二条也不转发', async (t) => {
  const { gate, herdr, logs } = await setup(t);
  assert.equal(JSON.parse(await send(gate, '乱七八糟\n')).error.code, 'gateway_invalid_request');
  assert.equal(JSON.parse(await send(gate, '{"id":"a","params":{}}\n')).error.code, 'gateway_invalid_request');
  assert.equal(herdr.requests.length, 0);
  await send(gate, '{"id":"1","method":"ping","params":{}}\n{"id":"2","method":"pane.close","params":{"pane_id":"w1:p1"}}\n');
  assert.deepEqual(herdr.requests.map((r) => [r.request.method, r.extra]), [['ping', 0]]);
  assert.ok(logs.some((e) => e.event === 'extra_input_dropped'));
});

test('日志不记正文', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'herdwarden-log-')), 'gateway.log');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const real = address('herdr.sock'), gate = address('gateway.sock');
  const herdr = await fakeHerdr(real), gateway = createGateway({ listen: gate, upstream: real, log: fileLog(file) });
  await gateway.start();
  t.after(async () => { await gateway.stop(); await herdr.stop(); });
  await call(gate, 'pane.send_text', { pane_id: 'w1:p1', text: '机密正文' });
  await call(gate, 'tab.rename', { tab_id: 'w1:t1', label: '机密正文' });
  await call(gate, 'future.magic', { body: '机密正文' });
  await send(gate, '机密正文\n');
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /机密正文/);
  assert.match(text, /"pane_id":"w1:p1"/);
  assert.equal(text.trim().split('\n').map(JSON.parse).filter((e) => e.event === 'denied').length, 1);
});
