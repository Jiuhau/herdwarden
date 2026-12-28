// 关闭动作、进程白名单合并后的两处差别、风险记录。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closePane, POLICY } from './close.mjs';
import { createInspector } from './inspect.mjs';
import { inspectProcessTree, isInfrastructure, ownProcesses } from './processes.mjs';
import { acknowledged, auditEntry, createRiskLog } from './risk-log.mjs';

const w = { paneId: 'w1:p1', terminalId: 't1', workspaceId: 'w1', tabId: 'w1:t1', client: 'claude', sessionId: 'sess1' };
const pane = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 't1', agent: 'claude',
  agent_session: { agent: 'claude', source: 'herdr:claude', kind: 'id', value: 'sess1' }, agent_status: 'idle', focused: false, state_change_seq: 1, completion_seq: 1 };
const gone = Object.assign(Error('gone'), { code: 'pane_not_found' });

test('关闭只发一次命令，按回读说结果', async () => {
  const run = async (close, get) => {
    const sent = [];
    const r = await closePane(w, { sleep: async () => {}, herdr: (what, verb) => { if (verb === 'close') { sent.push(verb); return close(); } return get(sent); } });
    assert.equal(sent.length, 1);
    return r;
  };
  const missing = () => { throw gone; }, there = () => ({ result: { pane } });
  assert.deepEqual(await run(() => ({}), missing), { state: 'closed' });
  assert.deepEqual(await run(() => { throw Error('timeout'); }, missing), { state: 'closed' }, '命令超时但面板确实没了');
  assert.deepEqual(await run(() => ({}), () => ({ result: { pane: { ...pane, terminal_id: 'new' } } })), { state: 'replaced' });
  assert.deepEqual(await run(() => ({}), there), { state: 'unverified' });
  assert.deepEqual(await run(() => { throw Error('被拒绝'); }, there), { state: 'unverified', reason: '被拒绝' });
  assert.equal((await run(() => ({}), () => { throw Error('连不上'); })).state, 'unverified', '读不到不等于关掉了');
});

test('交接前检查和关窗同一份白名单：客户端本体、cua-driver 的父进程', () => {
  const p = (ProcessId, ParentProcessId, Name, CommandLine = Name) => ({ ProcessId, ParentProcessId, Name, CommandLine, CreationDate: '/Date(1000)/' });
  const cua = parent => p(30, parent, 'cua-driver.exe', 'X:/tools/cua-driver/0.82.1/cua-driver.exe mcp --direct');
  const ok = (proc, others, foreground) => isInfrastructure(proc, new Map([proc, ...others].map(x => [x.ProcessId, x])), foreground);
  // 前台 node 下的 codex.exe、前台 cmd 下的 agy.exe 是客户端本体
  for (const [proc, parent] of [[p(20, 10, 'codex.exe'), p(10, 1, 'node.exe')], [p(20, 10, 'agy.exe'), p(10, 1, 'cmd.exe')]]) {
    assert.equal(ok(proc, [parent], [10]), true, proc.Name);
  }
  // cua-driver：只认客户端本体拉起的
  assert.equal(ok(cua(10), [p(10, 1, 'node.exe')], [10]), false);
  assert.equal(ok(cua(20), [p(20, 10, 'claude.exe'), p(10, 1, 'cmd.exe')], [10]), true);
});

test('claude-mem、REA 本体是常驻服务，交接前和关窗时一样认', () => {
  const p = (ProcessId, ParentProcessId, CommandLine) => ({ ProcessId, ParentProcessId, Name: 'node.exe', CommandLine, CreationDate: '/Date(1000)/' });
  const launcher = p(10, 1, 'node X:/u/.agents/bin/rea.mjs mcp');
  const ok = command => { const proc = p(20, 10, command); return isInfrastructure(proc, new Map([launcher, proc].map(x => [x.ProcessId, x])), [10]); };
  const mem = 'node "X:/tools/claude-mem/mcp-server.mjs"', rea = 'node X:/u/.agents/packages/rea/1.0.0/vendor/node_modules/rea-agents/scripts/rea.mjs';
  assert.equal(ok(mem), true);
  assert.equal(ok(rea + ' mcp'), true);
  // 带参数的、别的子命令、别的位置的 rea.mjs 也随窗口退出
  for (const command of [mem + ' --import all', rea + ' analyze app.exe', rea, 'node X:/u/.agents/packages/rea/1.0.0/rea.mjs mcp']) {
    assert.equal(ok(command), true, command);
  }
});

