import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gatewayFor } from '../src/channel.mjs';
import { createGateway, pipeName } from '../src/gateway.mjs';
import { ensureGateway, gatewayStatus, openRequests, renewGateway, stopGateway } from '../src/supervisor.mjs';
import { call, fakeHerdr } from './helpers/fake-herdr.mjs';
import { INSTALL, managed } from './helpers/managed.mjs';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(50)) { const v = await check(); if (v) return v; }
  assert.fail('等不到预期状态');
}

test('看护：同时拉起只有一个；崩了自己起来；上游重启能接上；停了报错', async (t) => {
  const { env, socket, bin } = managed(t), real = { socket, bin }, gate = gatewayFor(socket, env).socket;
  const ensure = () => ensureGateway(real, { env, timeout: 30000 });

  const all = await Promise.all([ensure(), ensure(), ensure()]);
  assert.equal(new Set(all.map((s) => s.pid)).size, 1);
  const { pid, worker } = all[0];
  assert.equal((await ensure()).pid, pid); // 已经在跑就不再开

  // 上游还没开：报错，说清没有执行
  assert.equal((await call(gate, 'pane.list')).error.code, 'gateway_upstream_unavailable');
  let herdr = await fakeHerdr(socket);
  assert.equal((await call(gate, 'pane.list')).result.type, 'ok');
  assert.equal((await call(gate, 'pane.close')).error.code, 'gateway_denied');

  // 上游重启：同一个网关直接接上
  await herdr.stop();
  assert.equal((await call(gate, 'pane.list')).error.code, 'gateway_upstream_unavailable');
  herdr = await fakeHerdr(socket);
  t.after(() => herdr.stop());
  assert.equal((await call(gate, 'pane.list')).result.type, 'ok');

  // 网关进程意外退出：看护重新拉起
  process.kill(worker);
  const again = await until(async () => { const s = await gatewayStatus(socket, env); return s?.ready && s.worker !== worker && s; });
  assert.deepEqual([again.pid, again.restarts], [pid, 1]);
  assert.equal((await call(gate, 'pane.list')).result.type, 'ok');

  // 看护进程被杀：网关跟着退，不留孤儿；这时报错；启动入口再调一次就恢复
  const before = herdr.requests.length;
  process.kill(pid);
  await until(() => !alive(again.worker));
  await assert.rejects(call(gate, 'pane.list'), { code: 'ENOENT' });
  assert.equal(herdr.requests.length, before);
  const back = await ensure();
  assert.notEqual(back.pid, pid);
  assert.equal((await call(gate, 'pane.list')).result.type, 'ok');

  await stopGateway(socket, env);
  assert.equal(await gatewayStatus(socket, env), null);
  await until(() => !alive(back.pid) && !alive(back.worker));
});

test('看护：网关地址被别的程序占着时不停重试，让出来后接上', async (t) => {
  const { env, socket, bin } = managed(t), at = gatewayFor(socket, env);
  const squatter = net.createServer((s) => s.on('error', () => {}).end());
  await new Promise((resolve) => squatter.listen(pipeName(at.socket), resolve));
  await assert.rejects(ensureGateway({ socket, bin }, { env, timeout: 1500 }), /没有在限定时间内启动。网关地址被别的程序占着/);
  await new Promise((resolve) => squatter.close(resolve));
  assert.ok(await until(async () => (await gatewayStatus(socket, env))?.ready));
  assert.match(fs.readFileSync(at.log, 'utf8'), /worker_exited/);
});

/** 装好的一份：带安装记录，看护和网关从它里面起。 */
function installedCopy(t, root, commit) {
  const dir = path.join(root, commit);
  for (const name of ['src', 'bin', 'launcher', 'package.json']) fs.cpSync(path.join(INSTALL, name), path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, 'install.json'), JSON.stringify({ version: '1.0.0', commit, files: {} }));
  return dir;
}
const from = (dir) => import(pathToFileURL(path.join(dir, 'src', 'supervisor.mjs')).href);

