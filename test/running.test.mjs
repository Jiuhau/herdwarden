// 三样常驻服务只按自己写下的记录找：没记录、记录是别人的，一个请求都不发。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gatewayFor } from '../src/channel.mjs';
import { announce, announced, confirmed, recorded, request } from '../src/running.mjs';
import { ensureGateway } from '../src/supervisor.mjs';
import { endProcess, listProcesses, ownProcesses } from '../scripts/lib/processes.mjs';
import { blockedGateway } from '../scripts/lib/services.mjs';
import { stop } from '../console-plugin/app/server.mjs';
import { deniedPipe } from './helpers/denied-pipe.mjs';
import { packaged } from './helpers/packaged.mjs';

function dir(t) {
  const made = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'running-')));
  t.after(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
}
const save = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); return file; };
/** 一个记下收到什么的接口。 */
async function listener(t) {
  const asked = [], server = http.createServer((q, r) => { asked.push([q.url, q.headers.authorization]); r.end('{"ok":true}'); });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { asked, port: server.address().port };
}

test('写下的记录只有自己删；写得不对、令牌在别处的当没有', (t) => {
  const at = dir(t), tokenFile = path.join(at, 'token'), gone = announce(at, { port: 7001, tokenFile });
  assert.deepEqual(announced(at), { pid: process.pid, port: 7001, tokenFile });
  save(path.join(at, 'running.json'), { pid: 1, port: 7001, tokenFile });
  gone();
  assert.ok(announced(at)); // 已经换成别的进程写的了，不删
  for (const bad of ['{', '{}', { pid: 1, port: '7001', tokenFile }, { pid: 1, port: 7001, tokenFile: path.join(os.homedir(), 'token') }]) {
    save(path.join(at, 'running.json'), bad);
    assert.equal(announced(at), null, JSON.stringify(bad));
  }
});

test('停页面接口：配置写的端口上是别人的，没有自己的记录就不问它；有记录才按记录停', async (t) => {
  const at = dir(t), { asked, port } = await listener(t), tokenFile = save(path.join(at, 'console-token'), 't-1'), settings = { stateDir: at, tokenFile, port };
  assert.equal(await stop(settings), false);
  assert.deepEqual(asked, []);
  save(path.join(at, 'running.json'), { pid: process.pid, port, tokenFile });
  assert.equal(await stop({ ...settings, port: 1 }), true);
  assert.deepEqual(asked, [['/shutdown', 'Bearer t-1']]);
});

test('三样一起取：各看各的数据目录；进程不是从这份安装起的不算；令牌读不到不发', async (t) => {
  const home = dir(t), data = path.join(home, 'sched'), { asked, port } = await listener(t);
  assert.deepEqual(await recorded({ home, data }), []);
  save(path.join(home, 'console', 'running.json'), { pid: 11, port, tokenFile: path.join(home, 'console', 'console-token') });
  save(path.join(data, 'running.json'), { pid: 12, port, tokenFile: path.join(data, 'token') });
  save(path.join(home, 'gateways', 'x', 'gateway.json'), { upstream: path.join(home, 'nothing.sock') }); // 没在跑
  const rows = await recorded({ home, data });
  assert.deepEqual(rows.map((x) => [x.kind, x.pid]), [['page', 11], ['scheduler', 12]]);
  assert.deepEqual(confirmed(rows, [{ pid: 12, kind: 'scheduler' }, { pid: 11, kind: 'tool' }]).map((x) => x.pid), [12]);
  assert.equal(await request(rows[1], 'v1/shutdown'), null);
  assert.deepEqual(asked, []);
});

test('结束进程前重新核对：进程号换了人、不是从这份安装起的都不动', (t) => {
  const app = path.join(dir(t), 'app'), p = { pid: -1, at: 5, kind: 'page' };
  const row = (command, at = 5) => () => [{ pid: -1, parent: 1, name: 'node.exe', at, command }];
  const serve = (root) => `node "${path.join(root, 'console-plugin', 'app', 'server.mjs')}" serve`;
  const kill = t.mock.method(process, 'kill', () => true);
  assert.equal(endProcess(p, app, row(serve(app), 6)), false); // 启动时间不同：号被重用了
  assert.equal(endProcess(p, app, row(serve(path.join(app, '..', 'app2')))), false);
  assert.equal(endProcess(p, app, row('node other.mjs')), false);
  assert.equal(kill.mock.callCount(), 0);
  assert.equal(endProcess(p, app, row(serve(app))), true);
  assert.deepEqual(kill.mock.calls[0].arguments, [-1]);
});

