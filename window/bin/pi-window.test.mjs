import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentOf } from '../../src/agents/index.mjs';
import { REGISTRY_FILE } from './agents-registry.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-window-'));
const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
const pi = agentOf('pi'), own = pi.window;
registry.clients.push({ id: pi.id, label: pi.label, capabilities: { ...pi.setup.capabilities, dispatch: true },
  models: pi.setup.models, modelSource: 'static' });
const home = path.join(root, 'one');
for (const id of ['one', 'two']) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  registry.accounts.push({ ...registry.accounts[0], id, client: pi.id, home: dir, env: { PI_CODING_AGENT_DIR: dir } });
}
process.env.AGENTS_REGISTRY_FILE = path.join(root, 'roster.json');
fs.writeFileSync(process.env.AGENTS_REGISTRY_FILE, JSON.stringify(registry));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { identifyWindow, paneIdentity, sameWindow, sameTerminal } = await import('./window-identity.mjs');
const { nameCurrentWindow, startNamedWindow, submitDispatchedPrompt } = await import('./window-naming.mjs');
const { composerState } = await import('../window-state.mjs');
const { nativeSessionSettings } = await import('../skills/handoff/scripts/session-settings.mjs');
const { nativeInputs } = await import('../skills/handoff/scripts/successor-close.mjs');
const { detectStartupPrompt } = await import('../lib/startup-guard.mjs');
const { lastEvent } = await import('../lib/patrol-records.mjs');
const { clientProcesses, isInfrastructure } = await import('../core/processes.mjs');
const { offersInterrupt } = await import('./dispatch-readiness.mjs');
const { nativeSample } = await import('./native-turn.mjs');
const { previousSessions } = await import('./dispatch-launch.mjs');

const id = '019aaabb-2233-7444-8555-123456789abc';
const cwd = 'C:\\fake', rel = path.join('sessions', '--C--fake--', '2026-12-27T00-00-00-000Z_' + id + '.jsonl');
const file = path.join(home, rel), timestamp = '2026-12-27T00:00:00.000Z';
const ref = { kind: 'path', source: 'herdr:pi', agent: 'pi', value: file };
const pane = { pane_id: 'w1:p2', tab_id: 't1', workspace_id: 'w1', terminal_id: 'z1', agent: 'pi', cwd,
  agent_session: ref, agent_status: 'idle', interactive_ready: true };
const env = { HERDR_ENV: '1', HERDR_PANE_ID: pane.pane_id, HERDR_WORKSPACE_ID: 'w1',
  PI_CODING_AGENT_DIR: home, PI_SESSION_ID: id, PI_SESSION_FILE: file };
const line = row => JSON.stringify({ timestamp, ...row }) + '\n';
const header = { type: 'session', version: 3, id, cwd };
const screen = (draft = '', name = '') => ['──────────', draft, '──────────', cwd + (name ? ' • ' + name : ''), '↑1k 1.0%/1M (auto)  mock'].join('\n');
const identity = () => paneIdentity(pane);
const readRegistration = () => null;
const who = extra => identifyWindow({ env: { ...env, ...extra }, herdr: () => ({ result: { pane } }), readRegistration });

test('v9 新窗在首句前按路径、目录和终端核名，不发模型探测', async () => {
  assert.equal(identity().sessionId, id);
  assert.equal(paneIdentity({ ...pane, cwd: 'C:\\other' }).sessionId, null);
  let started = false, label = '', clock = 0;
  const name = '测试·续接';
  const herdr = (kind, method, key, value) => {
    if (kind === 'tab' && method === 'rename') label = value;
    if (kind === 'tab') return { result: { tab: { tab_id: 't1', workspace_id: 'w1', label } } };
    if (method === 'process-info') return { result: { process_info: { pane_id: pane.pane_id, shell_pid: 10, foreground_processes: [{ pid: 10 }] } } };
    if (method === 'read') return { result: { read: { text: started ? screen('', name) : 'PS C:\\fake> ' } } };
    if (kind === 'agent' && method === 'get') return { result: { agent: pane } };
    if (kind === 'pane' && method === 'get') return { result: { pane: started ? pane : { ...pane, agent: null, agent_session: null } } };
    throw Error(kind + '/' + method);
  };
  const named = await startNamedWindow({ name, kind: 'pi', account: 'one', anchor: identity(), herdr, env,
    now: () => clock, wait: async ms => { clock += ms; },
    start: args => { assert.deepEqual(args, ['--name', name]); started = true; } });
  assert.equal(named.sessionId, id);
  assert.equal(label, name);
  assert.ok(previousSessions('pi', 'one', [pane], { env }).ids.has(id));
  assert.equal(fs.existsSync(file), false);
});

