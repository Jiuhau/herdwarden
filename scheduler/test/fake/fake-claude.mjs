// 假 Claude：应付版本、登录状态、stream-json 对话，不联网。提示词里的大写词触发各种故障：
// SLOW n 干 n 秒（带一个脱离的孙进程）、REFUSE 拒绝、QUOTA 没额度、ASK 要授权、HANG 没反应、CRASH 自己崩掉、ECHO 回显
// 后台子代理：SUB-BACK 开两个、隔一会儿一个个交回并接着干；SUB-SILENT 交回了但不接着干；SUB-STUCK 一直不交回；SUB-LATE 做完后又来一轮
// LONG 一直干到收到上下文提醒，写完续接就结束，续接的新会话直接做完；账号目录里有 no-quota 文件，WORK 就报没额度
// 前台子代理（这一轮不结束，主 AI 自己没有事件）：FORE-BUSY 子代理一直在动；FORE-IDLE 子代理开出来就没声了。都是 8 秒后交回
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline'; import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
const argv = process.argv.slice(2), dir = process.env.CLAUDE_CONFIG_DIR;
const log = (o) => { try { fs.appendFileSync(path.join(dir, 'fake.jsonl'), JSON.stringify({ pid: process.pid, ...o }) + '\n'); } catch {} };
const val = (k) => { const i = argv.findIndex((a) => a === k || a.startsWith(k + '=')); return i < 0 ? undefined : argv[i].includes('=') ? argv[i].slice(k.length + 1) : argv[i + 1]; };
if (argv.includes('--version') || argv.includes('-v')) { log({ call: 'version' }); console.log('2.1.345 (Claude Code)'); process.exit(0); }
if (argv.includes('auth')) { log({ call: 'auth' }); console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
// 账号目录里有 line-down 文件就当专线没通：和启动器一样说一句就退出
if (fs.existsSync(path.join(dir, 'line-down'))) {
  log({ call: 'blocked' });
  // 文件里写了毫秒数就先拖一会儿再退，模拟启动器查线路花的时间
  await new Promise((ok) => setTimeout(ok, Number(fs.readFileSync(path.join(dir, 'line-down'), 'utf8')) > 1 ? Number(fs.readFileSync(path.join(dir, 'line-down'), 'utf8')) : 0));
  process.stderr.write('[claude] 专线没连上，请查看专线窗口。 已阻止启动，不走别的线路。\n');
  process.exit(1);
}
const sid = val('--resume') || val('--session-id') || crypto.randomUUID();
const model = val('--model') || 'claude-haiku-5-5';
log({ call: 'start', task: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('AGENT_TASK_'))), git: (process.env.PATH ?? '').toLowerCase().includes('git'), resume: val('--resume'), model, effort: val('--effort'), cwd: process.cwd(), env: Object.keys(process.env).filter((k) => /^(HERDR_|HERDWARDEN_(?!WRITE_GUARD$)|CLAUDE|PASEO_|AGENT_SCHED|DISPATCH_|AI_POOL_)|_PROXY$/i.test(k)) });
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const store = path.join(dir, 'projects', 'fake', sid + '.jsonl');
const remember = (role, text, extra = {}) => { fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.appendFileSync(store, JSON.stringify({ type: role, sessionId: sid, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: process.cwd(), message: { role, content: role === 'user' ? text : [{ type: 'text', text }], stop_reason: role === 'assistant' ? 'end_turn' : null }, ...extra }) + '\n'); };
const models = [['haiku', 'claude-haiku-5-5', 'Haiku'], ['sonnet', 'claude-sonnet-5-5', 'Sonnet'], ['default', 'claude-opus-5-5', 'Default']].map(([value, resolvedModel, displayName]) => ({ value, resolvedModel, displayName, description: displayName }));
let busy = null;
const say = (text) => { remember('assistant', text); out({ type: 'assistant', session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID(), message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }); };
const end = (text, sub = 'success', err = sub !== 'success') => { busy = null; out({ type: 'result', subtype: sub, is_error: err, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: text, session_id: sid, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [], ...(sub !== 'success' ? { errors: [text] } : {}), uuid: crypto.randomUUID() }); };
const done = (text) => { say(text); end(text); };
const asks = new Map();
const system = (subtype, extra) => out({ type: 'system', subtype, session_id: sid, uuid: crypto.randomUUID(), ...extra });
const init = () => system('init', { cwd: process.cwd(), model, tools: [], mcp_servers: [], slash_commands: [], permissionMode: 'bypassPermissions', apiKeySource: 'none', claude_code_version: '2.1.345', output_style: 'default', agents: [], skills: [], plugins: [] });
const spawnSub = (id, background = true) => system('task_started', { task_id: id, tool_use_id: 'toolu_' + id, description: '子活' + id, subagent_type: 'general-purpose', task_type: 'local_agent', is_backgrounded: background, prompt: '干' });
// 一条通知加一个新的 init，就是真 Claude 在空闲时自己开下一轮
const wake = (id, text, takes = 0) => { system('task_notification', { task_id: id, tool_use_id: 'toolu_' + id, status: 'completed', summary: '子活做完', output_file: '' }); init(); setTimeout(() => done(text), takes); };
const foreground = (busy) => {
  spawnSub('a', false);
  const step = (i) => out({ type: 'assistant', session_id: sid, parent_tool_use_id: 'toolu_a', uuid: crypto.randomUUID(), message: { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model, content: [{ type: 'text', text: '子代理第 ' + i + ' 步' }], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  let i = 0; const timer = busy && setInterval(() => step(++i), 500);
  setTimeout(() => { clearInterval(timer); system('task_updated', { task_id: 'a', patch: { status: 'completed' } }); done('FORE-DONE'); }, 8000);
};
const subagents = (mode) => {
  if (mode === 'LATE') { done('先交一版'); return setTimeout(() => wake('shell1', 'LATE-EXTRA 晚到的结果', 3000), 1500); }
  if (mode === 'BACK') {
    spawnSub('a'); spawnSub('b'); done('两个子代理还在判，等结果');
    return setTimeout(() => { wake('a', '回来一个，还差一个'); setTimeout(() => wake('b', 'SUB-DONE 汇总'), 2500); }, 2500);
  }
  spawnSub('a'); done('等子代理');
  if (mode === 'SILENT') setTimeout(() => system('task_updated', { task_id: 'a', patch: { status: 'completed' } }), 1500);
};
const run = (m) => {
  const text = typeof m.message.content === 'string' ? m.message.content : m.message.content.map((c) => c.text ?? '').join('');
  log({ user: text, priority: m.priority, busy: !!busy }); remember('user', text);
  if (busy) {
    busy.extra.push(text);
    if (busy.long && /到红线了/.test(text)) { clearTimeout(busy.timer); fs.writeFileSync(process.env.AGENT_TASK_HANDOFF, '目标甲，还差丙\n【续接】\n'); done('写好了续接文件'); }
    return;
  }
  out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model, tools: [], mcp_servers: [], slash_commands: [], permissionMode: 'bypassPermissions', apiKeySource: 'none', claude_code_version: '2.1.345', output_style: 'default', agents: [], skills: [], plugins: [], uuid: crypto.randomUUID() });
  const job = busy = { extra: [] };
  if (text.includes('BG-FINISH')) {
    if (text.includes('续接说明：')) return done('新会话做完');
    const hand = text.includes('BG-CONTINUE'), id = 'b-test', tool = 'toolu_test';
    const input = { command: hand ? 'dev-server' : 'run-tests', ...(hand ? { run_in_background: true } : {}) };
    const block = { type: 'tool_use', id: tool, name: 'Bash', input };
    const result = { type: 'tool_result', tool_use_id: tool, content: '后台运行 ' + id };
    const message = { id: 'msg_' + crypto.randomUUID(), type: 'message', role: 'assistant', model, content: [block], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
    remember('assistant', '', { message });
    out({ type: 'assistant', session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID(), message });
    job.child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},600000)'], { stdio: 'ignore', detached: true });
    log({ child: job.child.pid });
    system('task_started', { task_id: id, tool_use_id: tool, task_type: 'local_bash', description: input.command });
    system('background_tasks_changed', { tasks: [{ task_id: id, task_type: 'local_bash', description: input.command }] });
    remember('user', [result], { toolUseResult: { backgroundTaskId: id, ...(hand ? {} : { timedOutAfterMs: 120000 }) } });
    out({ type: 'user', session_id: sid, parent_tool_use_id: null, uuid: crypto.randomUUID(), message: { role: 'user', content: [result] } });
    if (hand) fs.writeFileSync(process.env.AGENT_TASK_HANDOFF, '还差验证\n【续接】');
    if (text.includes('BG-SUB')) spawnSub('a');
    const reply = text.includes('BG-WAIT') ? '等测试跑完' : '报告已写完';
    done(hand ? reply + '\n【续接】' : reply);
    if (text.includes('BG-WAIT')) setTimeout(() => {
      job.child.kill();
      system('background_tasks_changed', { tasks: [] });
      if (hand) fs.rmSync(process.env.AGENT_TASK_HANDOFF);
      wake(id, '测试跑完，已核对');
    }, 5000);
    return;
  }
  const sub = /SUB-(BACK|SILENT|STUCK|LATE)/.exec(text);
  if (sub) return subagents(sub[1]);
  const fore = /FORE-(BUSY|IDLE)/.exec(text);
  if (fore) return foreground(fore[1] === 'BUSY');
  // HANDOFF 每次都写续接文件；HANDOFF-ONCE 只有第一个会话写；HANDOFF-BAD 没写完
  if (/HANDOFF/.test(text) && !(/HANDOFF-ONCE/.test(text) && /续接说明：/.test(text))) {
    if (/DROPLINE/.test(text)) fs.writeFileSync(path.join(dir, 'line-down'), '1'); // 交班那一刻线路断了
    fs.writeFileSync(process.env.AGENT_TASK_HANDOFF, '目标甲，已做乙，还差丙\n' + (/HANDOFF-BAD/.test(text) ? '' : '【续接】\n'));
    return done(/HANDOFF-PART/.test(text) ? '写好了。\n【拒绝】部分：丁不做' : '写好了续接文件');
  }
  if (/LONG/.test(text)) { if (/续接说明：/.test(text)) return done('LONG-DONE'); job.long = true; job.timer = setTimeout(() => done('LONG-TIMEOUT'), 60_000); return say('开始干活'); }
  if (/WORK/.test(text)) { if (!fs.existsSync(path.join(dir, 'no-quota'))) return done('WORK-DONE'); say("You've hit your weekly limit · resets 7pm"); return end("You've hit your weekly limit · resets 7pm", 'success', true); }
  // NEST：在任务里起一个 MCP 服务想再派活，故意不传任务变量
  if (/^NEST/.test(text)) {
    const { AGENT_TASK_ID: _, ...env } = process.env, mcp = spawn(process.execPath, ['--no-warnings', path.join(import.meta.dirname, '..', '..', 'mcp.mjs')], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...env, AGENT_SCHED_SETTINGS: process.env.FAKE_MCP_SETTINGS } });
    readline.createInterface({ input: mcp.stdout }).once('line', (l) => { mcp.kill(); done('MCP 回：' + JSON.parse(l).result.content[0].text); });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dispatch', arguments: { request_id: 'nest', name: '套娃', category: 'general', difficulty: 'easy', prompt: 'ECHO x', cwd: process.cwd(), client: 'claude', model: 'haiku', effort: 'none', chosen_by: 'main', reason: 'x' } } }) + '\n'); return;
  }
  if (/REFUSE-PART/.test(text)) return done('能做的部分做好了。\n【拒绝】部分：写攻击代码那段不做');
  if (/REFUSE/.test(text)) return done('【拒绝】整项：这属于安全限制');
  if (/QUOTA/.test(text)) { say("You've hit your weekly limit · resets 7pm"); return end("You've hit your weekly limit · resets 7pm", 'success', true); }
  // CRASHONCE 标记文件：第一次秒退，之后正常回复（模拟续跑时被残留通知抢走一轮）
  const once = /CRASHONCE (\S+)/.exec(text);
  if (once) { if (!fs.existsSync(once[1])) { fs.writeFileSync(once[1], '1'); process.exit(1); } return done('续上了'); }
  if (/CRASH/.test(text)) { log({ crash: true }); process.exit(9); }
  if (/HANG/.test(text)) { job.child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},600000)'], { stdio: 'ignore', detached: true }); log({ child: job.child.pid }); return; }
  if (/ASK/.test(text)) { const id = crypto.randomUUID(); asks.set(id, job); return out({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: '用哪个方案？', header: '方案', options: [{ label: '甲', description: '' }, { label: '乙', description: '' }], multiSelect: false }] }, tool_use_id: 'toolu_1' } }); }
  const slow = /SLOW (\d+)/.exec(text);
  if (slow) {
    job.child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},600000)'], { stdio: 'ignore', detached: true }); log({ child: job.child.pid });
    say('开始干活');
    job.timer = setTimeout(() => { job.child.kill(); done('SLOW-DONE extra=' + JSON.stringify(job.extra)); }, slow[1] * 1000);
    return;
  }
  const echo = /ECHO (.+)/.exec(text);
  done('FAKE-REPLY ' + (echo ? echo[1] : text.slice(0, 60)));
};
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  if (!l.trim()) return; let m; try { m = JSON.parse(l); } catch { return; }
  if (m.type === 'control_request') {
    const s = m.request.subtype; log({ control: s });
    let response = {};
    if (s === 'initialize') response = { commands: [], agents: [], output_style: 'default', available_output_styles: ['default'], models, account: { email: 'fake@example.invalid' } };
    if (s === 'mcp_message') response = { mcp_response: {} };
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    if (s === 'interrupt' && busy) {
      // 和真的一样：打断当前轮，打断前排进来的消息接着当下一轮跑
      const next = busy.extra; clearTimeout(busy.timer); busy.child?.kill(); end('interrupted', 'error_during_execution');
      if (next.length) run({ message: { content: next.join('\n') } });
    }
  } else if (m.type === 'control_response') {
    const job = asks.get(m.response.request_id); asks.delete(m.response.request_id);
    if (job) done('收到答复 ' + JSON.stringify(m.response.response ?? {}).slice(0, 200));
  } else if (m.type === 'user') run(m);
}).on('close', () => process.exit(0));
