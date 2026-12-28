import './setup.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import tls from 'node:tls';
import { test } from 'node:test';
import { ClaudeVmAgent, vmReady, vmState } from '../lib/sources/claude-vm.mjs';

const api = 'api.anthropic.com';
const dial = (agent, host = api) => new Promise((resolve, reject) =>
  agent.createConnection({ host, port: 443 }, (error, socket) => error ? reject(error) : resolve(socket)));

test('额度隧道只连回环，CONNECT 不带认证，TLS 校验证书且沿用同一个套接字', async t => {
  const agent = new ClaudeVmAgent(2000, { port: 1234 });
  const stream = { destroy() {} }, tlsStream = {};
  const connect = t.mock.method(tls, 'connect', opts => {
    assert.deepEqual(opts, { servername: api, socket: stream, rejectUnauthorized: true });
    return tlsStream;
  });
  const req = t.mock.method(http, 'request', opts => {
    assert.equal(opts.host, '127.0.0.1');
    assert.equal(opts.port, 1234);
    assert.equal(opts.method, 'CONNECT');
    assert.equal(opts.path, api + ':443');
    assert.deepEqual(opts.headers, { Host: api + ':443' });
    const tunnel = new EventEmitter();
    tunnel.end = () => tunnel.emit('connect', { statusCode: 200 }, stream, Buffer.alloc(0));
    return tunnel;
  });
  assert.equal(await dial(agent), tlsStream);
  await assert.rejects(dial(agent, 'example.invalid'));
  assert.equal(req.mock.callCount(), 1);
  assert.equal(connect.mock.callCount(), 1);
  agent.destroy();
});

test('503、端口拒绝和异常响应都不能回退直连', async t => {
  const agent = new ClaudeVmAgent(2000, { port: 1234 });
  const connect = t.mock.method(tls, 'connect', () => { throw Error('unexpected'); });
  let mode;
  const req = t.mock.method(http, 'request', opts => {
    assert.equal(opts.host, '127.0.0.1');
    const tunnel = new EventEmitter();
    tunnel.end = () => mode === 'down'
      ? tunnel.emit('error', Error('ECONNREFUSED'))
      : tunnel.emit('connect', { statusCode: mode }, { destroy() {} }, Buffer.from(mode === 200 ? 'bad' : ''));
    return tunnel;
  });
  for (mode of [503, 'down', 200]) await assert.rejects(dial(agent));
  assert.equal(req.mock.callCount(), 3);
  assert.equal(connect.mock.callCount(), 0);
  agent.destroy();
});

test('线路就绪分通、没通、没查出来；旧的是否接口只认 204', async t => {
  let status = 204;
  const server = http.createServer((request, response) => {
    if (status) { response.writeHead(status); response.end(); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const both = async () => [await vmState({ port, timeoutMs: 300 }), await vmReady({ port, timeoutMs: 300 })];
  assert.deepEqual(await both(), [true, true]);
  status = 503;
  assert.deepEqual(await both(), [false, false]);
  status = 0;
  assert.deepEqual(await both(), [null, false]);
  server.closeAllConnections(); await new Promise(done => server.close(done));
  assert.deepEqual(await both(), [false, false]);
});