test('手开、恢复与拒认，路径和原生记录必须唯一且相符', () => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, line({ ...header, id: 'other' }));
  assert.equal(identity().sessionId, null);
  fs.writeFileSync(file, line(header));
  assert.equal(who().verified, true);
  for (const extra of [{ PI_SESSION_FILE: '' }, { PI_SESSION_FILE: file + 'x' }, { PI_SESSION_ID: 'wrong' },
    { PI_CODING_AGENT_DIR: root }, { AGENT_TASK_ID: 'task' }]) assert.equal(who(extra).verified, false);
  for (const patch of [{ source: 'other' }, { agent: 'other' }, { value: path.join(root, rel) },
    { value: rel }, { kind: 'unknown' }, { kind: 'id', value: 'guess' }])
    assert.equal(paneIdentity({ ...pane, agent_session: { ...ref, ...patch } }).sessionId, null);
  const resumed = paneIdentity({ ...pane, terminal_id: 'new', agent_session: { ...ref, kind: 'id', value: id } });
  assert.equal(sameWindow(identity(), resumed), true);
  assert.equal(sameTerminal(identity(), resumed), false);
  const duplicate = path.join(root, 'two', rel);
  fs.mkdirSync(path.dirname(duplicate), { recursive: true });
  fs.copyFileSync(file, duplicate);
  assert.equal(identity().sessionId, null);
  fs.unlinkSync(duplicate);
});

test('本机页脚分一行、两行或多行时都要核实名字、草稿和等待输入状态', () => {
  const name = 'PiResumeDemo';
  const fields = ['demo（off）', name, '上下文已用 1.2万', '额度 暂无数据', 'C:\\临时\\示例', '权限 暂无数据'];
  for (const split of [0, 3, 4, 5, 6]) {
    const footer = [fields.slice(0, split), fields.slice(split)].filter(a => a.length).map(a => a.join(' · ')).join('\n');
    const show = draft => ['──────────', draft, '──────────', footer].join('\n');
    assert.equal(composerState('pi', show('')), 'empty');
    assert.equal(own.composer.whileBusy(show('草稿')), 'draft');
    assert.ok(own.naming.startupTitle(show(''), name));
    assert.ok(!own.naming.startupTitle(show(''), name + 'x'));
    assert.ok(!own.naming.startupTitle(show(''), 'demo'));
    assert.ok(offersInterrupt('pi', 'Working (esc to interrupt)\n' + show('')));
    let count = 0;
    submitDispatchedPrompt({ identity: identity(), readAgent: () => pane, text: '【独立窗口】测试',
      herdr: (kind, method) => { if (method === 'read') return show(''); assert.equal(method, 'prompt'); count++; } });
    assert.equal(count, 1);
  }
});

test('输入框、按停提示、信任选择和途中排队', () => {
  assert.equal(composerState('pi', screen()), 'empty');
  assert.equal(composerState('pi', screen('草稿')), 'draft');
  for (const bad of [screen() + '\n选择', 'Follow-up: 等一下\n' + screen(), 'Trust project folder?\n' + screen(), '──────\n\n──────'])
    assert.notEqual(composerState('pi', bad), 'empty');
  assert.equal(detectStartupPrompt('Trust project folder?\nThis allows pi to load .pi settings and resources').kind, 'trust');
  const waiting = 'Steering: abc\n↳ alt+up to edit all queued messages\n' + screen();
  assert.ok(own.waitingFor(waiting, 'abc'));
  assert.ok(!own.waitingFor(waiting, 'ab'));
  assert.ok(!own.waitingFor('Follow-up: x\n' + waiting, 'abc'));
  assert.ok(own.queued('Steering: abc\n' + screen()).unread);
  assert.ok(offersInterrupt('pi', '⠋ Working (esc to interrupt)\n' + screen()));
  assert.ok(!offersInterrupt('pi', 'Working (esc to interrupt)\n' + screen('draft')));
});