test('装了新版：空闲的网关换成新的；手上有请求先不换、记进日志，空了再换', async (t) => {
  const { root, env, socket, bin } = managed(t), real = { socket, bin }, at = gatewayFor(socket, env);
  const before = await from(installedCopy(t, root, 'aaaaaaa')), after = await from(installedCopy(t, root, 'bbbbbbb'));
  const herdr = await fakeHerdr(socket);
  t.after(() => herdr.stop());
  const first = await before.ensureGateway(real, { env, timeout: 30000 });
  assert.equal(first.build, '1.0.0@aaaaaaa');
  assert.equal((await before.ensureGateway(real, { env })).pid, first.pid); // 同一版不动

  // 一个订阅开着：不断它
  const watching = net.connect(pipeName(at.socket), () => watching.write('{"id":"s","method":"events.subscribe","params":{}}\n'));
  await new Promise((resolve) => watching.once('data', resolve));
  assert.equal((await after.ensureGateway(real, { env })).pid, first.pid);
  assert.deepEqual(await after.renewGateway(socket, { env }), { state: 'busy', active: 1 });
  assert.match(fs.readFileSync(at.log, 'utf8'), /"renew_deferred","running":"1\.0\.0@aaaaaaa","installed":"1\.0\.0@bbbbbbb","active":1/);
  assert.equal((await call(at.socket, 'pane.list')).result.type, 'ok');

  watching.destroy();
  await until(async () => (await after.renewGateway(socket, { env, timeout: 30000 })).state === 'renewed');
  const now = await gatewayStatus(socket, env);
  assert.equal(now.build, '1.0.0@bbbbbbb');
  assert.notEqual(now.pid, first.pid);
  await until(() => !alive(first.pid) && !alive(first.worker));
  assert.equal((await call(at.socket, 'pane.list')).result.type, 'ok');
  assert.deepEqual(await after.renewGateway(socket, { env }), { state: 'current' });
});

test('早先的看护不会报请求数：从日志里数，有没答完的不停它，没有才停', async (t) => {
  const { env, socket } = managed(t), at = gatewayFor(socket, env), heard = [];
  fs.mkdirSync(at.dir, { recursive: true });
  const old = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', (d) => { const word = String(d).trim(); heard.push(word); s.end(JSON.stringify({ pid: 1, ready: true }) + '\n'); if (word === 'stop') old.close(); });
  });
  await new Promise((resolve) => old.listen(pipeName(at.control), resolve));
  const row = (conn, event) => JSON.stringify({ conn, event }) + '\n';
  fs.writeFileSync(at.log, row(1, 'forwarded') + '{"event":"started"}\n' + row(1, 'forwarded') + row(1, 'finished') + row(2, 'forwarded'));
  assert.equal(openRequests(at.log), 1);
  const build = { id: 'new' };
  assert.deepEqual(await renewGateway(socket, { env, build }), { state: 'busy', active: 1 });
  assert.ok(!heard.includes('stop'));
  fs.appendFileSync(at.log, row(2, 'client_closed'));
  assert.equal((await renewGateway(socket, { env, build, timeout: 30000 })).state, 'renewed');
  assert.ok(heard.includes('stop'));
  assert.ok((await gatewayStatus(socket, env)).ready);
});

/** 装好的一份，网关进程收到让位时先卡住 ms 毫秒再答。 */
function slowCopy(t, root, commit, ms) {
  const dir = installedCopy(t, root, commit), file = path.join(dir, 'bin', 'herdr-gateway.mjs'), text = fs.readFileSync(file, 'utf8'), at = "    if (m !== 'retire') return;\n";
  assert.ok(text.includes(at));
  fs.writeFileSync(file, text.replace(at, at + `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});\n`));
  return dir;
}

test('让位时网关卡过 2 秒才答「没有请求」：没人接替就重新拉起来，不会停在「看护说好、其实不通」；看护的状态如实', async (t) => {
  const { root, env, socket, bin } = managed(t), at = gatewayFor(socket, env);
  const before = await from(slowCopy(t, root, 'aaaaaaa', 3000)), after = await from(installedCopy(t, root, 'bbbbbbb'));
  const herdr = await fakeHerdr(socket);
  t.after(() => herdr.stop());
  const first = await before.ensureGateway({ socket, bin }, { env, timeout: 30000 });
  assert.deepEqual(await after.renewGateway(socket, { env }), { state: 'busy', active: null });
  assert.match((await gatewayStatus(socket, env)).problem, /没回话/);
  const again = await until(async () => { const s = await gatewayStatus(socket, env); return s.ready && s.worker !== first.worker && s; });
  assert.deepEqual([again.pid, again.problem], [first.pid, null]);
  assert.equal((await call(at.socket, 'pane.list')).result.type, 'ok');
  assert.match(fs.readFileSync(at.log, 'utf8'), /retire_abandoned/);
});

