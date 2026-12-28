// 机器满载、Herdr 自带的登记钩子被掐断时，管家自己把新窗的会话认回来。会话记录按各家真实记录的样子写，进程和 Herdr 都是假的。
import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentOf } from '../../src/agents/index.mjs';
import { REGISTRY_FILE, client as clientInfo } from './agents-registry.mjs';
import { findLostSession, knownSessions } from './lost-session.mjs';
import { codexNamingPrompt, startNamedWindow } from './window-naming.mjs';

const READY = '仅回复 READY，不要读取任务和调用工具。', NAME = '项目·在做什么', NAMING = codexNamingPrompt(NAME);
const ACCOUNT = { claude: 'team-claude', codex: 'main-codex', agy: 'main-agy', kimi: 'main-kimi' };
const FOUR = Object.keys(ACCOUNT);
const uuid = (n) => `${String(n).repeat(8)}-2222-4333-8444-555555555555`;
const idOf = (kind, n) => (kind === 'kimi' ? 'session_' : '') + uuid(n);
const iso = (at) => new Date(at).toISOString();

// 一轮「投一句、答一句」在各家记录里的样子
const ROWS = {
  claude: (id, text, reply, at) => [{ type: 'attachment', sessionId: id, isSidechain: false, timestamp: iso(at), attachment: { type: 'hook_cancelled' } },
    { type: 'user', sessionId: id, isSidechain: false, timestamp: iso(at), message: { role: 'user', content: text } },
    ...(reply ? [{ type: 'assistant', sessionId: id, isSidechain: false, timestamp: iso(at + 900), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] } }] : [])],
  codex: (id, text, reply, at) => [{ type: 'session_meta', timestamp: iso(at), payload: { id, session_id: id } },
    { type: 'event_msg', timestamp: iso(at), payload: { type: 'task_started', turn_id: 't1' } },
    { type: 'response_item', timestamp: iso(at), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
    ...(reply ? [{ type: 'response_item', timestamp: iso(at + 900), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] } },
      { type: 'event_msg', timestamp: iso(at + 950), payload: { type: 'task_complete', turn_id: 't1', last_agent_message: reply } }] : [])],
  agy: (id, text, reply, at) => [{ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(at).slice(0, 19) + 'Z', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>` },
    ...(reply ? [{ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(at + 900), content: reply }] : [])],
  kimi: (id, text, reply, at) => [{ type: 'metadata', protocol_version: '1.5' },
    { type: 'turn.prompt', agentId: 'main', input: [{ type: 'text', text }], origin: { kind: 'user' }, trigger: 'normal', turnId: 0, time: at },
    { type: 'context.append_message', agentId: 'main', message: { role: 'user', content: [{ type: 'text', text }] }, time: at },
    ...(reply ? [{ type: 'context.append_loop_event', agentId: 'main', event: { type: 'content.part', part: { type: 'text', text: reply } }, time: at + 900 },
      { type: 'turn.ended', agentId: 'main', turnId: 0, reason: 'completed', time: at + 950 }] : [])],
};
const PLACE = {
  claude: (id) => ['projects', 'D--work', id + '.jsonl'], codex: (id) => ['sessions', '2026', '12', '25', `rollout-2026-12-25T22-24-00-${id}.jsonl`],
  agy: (id) => ['antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'], kimi: (id) => ['sessions', 'wd_work_1', id, 'agents', 'main', 'wire.jsonl'],
};

/** 一台假机器：账号目录都在临时目录里，新面板 w1:p2 的 shell 是 100，客户端是 200。 */
function machine(t, kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lost-')), since = Date.now();
  const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')), before = process.env.AGENTS_REGISTRY_FILE;
  for (const item of registry.accounts) {
    const key = registry.clients.find((c) => c.id === item.client).capabilities.homeEnv, home = path.join(dir, item.id).replaceAll('\\', '/');
    item.args = []; item.home = home;
    if (key) item.env[key] = home;
  }
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(registry));
  process.env.AGENTS_REGISTRY_FILE = path.join(dir, 'registry.json');
  t.after(() => { if (before === undefined) delete process.env.AGENTS_REGISTRY_FILE; else process.env.AGENTS_REGISTRY_FILE = before; fs.rmSync(dir, { recursive: true, force: true }); });
  const home = path.join(dir, ACCOUNT[kind]);
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const session = (n, { text = READY, reply = 'READY', at = Date.now(), pid, account = ACCOUNT[kind] } = {}) => {
    const id = idOf(kind, n);
    write(path.join(dir, account, ...PLACE[kind](id)), ROWS[kind](id, text, reply, at).map((row) => JSON.stringify(row) + '\n').join(''));
    if (kind === 'claude' && pid) write(path.join(dir, account, 'sessions', pid + '.json'), JSON.stringify({ pid, sessionId: id, name: NAME, nameSource: 'user' }));
    return id;
  };
  const exe = kind + '.exe';
  const m = { dir, home, since, session, panes: [], known: new Set(),
    processes: [{ ProcessId: 100, ParentProcessId: 1, Name: 'pwsh.exe', CreationDate: since - 5000 }, { ProcessId: 200, ParentProcessId: 100, Name: exe, CreationDate: since + 10 },
      { ProcessId: 900, ParentProcessId: 800, Name: exe, CreationDate: since + 10 }] };
  m.look = (extra = {}) => findLostSession({ kind, account: ACCOUNT[kind], paneId: 'w1:p2', known: m.known, since, probe: { text: READY, ready: true }, processes: () => m.processes,
    herdr: (area, op) => (op === 'list' ? { result: { agents: m.panes } } : { result: { process_info: { pane_id: 'w1:p2', shell_pid: 100 } } }), ...extra });
  return m;
}
const paneOf = (pane, kind, id) => ({ pane_id: pane, agent: kind, agent_session: { kind: 'id', value: id } });

for (const kind of FOUR) test(`${kind}：几样都对上才认；别的会话恰好同时出现不影响，缺一样都不认`, (t) => {
  const m = machine(t, kind);
  assert.match(m.look().why, /没找到/);
  m.session(1, { reply: null, pid: 200 });
  assert.match(m.look().why, /没找到/, '还没答完');
  const id = m.session(1, { pid: 200 });
  assert.deepEqual(m.look(), { id });
  // 同时出现的别的会话：问的不是这句、答的不是 READY、话是启动之前投的
  m.session(2, { text: '看看这个报错' }); m.session(3, { reply: '好的，我不读取任务。' }); m.session(4, { at: m.since - 60_000 });
  assert.deepEqual(m.look(), { id });
  // 命名那句带窗口名，答完就算；拿它去找，READY 的都不算
  assert.match(m.look({ probe: { text: NAMING } }).why, /没找到/);
  const named = m.session(5, { text: NAMING, reply: '没改成，已停下。', pid: 201 });
  m.processes.push({ ProcessId: 201, ParentProcessId: 100, Name: kind + '.exe', CreationDate: m.since + 20 });
  assert.deepEqual(m.look({ probe: { text: NAMING } }), { id: named });
  // 启动前就有的
  assert.match(m.look({ known: new Set([id]) }).why, /没找到/, '旧会话里的 READY 不算');
  // 会话已经在别的面板上
  m.panes = [paneOf('w1:p9', kind, id)];
  assert.match(m.look().why, /没找到/);
  m.panes = [paneOf('w1:p2', kind, id)];
  assert.deepEqual(m.look(), { id });
  // 进程
  const all = m.processes;
  for (const [processes, why] of [[null, /读不到/], [all.filter((p) => p.ParentProcessId !== 100), /没有这次启动的/], [all.map((p) => ({ ...p, CreationDate: m.since - 60_000 })), /没有这次启动的/]]) {
    m.processes = processes;
    assert.match(m.look().why, why);
  }
});

for (const kind of FOUR) test(`${kind}：两个会话都对得上就不认`, (t) => {
  const m = machine(t, kind);
  const mine = m.session(1, { pid: 200 }), other = m.session(2, { pid: 900 });
  if (kind === 'claude') {
    // 登记了进程号的分得清：另一个窗口的会话在别的进程里
    assert.deepEqual(m.look(), { id: mine });
    m.processes.push({ ProcessId: 201, ParentProcessId: 100, Name: 'claude.exe', CreationDate: m.since + 20 });
    m.session(2, { pid: 201 });
    fs.rmSync(path.join(m.home, 'sessions', '900.json'));
    assert.match(m.look().why, /有 2 个/);
    fs.rmSync(path.join(m.home, 'sessions', '200.json')); fs.rmSync(path.join(m.home, 'sessions', '201.json'));
    assert.match(m.look().why, /对不上/, '没登记进程号');
    return;
  }
  assert.match(m.look().why, /有 2 个/);
  m.panes = [paneOf('w1:p9', kind, other)]; // 另一个窗口登记上了，就分得清了
  assert.deepEqual(m.look(), { id: mine });
});

test('Kimi 两个窗口同时丢登记：自己的还没写完时，不能把别人写完的那个认过来', (t) => {
  const m = machine(t, 'kimi'), mine = idOf('kimi', 1), file = path.join(m.home, ...PLACE.kimi(mine));
  const other = m.session(2);
  assert.deepEqual(m.look(), { id: other }, '只有一个时照认');
  const cut = [() => m.session(1, { reply: null }), () => { m.session(1); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').trimEnd()); }, // 没答完；最后一行没写完
    () => fs.writeFileSync(file, '{"type":"metadata","protocol_version":"1.5"}\n'), () => fs.rmSync(file)]; // 只有开头；只有目录
  for (const act of cut) { act(); assert.match(m.look().why, /没写完/); }
  m.panes = [paneOf('w1:p9', 'kimi', other)]; // 别人那个登记上了，自己的写完了就认得出
  assert.match(m.look().why, /没写完/);
  m.session(1);
  assert.deepEqual(m.look(), { id: mine });
});

test('查进程那会儿会话换了一个：两遍不是同一个，不认', (t) => {
  const m = machine(t, 'kimi');
  m.session(1);
  const swap = () => { fs.rmSync(path.join(m.home, 'sessions', 'wd_work_1'), { recursive: true }); m.session(2); return m.processes; };
  assert.match(m.look({ processes: swap }).why, /对不上/);
});

/** 走完整个开窗：hook 是 Herdr 的钩子有没有登记上，onPrompt 收到一句话时这一家做什么。 */
function launch(t, kind, { hook = false, reads = '', extra = () => {}, initial = false, readback = true } = {}) {
  const m = machine(t, kind), calls = [], state = { session: null, title: null, tab: null, screen: reads };
  const pane = () => ({ pane_id: 'w1:p2', tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: 'term-2', agent: calls.some((c) => c[0] === 'start') ? kind : null,
    agent_session: state.session, agent_status: 'idle', interactive_ready: true, cwd: 'C:/work' });
  const source = clientInfo(kind).capabilities.herdrSource, bound = (id) => ({ kind: 'id', agent: kind, source, value: id });
  const own = agentOf(kind).window.naming;
  let id = null;
  const said = (text) => {
    if (own.typed && text.startsWith(own.typed)) { state.title = text.slice(own.typed.length); return; }
    calls.push(['prompt', text]);
    if (id) { // 会话登记上以后再投的命名那句，在窗口里改得成
      if (state.session && text === NAMING) { state.title = NAME; state.tab = NAME; }
      return;
    }
    id = m.session(1, { text, reply: text === READY ? 'READY' : '没改成，已停下。', pid: 200 });
    state.screen = text === READY ? '> ' + text + '\n● READY\n' : '> ' + text;
    if (hook) { state.session = bound(id); if (text === NAMING) { state.title = NAME; state.tab = NAME; } }
    if (own.startNamed) state.title = NAME;
    extra(m);
  };
  const herdr = (area, op, ...rest) => {
    if (area === 'pane' && op === 'report-agent-session') {
      calls.push(['report', ...rest]);
      if (readback) state.session = bound(rest[rest.indexOf('--agent-session-id') + 1]);
      return {};
    }
    if (area === 'pane' && op === 'get') return { result: { pane: pane() } };
    if (area === 'pane' && op === 'read') return { result: { read: { text: 'PS C:\\work>' } } };
    if (area === 'pane' && op === 'process-info') return { result: { process_info: { pane_id: 'w1:p2', shell_pid: 100, foreground_processes: [{ pid: 100 }] } } };
    if (area === 'agent' && op === 'get') return { result: { agent: pane() } };
    if (area === 'agent' && op === 'list') return { result: { agents: [pane(), ...m.panes] } };
    if (area === 'agent' && op === 'read') return state.screen;
    if (area === 'agent' && op === 'prompt') { said(rest[1]); return {}; }
    if (area === 'tab' && op === 'get') return { result: { tab: { tab_id: 'w1:t1', workspace_id: 'w1', label: state.tab, pane_count: 1 } } };
    if (area === 'tab' && op === 'rename') { state.tab = rest[1]; return {}; }
    throw Error('没想到的 Herdr 调用 ' + [area, op, ...rest].join(' '));
  };
  let clock = 0;
  if (kind === 'codex') t.mock.method(own, 'apply', async (name, identity, { env }) => { calls.push(['apply', identity.sessionId, env.CODEX_THREAD_ID]); state.title = name; });
  const run = (options = {}) => startNamedWindow({ name: NAME, kind, account: ACCOUNT[kind], herdr, readyGraceMs: 0, initialCodexName: initial, env: { ...process.env },
    anchor: { paneId: 'w1:p2', tabId: 'w1:t1', workspaceId: 'w1', terminalId: 'term-2', client: null, sessionId: null },
    now: () => clock, wait: async (ms) => { clock += ms; }, readTitle: () => ({ title: state.title }), verifyCodexReady: () => true,
    findSession: (o) => { calls.push(['find']); return findLostSession({ ...o, processes: () => m.processes }); },
    start: (_args, prompt) => { calls.push(['start']); if (prompt) said(prompt); }, ...options });
  return { m, run, state, id: () => id, of: (what) => calls.filter((c) => c[0] === what) };
}

for (const kind of FOUR) test(`${kind}：登记正常时不自己认，登记丢了认回来、补报一次、名字照样两层都对上`, async (t) => {
  for (const initial of kind === 'codex' ? [false, true] : [false]) {
    const good = launch(t, kind, { hook: true, initial });
    assert.equal((await good.run()).sessionId, good.id());
    assert.deepEqual([good.of('find').length, good.of('report').length], [0, 0]);
    t.mock.restoreAll();
    const w = launch(t, kind, { initial });
    assert.equal((await w.run()).sessionId, w.id());
    const [report, ...more] = w.of('report');
    assert.deepEqual(more, []);
    assert.equal(report[1], 'w1:p2');
    const at = (flag) => report[report.indexOf(flag) + 1];
    assert.deepEqual([at('--source'), at('--agent'), at('--agent-session-id')], [clientInfo(kind).capabilities.herdrSource, kind, w.id()]);
    assert.deepEqual([w.state.title, w.state.tab], [NAME, NAME]);
    // Antigravity 改名要窗口里的凭据，命名那句补投一次；Codex 凭编号直接改；另两家本来就不在窗口里改
    assert.equal(w.of('prompt').length, kind === 'agy' ? 2 : 1);
    assert.deepEqual(w.of('apply'), kind === 'codex' ? [['apply', w.id(), w.id()]] : []);
    t.mock.restoreAll();
  }
});

test('认不出是哪个就照旧失败，不补报，原因写在报错里', async (t) => {
  for (const kind of ['claude', 'kimi']) {
    const two = launch(t, kind, { extra: (m) => { m.processes.push({ ProcessId: 201, ParentProcessId: 100, Name: kind + '.exe', CreationDate: m.since + 20 }); m.session(2, { pid: 201 }); } });
    await assert.rejects(two.run(), /未核到新的 READY 探测完成状态（.*有 2 个会话/);
    assert.equal(two.of('report').length, 0);
    const old = launch(t, kind, { reads: '● READY\n' });
    await assert.rejects(old.run(), /未核到新的 READY/);
    assert.deepEqual([old.of('find').length, old.of('report').length], [0, 0], '投之前屏上就有 READY');
    const nobody = launch(t, kind);
    await assert.rejects(nobody.run({ account: null }), /未核到新的 READY/);
    assert.equal(nobody.of('find').length, 0);
    t.mock.restoreAll();
  }
});

test('补报了 Herdr 却没认：只报一次，照旧失败', async (t) => {
  const w = launch(t, 'kimi', { readback: false });
  await assert.rejects(w.run({ readyGraceMs: 50, wait: () => new Promise((r) => setTimeout(r, 5)) }), /未核到新的 READY/);
  assert.equal(w.of('report').length, 1);
});

test('启动前的会话编号：各家都列得出来', (t) => {
  for (const kind of FOUR) {
    const m = machine(t, kind), id = m.session(1);
    // 当前进程用着别的目录，也按要开的那个账号找
    for (const env of [{}, { KIMI_CODE_HOME: os.tmpdir(), CODEX_HOME: os.tmpdir() }]) assert.deepEqual([...knownSessions(kind, ACCOUNT[kind], { env })], [id], kind);
  }
});