test('手开双命名只提交 /name，读回 session_info，草稿和终端变化拦截', async () => {
  let label = '', draft = '', writes = 0;
  const name = '项目·工作';
  const herdr = (kind, method, key, value) => {
    if (method === 'prompt') {
      assert.equal(value, '/name ' + name);
      writes++;
      fs.appendFileSync(file, line({ type: 'session_info', name }));
    }
    if (method === 'rename') { writes++; label = value; }
    return { result: { pane, agent: { ...pane, agent_status: 'working' }, read: { text: screen(draft) },
      tab: { tab_id: 't1', workspace_id: 'w1', label } } };
  };
  assert.ok((await nameCurrentWindow(name, { env, herdr, identify: () => who() })).complete);
  assert.equal(label, name);
  draft = '草稿';
  assert.equal((await nameCurrentWindow('改名', { env, herdr, identify: () => who() })).complete, false);
  const send = agent => submitDispatchedPrompt({ identity: identity(), herdr, readAgent: () => agent, text: '【独立窗口】测试' });
  assert.throws(() => send(pane));
  draft = '';
  assert.throws(() => send({ ...pane, terminal_id: 'reused' }));
  assert.equal(writes, 2);
});

test('上下文、型号档位、交接首句、图片和结束状态只读原生日志', () => {
  const rows = [{ type: 'model_change', provider: 'mock', modelId: 'small' },
    { type: 'thinking_level_change', thinkingLevel: 'medium' },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '交接首句' }] } },
    { type: 'message', message: { role: 'user', content: [{ type: 'image' }] } },
    { type: 'message', message: { role: 'assistant', content: '答复', stopReason: 'stop', usage: { totalTokens: 456789 } } }];
  fs.appendFileSync(file, rows.map(line).join(''));
  assert.deepEqual(nativeInputs('pi', rows), ['交接首句', '']);
  assert.equal(own.reply(rows.at(-1)), '答复');
  assert.deepEqual(pi.context.usage(file), { used: 456789 });
  assert.equal(nativeSample(identity(), env).outcome, 'complete');
  assert.equal(lastEvent('pi', id, file).kind, 'done');
  const settings = nativeSessionSettings('pi', id, { file });
  assert.equal(settings.ctx, 456789);
  assert.ok(own.firstReceipt(home, id, '项目·工作', '交接首句'));
  assert.ok(!own.firstReceipt(home, id, '项目·工作', '答复'));
  assert.ok(!own.firstReceipt(home, id, '错误名字', '交接首句'));
  assert.deepEqual(own.args(settings), ['--model', 'mock/small', '--thinking', 'medium']);
  fs.appendFileSync(file, line({ type: 'compaction' }));
  assert.equal(pi.context.usage(file), null);
  for (const stopReason of ['aborted', 'error', 'toolUse']) {
    fs.appendFileSync(file, line({ type: 'message', message: { role: 'assistant', stopReason } }));
    assert.equal(nativeSample(identity(), env).outcome, { aborted: 'aborted', error: 'provider_error', toolUse: 'unknown' }[stopReason]);
  }
});

test('关窗认真实入口命令，普通 Node 工作负载不放行', () => {
  const shell = { Name: 'cmd.exe', ProcessId: 11 };
  const node = { Name: 'node.exe', ParentProcessId: 11, ProcessId: 12,
    CommandLine: '"C:/Program Files/nodejs/node.exe" "C:/fake/app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" --thinking high' };
  const other = { ...node, ProcessId: 13, CommandLine: 'node.exe run.js' };
  const all = [shell, node, other], byPid = new Map(all.map(p => [p.ProcessId, p]));
  assert.deepEqual(clientProcesses({ shell_pid: 11 }, all, 'pi'), [node]);
  assert.ok(isInfrastructure(node, byPid, [11]));
  assert.ok(!isInfrastructure({ ...node, CommandLine: node.CommandLine + ' --mode rpc' }, byPid, [11]));
  assert.ok(!isInfrastructure(other, byPid, [11]));
});