test('来换新的那一方中途走了：不停网关，没人起新的', async (t) => {
  const { root, env, socket, bin } = managed(t), at = gatewayFor(socket, env);
  const one = await from(slowCopy(t, root, 'aaaaaaa', 1000)), herdr = await fakeHerdr(socket);
  t.after(() => herdr.stop());
  const first = await one.ensureGateway({ socket, bin }, { env, timeout: 30000 });
  await new Promise((done) => { const s = net.connect(pipeName(at.control), () => s.write('retire\n', () => setTimeout(() => s.destroy(), 100))); s.on('error', () => {}).on('close', done); });
  const again = await until(async () => { const s = await gatewayStatus(socket, env); return s?.ready && s.worker !== first.worker && s; });
  assert.equal(again.pid, first.pid);
  assert.equal((await call(at.socket, 'pane.list')).result.type, 'ok');
});

test('旧的停了、新的起不来：说清现在没有网关、给出补上的命令，不说「还在跑旧版」', async (t) => {
  const { root, env, socket, bin } = managed(t);
  const before = await from(installedCopy(t, root, 'aaaaaaa')), broken = installedCopy(t, root, 'bbbbbbb');
  fs.writeFileSync(path.join(broken, 'bin', 'herdr-gatewayd.mjs'), 'process.exit(1)');
  await before.ensureGateway({ socket, bin }, { env, timeout: 30000 });
  await assert.rejects((await from(broken)).renewGateway(socket, { env, timeout: 1500 }), (e) => {
    assert.equal(e.stopped, true);
    assert.match(e.message, /旧的网关已经停了，新的没起来[\s\S]*现在没有网关[\s\S]*herdr-gatewayd\.mjs" start --upstream "/);
    return true;
  });
  assert.equal(await gatewayStatus(socket, env), null);
  // 照着命令补：从找不到 herdr 程序的终端里跑，原来记的程序不会冲掉
  const { sidecar } = gatewayFor(socket, env);
  assert.ok((await before.ensureGateway({ socket, bin: null }, { env, timeout: 30000 })).ready);
  assert.equal(JSON.parse(fs.readFileSync(sidecar, 'utf8')).bin, bin);
});

test('从日志数请求：一分钟前的查询不算，要等的查询和写操作一直算', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'open-')), 'x.log'), now = Date.now();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  let conn = 0;
  const count = (method, category, ago) => { fs.writeFileSync(file, JSON.stringify({ time: new Date(now - ago).toISOString(), conn: ++conn, event: 'forwarded', method, category }) + '\n'); return openRequests(file, now); };
  assert.deepEqual([count('ping', 'query', 61_000), count('pane.process_info', 'query', 86_400_000), count('ping', 'query', 5000)], [0, 0, 1]);
  assert.deepEqual([count('events.subscribe', 'query', 86_400_000), count('pane.wait_for_output', 'query', 120_000), count('agent.wait', 'query', 120_000), count('pane.send_input', 'input', 120_000)], [1, 1, 1, 1]);
});

test('网关：对方已经在断、断开的通知还没到，上游先关了，也要记下结束', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'late-close-')), rows = [], server = net.createServer;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 把对方断开的通知拖住，直到上游关完
  t.mock.method(net, 'createServer', (handler) => server((socket) => {
    const destroy = socket._destroy;
    socket._destroy = function late(e, done) { setTimeout(() => destroy.call(this, e, done), 300); };
    peer = socket;
    handler(socket);
  }));
  let peer;
  const gate = createGateway({ listen: path.join(root, 'g.sock'), upstream: path.join(root, 'h.sock'), log: (row) => rows.push(row) });
  await gate.start();
  t.mock.restoreAll();
  const herdr = await fakeHerdr(path.join(root, 'h.sock'), { reply: (socket) => { peer.destroy(); setTimeout(() => socket.end('{}\n'), 50); return true; } });
  t.after(async () => { await gate.stop(); await herdr.stop(); });
  const s = net.connect(pipeName(path.join(root, 'g.sock')), () => s.write('{"id":"1","method":"ping","params":{}}\n'));
  s.on('error', () => {});
  await until(() => rows.some((x) => x.event === 'client_closed'), 3000);
  await delay(400);
  assert.deepEqual(rows.filter((x) => x.conn === 1).map((x) => x.event), ['forwarded', 'client_closed']); // 只记一次
  s.destroy();
});
