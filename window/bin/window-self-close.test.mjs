// 窗口关自己：等本轮写完再关，等的时候用户又说了话或有草稿就不关。假 Herdr。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POLICY } from '../core/close.mjs';
import { createInspector } from '../core/inspect.mjs';
import { publicScript } from '../lib/settings.mjs';
import { selfClose } from './window-self-close.mjs';

const window = { paneId: 'w1:p1', terminalId: 't1', workspaceId: 'w1', tabId: 'w1:t1', client: 'codex', sessionId: 'sess1' };
function setup({ steps, message = 'first', composer = 'empty', stuck = false, ...request }) {
  const pane = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 't1', agent: 'codex', focused: true,
    agent_session: { agent: 'codex', source: 'herdr:codex', kind: 'id', value: 'sess1' }, agent_status: 'working' };
  const f = { pane, seconds: 0, closed: [], toasts: [], notices: [], audits: [], message, composer, alive: true };
  const herdr = (what, verb, id) => {
    if (!f.alive) throw Object.assign(Error('gone'), { code: 'pane_not_found' });
    if (f.flaky) throw Error('timeout');
    if (verb === 'close') { f.closed.push(id); f.alive = stuck; return {}; }
    return { result: { [what]: pane } };
  };
  f.run = () => selfClose({ window, name: '试窗', lastInput: 'first@1', ...request }, { herdr, work: f.work ?? (() => ({ risks: f.risks ?? [] })), now: () => f.seconds * 1000,
    sleep: async ms => { f.seconds += ms / 1000; steps?.(f, f.seconds); }, editor: () => ({ composer: f.composer }),
    messages: () => [{ source: 'client', id: 'x', at: 9 }, ...(f.late ?? []), { source: 'user', id: f.message, at: 1 }],
    toast: (title, text) => { f.toasts.push(text); if (request.toastDown) throw Error('off'); }, record: (key, value) => f.notices.push({ key, ...value }), riskLog: { audit: x => f.audits.push(x) } });
  return f;
}
const idleAt = n => (f, s) => { if (s >= n) f.pane.agent_status = 'idle'; };