test('收空窗按原来的条件：不拿会话记录推翻「在干活」，名下有任何后台任务都留着，不要求状态序号', async () => {
  const live = { ...pane }, deps = { sleep: async () => {}, screen: () => '', editor: () => ({ composer: 'empty' }), blank: () => 'blank', sample: () => ({ id: 'x', ended: true }),
    nativeIdle: agent => ({ ...agent, agent_status: 'idle', native_idle: true }), processes: () => ({ roots: [1], workloads: [] }),
    herdr: what => ({ result: { [what]: live } }) };
  let listed = [];
  const kinds = async policy => (await createInspector({ ...deps, tasks: () => ({ ok: true, value: listed }) }).settle(w, policy)).kinds;
  delete live.state_change_seq;
  assert.deepEqual(await kinds(POLICY.leftover), []);
  live.state_change_seq = 1;
  live.agent_status = 'working';
  assert.deepEqual(await kinds(POLICY.named), [], '点名关窗：会话记录写明这轮已完就算空闲');
  assert.deepEqual(await kinds(POLICY.leftover), ['busy']);
  live.agent_status = 'idle';
  listed = [{ id: 't', status: { code: 'merged' }, unread: 0 }];
  assert.deepEqual(await kinds(POLICY.named), []);
  assert.deepEqual(await kinds(POLICY.leftover), ['tasks']);
});

test('收空窗：只剩命令行的只认 PowerShell，下面连 conhost 都不许有；客户端没有会话编号时状态要读得到', async () => {
  const shell = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 't1', focused: false }, target = { ...w, client: null, sessionId: null };
  const at = (ProcessId, ParentProcessId, Name) => ({ ProcessId, ParentProcessId, Name, CommandLine: Name, CreationDate: '/Date(1000)/' });
  const kinds = async (list, front, policy = POLICY.leftover) => (await createInspector({ sleep: async () => {}, screen: () => 'PS C:\\x> ', list: () => list,
    herdr: (what, verb) => ({ result: verb === 'process-info' ? { process_info: { pane_id: 'w1:p1', shell_pid: 50, foreground_processes: front } } : { pane: shell } }) }).settle(target, policy)).kinds;
  const only = name => [{ pid: 50, name }];
  assert.deepEqual(await kinds([at(50, 1, 'pwsh.exe')], only('pwsh.exe')), []);
  assert.deepEqual(await kinds([at(50, 1, 'cmd.exe')], only('cmd.exe')), ['process-query']);
  assert.deepEqual(await kinds([at(50, 1, 'cmd.exe')], only('cmd.exe'), POLICY.named), [], '点名关窗不受影响');
  assert.deepEqual(await kinds([at(50, 1, 'pwsh.exe'), at(51, 50, 'conhost.exe')], only('pwsh.exe')), ['process']);
  assert.deepEqual(await kinds([at(50, 1, 'pwsh.exe')], [...only('pwsh.exe'), ...only('pwsh.exe')]), ['process-query']);
  const { agent_status, agent_session, ...bare } = pane;
  const look = policy => createInspector({ screen: () => '❯\u00a0\n──────', herdr: what => ({ result: { [what]: bare } }) }).look({ ...w, sessionId: null }, policy).kinds;
  assert.ok(look(POLICY.leftover).includes('busy'));
  assert.ok(!look(POLICY.named).includes('busy'));
});

test('窗口关自己时，这次工具调用那一支不算，旁边别的后台进程照算', () => {
  const p = (ProcessId, ParentProcessId, Name) => ({ ProcessId, ParentProcessId, Name, CommandLine: Name + ' x', CreationDate: '/Date(1000)/' });
  const list = [p(1, 0, 'herdr.exe'), p(10, 1, 'pwsh.exe'), p(20, 10, 'claude.exe'), p(30, 20, 'node.exe'), p(40, 30, 'node.exe'), p(50, 40, 'powershell.exe'), p(60, 20, 'python.exe')];
  const info = { shell_pid: 10, foreground_processes: [{ pid: 20 }] };
  const names = skip => inspectProcessTree(info, list, { skip }).workloads.map(x => x.pid);
  assert.deepEqual(names(), [30, 40, 50, 60]);
  assert.deepEqual(names(ownProcesses(list, 40)), [60]);
});

