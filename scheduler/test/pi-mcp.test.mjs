import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv } from './env.mjs';
import { agentOf } from '../../src/agents/index.mjs';
import { createIdentity } from '../lib/whoami.mjs';

const e = await makeEnv();
test.after(() => e.clean());
const pi = agentOf('pi');
e.registry.clients.push({ id: pi.id, label: pi.label, capabilities: pi.setup.capabilities, models: pi.setup.models, modelSource: 'static' });
const [home, other] = ['one', 'two'].map(id => {
  const dir = path.join(e.root, id);
  fs.mkdirSync(dir);
  e.registry.accounts.push({ ...e.registry.accounts[0], client: pi.id, id, home: dir, dispatch: 'off', env: { PI_CODING_AGENT_DIR: dir } });
  return dir;
});
e.saveRegistry();
process.env.AGENTS_REGISTRY_FILE = e.settings.registry;
const { createCaller } = await import('../../window/mcp/window-dispatch/caller-v2.mjs');
const { identifyWindow } = await import('../../window/bin/window-identity.mjs');
const { createControl } = await import('../agent-control.mjs');
const { createTools } = await import('../mcp.mjs');
const cwd = e.work, id = '019aaabb-2233-7444-8555-123456789abc', second = id.slice(0, -1) + 'd';
const file = (key, dir = home) => path.join(dir, 'sessions', '--' + cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--', '2026-12-27T00-00-00-000Z_' + key + '.jsonl');
function write(key, dir = home, headerId = key) {
  fs.mkdirSync(path.dirname(file(key, dir)), { recursive: true });
  fs.writeFileSync(file(key, dir), JSON.stringify({ type: 'session', version: 3, id: headerId, cwd }) + '\n');
}
const cli = '"' + process.execPath + '" "' + e.root + '/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"';
const node = { pid: 21, name: 'node.exe', commandLine: cli };
const cmd = { pid: 20, name: 'cmd.exe' }, shell = { pid: 10, name: 'pwsh.exe' };
function fixture(chain = [node, cmd, shell]) {
  const env = { HERDR_PANE_ID: 'w1:p1', HERDR_WORKSPACE_ID: 'w1', PI_CODING_AGENT_DIR: home };
  const pane = { pane_id: 'w1:p1', tab_id: 't1', workspace_id: 'w1', terminal_id: 'z1', agent: 'pi', cwd,
    agent_session: { agent: 'pi', source: 'herdr:pi', kind: 'path', value: file(id) } };
  const info = { pane_id: pane.pane_id, shell_pid: 10, foreground_processes: [{ pid: 20 }] };
  const ask = (area, op) => area === 'agent' ? { agents: [pane] } : area === 'tab' ? { tab: { label: '主窗' } } :
    op === 'process-info' ? { process_info: info } : { pane: structuredClone(pane) };
  const call = (...args) => ({ result: ask(...args) });
  const identify = createIdentity({ env, chain: async () => chain, ask: async (...args) => ask(...args) });
  return { env, pane, info, identify, call };
}

test('手开 Pi 经后台工具认主窗，换会话重新核验；窗口工具绑定原连接，传给 worker 的身份也能复核', async () => {
  write(id); write(second);
  const { env, pane, identify, call } = fixture();
  const parents = [];
  const tools = createTools({ env, identify, call: async (op, args) => {
    if (op === 'whose') return {};
    if (op === 'dispatch') {
      assert.deepEqual([args.parentClient, args.parent, args.parentName], ['pi', id, '主窗']);
      return { id: 'aaaaaaaa', status: { label: '测试' } };
    }
    assert.equal(op, 'list'); parents.push(args.parent); return [];
  } });
  const control = createControl({ background: tools, windowTools: [], env });
  await control.invoke('dispatch', { request_id: 'once', name: '测试', category: 'dev', difficulty: 'normal',
    cwd: e.work, client: 'codex', model: 'offline', effort: 'medium', chosen_by: 'main', reason: '测试', prompt: '测试' });
  await control.invoke('tasks', {});
  const caller = createCaller(env, { identify, call, registration: () => null });
  assert.equal((await caller.pin()).sessionId, id);
  assert.equal(identifyWindow({ env: caller.env, herdr: call, readRegistration: () => null }).verified, true);
  pane.agent_session.value = file(second);
  await tools.tasks({});
  assert.deepEqual(parents, [id, second]);
  await assert.rejects(caller.pin(), /更换/);
  delete env.HERDR_PANE_ID;
  assert.deepEqual(await identify(), { client: 'pi', sessionId: second, pane: 'w1:p1', name: '主窗' });
});

test('只认交互入口和它的前台启动链，拒绝嵌套、错窗及核验中途切换', async () => {
  write(id);
  const entry = { pid: 19, name: 'node.exe', commandLine: 'node "' + path.resolve(import.meta.dirname, '../../launcher/entry.mjs') + '" pi' };
  const exe = { pid: 18, name: 'pi.exe' };
  const wrapped = fixture([node, cmd, entry, exe, shell]);
  wrapped.info.foreground_processes = [{ pid: exe.pid }];
  assert.equal((await wrapped.identify()).sessionId, id);
  for (const parent of [exe, { pid: 18, name: 'codex.exe', appServer: true }, { ...node, pid: 18 }])
    await assert.rejects(fixture([node, cmd, parent, shell]).identify(), /再开的会话/);
  for (const commandLine of ['node other.js', cli + ' --mode rpc', cli + ' --print'])
    await assert.rejects(fixture([{ ...node, commandLine }, cmd, shell]).identify());
  for (const patch of [{ pane_id: 'w1:p2' }, { shell_pid: 99 }, { foreground_processes: [{ pid: 29 }] }]) {
    const f = fixture([{ pid: 29, name: 'cmd.exe' }, node, cmd, shell]);
    Object.assign(f.info, patch);
    await assert.rejects(f.identify());
  }
  const f = fixture();
  const pending = createIdentity({ env: f.env, chain: async () => [node, cmd, shell], ask: async (...args) => {
    if (args[1] === 'process-info') f.pane.agent_session.value = file(second);
    return f.call(...args).result;
  } });
  await assert.rejects(pending());
});

test('缺文件、假头、重复编号、未登记路径、来源及账号冲突都不认', async () => {
  const { identify } = fixture();
  fs.rmSync(file(id), { force: true });
  await assert.rejects(identify());
  write(id, home, second);
  await assert.rejects(identify());
  write(id);
  assert.equal((await identify()).sessionId, id);
  for (const patch of [{ PI_CODING_AGENT_DIR: other }, { PI_SESSION_FILE: file(second) }, { PI_SESSION_ID: second }, { HERDR_WORKSPACE_ID: 'w2' }]) {
    const f = fixture();
    Object.assign(f.env, patch);
    await assert.rejects(f.identify());
  }
  for (const patch of [{ source: 'unknown' }, { value: file(id, e.root) }, { kind: 'id', value: 'guess' }]) {
    const f = fixture();
    Object.assign(f.pane.agent_session, patch);
    await assert.rejects(f.identify());
  }
  const resumed = fixture();
  Object.assign(resumed.pane.agent_session, { kind: 'id', value: id });
  assert.equal((await resumed.identify()).sessionId, id);
  resumed.env.PI_CODING_AGENT_DIR = other;
  await assert.rejects(resumed.identify());
  write(id, other);
  await assert.rejects(identify());
});