test('旧版 CPU 记录留下的采样进程：认得出来，换新时结束得掉', (t) => {
  const app = path.join(dir(t), 'app');
  const sampler = `"C:\\Python\\python.exe" -I -B "${path.join(app, 'src', 'cpu-sampler.py')}" --interval 2000`;
  const all = [{ pid: -2, parent: 1, name: 'python.exe', at: 7, command: sampler }];
  const [found] = ownProcesses(all, app);
  assert.deepEqual([found.kind, found.stoppable], ['sampler', true]);
  const kill = t.mock.method(process, 'kill', () => true);
  assert.equal(endProcess(found, app, () => all), true);
  assert.deepEqual(kill.mock.calls[0].arguments, [-2]);
});

test('网关权限更高、问不到：如实报出来，不当成没在跑，也不另起一个', async (t) => {
  const home = dir(t), upstream = path.join(home, 'h.sock'), env = { ...process.env, HERDWARDEN_HOME: home }, at = gatewayFor(upstream, env);
  save(at.sidecar, { upstream, bin: null });
  await deniedPipe(t, at.control);
  const [row, ...more] = await recorded({ home, data: home, env });
  assert.deepEqual([row.kind, row.pid, row.denied, more.length], ['gateway', null, true, 0]);
  await assert.rejects(ensureGateway({ socket: upstream, bin: null }, { env, timeout: 3000 }), (e) => ['EPERM', 'EACCES'].includes(e.code) && /网关在跑，但问不到它：权限不够/.test(e.message));
  assert.deepEqual(listProcesses().filter((p) => p.command.includes(home) && /gatewayd/.test(p.command)), []);

  // 按看护命令行里写的 Herdr 地址配上进程；进程在却没有回话的也补一条
  const app = path.join(home, 'app'), watcher = (pid, to, when) => ({ pid, parent: 1, name: 'node.exe', at: when, command: `"node" "${path.join(app, 'bin', 'herdr-gatewayd.mjs')}" "supervise" "--upstream" "${to}" "--home" "${home}"` });
  const own = ownProcesses([watcher(21, upstream, 5), watcher(22, path.join(home, 'other.sock'), 50)], app), rows = confirmed([row], own);
  assert.deepEqual(rows.map((x) => [x.pid, x.denied]), [[21, true], [22, false]]);
  const old = blockedGateway(rows[0], own, 10, app);
  assert.match(old.text, /网关在跑（进程 21），但问不到它：权限不够，它是用管理员身份开的。.*还是旧版/);
  assert.equal(old.where, '在管理员身份的终端里跑');
  assert.equal(blockedGateway(rows[1], own, 10, app).old, false);
  assert.match(blockedGateway(row, [], 10, app).text, /是不是旧版看不出来/);
});

test('问不到网关时：安装说清要在管理员终端里跑什么，体检报出来，卸载不动手', async (t) => {
  const m = packaged(t), upstream = m.at('herdr.sock'), at = gatewayFor(upstream, { HERDWARDEN_HOME: m.home });
  m.ok(m.release().dir, 'install');
  save(at.sidecar, { upstream, bin: null });
  await deniedPipe(t, at.control);
  m.commit({ 'src/log.mjs': (s) => s + '// v2\n' });
  const want = /网关在跑，但问不到它：权限不够，它是用管理员身份开的.*在管理员身份的终端里跑：node ".*herdr-gatewayd\.mjs" renew --upstream "/;
  assert.match(m.ok(m.release().dir, 'install'), want);
  const seen = JSON.parse(m.run(m.target, 'doctor', '--json').stdout).checks.find((x) => x.name === '网关');
  assert.deepEqual([seen.state, /权限不够/.test(seen.text), /管理员.*renew/.test(seen.fix)], ['bad', true, true]);
  const refused = m.run(m.target, 'uninstall', '--apply');
  assert.match(refused.stderr, /权限不够[\s\S]*管理员身份的终端里跑：node .* stop [\s\S]*什么都没动/);
  assert.ok(fs.existsSync(path.join(m.target, 'install.json')));
});
