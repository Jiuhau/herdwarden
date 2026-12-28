// MCP：每个工具走一遍，后台任务里不能再派活，身份认不出就拒绝写操作。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { makeEnv, until, sleep } from './env.mjs';
import { Scheduler } from '../lib/core.mjs';
import { RecordingNotifier } from '../lib/notify.mjs';
import { ensureToken, startApi } from '../lib/api.mjs';
import { TOOLS, createTools, serve } from '../mcp.mjs';
import { SHELL } from '../../window/bin/dispatch-retired.mjs';
import { ancestors, createIdentity, layers } from '../lib/whoami.mjs';

let e, s, api, notes, n = 0, main, other;
// 走真的协议：一行一条 JSON
const connect = (identify, env = {}) => {
  const input = new PassThrough(), output = new PassThrough(), wait = new Map(); let id = 0;
  serve(createTools({ settings: e.settings, env, identify }), { input, output });
  readline.createInterface({ input: output }).on('line', (l) => { const m = JSON.parse(l); wait.get(m.id)?.(m); });
  const ask = (method, params) => new Promise((r) => { wait.set(++id, r); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const tool = async (name, args = {}) => { const { result: r } = await ask('tools/call', { name, arguments: args }); const t = r.content[0].text; return r.isError ? { error: t } : JSON.parse(t); };
  return { ask, tool, end: () => input.end() };
};
before(async () => {
  e = await makeEnv({ tickMs: 300 });
  for (const [client, models] of Object.entries({
    claude: ['opus', 'claude-opus-5'],
    codex: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol'],
    agy: ['gemini-4-neon', 'gemini-helium', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon'],
    kimi: ['kimi-code/k3.1-pro', 'kimi-code/k3.1-pro-highspeed', 'kimi-code/k3', 'kimi-code/kimi-for-coding'],
  })) {
    e.registry.clients.find((c) => c.id === client).models.push(...models.map((id) => ({ id, efforts: client === 'kimi' ? [] : ['high'] })));
  }
  e.saveRegistry();
  const file = path.join(e.root, 'settings.json'); fs.writeFileSync(file, JSON.stringify({ data: e.settings.data, apiPort: e.settings.apiPort })); process.env.FAKE_MCP_SETTINGS = file;
  notes = new RecordingNotifier(); s = await new Scheduler(e.settings, { notifier: notes }).start();
  api = await startApi(s, { port: e.settings.apiPort, token: ensureToken(e.settings.tokenFile) });
  main = connect(async () => ({ client: 'claude', sessionId: 'win-1', name: '主窗甲' })); other = connect(async () => ({ client: 'codex', sessionId: 'win-2', name: '主窗乙' }));
}, { timeout: 90_000 });
after(async () => { main?.end(); other?.end(); await api?.close(); await s?.stop({ force: true }).catch(() => {}); e?.clean(); });

const job = (prompt, x = {}) => ({ request_id: 'm' + ++n, name: '任务' + n, category: 'general', difficulty: 'easy', prompt, cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosen_by: 'main', reason: '测试', ...x });
const ended = (task) => until(async () => { const r = s.result({ task }); return r.reason && !s.store.openRun(r.task) && r; }, 30_000, '结束 ' + task);

test('握手、工具清单、不认识的方法；通知不回', async () => {
  const i = (await main.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {} })).result; assert.equal(i.serverInfo.name, 'agent_tasks'); assert.ok(i.capabilities.tools);
  const { tools } = (await main.ask('tools/list')).result; assert.deepEqual(tools.map((t) => t.name), ['options', 'dispatch', 'tasks', 'result', 'say', 'stop', 'reassign', 'merge', 'resume', 'inbox', 'permit', 'refusal', 'outcome']);
  assert.equal(tools.find((t) => t.name === 'result').inputSchema.properties.notice.type, 'integer');
  assert.match(tools.find((t) => t.name === 'dispatch').description, /中控台派活操作指南.*攻坚档只给难活/);
  for (const name of ['dispatch', 'reassign']) { const { inputSchema: i } = tools.find((t) => t.name === name); assert.ok(i.required.includes('difficulty'), name); assert.deepEqual(i.properties.difficulty.enum, ['easy', 'normal', 'hard']); }
  assert.match(tools.find((t) => t.name === 'dispatch').inputSchema.properties.difficulty.description, /简单：找东西.*普通：照现有接口.*难：设计方案/);
  for (const t of tools) assert.ok(!Object.keys(t.inputSchema.properties).some((k) => /parent|session|owner/.test(k)), t.name + ' 不能让 AI 填身份');
  // 每家 AI 每轮都要读这份说明，加字前先想想删得掉什么
  assert.ok(JSON.stringify(tools).length < 9550, '工具说明太长'); assert.equal((await main.ask('prompts/list')).error.code, -32601); assert.match((await main.tool('nope')).error, /没有这个工具/);
});

test('参数不对：说清哪个、该怎么写；选人被拒时附可用名单', async () => {
  assert.match((await main.tool('dispatch', { name: 'x' })).error, /缺少参数 request_id/); assert.match((await main.tool('say', { task: 'a', text: 'b', request_id: 'c', tier: '马上' })).error, /只能是 now/);
  assert.match((await main.tool('result', { task: 'a', offset: -1 })).error, /整数/); assert.match((await main.tool('stop', { task: 'a', parent: 'x' })).error, /没有参数 parent/);
  assert.match((await main.tool('dispatch', job('x', { cwd: 'work' }))).error, /绝对路径/); assert.match((await main.tool('dispatch', job('', {}))).error, /写一个/);
  const r = await main.tool('dispatch', job('x', { model: '没有' })); assert.match(r.error, /没有模型/); assert.match(r.error, /现在可用.*c-one：haiku\[none\]·快手/); assert.match(r.error, /c-named：[^；]*（用户点名才用，须填 account 和 user_quote/);
  const { difficulty, ...bare } = job('x'); assert.match((await main.tool('dispatch', bare)).error, /缺少参数 difficulty/);
});

test('options、dispatch、tasks、say、result、inbox、stop、resume 走通，归属由服务自己认', async () => {
  const { accounts: o } = await main.tool('options', { category: 'general' }); assert.ok(o.some((x) => x.account === 'c-one' && x.models.includes('haiku[none]·快手') && /剩 80%/.test(x.quota))); assert.ok(o.some((x) => x.account === 'c-off' && x.unavailable)); assert.ok((await main.tool('options', { client: 'kimi' })).accounts.every((x) => x.client === 'kimi'));
  const j = job('SLOW 4'), t = await main.tool('dispatch', j); assert.ok(t.task, JSON.stringify(t)); assert.match((await main.tool('dispatch', j)).note, /没有重派/);
  const full = s.view({ id: s.detail({ task: t.task }).id }); assert.equal(full.parent, 'win-1'); assert.equal(full.parentName, '主窗甲'); assert.equal(full.parentClient, 'claude');
  assert.ok((await main.tool('tasks')).tasks.some((x) => x.task === t.task)); assert.ok(!(await other.tool('tasks')).tasks.some((x) => x.task === t.task)); assert.ok((await other.tool('tasks', { all: true })).tasks.some((x) => x.parent === '主窗甲'));
  await until(() => s.store.session(full.id), 20_000); await sleep(800); assert.equal((await main.tool('say', { task: t.task, text: '补一句', request_id: 'say1' })).delivered, '当前步骤后');
  for (const [name, args] of [['say', { text: 'x', request_id: 'o1' }], ['stop', {}], ['resume', { request_id: 'o2' }], ['refusal', { action: 'add', reason: 'x' }]]) assert.match((await other.tool(name, { task: t.task, ...args })).error, /归「主窗甲」/);
  await ended(t.task); const box = (await main.tool('inbox')).messages; assert.ok(box.some((m) => m.task === t.task && m.kind === 'done')); assert.ok(!(await other.tool('inbox')).messages.length);
  const r = await main.tool('result', { task: t.task }); assert.match(r.text, /补一句/); assert.equal(r.status, '做完'); assert.ok(!(await main.tool('inbox')).messages.some((m) => m.task === t.task), '取过结果就算签收');
  const resumed = await main.tool('resume', { task: t.task, text: 'SLOW 60', request_id: 'res1' }); assert.equal(resumed.resumed, true); assert.match(resumed.reminder, /记「未说明」/); const before = notes.sent.length; assert.equal((await main.tool('stop', { task: t.task })).status, '被停'); await sleep(500); assert.equal(notes.sent.length, before);
  const [m] = (await main.tool('inbox')).messages; assert.equal((await other.tool('inbox', { ack: [m.id] })).acked, 0); assert.equal((await main.tool('inbox', { ack: [m.id] })).acked, 1);
  const d = await main.tool('tasks', { task: t.task }); assert.equal(d.runs.length, 2); assert.ok(d.messages.length);
});

test('正文从文件读；长结果只给头尾，再按位置取，拼起来一字不差', async () => {
  const f = path.join(e.root, 'p.md'); fs.writeFileSync(f, 'ECHO 从文件来'); const t = await main.tool('dispatch', job(undefined, { prompt: undefined, prompt_file: f })); assert.match((await ended(t.task)).text, /从文件来/);
  const id = s.detail({ task: t.task }).id, long = Array.from({ length: 3000 }, (_, i) => `行${i}`).join('\n'); s.store.run('UPDATE runs SET result=? WHERE task=?', long, id);
  const r = await main.tool('result', { task: t.task }); assert.equal(r.chars, long.length); assert.ok(r.text.length < 2400); assert.match(r.text, /offset=1500/);
  let got = '', at = 0; while (at !== undefined) { const p = await main.tool('result', { task: t.task, offset: at }); got += p.text; at = p.next_offset; } assert.equal(got, long);
});

test('permit：看得到问题，答了接着做；inbox 能转给用户', async () => {
  const t = await main.tool('dispatch', job('ASK')), d = await until(async () => { const x = await main.tool('tasks', { task: t.task }); return x.permissions && x; }, 20_000, '授权'); assert.match(d.permissions[0].detail, /用哪个方案/);
  const m = (await main.tool('inbox')).messages.find((x) => x.kind === 'permission'); assert.match((await other.tool('inbox', { for_user: m.id })).error, /归「主窗甲」/); await main.tool('inbox', { for_user: m.id }); await until(() => notes.toasts.some((x) => x.key === 'user-' + m.id), 5000);
  assert.match((await other.tool('permit', { id: d.permissions[0].id, decision: 'allow' })).error, /归「主窗甲」/); await main.tool('permit', { id: d.permissions[0].id, decision: 'allow', answers: { '用哪个方案？': '甲' } }); assert.match((await ended(t.task)).text, /甲/);
});

test('refusal：补记、统计、逐条、写标签、作废', async () => {
  const t = await main.tool('dispatch', job('ECHO 其实拒了', { category: 'ref' })); await ended(t.task); const { id } = await main.tool('refusal', { action: 'add', task: t.task, reason: '原文', scope: 'partial', part: '丁' });
  assert.equal((await main.tool('refusal', { action: 'stats', category: 'ref' }))[0].partial, 1); await main.tool('refusal', { action: 'update', id, tags: ['脱壳'], done_by: 'codex/x' }); const l = await main.tool('refusal', { action: 'list', category: 'ref' }); assert.deepEqual(l.refusals[0].tags, ['脱壳']); assert.equal(l.refusals[0].done_by, 'codex/x');
  assert.match((await other.tool('refusal', { action: 'update', id, void_reason: 'x' })).error, /归「主窗甲」/); await main.tool('refusal', { action: 'update', id, void_reason: '误判' }); assert.equal((await main.tool('refusal', { action: 'stats', category: 'ref' }))[0].partial, 0);
});

test('后台任务里：有变量直接拒绝，没变量也能从进程认出来；写操作全拒', async () => {
  const t = connect(async () => ({ client: 'claude', sessionId: 'inner', name: null }), { AGENT_TASK_ID: 'x' });
  for (const [name, args] of [['dispatch', job('ECHO x')], ['say', { task: 'a', text: 'b', request_id: 'c' }], ['stop', { task: 'a' }], ['resume', { task: 'a', request_id: 'c' }], ['inbox', {}], ['permit', { id: 'a', decision: 'allow' }], ['refusal', { action: 'add', task: 'a', reason: 'b' }]]) assert.match((await t.tool(name, args)).error, /后台任务里的会话/, name);
  t.end(); const before = s.list({ limit: 999 }).length, j = await main.tool('dispatch', job('NEST')); const r = await ended(j.task); assert.match(r.text, /后台任务里的会话，不能派活/, r.text); assert.equal(s.list({ limit: 999 }).length, before + 1);
});

test('认不出身份：写操作拒绝并说原因，只读的照常', async () => {
  const x = connect(async () => { throw new Error('认不出是哪个主窗（codex）：Herdr 里没有对得上的窗口'); }); const t = (await other.tool('tasks', { all: true })).tasks[0].task;
  for (const [name, args] of [['dispatch', job('ECHO x')], ['stop', { task: t }], ['say', { task: t, text: 'x', request_id: 'z' }], ['inbox', {}], ['tasks', {}]]) assert.match((await x.tool(name, args)).error, /认不出是哪个主窗/, name);
  assert.ok((await x.tool('options')).accounts.length); assert.ok((await x.tool('tasks', { all: true })).tasks.length); assert.ok((await x.tool('result', { task: t })).status); x.end();
});

test('交接正文只能随已核验的续窗自己的任务查询返回', async () => {
  const who = { client: 'codex', pane: 'w1:p2', sessionId: 'native' };
  const calls = [];
  const tools = createTools({ settings: e.settings, env: {}, identify: async () => who,
    call: async (op, a) => { if (op === 'whose') return {}; calls.push([op, a]); return []; },
    readHandoff: async (from, caller) => { assert.equal(from, 'w1:p1'); assert.equal(caller, who); return '正文'; } });
  const args = { handoff_from: 'w1:p1' };
  await assert.rejects(tools.tasks({ ...args, all: true }));
  await assert.rejects(tools.tasks({ handoff_from: who.pane }));
  assert.deepEqual(await tools.tasks(args), { handoff: { from: 'w1:p1', pane: who.pane, sessionId: 'native', body: '正文' }, tasks: [] });
  assert.deepEqual(calls, [['list', { parent: who.sessionId }]]);
});

// ---- 认身份 ----
const P = (...l) => async () => l.map(([pid, name]) => ({ pid, name }));
const fakeHerdr = (panes, log = []) => async (...a) => { log.push(a.join(' ')); if (a[0] === 'agent') return { agents: Object.entries(panes).map(([pane_id, p]) => ({ pane_id, agent: p.agent })) }; if (a[0] === 'tab') return { tab: { label: a[2] } }; const p = panes[a.at(-1)]; if (!p) throw new Error('没有这个面板');
  return a[1] === 'get' ? { pane: { agent: p.agent, tab_id: p.name, terminal_title_stripped: '终端标题', agent_session: p.session ? { kind: 'id', agent: p.agent, value: p.session } : undefined } } : { process_info: { shell_pid: p.shell, foreground_processes: p.fg.map((pid) => ({ pid })) } }; };
const who = (env, chain, panes) => createIdentity({ env, chain, ask: fakeHerdr(panes) })();
const panes = { 'w1:p1': { agent: 'claude', session: 'c-now', name: '甲', shell: 10, fg: [20] }, 'w1:p2': { agent: 'codex', session: 'x-1', name: '乙', shell: 11, fg: [21] }, 'w1:p3': { agent: 'kimi', session: 'k-1', shell: 12, fg: [22] }, 'w1:p4': { agent: 'agy', session: 'g-1', shell: 13, fg: [23] }, 'w1:p5': { agent: 'codex', shell: 14, fg: [24] } };

test('四家在 Herdr 里都认得：Claude 换过会话以 Herdr 现在登记的为准；Codex 隔一层 node 也行；没传面板编号就按进程找', async () => {
  assert.deepEqual(await who({ HERDR_PANE_ID: 'w1:p1', CLAUDE_CODE_SESSION_ID: 'c-old' }, P([20, 'claude-office.exe'], [10, 'pwsh.exe'], [1, 'herdr.exe']), panes), { client: 'claude', sessionId: 'c-now', name: '甲', pane: 'w1:p1' });
  const codex = P([31, 'codex.exe'], [21, 'node.exe'], [11, 'pwsh.exe']); assert.equal((await who({ HERDR_PANE_ID: 'w1:p2' }, codex, panes)).sessionId, 'x-1'); assert.equal((await who({}, codex, panes)).sessionId, 'x-1');
  assert.equal((await who({ HERDR_PANE_ID: 'w1:p3' }, P([22, 'kimi.exe'], [5, 'cmd.exe'], [12, 'pwsh.exe']), panes)).sessionId, 'k-1'); assert.equal((await who({ HERDR_PANE_ID: 'w1:p4' }, P([23, 'agy.exe'], [5, 'cmd.exe'], [13, 'pwsh.exe']), panes)).sessionId, 'g-1');
});
test('认不准的都拒绝：窗口里再开的 AI、面板对不上、没登记会话、不在 Herdr、不是 AI 开的、Herdr 没回应', async () => {
  const env = { HERDR_PANE_ID: 'w1:p1', CLAUDE_CODE_SESSION_ID: 'c-now' };
  await assert.rejects(who(env, P([40, 'kimi.exe'], [30, 'bash.exe'], [20, 'claude.exe'], [10, 'pwsh.exe']), panes), /再开的会话/); await assert.rejects(who(env, P([40, 'claude.exe'], [30, 'bash.exe'], [20, 'claude.exe'], [10, 'pwsh.exe']), panes), /再开的会话/);
  await assert.rejects(who({ HERDR_PANE_ID: 'w1:p2' }, P([50, 'codex.exe'], [51, 'sh.exe']), panes), /不在它说的/); await assert.rejects(who({ HERDR_PANE_ID: 'w1:p5' }, P([24, 'codex.exe'], [14, 'pwsh.exe']), panes), /还没登记/);
  await assert.rejects(who({}, P([50, 'codex.exe'], [51, 'sh.exe']), panes), /没有对得上/); await assert.rejects(who({}, P([50, 'bash.exe']), panes), /不是从/); await assert.rejects(who({ HERDR_PANE_ID: 'w9:p9' }, P([50, 'agy.exe']), panes), /没回应/);
  await assert.rejects(who({ ...env, HERDR_PANE_ID: 'w9:p9' }, P([20, 'claude.exe']), panes), /没回应/);
});
test('窗口里无界面运行的 Claude 用它自己的会话编号，不冒充外面的窗口', async () => {
  assert.deepEqual(await who({ HERDR_PANE_ID: 'w1:p1', CLAUDE_CODE_SESSION_ID: 'headless' }, P([40, 'claude.exe'], [30, 'bash.exe'], [20, 'claude.exe'], [10, 'pwsh.exe']), panes), { client: 'claude', sessionId: 'headless', name: null, pane: null });
  assert.equal((await who({ CLAUDE_CODE_SESSION_ID: 'alone' }, P([40, 'claude.exe']), {})).sessionId, 'alone');
});
test('共享 Codex 必须是该面板已验证的 app-server 子进程，不能只凭 shell 或面板编号认领', async () => {
  const id='w1:p2', pane={pane_id:id, agent:'codex',tab_id:'乙',agent_session:{kind:'id',agent:'codex',value:'x-1'}},
    info={pane_id:id,shell_pid:11,foreground_processes:[{pid:11}]};
  const ask=async(area,op)=>area==='tab'?{tab:{label:'乙'}}:op==='get'?{pane}:{process_info:info};
  const identify=(chain,proof)=>createIdentity({env:{HERDR_PANE_ID:id},chain,ask,verifyShared:async()=>proof})();
  const actual=P([31,'codex.exe'],[21,'node.exe'],[11,'pwsh.exe']);
  const good={serverPid:31,wrapperPid:21,tuiPid:41,sessionId:'x-1'};
  assert.deepEqual(await identify(actual,good),{client:'codex',sessionId:'x-1',name:'乙',pane:id});
  await assert.rejects(identify(actual,{...good,serverPid:99}),/进程不在/);
  await assert.rejects(identify(actual,{diagnostic:'concurrent-active-threads'}),/同时有多个活跃会话.*无法唯一核验/);
  await assert.rejects(identify(actual,{...good,sessionId:'other'}),/进程不在/);
  await assert.rejects(identify(actual,{...good,wrapperPid:7}),/进程不在/);
  info.foreground_processes=[{pid:31}];
  await assert.rejects(identify(async()=> (await actual()).map(x=>({...x,appServer:x.pid===31})),null),/进程不在/);
  info.foreground_processes=[{pid:31,argv:['codex.exe','app-server']}];
  await assert.rejects(identify(actual,null),/进程不在/);
  await assert.rejects(identify(P([40,'codex.exe'],[30,'node.exe'],[31,'codex.exe'],[21,'node.exe'],[11,'pwsh.exe']),{serverPid:31,wrapperPid:21,tuiPid:41}),/别的 AI/);
});

test('脱离 shell 的新版共享 Codex 只认已核验的同一 app-server 和活动会话',async()=>{
  const id='w1:p2',pane={pane_id:id,agent:'codex',tab_id:'乙',terminal_id:'term2',agent_session:{kind:'id',agent:'codex',source:'herdr:codex',value:'x-1'}},
    info={pane_id:id,shell_pid:11,foreground_processes:[{pid:41,argv:['codex.exe','--remote']}]};
  let live=pane;
  const ask=async(area,op)=>area==='tab'?{tab:{label:'乙'}}:op==='get'?{pane:live}:{process_info:info};
  const good={serverPid:31,wrapperPid:21,tuiPid:41,sessionId:'x-1',detached:true};
  const actual=async()=>[{pid:30,name:'node.exe'},{pid:31,name:'codex.exe',appServer:true}];
  const identify=(chain,proof)=>createIdentity({env:{HERDR_PANE_ID:id},chain,ask,verifyShared:async()=>proof})();
  assert.deepEqual(await identify(actual,good),{client:'codex',sessionId:'x-1',name:'乙',pane:id});
  await assert.rejects(identify(actual,{...good,detached:false}),/进程不在/);
  await assert.rejects(identify(actual,{...good,serverPid:99}),/进程不在/);
  await assert.rejects(identify(actual,{...good,sessionId:'other'}),/进程不在/);
  await assert.rejects(identify(P([31,'codex.exe']),good),/进程不在/);
  await assert.rejects(identify(async()=>[{pid:50,name:'kimi.exe'},{pid:30,name:'node.exe'},...(await actual())],good),/别的 AI|进程不在/);
  live={...pane,agent_session:{...pane.agent_session,value:'other'}};
  await assert.rejects(identify(actual,good),/进程不在/);
});

test('真的查进程：第一层是父进程；同一家相连的算一层', async () => {
  assert.equal((await ancestors())[0].pid, process.ppid);
  assert.deepEqual(layers([{ pid: 1, name: 'codex.exe' }, { pid: 2, name: 'codex.exe' }, { pid: 3, name: 'sh.exe' }, { pid: 4, name: 'codex.exe' }]).map((x) => x.pid), [1, 4]);
});
test('调度程序没在跑：工具说清楚怎么回事', async () => { const x = createTools({ settings: { ...e.settings, apiPort: 1 }, env: {}, identify: async () => ({}) }); await assert.rejects(x.options({}), /没在跑/); assert.equal(TOOLS.length, 13); });


test('难度和型号不配就退回并附合适的型号，配得上的照派；名单上标着档', async () => {
  const dir = path.join(e.work, 'difficulty'), opus = { model: 'opus', effort: 'high' };
  const misfit = await main.tool('dispatch', job('ECHO 普通', { ...opus, difficulty: 'normal' }));
  assert.match(misfit.error, /opus\/high 和难度不配：.*攻坚档，「普通」的活只用日常档.*现在可用：claude\/c-one：sonnet\[medium high\]·日常 claude-opus-5\[high\]·日常（5 小时/s);
  assert.match(misfit.error, /codex\/x-one：.*gpt-6\.2-sol\[high\]·日常/); assert.ok(!/astra|gemini-4-neon/.test(misfit.error), '只列合适的');
  const first = await main.tool('dispatch', job('SLOW 60', { paths: [dir], ...opus, difficulty: 'hard', chosen_by: 'user', user_quote: '用 Claude' }));
  assert.equal(first.warning, undefined, JSON.stringify(first));
  const queued = await main.tool('dispatch', job('ECHO 排着', { paths: [dir] })), pick = { task: queued.task, client: 'claude', ...opus, chosen_by: 'user', user_quote: '用 Claude', reason: '测试' };
  assert.match((await main.tool('reassign', pick)).error, /缺少参数 difficulty/);
  assert.match((await main.tool('reassign', { ...pick, difficulty: 'easy' })).error, /难度不配/);
  assert.equal((await main.tool('tasks', { task: queued.task })).difficulty, '简单', '退回的改派不动原任务');
  assert.equal((await main.tool('reassign', { ...pick, difficulty: 'hard' })).task, queued.task);
  assert.equal((await main.tool('tasks', { task: queued.task })).difficulty, '难');
  const fresh = await main.tool('reassign', { ...pick, client: 'kimi', model: 'kimi-code/k3.1-pro-highspeed', effort: 'none', difficulty: 'normal' });
  assert.match(fresh.warning, /k3\.1-pro-highspeed 没定档，先按日常档算/);
  await main.tool('stop', { task: first.task }); await ended(queued.task);
});

test('旧版工具没有难度：放行并提醒重连，用了攻坚档的多提醒一句；库里旧任务能续跑', async () => {
  const old = (x) => s.dispatch({ requestId: 'old' + ++n, parent: 'win-1', name: '旧连接', category: 'general', prompt: 'ECHO 旧', cwd: e.work, client: 'claude', model: 'haiku', effort: 'none', chosenBy: 'user', userQuote: '用 Claude', reason: '测试', ...x });
  const a = await old(); assert.match(a.warning, /派活工具是旧版，没做难度校验。重连 MCP/); assert.ok(!/攻坚/.test(a.warning)); assert.equal(a.difficulty, null);
  await ended(a.id); await main.tool('resume', { task: a.id.slice(0, 8), request_id: 'old-resume' }); assert.equal((await ended(a.id)).reason, 'done');
  const b = await old({ model: 'opus', effort: 'high' }); assert.match(b.warning, /没做难度校验.*所选 opus 是攻坚档.*同家日常档有 sonnet.*reassign.*stop/); await ended(b.id);
  await assert.rejects(old({ shell: SHELL }), { code: 'MISSING' }); await assert.rejects(old({ shell: 1, difficulty: 'normal' }), { code: 'MISFIT' });
});

test('用户当次指定型号和档位可以越过一次：核原话，回执提醒，留档；没说过的、换个型号的都不行', async () => {
  const said = '这个就用 opus 低档'; s.readQuotaUser = () => [{ source: 'user', id: 'misfit-turn', at: 1, text: said, typed: said }];
  try {
    const j = job('ECHO 点名型号', { model: 'opus', effort: 'low', difficulty: 'normal', chosen_by: 'user', user_quote: said });
    assert.match((await main.tool('dispatch', j)).error, /档位只有 high/); j.effort = 'high';
    assert.match((await main.tool('dispatch', j)).error, /难度不配.*allow_misfit:true/s);
    assert.match((await main.tool('dispatch', { ...j, allow_misfit: true, user_quote: '他没说过' })).error, /难度校验没放行/);
    assert.match((await main.tool('dispatch', { ...j, allow_misfit: true, chosen_by: 'main' })).error, /allow_misfit 须由用户指定/);
    // 本来就配的：不核、不占用那句原话，后面真要越过时还能用
    const fit = await main.tool('dispatch', { ...j, request_id: 'fits-anyway', difficulty: 'hard', allow_misfit: true }); assert.match(fit.warning, /allow_misfit 没用上，没占用那句原话/);
    assert.equal(JSON.parse(s.store.lastEvent(s.detail({ task: fit.task }).id, 'dispatched').data).skipAuthorization, null); await ended(fit.task);
    const t = await main.tool('dispatch', { ...j, allow_misfit: true }); assert.match(t.warning, /按用户当次指定用 opus\/high，越过了难度校验/);
    const { id } = s.detail({ task: t.task }), { skipAuthorization: kept } = JSON.parse(s.store.lastEvent(id, 'dispatched').data);
    assert.deepEqual([kept.quote, kept.userTurn, kept.model, kept.effort, kept.misfit], [said, 'misfit-turn', 'opus', 'high', true]);
    assert.match((await main.tool('dispatch', { ...j, request_id: 'misfit-again', allow_misfit: true })).error, /已用于另一个操作/); await ended(t.task);
  } finally { delete s.readQuotaUser; }
});

test('后台名单也认 equally_suitable：回额度最多的那个号，和窗口名单同一套；填错的说清楚', async () => {
  const quota = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')), left = (id, n) => { for (const w of quota.accounts[id].windows) w.remainingPercent = n; };
  left('c-one', 50); left('c-two', 60); left('x-one', 70); left('k-one', 65); fs.writeFileSync(e.settings.quota, JSON.stringify(quota));
  try {
    const { quota_tie_break: tie, accounts } = await main.tool('options', { equally_suitable: ['claude', 'kimi'] });
    assert.deepEqual([tie.account, accounts.length], ['k-one', 7]);
    const r = await main.tool('options', { category: 'dev', equally_suitable: ['claude', 'codex'] });
    assert.equal(r.quota_tie_break.account, 'x-one'); assert.ok(r.recommended);
    const plain = await main.tool('options');
    assert.deepEqual(Object.keys(plain), ['lanes', 'accounts'], '不填就没有比额度那项');
    assert.deepEqual(plain.lanes.map((l) => l.name), ['前端', '逆向', '其余的活'], '不写类别也列出有哪些类');
    assert.match((await main.tool('options', { equally_suitable: ['claude', 'nobody'] })).error, /equally_suitable 里只能填 pi、claude、codex/);
    assert.match((await main.tool('options', { equally_suitable: ['claude'] })).error, /至少 2 个/);
  } finally { e.quota(); }
});

test('用户定了不派的型号：名单、退回附的名单、同家日常档都不列；主窗自己写的退回，点名要用的照派', async () => {
  s.settings.avoidModels = { claude: '^sonnet$' };
  try {
    const mine = (await main.tool('options', { client: 'claude' })).accounts.find((o) => o.account === 'c-one'); assert.ok(!/sonnet/.test(mine.models)); assert.match(mine.models.join(), /haiku/);
    for (const x of [{ model: '没有' }, { model: 'opus', effort: 'high', difficulty: 'normal' }]) { const { error } = await main.tool('dispatch', job('x', x)); assert.match(error, /现在可用：claude\/c-one/); assert.ok(!/sonnet/.test(error), error); }
    // 主窗自己写的、没核过原话的退回；重派、改派同一个把关
    const old = { model: 'sonnet', effort: 'medium', difficulty: 'normal' }, named = { ...old, chosen_by: 'user', user_quote: '用 sonnet' }, turns = (...said) => { s.readQuotaUser = () => said.map((text, i) => ({ source: 'user', id: 'avoid-' + i, at: 9 - i, text, typed: text })); };
    const first = await main.tool('dispatch', job('ECHO 先派一个')); await ended(first.task);
    for (const x of [{}, { retry_of: first.task, why: 'external' }]) assert.match((await main.tool('dispatch', job('x', { ...old, ...x }))).error, /sonnet 在不派的型号名单里.*chosen_by:user/);
    turns('随便'); assert.match((await main.tool('dispatch', job('x', named))).error, /不派的型号没放行/);
    turns('不要用 sonnet', '用 sonnet'); assert.match((await main.tool('dispatch', job('x', named))).error, /他后来说过不用了/);
    // 点名的照派，一句话可以点名好几份活
    turns('这几个用 sonnet 做，用 sonnet');
    for (const x of [{}, { retry_of: first.task, why: 'external' }]) { const t = await main.tool('dispatch', job('ECHO 点名', { ...named, ...x })); assert.match(t.warning ?? JSON.stringify(t), /sonnet 在不派的型号名单里，这次按用户点名派/); await ended(t.task); }
    const dir = path.join(e.work, 'avoid'), busy = await main.tool('dispatch', job('SLOW 60', { paths: [dir] })), wait = await main.tool('dispatch', job('ECHO 改派', { paths: [dir] }));
    assert.match((await main.tool('reassign', { task: wait.task, client: 'claude', ...old, chosen_by: 'main', reason: '换' })).error, /不派的型号名单里/);
    await main.tool('stop', { task: wait.task }); await main.tool('stop', { task: busy.task });
  } finally { delete s.readQuotaUser; s.settings.avoidModels = {}; }
});

test('一家的型号全在不派名单里：名单说明原因，比额度和推荐顺序都不回它', async () => {
  const at = async () => main.tool('options', { category: 'dev', equally_suitable: ['codex', 'claude'] });
  const quota = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')); for (const w of quota.accounts['x-one'].windows) w.remainingPercent = 95; fs.writeFileSync(e.settings.quota, JSON.stringify(quota));
  try {
    const was = await at(); assert.equal(was.quota_tie_break.account, 'x-one'); assert.ok(was.recommended.includes('codex'));
    s.settings.avoidModels = { codex: '.' };
    const now = await at(); assert.match(now.quota_tie_break.account, /^c-/); assert.ok(!now.recommended.includes('codex')); assert.ok(now.recommended.length);
    assert.match(now.accounts.find((o) => o.account === 'x-one').unavailable, /型号都在不派名单里/);
  } finally { s.settings.avoidModels = {}; e.quota(); }
});

test('allow_skip 没用上：号本来就能派时不核、不占用那句原话，后面真要用低额度时还能用', async () => {
  const said = '用 c-two 做', turn = [{ source: 'user', id: 'skip-turn', at: 1, text: said, typed: said }], j = { account: 'c-two', chosen_by: 'user', user_quote: said, allow_skip: true };
  s.readQuotaUser = () => assert.fail('不该去核原话');
  try {
    const fit = await main.tool('dispatch', job('ECHO 够用', j)); assert.match(fit.warning ?? '', /allow_skip 没用上，没占用那句原话/); await ended(fit.task);
    assert.equal(JSON.parse(s.store.lastEvent(s.detail({ task: fit.task }).id, 'dispatched').data).skipAuthorization, null);
    const quota = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')); quota.accounts['c-two'].windows[1].remainingPercent = 5; quota.accounts['c-two'].windows[1].resetsAt = Date.now() + 864e5; fs.writeFileSync(e.settings.quota, JSON.stringify(quota));
    s.readQuotaUser = () => turn;
    const low = await main.tool('dispatch', job('ECHO 低额度', j)); assert.ok(low.task, JSON.stringify(low)); await ended(low.task);
    assert.equal(JSON.parse(s.store.lastEvent(s.detail({ task: low.task }).id, 'dispatched').data).skipAuthorization.userTurn, 'skip-turn');
  } finally { delete s.readQuotaUser; e.quota(); }
});

test('读数太旧：名单写明多久前读的、按未知算，挑号排最后；多久算旧看配置', async () => {
  const quota = JSON.parse(fs.readFileSync(e.settings.quota, 'utf8')); quota.accounts['c-one'].observedAt = Date.now() - 45 * 60_000; for (const w of quota.accounts['c-two'].windows) w.remainingPercent = 30; fs.writeFileSync(e.settings.quota, JSON.stringify(quota));
  const listed = async () => Object.fromEntries((await main.tool('options', { client: 'claude' })).accounts.map((o) => [o.account, o.quota]));
  try {
    assert.equal(s.settings.quotaStaleMinutes, 30);
    let q = await listed(); assert.match(q['c-one'], /^读数太旧，是45 分钟前的，按未知算/); assert.match(q['c-two'], /剩 30%.*（刚才的读数）$/);
    const t = await main.tool('dispatch', job('ECHO 挑新的')); assert.match(t.ai, /^c-two\//); await ended(t.task);
    s.settings.quotaStaleMinutes = 60; q = await listed(); assert.match(q['c-one'], /剩 80%.*（45 分钟前的读数）$/);
  } finally { s.settings.quotaStaleMinutes = 30; e.quota(); }
});

test('合并：并过来的更难、目标型号不够的拒绝；够用的并进去，目标的难度跟着提', async () => {
  const dir = path.join(e.work, 'merge-difficulty'), busy = await main.tool('dispatch', job('SLOW 60', { paths: [dir] }));
  const put = (x) => main.tool('dispatch', job('ECHO 并', { paths: [dir], ...x }));
  const easy = await put(), hard = await put({ model: 'opus', effort: 'high', difficulty: 'hard' }), daily = await put({ model: 'sonnet', effort: 'high', difficulty: 'normal' });
  assert.match((await main.tool('merge', { from: hard.task, into: easy.task })).error, /没并：.*是「难」的活，.*做不了：它的型号是快手档，至少要日常档/);
  assert.equal((await main.tool('tasks', { task: hard.task })).status, '排队', '没并成的原样排着');
  await main.tool('merge', { from: hard.task, into: daily.task }); assert.equal((await main.tool('tasks', { task: daily.task })).difficulty, '难');
  await main.tool('merge', { from: easy.task, into: daily.task }); assert.equal((await main.tool('tasks', { task: daily.task })).difficulty, '难', '并进简单的不降');
  await main.tool('stop', { task: daily.task });
  // 目标没有难度（旧外壳派的）：偏强的照并，不够的照拦
  const old = async (x) => ({ task: (await s.dispatch({ requestId: 'old-merge' + ++n, parent: 'win-1', name: '旧任务', category: 'general', prompt: 'ECHO 旧', cwd: e.work, paths: [dir], client: 'claude', effort: 'high', chosenBy: 'main', reason: '测试', ...x })).id });
  const strong = await old({ model: 'opus' }), weak = await old({ model: 'haiku', effort: 'none' });
  assert.match((await main.tool('merge', { from: (await put({ model: 'sonnet', effort: 'high', difficulty: 'normal' })).task, into: weak.task })).error, /旧任务」做不了：它的型号是快手档/);
  assert.equal((await main.tool('merge', { from: (await put()).task, into: strong.task })).error, undefined);
  assert.equal((await main.tool('merge', { from: (await put({ model: 'sonnet', effort: 'medium', difficulty: 'normal' })).task, into: strong.task })).error, undefined);
  for (const t of s.store.queued()) await s.stopTask({ task: t.id });
  await main.tool('stop', { task: busy.task });
});

test('统计能按难度过滤、分开数', async () => {
  const a = await main.tool('dispatch', job('ECHO 甲', { category: 'by-difficulty' })), b = await main.tool('dispatch', job('ECHO 乙', { category: 'by-difficulty', model: 'sonnet', effort: 'medium', difficulty: 'normal' }));
  await ended(a.task); await ended(b.task);
  const stats = (x) => main.tool('outcome', { action: 'stats', category: 'by-difficulty', ...x });
  assert.deepEqual((await stats({ by_difficulty: true })).rows.map((r) => [r.ai, r.difficulty]).sort(), [['claude/haiku/none', '简单'], ['claude/sonnet/medium', '普通']]);
  assert.deepEqual((await stats({ difficulty: 'normal' })).rows.map((r) => [r.ai, r.difficulty]), [['claude/sonnet/medium', undefined]]);
});

test('名单上标档：四家的攻坚、日常和没列到的', async () => {
  const all = (await main.tool('options')).accounts.flatMap((o) => o.models ?? []);
  for (const [model, grade] of [['opus', '攻坚'], ['claude-opus-5', '日常'], ['gpt-6.3-astra', '攻坚'], ['gpt-6.2-astra', '攻坚'], ['gpt-6-astra', '攻坚'], ['gpt-6.2-sol', '日常'], ['gemini-4-neon', '攻坚'], ['gemini-helium', '日常'],
    ['gemini-pro-orchestrator', '日常'], ['gemini-pro-orchestrator-neon', '日常'], ['kimi-code/k3.1-pro', '攻坚'], ['kimi-code/k3.1-pro-highspeed', '没定档'], ['kimi-code/k3', '日常'], ['kimi-code/kimi-for-coding', '日常']])
    assert.ok(all.some((m) => m.startsWith(model + '[') && m.endsWith('·' + grade)), `${model} 该标${grade}`);
});

test('分工推荐、偏离提醒、首选不可用和用户点名', async () => {
  // claude 现在是自动（固定自动也算），所有活先给它；它后面才按 categoryClients 排
  for (const category of ['ui', 'frontend', 'reverse', 'general', 'docs', 'memory']) {
    const options = await main.tool('options', { category });
    assert.deepEqual(options.recommended.slice(0, 2), ['claude', ['ui', 'frontend', 'reverse'].includes(category) ? 'agy' : 'codex']);
    assert.match(options.note, /Kimi 接中等和简单/);
    assert.ok(options.dispatch_order.length);
    assert.ok(options.dispatch_order.every(x => x.account && x.model && x.effort && x.step >= 1));
  }
  for (const [category, code] of [['前端', 'ui'], ['逆向', 'reverse'], ['其余的活', 'dev']]) {
    const named = await main.tool('options', { category, difficulty: 'normal' });
    const old = await main.tool('options', { category: code, difficulty: 'normal' });
    assert.deepEqual(named.recommended, old.recommended);
    assert.deepEqual(named.dispatch_order, old.dispatch_order);
  }
  const dir = path.join(e.work, 'category-warning');
  const claudes = () => e.registry.accounts.filter((a) => a.client === 'claude' && a.dispatch === 'auto');
  const first = await main.tool('dispatch', job('SLOW 60', { paths: [dir] }));
  assert.equal(first.warning, undefined, '派给默认的那家不提醒');
  const agyJob = { paths: [dir], category: 'ui', client: 'agy', model: 'gemini-helium', effort: 'high', difficulty: 'normal' };
  const queued = await main.tool('dispatch', job('ECHO 分类', agyJob));
  try {
    assert.match(queued.warning, /默认给 claude，所选 agy 偏离默认分工/);
    const pick = { task: queued.task, difficulty: 'normal', client: 'agy', model: 'gemini-helium', effort: 'high', chosen_by: 'main', reason: '测试' };
    assert.match((await main.tool('reassign', pick)).warning, /默认给 claude/);
    // 首选这会儿用不了就不提醒
    const low = claudes().map((a) => a.id);
    for (const percent of [0, 5]) {
      e.quota(Object.fromEntries(low.map((id) => [id, percent])));
      assert.equal((await main.tool('reassign', pick)).warning, undefined);
    }
    e.quota();
    const was = claudes();
    for (const a of was) a.dispatch = 'off';
    e.saveRegistry();
    try {
      assert.equal((await main.tool('reassign', pick)).warning, undefined, 'claude 都停用了，agy 就是这类活的默认，不提醒');
    } finally {
      for (const a of was) a.dispatch = 'auto'; e.saveRegistry();
    }
    assert.equal((await main.tool('reassign', { ...pick, chosen_by: 'user', user_quote: '用 Antigravity' })).warning, undefined);
    const named = await main.tool('dispatch', job('ECHO 点名', { ...agyJob, chosen_by: 'user', user_quote: '用 Antigravity' }));
    assert.equal(named.warning, undefined);
    await main.tool('stop', { task: named.task });
  } finally {
    e.quota();
    await main.tool('stop', { task: queued.task });
    await main.tool('stop', { task: first.task });
  }
});

test('Claude 优先日沿用总登记时间规则', async () => {
  // 每个自动的 claude 号都按时间规则走，才看得出「排到自动就排最前、排到点名就不排」
  const claude = e.registry.accounts.filter((a) => a.client === 'claude' && a.dispatch === 'auto');
  for (const a of claude) a.schedule = { rules: [{ days: [1, 2, 3, 4, 5, 6, 7], mode: 'auto' }], otherwise: 'named', text: '每天 自动；其他时间点名才用' };
  e.saveRegistry();
  try {
    assert.equal((await main.tool('options', { category: 'ui' })).recommended[0], 'claude');
    const chosen = await main.tool('dispatch', job('ECHO 优先日', { category: 'ui' }));
    assert.equal(chosen.warning, undefined);
    await ended(chosen.task);
    for (const a of claude) { a.schedule.rules[0].mode = 'named'; a.schedule.text = '每天 点名才用；其他时间点名才用'; }
    e.saveRegistry();
    const options = await main.tool('options', { category: '前端' });
    assert.deepEqual(options.recommended, ['agy', 'codex', 'kimi']);
    assert.ok(options.dispatch_order.every(x => x.client !== 'claude'));
  } finally {
    for (const a of claude) delete a.schedule;
    e.saveRegistry();
  }
});