test('面板上停着命令行：没有子进程才算空；收空窗时提示符后面还不能有字', async () => {
  const shell = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 't1', focused: false };
  const target = { ...w, client: null, sessionId: null };
  const list = [{ ProcessId: 50, ParentProcessId: 1, Name: 'pwsh.exe', CommandLine: 'pwsh', CreationDate: '/Date(1000)/' }];
  let line = 'PS C:\\x> ', front = 50;
  const inspector = createInspector({ sleep: async () => {}, screen: () => line, list: () => list,
    herdr: (what, verb) => ({ result: verb === 'process-info' ? { process_info: { pane_id: 'w1:p1', shell_pid: 50, foreground_processes: [{ pid: front, name: front === 50 ? 'pwsh.exe' : 'cmd.exe' }] } } : { pane: shell } }) });
  assert.deepEqual((await inspector.settle(target, POLICY.named)).kinds, []);
  assert.deepEqual((await inspector.settle(target, POLICY.leftover)).kinds, []);
  line = 'PS C:\\x> npm test';
  assert.deepEqual((await inspector.settle(target, POLICY.leftover)).kinds, ['draft']);
  assert.deepEqual((await inspector.settle(target, POLICY.named)).kinds, []);
  // 前台开着别的程序：收空窗时不算空
  front = 52;
  list.push({ ProcessId: 52, ParentProcessId: 50, Name: 'cmd.exe', CommandLine: 'cmd', CreationDate: '/Date(2000)/' });
  line = 'C:\\x>';
  assert.deepEqual((await inspector.settle(target, POLICY.leftover)).kinds, ['process-query']);
  front = 50;
  list.pop();
  list.push({ ProcessId: 51, ParentProcessId: 50, Name: 'node.exe', CommandLine: 'node', CreationDate: '/Date(2000)/' });
  assert.deepEqual((await inspector.settle(target, POLICY.named)).kinds, ['process']);
});

test('风险记录：第一次报的时间不刷新，前任报过的也算，换了会话不算，过期的清掉', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-log-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 1000;
  const log = createRiskLog({ root, now: () => now }), me = { sessionId: 'me' }, before = { sessionId: 'before' };
  log.report(me, w, ['busy']);
  now = 2000;
  log.report(me, w, ['busy', 'draft']);
  assert.deepEqual(log.reported([me], w), { busy: 1000, draft: 2000 });
  assert.deepEqual(log.reported([before], w), {});
  assert.deepEqual(log.reported([before, me], w), { busy: 1000, draft: 2000 });
  assert.deepEqual(log.reported([me], { ...w, terminalId: 'after-restart' }), { busy: 1000, draft: 2000 });
  assert.deepEqual(log.reported([me], { ...w, sessionId: 'other' }), {});
  now = Date.now() + 61 * 60_000;
  log.report(before, w, ['busy']);
  assert.equal(fs.readdirSync(path.join(root, 'reported')).length, 0, '按文件时间算都过期了');
  now = 1000;
  log.report(me, w, ['busy']);
  now += 60 * 60_000;
  assert.deepEqual(log.reported([me], w), { busy: 1000 }, '一小时内有效');
  now += 1;
  assert.deepEqual(log.reported([me], w), {}, '过期的报过也不算'); // 没有新写入，文件还在
  log.report(me, w, ['busy']);
  assert.deepEqual(log.reported([me], w), { busy: now }, '过期后重新报一次，时间从新的算');
  const short = createRiskLog({ root, now: () => now, keepMs: 10 });
  now += 11;
  assert.deepEqual(short.reported([me], w), {}, '有效期可以配');
});

test('审计：不记窗口名和原话，记那句话在会话记录里的位置；满 1MB 换新文件', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = createRiskLog({ root, now: () => 1000, auditBytes: 600 });
  const entry = auditEntry({ sessionId: 'me', paneId: 'w1:p9', name: '主窗名' }, w, ['busy'], { session: 'before', ref: 'row-7', at: 500, text: '确认关掉', typed: '确认关掉' });
  log.audit({ ...entry, result: 'unverified' });
  const line = fs.readFileSync(log.auditFile, 'utf8');
  assert.deepEqual(JSON.parse(line), { at: '1970-01-01T00:00:01.000Z', by: 'me', by_pane: 'w1:p9', pane: 'w1:p1', session: 'sess1', kinds: ['busy'],
    said: { session: 'before', ref: 'row-7', at: '1970-01-01T00:00:00.500Z' }, result: 'unverified' });
  assert.doesNotMatch(line, /主窗名|确认关掉/);
  for (let n = 0; n < 9; n++) log.audit({ ...entry, result: 'closed' });
  assert.deepEqual(fs.readdirSync(root).sort(), ['audit.jsonl', 'audit.old.jsonl']);
  assert.ok(fs.statSync(log.auditFile).size < 600 + line.length);
});

test('带着风险能不能关：每一类都要在那句话之前报过', () => {
  const kinds = ['busy', 'draft'], reported = { busy: 1000, draft: 2000 };
  assert.equal(acknowledged(kinds, reported, { at: 2001 }), null);
  assert.equal(acknowledged(kinds, reported, { at: 1500 }), 'early');
  assert.equal(acknowledged(['busy'], reported, { at: 1500 }), null);
  assert.equal(acknowledged(kinds, reported, { at: NaN }), 'early');
  assert.equal(acknowledged(kinds, reported, { at: 1 }, true), null);
  assert.equal(acknowledged([...kinds, 'tasks'], reported, { at: 9999 }, true), 'fresh');
});