test('本轮写完、连续两次空闲才关；没风险的不弹通知', async () => {
  const f = setup({ steps: idleAt(5) });
  assert.deepEqual(await f.run(), { state: 'closed' });
  assert.deepEqual([f.closed, f.toasts, f.audits, f.notices], [['w1:p1'], [], [], []]);
  assert.ok(f.seconds >= 6);
});
test('等的时候用户又发了新消息：不关，弹一次通知', async () => {
  // 新一轮很快答完，状态看不出来，靠会话记录认
  const f = setup({ steps: (f, s) => { idleAt(3)(f, s); if (s === 2) f.message = 'second'; } });
  assert.equal((await f.run()).state, 'kept');
  assert.deepEqual(f.closed, []);
  assert.equal(f.toasts.length, 1);
  assert.match(f.toasts[0], /试窗.*新消息/);
});
test('没关成、按确认带着风险关掉、没核实到退出，都另记进告知：桌面通知关着也能让用户知道', async () => {
  const kept = setup({ steps: idleAt(1), composer: 'draft', toastDown: true });
  assert.equal((await kept.run()).state, 'kept');
  assert.deepEqual(kept.notices.map((n) => [n.kind, n.window.paneId]), [['close-kept', 'w1:p1']]);
  assert.match(kept.notices[0].text, /「试窗」（面板 w1:p1）.*没发出去的字/);
  const forced = setup({ steps: idleAt(1), audit: { kinds: ['process'] } });
  assert.equal((await forced.run()).state, 'closed');
  assert.deepEqual(forced.notices.map((n) => n.kind), ['close-risk']);
  assert.match(forced.notices[0].text, /「试窗」（面板 w1:p1）/);
  const stuck = setup({ steps: idleAt(1), stuck: true });
  assert.equal((await stuck.run()).state, 'unverified');
  assert.deepEqual(stuck.notices.map((n) => n.kind), ['close-unverified']);
  assert.match(stuck.notices[0].text, /「试窗」（面板 w1:p1）/);
});
test('等的时候别的窗口或程序投了话进来，也不关；关之前那几秒里进来的也算', async () => {
  const f = setup({ steps: (f, s) => { idleAt(3)(f, s); if (s === 2) f.late = [{ source: 'program', id: 'peer', at: 5 }]; } });
  assert.equal((await f.run()).state, 'kept');
  assert.deepEqual(f.closed, []);
  assert.match(f.toasts.join(), /新消息/);
  const g = setup({ steps: idleAt(1) });
  // 查进程的几秒里进来的
  Object.defineProperty(g, 'risks', { get() { g.late = [{ source: 'user', id: 'new', at: 5 }]; return []; } });
  assert.equal((await g.run()).state, 'kept');
  assert.deepEqual(g.closed, []);
});
test('关之前再查一次后台进程和任务：冒出新的不关并通知；用户确认过的那一类照关；一时查不了就接着等', async () => {
  const process = { kind: 'process', text: '还有后台进程：ping.exe' }, tasks = { kind: 'tasks', text: '后台任务：甲' };
  for (const risk of [process, tasks]) {
    const f = setup({ steps: (f, s) => { idleAt(3)(f, s); if (s === 2) f.risks = [risk]; } });
    assert.equal((await f.run()).state, 'kept');
    assert.deepEqual(f.closed, []);
    assert.ok(f.toasts.join().includes(risk.text));
  }
  const audit = { kinds: ['process'] };
  const f = setup({ steps: f => { idleAt(1)(f, 1); f.risks = [process]; }, audit });
  // 这一条里的风险没带具体清单；带清单的看下一条用例
  assert.deepEqual(await f.run(), { state: 'closed' });
  const g = setup({ steps: f => { idleAt(1)(f, 1); f.risks = [process, tasks]; }, audit });
  assert.equal((await g.run()).state, 'kept');
  const query = [{ kind: 'process-query', text: '后台进程无法确认：未知' }];
  const h = setup({ steps: (f, s) => { idleAt(1)(f, s); f.risks = s < 20 ? query : []; } });
  assert.deepEqual(await h.run(), { state: 'closed' });
  assert.ok(h.seconds >= 20);
  const stuck = setup({ steps: f => { idleAt(1)(f, 1); f.risks = query; }, maxMs: 60_000 });
  assert.equal((await stuck.run()).state, 'kept');
  assert.match(stuck.toasts.join(), /后台进程无法确认/);
});
test('用户确认过的只是当时那几个后台进程和任务：之后新起的同类不放过', async () => {
  const risk = (kind, ...items) => ({ kind, text: kind + '：' + items.join('、'), items });
  const confirmed = { process: ['11@a'], tasks: ['甲'], 'process-query': ['22@b'] };
  const audit = { kinds: ['process', 'tasks', 'process-query'] };
  const run = async (risks, more = {}) => {
    const f = setup({ steps: f => { idleAt(1)(f, 1); f.risks = risks; }, audit, confirmed, maxMs: 60_000, ...more });
    return { f, state: (await f.run()).state };
  };
  // 还是那几个，或少了几个
  assert.equal((await run([risk('process', '11@a'), risk('tasks', '甲'), risk('process-query', '22@b')])).state, 'closed');
  assert.equal((await run([])).state, 'closed');
  for (const extra of [[risk('process', '11@a', '12@c')], [risk('process', '11@d')], [risk('tasks', '甲'), risk('tasks', '乙')]]) {
    const { f, state } = await run(extra);
    assert.equal(state, 'kept', JSON.stringify(extra));
    assert.deepEqual(f.closed, []);
    assert.equal(f.toasts.length, 1);
  }
  // 认不出的进程多了一个，或者整个查不了（看不出有没有新的）：接着等，到时间不关
  for (const extra of [[risk('process-query', '22@b', '23@e')], [risk('process-query', '?')]]) {
    const { f, state } = await run(extra);
    assert.equal(state, 'kept', JSON.stringify(extra));
    assert.deepEqual(f.closed, []);
  }
  // 确认时本来就整个查不了的，照旧放过
  assert.equal((await run([risk('process-query', '?')], { confirmed: { 'process-query': ['?'] } })).state, 'closed');
});

// 用真的进程树检查跑一遍：确认时和复查时各给一张进程表。编号用奇数，不会撞上本进程。
const proc = (ProcessId, ParentProcessId, Name, CommandLine = Name) => ({ ProcessId, ParentProcessId, Name, CommandLine, CreationDate: '/Date(' + ProcessId * 1000 + ')/' });
const client = [proc(101, 1, 'pwsh.exe'), proc(105, 101, 'codex.exe'), proc(109, 105, 'codex-code-mode-host.exe')];
async function closeAfterConfirm(before, after) {
  const f = setup({ steps: idleAt(1), maxMs: 60_000 });
  let table = before;
  const herdr = () => ({ result: { process_info: { pane_id: 'w1:p1', shell_pid: 101, foreground_processes: [{ pid: 105 }] } } });
  const work = () => createInspector({ herdr, list: () => [...client, ...table], tasks: () => ({ ok: true, value: [] }) }).work(window, f.pane, POLICY.self);
  // 和 close_window 交给后台进程的一样
  const { risks } = work();
  const audit = { kinds: risks.map(r => r.kind) }, confirmed = Object.fromEntries(risks.map(r => [r.kind, r.items]));
  table = after;
  const g = setup({ steps: idleAt(1), maxMs: 60_000, audit, confirmed });
  g.work = work;
  return { state: (await g.run()).state, toasts: g.toasts.join() };
}
test('确认过的后台进程换了子进程照关；另起的一棵不关', async () => {
  const a = proc(113, 109, 'cmd.exe'), child = proc(117, 113, 'sleep.exe');
  const next = [a, proc(121, 113, 'node.exe'), proc(125, 121, 'node.exe')];
  assert.equal((await closeAfterConfirm([a, child], next)).state, 'closed');
  const other = await closeAfterConfirm([a, child], [...next, proc(129, 109, 'ping.exe')]);
  assert.equal(other.state, 'kept');
  assert.match(other.toasts, /ping\.exe|cmd\.exe/);
  // 子进程读不读得到命令行，都还是确认过的那一棵
  const hidden = { ...proc(133, 113, 'worker.exe'), CommandLine: null };
  assert.equal((await closeAfterConfirm([a, child], [a, hidden])).state, 'closed');
  const locked = { ...a, CommandLine: null };
  assert.equal((await closeAfterConfirm([locked], [locked, proc(137, 113, 'node.exe')])).state, 'closed');
  // 另起的一棵读不到命令行：接着等，到时间不关
  assert.equal((await closeAfterConfirm([a], [a, { ...proc(141, 109, 'other.exe'), CommandLine: null }])).state, 'kept');
});

