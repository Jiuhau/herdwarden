import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { judgeCli } from '../src/cli-policy.mjs';
import { gatewayFor } from '../src/channel.mjs';
import { managedEnv } from '../src/env.mjs';
import { createGateway } from '../src/gateway.mjs';
import { fakeHerdr } from './helpers/fake-herdr.mjs';
import { managed, run } from './helpers/managed.mjs';

const judge = (line) => judgeCli(line ? line.split(' ') : []);

test('薄命令判断：换目标、停服务、更新、打开界面都拒绝，写在哪个位置都一样', () => {
  for (const line of ['', '--session x', '--session=x pane list', 'pane list --session x', 'pane list --session=x', '--machine m agent list', '--remote h',
    'agent list --machine m', '--session x --help', '--remote-keybindings local', '--handoff',
    'session stop x', 'session delete x', 'session attach x', 'session', 'session 以后新增的', 'update', 'update --handoff', 'server', 'server stop', 'server reload-config --session x', 'server reload-agent-manifests',
    'server update-agent-manifests', 'server agent-manifests', 'channel set preview', 'config reset-keys', 'machine add x', 'machine remove x', 'agent attach x', 'terminal attach x',
    'terminal session x', 'integration install claude', 'plugin install x', 'plugin uninstall x', 'plugin update']) {
    const v = judge(line);
    assert.equal(v.action, 'deny', line);
    assert.ok(v.reason && v.entry, line);
  }
});

test('薄命令判断：查询、帮助和交给网关管的命令都放行', () => {
  for (const line of ['--help', '--version', '-V', '--skill', 'session list', 'session stop --help', 'server --help', 'update -h', 'channel show', 'machine list',
    'integration status', 'api schema --json', 'completion bash', 'plugin config-dir x']) assert.deepEqual(judge(line), { action: 'run', gateway: false }, line);
  for (const line of ['status', 'pane list', 'pane close w1:p1', 'tab rename w1:t1 x', 'agent start a --kind codex --pane w1:p1 -- --session abc', 'pane report-agent-session w1:p1 --agent-session-id 1',
    'api snapshot', 'plugin list', 'future thing', 'server reload-config']) assert.deepEqual(judge(line), { action: 'run', gateway: true }, line);
});

async function withGateway(t) {
  const m = managed(t), ai = { ...m.pane, ...managedEnv(m.pane).set };
  const herdr = await fakeHerdr(m.socket);
  const gateway = createGateway({ listen: gatewayFor(m.socket, m.env).socket, upstream: m.socket });
  await gateway.start();
  t.after(async () => { await gateway.stop(); await herdr.stop(); });
  return { ...m, ai, gateway, shim: ai.HERDR_BIN_PATH };
}

test('薄命令实际运行：参数逐个不变、地址指向网关、退出码带回', async (t) => {
  const { ai, shim } = await withGateway(t);
  const args = ['future', 'a b', '', '带"引号"', 'X:\\尾巴\\', '%PATH% & | ^ !', '第一行\n第二行', "单'引号", '--exit=7'];
  const r = await run(shim, args, { ...ai, HERDR_SOCKET_PATH: '被改过的地址' });
  assert.equal(r.code, 7, r.err);
  assert.deepEqual(JSON.parse(r.out), { fake: true, argv: args, socket: ai.HERDWARDEN_GATEWAY });
});

test('薄命令实际运行：cmd、PowerShell、Git Bash 敲 herdr 都落到它', async (t) => {
  const { ai, root } = await withGateway(t);
  const git = (ai.PATH.split(path.delimiter).map((d) => path.join(d, 'git.exe')).find((f) => fs.existsSync(f)) ?? '').replace(/(mingw64|ucrt64|cmd|bin)\\.*$/i, '');
  const bash = [process.env.SHELL_BASH, path.join(git, 'bin', 'bash.exe'), path.join(git, 'usr', 'bin', 'bash.exe'), 'C:\\Program Files\\Git\\bin\\bash.exe'].find((f) => f && fs.existsSync(f));
  const shells = [
    ['cmd.exe', (line) => ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }],
    ['powershell.exe', (line) => ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', line + '; exit $LASTEXITCODE']],
    ...(bash ? [[bash, (line) => ['-c', line]]] : []),
  ];
  assert.ok(bash, '找不到 Git Bash');
  await Promise.all(shells.map(async ([shell, wrap, more]) => {
    const ok = await run(shell, wrap('herdr pane list "a b"'), ai, { cwd: root, ...more });
    assert.deepEqual(JSON.parse(ok.out).argv, ['pane', 'list', 'a b'], shell + ok.err);
    const bad = await run(shell, wrap('herdr pane list --session x'), ai, { cwd: root, ...more });
    assert.equal(bad.code, 1, shell);
    assert.equal(bad.out, '');
    assert.match(bad.err, /manager_denied/);
  }));
});

test('薄命令实际运行：网关停了报错，不碰原版；本地查询不受影响', async (t) => {
  const { ai, shim, gateway } = await withGateway(t);
  await gateway.stop();
  const r = await run(shim, ['pane', 'close', 'w1:p1'], ai);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.match(JSON.parse(r.err).error.message, /没有执行.*没有改走直连/);
  assert.equal((await run(shim, ['session', 'list'], ai)).code, 0);
  // 网关地址被另起的 Herdr 占了：认得出来，不把命令交过去
  const impostor = await fakeHerdr(ai.HERDWARDEN_GATEWAY);
  t.after(() => impostor.stop());
  assert.match((await run(shim, ['pane', 'close', 'w1:p1'], ai)).err, /不是网关.*没有执行/);
  assert.deepEqual(impostor.requests.map((r) => r.request.method), ['manager.ping']);
  // 环境里根本没有网关信息，也不能落回直连
  const bare = { ...ai, HERDWARDEN_GATEWAY: undefined, HERDR_SOCKET_PATH: undefined };
  assert.match((await run(shim, ['pane', 'list'], bare)).err, /manager_gateway_unavailable/);
});
