// 没发出去、发了没回应、等的时候断线：三种分开报，调度那边跟主窗说的话也跟着分开。
import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { RuntimeClient, PROTOCOL } from '../lib/runtime-client.mjs';

/** 假底座：只答应接入，别的调用一概不回；收到 drop 就断开。 */
async function deaf(t) {
  const instance = randomUUID().slice(0, 8), pipe = `\\\\.\\pipe\\agent-runtime-${instance}-test`, got = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (data) => {
      for (const line of data.toString().trim().split('\n')) {
        const m = JSON.parse(line);
        got.push(m.op);
        if (m.op === 'attach') socket.write(JSON.stringify({ id: m.id, value: { generation: 'g1', pid: 1, host: {} } }) + '\n');
        if (m.op === 'drop') socket.destroy();
      }
    });
  });
  await new Promise((ok) => server.listen(pipe, ok));
  const client = new RuntimeClient({ instance }), downs = [];
  client.on('down', (why) => downs.push(why));
  t.after(() => { client.detach(); server.close(); });
  return { client, got, downs, attach: () => client.connect({ pipe, token: 'x', instance, generation: 'g1', protocol: PROTOCOL }) };
}

test('底座没收到和等超时分开报：没连上的是没发出去，90 秒没回应的是超时，中途断线另算', async (t) => {
  const { client, got, downs, attach } = await deaf(t);
  await assert.rejects(client.call('send'), (e) => e.code === 'UNREACHED' && /没发出去/.test(e.message));
  assert.deepEqual(got, []);
  await attach();
  assert.deepEqual(client.patience, { attach: 10_000, call: 90_000 });
  const dropped = client.call('list');
  client.call('drop').catch(() => {});
  await assert.rejects(dropped, { code: 'DISCONNECTED' });
  assert.equal(client.up, false);

  await attach();
  client.patience = { attach: 10_000, call: 1000 };
  const slow = client.call('send').catch((e) => ({ code: e.code, message: e.message, up: client.up }));
  client.patience = { attach: 10_000, call: 60_000 };
  const other = client.call('list').catch((e) => e);
  // 醒来时底座已经记成断开，调度才会去核对，不会当场收尾
  assert.deepEqual(await slow, { code: 'TIMEOUT', message: '底座 1 秒没有回应', up: false });
  assert.equal((await other).code, 'DISCONNECTED');
  await assert.rejects(client.call('send'), { code: 'UNREACHED' });
  assert.deepEqual(downs, ['与底座断开', '与底座断开：底座 1 秒没有回应']);
});