test('输入框有草稿：不关，弹一次通知', async () => {
  const f = setup({ steps: idleAt(1), composer: 'draft' });
  assert.equal((await f.run()).state, 'kept');
  assert.deepEqual(f.closed, []);
  assert.match(f.toasts.join(), /没发出去的字/);
});
test('一直没空下来：到时间不关并说明', async () => {
  const f = setup({ maxMs: 60_000 });
  assert.equal((await f.run()).state, 'kept');
  assert.deepEqual(f.closed, []);
  assert.match(f.toasts.join(), /没空下来/);
});
test('读不出输入框就一直等，读得出了再关；到时间还读不出就不关并说明', async () => {
  for (const composer of ['unknown', null, 'busy']) {
    const f = setup({ steps: idleAt(1), composer, maxMs: 60_000 });
    assert.equal((await f.run()).state, 'kept', String(composer));
    assert.deepEqual(f.closed, []);
    assert.match(f.toasts.join(), /读不出输入框/);
  }
  const f = setup({ steps: (f, s) => { idleAt(1)(f, s); if (s === 20) f.composer = 'empty'; }, composer: 'unknown' });
  assert.deepEqual(await f.run(), { state: 'closed' });
});
test('换了会话、标签或已经没了：什么都不做', async () => {
  for (const change of [f => { f.pane.agent_session = { ...f.pane.agent_session, value: 'other' }; }, f => { f.pane.terminal_id = 'new'; }, f => { f.alive = false; }]) {
    const f = setup({ steps: (f, s) => { if (s === 2) change(f); } });
    assert.deepEqual(await f.run(), { state: 'gone' });
    assert.deepEqual([f.closed, f.toasts], [[], []]);
  }
});
test('一时读不到就接着等', async () => {
  const f = setup({ steps: (f, s) => { f.flaky = s === 3; idleAt(2)(f, s); } });
  assert.deepEqual(await f.run(), { state: 'closed' });
});
test('带着风险关掉的留审计并通知；没核实到退出就说没关成', async () => {
  const audit = { pane: 'w1:p1', kinds: ['process'], quote: '确认' };
  const f = setup({ steps: idleAt(1), audit });
  assert.deepEqual(await f.run(), { state: 'closed' });
  assert.deepEqual(f.audits, [{ ...audit, result: 'closed' }]);
  assert.equal(f.toasts.length, 1);
  const g = setup({ steps: idleAt(1), audit, stuck: true });
  assert.equal((await g.run()).state, 'unverified');
  assert.deepEqual(g.audits, [{ ...audit, result: 'unverified' }]);
  assert.equal(g.toasts.length, 1);
  assert.match(g.toasts[0], /没核实到/);
});

test('当成进程跑一遍：空下来就关掉自己的面板', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-close-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = '11111111-2222-4333-8444-555555555555', state = path.join(dir, 'state.json');
  const me = { paneId: 'w4:p10', terminalId: 'term', workspaceId: 'w4', tabId: 'w4:t1', client: 'claude', sessionId: id };
  fs.writeFileSync(state, JSON.stringify({ calls: [], prompts: [], tabs: { 'w4:t1': { label: '试窗' } }, panes: { 'w4:p10': { pane_id: 'w4:p10', tab_id: 'w4:t1',
    workspace_id: 'w4', terminal_id: 'term', agent: 'claude', agent_status: 'idle', interactive_ready: true, focused: true, state_change_seq: 1, completion_seq: 1,
    agent_session: { kind: 'id', agent: 'claude', source: 'herdr:claude', value: id } } } }));
  const request = Buffer.from(JSON.stringify({ window: me, name: '试窗', lastInput: null, maxMs: 20_000 })).toString('base64url');
  const r = spawnSync(process.execPath, [publicScript('bin/window-self-close.mjs'), request], { encoding: 'utf8', windowsHide: true, timeout: 60_000,
    env: { ...process.env, HERDR_BIN_PATH: 'fake-herdr', FLOW_ROOT: dir, FLOW_CLAUDE: dir, NODE_OPTIONS: '--import=' + new URL('../test/fake-herdr.mjs', import.meta.url).href } });
  assert.equal(r.status, 0, r.stderr);
  const after = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.deepEqual(after.panes, {});
  assert.equal(after.calls.filter(x => x === 'pane close').length, 1);
});