// 2026-12-25 16:48 闲着的 Kimi 每几秒起一次状态栏脚本，关临时窗口连着两次撞上它。
function busyWindow(children) {
  const p = (ProcessId, ParentProcessId, Name, born = 1000, CommandLine = Name) => ({ ProcessId, ParentProcessId, Name, CommandLine, CreationDate: `/Date(${born})/` });
  let lists = 0, pauses = 0;
  const inspector = createInspector({ sleep: async () => {}, pause: () => { pauses++; }, screen: () => '', editor: () => ({ composer: 'empty' }), blank: () => 'blank',
    sample: () => ({ id: 'x', ended: true }), nativeIdle: agent => agent, tasks: () => ({ ok: true, value: [] }),
    list: () => [p(10, 1, 'pwsh.exe'), p(20, 10, 'claude.exe'), ...children(++lists, p)],
    herdr: (what, verb, id) => ({ result: verb === 'process-info' ? { process_info: { pane_id: 'w1:p1', shell_pid: 10, foreground_processes: [{ pid: 20 }] } }
      : { [what]: { ...pane } } }) });
  return { inspector, lists: () => lists, pauses: () => pauses };
}

test('转眼就没的小进程不算后台进程，命令行读不到的也一样；也不算状态在变化', async () => {
  for (const line of ['cmd /d /s /c sl.cmd', null]) {
    const f = busyWindow((n, p) => [p(100 + n, 20, 'cmd.exe', Date.now(), line)]);
    assert.deepEqual((await f.inspector.settle(w, POLICY.temporary)).kinds, [], String(line));
  }
});

test('真在跑的照样拦：长命令、一直起短命令的后台循环', async () => {
  const long = busyWindow((n, p) => [p(30, 20, 'ping.exe')]);
  assert.deepEqual((await long.inspector.settle(w, POLICY.temporary)).kinds, ['process']);
  const loop = busyWindow((n, p) => [p(30, 20, 'bash.exe'), p(100 + n, 30, 'sleep.exe', Date.now())]);
  const seen = await loop.inspector.settle(w, POLICY.temporary);
  assert.deepEqual(seen.kinds, ['process']);
  assert.match(seen.reasons[0], /bash\.exe/);
  assert.doesNotMatch(seen.reasons[0], /sleep\.exe/);
});

test('没查出进程的不多查；几个窗口一起查只等一次', () => {
  const quiet = busyWindow(() => []);
  quiet.inspector.inspectAll([w, w]);
  assert.deepEqual([quiet.pauses(), quiet.lists()], [0, 1]);
  const busy = busyWindow((n, p) => [p(30, 20, 'ping.exe')]);
  assert.deepEqual(busy.inspector.inspectAll([w, w]).map(x => x.kinds), [['process'], ['process']]);
  assert.deepEqual([busy.pauses(), busy.lists()], [1, 2]);
});

test('收空窗认得出主题提示符的空命令行，后面敲了字的不算空', async () => {
  const shell = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 't1', focused: false };
  const list = [{ ProcessId: 50, ParentProcessId: 1, Name: 'pwsh.exe', CommandLine: 'pwsh', CreationDate: '/Date(1000)/' }];
  let line = '  me  work      in pwsh at 16:30:16';
  const inspector = createInspector({ sleep: async () => {}, screen: () => line, list: () => list,
    herdr: (what, verb) => ({ result: verb === 'process-info' ? { process_info: { pane_id: 'w1:p1', shell_pid: 50, foreground_processes: [{ pid: 50, name: 'pwsh.exe' }] } } : { pane: shell } }) });
  const target = { ...w, client: null, sessionId: null };
  assert.deepEqual((await inspector.settle(target, POLICY.leftover)).kinds, []);
  line += ' npm test';
  assert.deepEqual((await inspector.settle(target, POLICY.leftover)).kinds, ['draft']);
});

test('只有点名和临时关窗忽略无会话启动提示，其他风险照查', async () => {
  const target = { ...w, sessionId: null };
  const raw = { ...pane, agent_session: null };
  const inspector = createInspector({
    herdr: what => ({ result: { [what]: raw } }),
    screen: () => 'Trust project folder?\nThis allows pi to load .pi settings and resources',
    processes: () => ({ roots: [], workloads: [] }), sleep: async () => {},
  });
  for (const policy of [POLICY.named, POLICY.temporary]) {
    assert.deepEqual((await inspector.settle(target, policy)).kinds, []);
    raw.agent_status = 'working';
    assert.ok(inspector.look(target, policy).kinds.includes('busy'));
    raw.agent_status = 'idle';
  }
  for (const policy of [POLICY.successor, POLICY.leftover, POLICY.adopt, POLICY.takeover, POLICY.self]) {
    assert.ok(!policy.ignore?.includes('startup-prompt'));
    if (!policy.during) assert.deepEqual(inspector.look(target, policy).risks.find(r => r.kind === 'startup-prompt'),
      { kind: 'startup-prompt', text: '停在启动提示上' });
  }
});
