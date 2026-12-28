// 走一遍真实的窗口工具进程：看名单、开独立窗口、起名、投任务、回传、取件、关窗。
// Herdr、额度命令、调度、进程清单都是假的，状态放在临时目录的 state.json 里，跨进程共用。续窗、接管另有测试。
import './guarded.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sandboxRegistry } from '../bin/agents-registry.fixture.mjs';
import { SHELL } from '../bin/dispatch-retired.mjs';
import { AGENTS, publicScript } from '../lib/settings.mjs';

const MAIN = 'session-main', KID = '11111111-2222-4333-8444-555555555555';

test('看名单、开窗、起名、投任务、回传、取件、关窗', { timeout: 180_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-flow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const box = sandboxRegistry(dir), item = box.data.accounts.find((a) => a.client === 'claude');
  item.dispatch = 'auto';
  delete item.schedule;
  fs.writeFileSync(box.file, JSON.stringify(box.data));
  const claude = box.homes[item.id], home = path.join(dir, 'manager'), handoffs = path.join(dir, 'handoffs'), project = path.join(dir, 'project');
  for (const part of [home, handoffs, project]) fs.mkdirSync(part, { recursive: true });
  fs.writeFileSync(path.join(home, 'window.json'), JSON.stringify({ agents: AGENTS, handoffs }));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ scheduler: { modelTiers: { claude: { hard: '^opus', daily: '^sonnet$' } } } }));
  // 同一家另一个账号已经信任过这个目录：开窗前带到目标账号。
  const other = box.data.accounts.find((a) => a.client === 'claude' && a.id !== item.id), trusted = project.replaceAll('\\', '/');
  for (const [id, projects] of [[item.id, {}], [other.id, { [trusted]: { hasTrustDialogAccepted: true } }]]) {
    fs.mkdirSync(box.homes[id], { recursive: true });
    fs.writeFileSync(path.join(box.homes[id], '.claude.json'), JSON.stringify({ projects }));
  }
  fs.writeFileSync(path.join(dir, 'sched.mjs'), 'console.log("[]")'); // 名下没有后台任务
  const state = path.join(dir, 'state.json'), read = () => JSON.parse(fs.readFileSync(state, 'utf8'));
  fs.writeFileSync(state, JSON.stringify({ calls: [], prompts: [],
    tabs: { 'w4:t1': { tab_id: 'w4:t1', workspace_id: 'w4', number: 1, label: '主窗', focused: true, pane_count: 1 } },
    panes: { 'w4:p10': { pane_id: 'w4:p10', tab_id: 'w4:t1', workspace_id: 'w4', terminal_id: 'term-main', agent: 'codex', focused: true, agent_status: 'working',
      agent_session: { kind: 'id', agent: 'codex', source: 'herdr:codex', value: MAIN } } } }));
  const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: dir, HOME: dir, TEMP: dir, TMP: dir, HERDWARDEN_HOME: home,
    AGENTS_REGISTRY_FILE: box.file, AGENT_SCHED_CLI: path.join(dir, 'sched.mjs'), AI_POOL_DIR: dir, HERDR_ENV: '1', HERDR_BIN_PATH: 'fake-herdr', HERDR_WORKSPACE_ID: 'w4',
    FLOW_ROOT: dir, FLOW_CLAUDE: claude, FLOW_KID: KID, NODE_NO_WARNINGS: '1',
    NODE_OPTIONS: `--import=${new URL('./fake-herdr.mjs', import.meta.url).href}` };
  const main = { ...base, HERDR_PANE_ID: 'w4:p10', HERDR_TAB_ID: 'w4:t1', CODEX_THREAD_ID: MAIN };
  const call = (name, args, env, extra = {}, shell = SHELL) => new Promise((resolve, reject) => {
    const child = fork(publicScript('mcp/window-dispatch/worker.mjs'), [], { env: { ...env, ...extra }, cwd: dir, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    let reply; // 等它退干净再往下走：它的当前目录就是要删的临时目录
    child.once('message', (m) => { reply = m; }); child.once('error', reject);
    child.once('exit', (code) => reply ? resolve(reply) : reject(Error(`${name} 没有答复，退出码 ${code}`)));
    child.send({ name, args, validate: name !== 'servicePending', shell });
  });
  const run = async (...args) => {
    const reply = await call(...args);
    assert.equal(reply.error, undefined, args[0]);
    return reply.value;
  };

  // 看名单：没有额度结果文件也列得出来，写明还没读到
  const list = await run('candidates', { category: 'general' }, main);
  const row = list.candidates.find((c) => c.account === item.id && c.model === 'sonnet');
  assert.deepEqual([row.grade, list.candidates.find((c) => c.account === item.id && c.model === 'opus')?.grade], ['日常', '攻坚']);
  assert.ok(row.efforts.includes('high'));
  assert.match(list.account_quotas[item.id].quota, /读不到：还没有额度结果文件/);

  // 开窗、起名、投任务。启动时先停在提示上几次：等到消失再投。
  const order = { request_id: 'flow-1', project: 'fixture', category: 'general', name: '试窗', cwd: project, task: '看一眼', completion: '说一声', difficulty: 'hard', account: item.id, model: 'sonnet', effort: 'high',
    independent: true, temporary: true, return_to_launcher: true };
  const opened = await run('dispatch', order, main, { FLOW_BLOCK: '3', HERDWARDEN_STARTUP_POLL_MS: '20' });
  assert.deepEqual([opened.status, opened.pane, opened.session_id, opened.account, opened.effort, opened.temporary, opened.return_to_launcher], ['independent', 'w4:p20', KID, item.id, 'high', true, true]);
  let now = read();
  assert.equal(now.blocked, 0);
  assert.equal(now.calls.filter((name) => name === 'notification show').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(claude, '.claude.json'), 'utf8')).projects[fs.realpathSync.native(project).replaceAll('\\', '/')]?.hasTrustDialogAccepted, true);
  assert.equal(now.tabs['w4:t2'].label, '试窗');
  assert.equal(now.prompts.length, 1);
  assert.equal(now.prompts[0][0], 'w4:p20');
  assert.ok(now.prompts[0][1].startsWith('【独立窗口】试窗，请读任务 ' + opened.task));
  assert.ok(now.start.includes('sonnet'));
  assert.ok(opened.task.startsWith(handoffs), '任务放在设置里的交接根目录');
  const journal = JSON.parse(fs.readFileSync(path.join(path.dirname(opened.task), '启动状态.json'), 'utf8'));
  assert.deepEqual([journal.stage, journal.temporary, journal.ledger], ['task-confirmed', true, null]);
  const marks = path.join(handoffs, '.temporary-windows'), mark = JSON.parse(fs.readFileSync(path.join(marks, encodeURIComponent('w4:p20') + '.json'), 'utf8'));
  assert.deepEqual([mark.window.sessionId, mark.window.terminalId, mark.owner.sessionId], [KID, 'term-kid', MAIN]);

  // 同一编号重试认回这个窗口，不多开；Herdr 重启换了终端号也一样
  now.panes['w4:p10'].terminal_id = 'term-main-2';
  Object.assign(now.panes['w4:p20'], { agent_status: 'idle', state_change_seq: 7, completion_seq: 7 });
  fs.writeFileSync(state, JSON.stringify(now));
  const again = await run('dispatch', order, main);
  assert.deepEqual([again.replayed, again.session_id], [true, KID]);
  assert.equal(read().calls.filter((name) => name === 'tab create').length, 1);

  // 那个窗口回传，发起窗取件
  const kid = { ...base, ...now.env, HERDR_PANE_ID: 'w4:p20', HERDR_TAB_ID: 'w4:t2', CLAUDE_CODE_SESSION_ID: KID };
  for (const key of Object.keys(kid)) if (kid[key] === '') delete kid[key];
  assert.equal((await run('report', { request_id: 'done-1', disposition: 'done', summary: '看完了', body: '一切正常' }, kid)).state, 'saved');
  assert.equal((await run('status', {}, main)).tasks[0].taken, false);
  // 外壳定时来问时，回传还没取：列出来，发起窗在忙就不叫
  const mapDir = path.join(home,'window-map');
  fs.mkdirSync(mapDir,{recursive:true});
  fs.writeFileSync(path.join(mapDir,'窗口关系.html'),'fixture');
  const lists = () => read().calls.filter(n=>n==='workspace list').length;
  const before = lists();
  assert.deepEqual((await run('servicePending', {}, main)).map((e) => e.type), ['report']);
  assert.deepEqual((await run('reports', {}, main)).reports.map((r) => r.body), ['一切正常']);
  assert.deepEqual(await run('servicePending', {}, main), []);

  assert.equal(lists(),before,'收回传不再全量刷新窗口关系');

  // 关：本窗开的临时窗口，用完直接关，不用用户原话
  const log = path.join(claude, 'projects', 'p', KID + '.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, [{ type: 'user', message: { role: 'user', content: now.prompts[0][1] } }, { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '好了' }] } }]
    .map((entry) => JSON.stringify({ sessionId: KID, isSidechain: false, timestamp: new Date().toISOString(), ...entry }) + '\n').join(''));
  assert.deepEqual((await run('close_window', { panes: ['w4:p20'] }, main)).results.map((r) => r.state), ['closed']);
  now = read();
  assert.equal(now.panes['w4:p20'], undefined);
  assert.ok(now.panes['w4:p10'], '主窗不动');

  // 公司号要确认。旧外壳不带版本，也传不来 company_confirmed：有原话就过了这一关（工作区故意写错，不真开窗）
  Object.assign(item, { dispatch: 'named', confirmRule: item.confirmRule ?? 'confirm-outside-auto' });
  fs.writeFileSync(box.file, JSON.stringify(box.data));
  const company = { ...order, temporary: undefined, project: '没有这个工作区' }, quote = { user_quote: '用公司号开一个' };
  for (const [args, shell, wants] of [[{ ...company, ...quote }, SHELL, /company_confirmed:true/], [company, null, /要附上用户原话/], [{ ...company, ...quote }, null, /未找到目标 Herdr 工作区/]])
    assert.match((await call('dispatch', { ...args, request_id: 'company' }, main, {}, shell)).error, wants);

  // 难度：新外壳漏填、明显不配都退回；没重连的旧外壳传不了，放行到下一关并提醒（工作区故意写错，不真开窗）
  const { difficulty, ...bare } = { ...company, account: undefined, model: 'sonnet' };
  Object.assign(item, { dispatch: 'auto' }); fs.writeFileSync(box.file, JSON.stringify(box.data));
  for (const [args, shell, wants] of [[bare, SHELL, /difficulty/], [bare, 1, /未找到目标 Herdr 工作区/], [{ ...bare, difficulty: 'normal', model: 'opus' }, SHELL, /opus\/high 和难度不配：.*攻坚档.*现在能开的：.*sonnet\[medium high/]])
    assert.match((await call('dispatch', { ...args, request_id: 'difficulty' }, main, {}, shell)).error, wants);

  // 旧会话照旧参数表来调：回一句人话，什么也不开
  for (const [name, args] of [['dispatch', { request_id: 'old', project: 'fixture', category: 'general', task: 'x', completion: 'y' }], ['dispatch', { request_id: 'old', retry_of: opened.task }], ['candidates', { category: 'dev', takeover_of: 'x' }],
    ['recover', { task: opened.task }], ['accept', { task: opened.task, report_id: 'x' }], ['stop', { task: opened.task }], ['close', { task: opened.task }], ['send', { task: opened.task, request_id: 'm', text: '补一句', priority: 'urgent' }]])
    assert.match((await call(name, args, main)).error, /^旧子窗派活已停用，改用后台任务/, name);
  assert.equal(read().calls.filter((name) => name === 'tab create').length, 1);
});