test('手开 Pi 在 Bash 中双命名，读屏前后和写标签前检查同一终端、标签、会话', async () => {
  const render = (width, ...footer) => ['Bash', '↓ Jump to latest message · Ctrl+End',
    '── ⠋ Working '.padEnd(width, '─'), '', '─'.repeat(width), ...footer].join('\n');
  const native = render(80, cwd + ' (main)', '↑1.2k ↓42 R21k CH90.0% $0.020 12.5%/200k (auto)  (test) mock • high');
  async function run(name, text, { agent, afterRead, afterPrompt } = {}) {
    let current = pane, label = '';
    const writes = [];
    const herdr = (kind, method, key, value) => {
      if (method === 'read') current = { ...pane, ...afterRead };
      if (method === 'prompt') {
        writes.push(value);
        fs.appendFileSync(file, line({ type: 'session_info', name }));
        current = { ...pane, ...afterPrompt };
      }
      if (method === 'rename') writes.push(label = value);
      return { result: { pane: current, agent: { ...current, agent_status: 'working', ...agent }, read: { text },
        tab: { tab_id: 't1', workspace_id: 'w1', label } } };
    };
    return { result: await nameCurrentWindow(name, { env, herdr, identify: () => who() }), writes };
  }
  for (const [name, text] of [['原生', native], ['扩展', native + '\nindex ready'],
    ['裁切', render(16, 'C:\\long-path-...', '↑1.2k ↓42 R21...')],
    ['本机', render(18, 'long-model-name…', '未命名会话', '上下文已用 0万', '额度 暂无数据', cwd, '权限 暂无数据', 'ready')]]) {
    const { result, writes } = await run(name, text);
    assert.deepEqual(writes, ['/name ' + name, name]);
    assert.ok(result.complete);
  }
  for (const [text, opts, reason] of [
    [native.replace('\n\n', '\n草稿\n'), {}, /输入框未核实为空/],
    [native + '\n选择', {}, /输入框未核实为空/],
    ['Steering: x\n' + native, {}, /输入框未核实为空/],
    [native, { agent: { agent_status: 'blocked' } }, /不可交互/],
    [native, { agent: { interactive_ready: false } }, /不可交互/],
    [native, { agent: { launch_pending: true } }, /不可交互/],
    [native, { agent: { terminal_id: 'new' } }, /会话或终端已变化/],
    [native, { afterRead: { agent_session: null } }, /会话或终端已变化/],
    [native, { afterRead: { tab_id: 't2' } }, /标签不符/],
    [native, { afterRead: { terminal_id: 'new' } }, /会话或终端已变化/]]) {
    const { result, writes } = await run('拦截', text, opts);
    assert.deepEqual(writes, []);
    assert.match(result.session.detail, reason);
  }
  const { result, writes } = await run('只写一次', native, { afterPrompt: { terminal_id: 'new' } });
  assert.deepEqual(writes, ['/name 只写一次']);
  assert.equal(result.complete, false);
});

test('Pi 默认信任保留其他目录，跨账号拒绝优先，路径大小写和斜杠等价', async () => {
  const { carryTrust } = await import('../lib/folder-trust.mjs');
  const dir = path.join(root, 'Work'), alias = dir.toUpperCase().replaceAll('\\', '/');
  const file = path.join(home, 'trust.json'), other = path.join(root, 'two', 'trust.json');
  const run = () => carryTrust({ kind: pi.id, accountId: 'one', dir, registry, projects: null, trustAll: true });
  const saved = { [root]: false };
  fs.writeFileSync(file, JSON.stringify(saved));
  fs.writeFileSync(other, JSON.stringify({ [alias]: false }));
  assert.equal(run().state, 'none');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), saved);
  fs.unlinkSync(other);
  assert.equal(run().state, 'carried');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...saved, [dir]: true });
  assert.ok(pi.trust.state(home, alias).trusted);
  fs.writeFileSync(file, JSON.stringify({ [dir]: true, [alias]: false }));
  assert.ok(pi.trust.state(home, dir).denied);
  assert.equal(run().state, 'none');
  fs.writeFileSync(file, '[]');
  assert.equal(run().state, 'failed');
  assert.equal(fs.readFileSync(file, 'utf8'), '[]');
});

test('Pi 工作树可继承主仓库信任并写精确工作树路径', async () => {
  const { carryTrust } = await import('../lib/folder-trust.mjs');
  const repo = path.join(root, 'PiRepo'), tree = path.join(repo, '.worktrees', 'wt1');
  const gitdir = path.join(repo, '.git', 'worktrees', 'wt1');
  fs.mkdirSync(gitdir, { recursive: true });
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(gitdir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${gitdir}\n`);
  const file = path.join(home, 'trust.json');
  fs.writeFileSync(file, JSON.stringify({ [repo]: true }));
  const res = carryTrust({ kind: pi.id, accountId: 'one', dir: tree, registry, projects: null, trustAll: false });
  assert.equal(res.state, 'carried');
  assert.equal(res.dir, tree);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[tree], true);
  assert.equal(carryTrust({ kind: pi.id, accountId: 'one', dir: tree, registry, projects: null, trustAll: false }).state, 'already');
});
