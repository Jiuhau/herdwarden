import '../../../test/guarded.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { primaryAccount } from '../../../bin/agents-registry.mjs';
import { putTranscript, sandboxRegistry } from '../../../bin/agents-registry.fixture.mjs';

import { HANDOFFS, scriptArg } from '../../../lib/settings.mjs';
const script = fileURLToPath(new URL('./auto_handoff.mjs', import.meta.url));
const tempRoot = process.env.HERDWARDEN_FIXTURE_TEMP || os.tmpdir();
// 各家的上下文提醒钩子归公共脚本目录，没装的机器跳过用它的测试
const main = '主窗口';
const childRole = { DISPATCH_ROLE: 'child', DISPATCH_MAIN: main, DISPATCH_MAIN_PANE: 'w1:p2', DISPATCH_TOKEN: 'fixture-token' };

function fixture(t, { child = false, mainRole = false, activeTask = false, source = 'codex', target = source,
  account = primaryAccount(source), record = true, enableClaude = false, without } = {}) {
  fs.mkdirSync(tempRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tempRoot, 'handoff-fixture-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), fs.realpathSync(tempRoot));
    fs.rmSync(dir, { recursive: true });
  });
  const handoff = path.join(dir, 'handoff.md');
  const calls = path.join(dir, 'calls.jsonl');
  const preload = path.join(dir, 'offline.mjs');
  const codexHome = path.join(dir, '.codex');
  const bin = path.join(dir, '.local', 'bin');
  const config = path.join(codexHome, 'config.toml');
  fs.mkdirSync(codexHome);
  fs.mkdirSync(bin, { recursive: true });
  for (const ext of ['cmd', 'ps1']) fs.writeFileSync(path.join(bin, `codex.${ext}`), 'fixture, never executed');
  fs.writeFileSync(handoff, '# Offline handoff\n建议思考程度：`medium`\n');
  const trust = (level) => `[projects.${JSON.stringify(dir)}]\ntrust_level = ${JSON.stringify(level)}\n`;
  fs.writeFileSync(config, trust('trusted'));
  const local = { paneId: 'w1:p1', tabId: 'w1:t1', workspaceId: 'w1', terminalId: 'term-old', client: source, sessionId: '12345678-1234-1234-1234-123456789abc' };
  const parent = { paneId: 'w1:p2', tabId: 'w1:t2', workspaceId: 'w1', terminalId: 'term-parent', client: 'codex', sessionId: 'fixture-parent' };
  const successor = { paneId: 'w1:p3', tabId: 'w1:t1', workspaceId: 'w1', terminalId: 'term-new', client: target, sessionId: 'fixture-new' };
  const active = { paneId: 'w1:p4', tabId: 'w1:t4', workspaceId: 'w1', terminalId: 'term-kid', client: 'codex', sessionId: 'fixture-kid' };
  const taskDir = path.join(dir, 'active');
  const ledger = path.join(dir, '台账.md');
  fs.writeFileSync(path.join(codexHome, 'session_index.jsonl'), JSON.stringify({ id: local.sessionId, thread_name: '原窗口' }) + '\n');
  const claudeSessions = path.join(dir, '.claude', 'sessions');
  const agyRoot = path.join(dir, '.gemini', 'antigravity-cli');
  const agyCache = path.join(agyRoot, 'cache');
  const agyAnnotations = path.join(agyRoot, 'annotations');
  const agyLogs = path.join(agyRoot, 'brain', local.sessionId, '.system_generated', 'logs');
  for (const folder of [claudeSessions, agyCache, agyAnnotations, agyLogs]) fs.mkdirSync(folder, { recursive: true });
  const claudeTitle = (id, name) => JSON.stringify({ sessionId: id, name, nameSource: 'user' });
  fs.writeFileSync(path.join(claudeSessions, 'fixture-old.json'), claudeTitle(local.sessionId, '原窗口'));
  fs.writeFileSync(path.join(agyAnnotations, local.sessionId + '.pbtxt'), 'title: "原窗口"\n');
  const accounts = sandboxRegistry(dir);
  for (const item of accounts.data.accounts) {
    if (item.client === 'codex') item.launcher = path.join(bin, 'codex');
  }
  fs.writeFileSync(path.join(bin, 'codex'), 'fixture, never executed');
  fs.writeFileSync(accounts.file, JSON.stringify(accounts.data));
  const kimiHome = accounts.homes[primaryAccount('kimi')];
  fs.mkdirSync(kimiHome, {recursive:true});
  fs.writeFileSync(path.join(kimiHome,'config.toml'),
    'default_model = "fixture"\n[providers.local]\ntype = "kimi"\n[models.fixture]\nprovider = "local"\nsupport_efforts = ["low","high","max"]\n');
  if (enableClaude) {
    const item = accounts.data.accounts.find(a => a.id === 'team-claude');
    item.dispatch = 'auto';
    delete item.schedule;
    fs.writeFileSync(accounts.file, JSON.stringify(accounts.data));
  }
  if (without) { // 这台机器没装这一家：名单里有它的客户端定义，没有账号
    accounts.data.accounts = accounts.data.accounts.filter(a => a.client !== without);
    fs.writeFileSync(accounts.file, JSON.stringify(accounts.data));
  }
  if (source === 'agy' && record && account === 'main-agy') fs.writeFileSync(path.join(agyLogs, 'transcript.jsonl'), '');
  if (record && !(source === 'agy' && account === 'main-agy')) putTranscript(accounts.homes, source, account, local.sessionId,
    source === 'codex' ? JSON.stringify({ type: 'session_meta', payload: { id: local.sessionId } }) + '\n' : '');
  if (child || mainRole) {
    const where = path.join(dir, 'store', '.dispatch-identity');
    fs.mkdirSync(where, { recursive: true });
    fs.writeFileSync(path.join(where, 'w1%3Ap1.json'), JSON.stringify({ version: 1, role: child ? 'child' : 'main', window: local,
      ...(child ? { task: handoff, token: childRole.DISPATCH_TOKEN, parent } : {}) }));
    if (activeTask) {
      fs.mkdirSync(taskDir);
      const task = path.join(taskDir, '任务.md');
      fs.writeFileSync(task, '子任务');
      fs.writeFileSync(ledger, '# 台账（主窗口：原窗口）\n| 子·在干 | w1:p4 | codex | ' + task + ' | 在干 |\n');
      fs.appendFileSync(handoff, '\n主窗原台账：`' + ledger + '`\n');
      fs.writeFileSync(path.join(where, 'w1%3Ap4.json'), JSON.stringify({ version: 1, role: 'child', window: active, parent: local, task, token: 'kid' }));
    }
  }
  // No real Herdr, model, side effects outside the test root, or background processes.
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import path from 'node:path';
    import proc from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    const root = process.env.FIXTURE;
    // 进程表里只有本进程的编号是真的，别的从它往后排，永远撞不上
    if (process.env.FAKE_PID) Object.defineProperty(process, 'pid', { value: Number(process.env.FAKE_PID) });
    const pids = Object.fromEntries(['shell','client','nextShell','next','bare','cua','search','busy','shim','nodeLayer','otherClient'].map((name, i) => [name, process.pid + 1 + i]));
    const real = Object.fromEntries(['mkdirSync','openSync','readFileSync','writeFileSync','appendFileSync','linkSync','renameSync','rmSync','unlinkSync','statSync','readdirSync','existsSync'].map(k => [k,fs[k]]));
    const drive = ${JSON.stringify(HANDOFFS)};
    const route = (p) => {
      if (typeof p !== 'string') return p;
      if (p === path.join(root, '.claude', 'auto-handoff.log')) return path.join(root, 'test-audit.log');
      if (p === drive) return path.join(root,'store');
      if (p.startsWith(drive+'\\\\')) return path.join(root,'store',p.slice(drive.length+1));
      return p;
    };
    for(const k of Object.keys(real)) fs[k] = (p, ...args) => {
      if(typeof p === 'string') p = route(p);
      if(['linkSync','renameSync'].includes(k)) args[0] = route(args[0]);
      if((['mkdirSync','writeFileSync','appendFileSync','linkSync','renameSync','rmSync','unlinkSync'].includes(k) || k==='openSync' && args[0]!=='r') &&
        typeof p === 'string' && !path.resolve(p).toLowerCase().startsWith(root.toLowerCase()+path.sep)) throw Error('unexpected write ' + p);
      return real[k](p,...args);
    };
    const recovering=Boolean(process.env.FAKE_RECOVERY);
    let newStarted = recovering, newCreated = recovering, oldClosed = false, named = recovering, renamedTab = false;
    const local = ${JSON.stringify(local)}, parent = ${JSON.stringify(parent)}, successor = ${JSON.stringify(successor)}, active = ${JSON.stringify(active)};
    const round = (i) => ({ pane_id:i.paneId, tab_id:i.tabId, workspace_id:i.workspaceId, terminal_id:i.terminalId, agent:i.client, cwd:root,
      focused:i===successor&&Boolean(process.env.FAKE_FOCUSED),terminal_title_stripped:i===local?'原窗口':null,
      agent_session:i.sessionId ? {agent:i.client,kind:'id',source:'herdr:'+(i.client==='agy'?'antigravity_cli':i.client),value:i.sessionId} : null });
    const agyLog=path.join(root,'.gemini','antigravity-cli','brain',successor.sessionId,'.system_generated','logs','transcript.jsonl');
    const aliasAt = Date.now()-3000;
    const agyTitle=path.join(root,'.gemini','antigravity-cli','annotations',successor.sessionId+'.pbtxt');
    const record = (entry) => real.appendFileSync(agyLog,JSON.stringify(entry)+'\\n');
    const recordInput = (text) => record({ type:'USER_INPUT',status:'DONE',created_at:new Date(aliasAt+1000).toISOString(),content:'<USER_REQUEST>\\n'+text+'\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\nfixture' });
    const agyBootstrap = (text) => {
      real.mkdirSync(path.dirname(agyLog),{recursive:true});
      real.writeFileSync(agyTitle,'title: "续2·原窗口"\\n');
      real.writeFileSync(agyLog,'');
      recordInput(text);
      record({type:'PLANNER_RESPONSE',status:'DONE'});
    };
    if(recovering) {
      const pending=JSON.parse(real.readFileSync(path.join(root,'store','.handoff-links','w1%3Ap1.json.agy-pending'),'utf8'));
      if(pending.review.combinedNaming) {
        real.mkdirSync(path.dirname(agyLog),{recursive:true});
        real.writeFileSync(agyLog,'');
      } else agyBootstrap('只做启动命名。请运行 node '+${JSON.stringify(scriptArg('bin/window-name.mjs'))}+' --name64 '+Buffer.from('续2·原窗口').toString('base64url')+'。不要读取任务，不要执行其它操作，简短回复命名结果后停下。');
      real.writeFileSync(path.join(root,'test-audit.log'),'['+new Date().toISOString()+'] 失败 续2·原窗口：herdr agent prompt 失败：{"error":{"code":"timeout"}}\\n');
      if(process.env.FAKE_OTHER_INPUT) recordInput('unrelated user input');
      if(process.env.FAKE_ALREADY_RECEIVED) recordInput(JSON.parse(real.readFileSync(path.join(root,'store','.handoff-links','w1%3Ap1.json.agy-pending'),'utf8')).text);
    }
    const leftover = Boolean(process.env.FAKE_LEFTOVER);
    let splitAgain = false;
    if (leftover) { newCreated = true; newStarted = named = !['shell','bare'].includes(process.env.FAKE_LEFTOVER); }
    if (process.env.FAKE_TAB_NAMED) renamedTab = true;
    let blockedReads = process.env.FAKE_BLOCK_READS === 'forever' ? Infinity : Number(process.env.FAKE_BLOCK_READS || 0);
    const trustScreen = process.env.FAKE_PROMPT || 'Quick safety check: is this a project you created or one you trust?\\n❯ 1. Yes, I trust this folder\\n  2. No, exit';
    const composer = () => successor.client === 'kimi' ? '╭──────╮\\n│ > '+(process.env.FAKE_DRAFT||'')+' │\\n╰──────╯'
      : '────────────\\n❯ '+(process.env.FAKE_DRAFT||'')+'\\n────────────\\n  auto mode on';
    const spawn = proc.spawnSync;
    // 旧子窗的盯窗进程不再重启：交接过程里不该另起后台进程
    proc.spawn = (command) => { throw Error('unexpected detached command ' + command); };
    proc.spawnSync = (command, args, options) => {
      if (command === 'python') return spawn(command,args,options);
      // 额度命令：经 Git Bash 跑短命令，或直接用 node 跑仓库里那份
      const viaPool = /bash(\\.exe)?$/i.test(command) || String(args[0]).endsWith('ai-pool.mjs');
      const account={codex:'main-codex',claude:'team-claude',agy:'main-agy',kimi:'main-kimi',[local.client]:process.env.FAKE_SOURCE_ACCOUNT};
      if (viaPool && args.includes('quota')) {
        real.appendFileSync(process.env.FAKE_CALLS, JSON.stringify(['pool','quota',...(args.includes('--fresh')?['--fresh']:[])]) + '\\n');
        if (process.env.FAKE_NO_POOL) return {status:1};
        if (process.env.FAKE_BAD_QUOTA) return {status:0,stdout:'{invalid'};
        const reason = process.env.FAKE_QUOTA_REASON || null;
        const fiveHour = process.env.FAKE_UNKNOWN_QUOTA ? {status:'unknown',remainingPercent:null}
          : {status:'known',remainingPercent:reason?.includes('5 小时额度耗尽')?0:5};
        const targetReason = process.env.FAKE_TARGET_REASON || null;
        const others = Object.entries(account).filter(([tool]) => tool !== local.client)
          .map(([tool,id]) => ({id,tool,available:targetReason===null,reason:targetReason,
            fiveHour: tool==='agy' && process.env.FAKE_AGY_UNKNOWN && (!args.includes('--fresh') || process.env.FAKE_AGY_UNKNOWN==='always') ? {status:'unknown'} : {status:'known',remainingPercent:50}}));
        const extra = process.env.FAKE_EXTRA_ACCOUNT;
        if (extra) others.push({id:extra,tool:local.client,available:targetReason===null,reason:targetReason,fiveHour:{status:'known',remainingPercent:50}});
        return {status:0,stdout:JSON.stringify([{id:account[local.client],tool:local.client,available:reason===null,reason,fiveHour},...others])};
      }
      if (viaPool && args.includes('pick')) {
        real.appendFileSync(process.env.FAKE_CALLS, JSON.stringify(['pool','pick']) + '\\n');
        if (process.env.FAKE_PICK_ERROR) return {status:1};
        if (process.env.FAKE_NO_CANDIDATE) return {status:1,stdout:JSON.stringify({selected:null,alternatives:[]})};
        return {status:0,stdout:JSON.stringify({selected:{id:account[local.client]},alternatives:[{id:account[successor.client]},{id:account.agy}]})};
      }
      if (viaPool && args.at(-1)==='models') {
        return {status:0,stdout:'gemini-4-neon-medium\tGemini 4 Neon (Medium)'};
      }
      if (command === 'kimi.exe') return {status:0,stdout:JSON.stringify([{id:local.sessionId,title:'原窗口'},{id:successor.sessionId,title:named?'续2·原窗口':'未命名'}])};
      if (command === 'powershell') {
        if(args.at(-1).includes('ParentProcessId='+pids.bare)) return {status:0,stdout:'0'};
        const items = [{ ProcessId: process.pid, ParentProcessId: process.env.FAKE_PATROL ? 1 : pids.client, Name: 'node.exe', CommandLine: 'node', CreationDate: '/Date(3000)/' },
          { ProcessId: pids.shell, ParentProcessId: 1, Name: 'pwsh.exe', CommandLine: 'pwsh', CreationDate: '/Date(1000)/' },
          { ProcessId: pids.client, ParentProcessId: pids.shell, Name: 'claude.exe', CommandLine: 'claude', CreationDate: '/Date(2000)/' },
          { ProcessId: pids.nextShell, ParentProcessId: 1, Name: 'pwsh.exe', CommandLine: 'pwsh', CreationDate: '/Date(1000)/' },
          { ProcessId: pids.next, ParentProcessId: pids.nextShell, Name: 'claude.exe', CommandLine: 'claude', CreationDate: '/Date(2000)/' }];
        if (local.client === 'agy') Object.assign(items[2], { Name: 'agy.exe', CommandLine: 'agy.exe' });
        if (successor.client === 'codex') {
          const next = items.find(p => p.ProcessId === pids.next);
          next.Name = 'codex.exe';
          next.CommandLine = 'codex.exe --remote';
          if (process.env.FAKE_CMD) {
            next.ParentProcessId = pids.nodeLayer;
            items.push(
              { ProcessId:pids.shim, ParentProcessId:pids.nextShell, Name:'cmd.exe', CommandLine:'cmd.exe /c "X:/tools/codex.cmd"', CreationDate:'/Date(1500)/' },
              { ProcessId:pids.nodeLayer, ParentProcessId:pids.shim, Name:'node.exe', CommandLine:'"node" "X:/npm/node_modules/@openai/codex/bin/codex.js"', CreationDate:'/Date(1700)/' });
            if (process.env.FAKE_CMD === 'server') next.CommandLine = 'codex.exe app-server';
            if (process.env.FAKE_CMD === 'multiple') items.push({ ...next, ProcessId:pids.otherClient });
            if (process.env.FAKE_CMD === 'foreign') items.find(p => p.ProcessId === pids.shim).ParentProcessId = 1;
          }
        }
        if (process.env.FAKE_SHELL || process.env.FAKE_BARE) items.push({ ProcessId: pids.bare, ParentProcessId: 1, Name: 'pwsh.exe', CommandLine: 'pwsh', CreationDate: '/Date(1000)/' });
        if (process.env.FAKE_CUA) items.push({ ProcessId: pids.cua, ParentProcessId: pids.client, CreationDate: '/Date(3000)/', Name: 'cua-driver.exe', CommandLine: 'X:/tools/cua-driver/0.82.1/cua-driver.exe ' + process.env.FAKE_CUA });
        if (process.env.FAKE_SEARCH_HELPER) items.push({ ProcessId: pids.search, ParentProcessId: pids.client, CreationDate: '/Date(3000)/', Name: 'claude-office.exe', CommandLine: 'rg --ant-search-server' });
        if (process.env.FAKE_BUSY) items.push({ ProcessId: pids.busy, ParentProcessId: pids.client, CreationDate: '/Date(3000)/', Name: 'render.exe', CommandLine: 'render' });
        return {status:0,stdout:JSON.stringify(items)};
      }
      if (command === process.execPath && args.includes('list') && args.includes('--parent')) return {status:0,stdout:'[]'};
      if (command === process.execPath && args.includes('transfer')) {
        real.appendFileSync(process.env.FAKE_CALLS, JSON.stringify(['scheduler',...args.slice(args.indexOf('transfer'))]) + '\\n');
        return process.env.FAKE_SCHEDULER_DOWN ? {status:1,stdout:JSON.stringify({ok:false,error:{code:'DOWN',message:'调度程序没在跑，先跑 start'}})}
          : {status:0,stdout:JSON.stringify({moved:2,unread:1})};
      }
      if (command !== 'fake-herdr') throw Error('unexpected subprocess '+command);
      real.appendFileSync(process.env.FAKE_CALLS, JSON.stringify(args) + '\\n');
      const [part,op,id] = args;
      let result;
      if (part === 'pane' && ['get','current'].includes(op)) {
        if (id === successor.paneId && !newCreated) return {status:1,stderr:'{"error":{"code":"pane_not_found"}}'};
        if ((id === local.paneId || op === 'current') && oldClosed) return {status:1,stderr:'{"error":{"code":"pane_not_found"}}'};
        if (id === successor.paneId) result={ pane:newStarted ? {...round(process.env.FAKE_LAZY_SESSION && !named ? {...successor,sessionId:null} : successor), agent_status:'idle'} : round({...successor, client:null,sessionId:null}) };
        else if (id === parent.paneId) result={ pane:round(parent) };
        else if (id === active.paneId) result={ pane:round(active) };
        else result={ pane:round(local) };
      } else if (part==='pane' && op==='process-info') {
        const paneId=args.includes('--pane')?args[args.indexOf('--pane')+1]:id;
        if (process.env.FAKE_OCCUPIED && paneId===successor.paneId) return {status:0,stdout:JSON.stringify({result:{process_info:{
          pane_id:paneId,shell_pid:pids.bare,foreground_processes:[{pid:999,name:'busy.exe'}]}}})};
        if ((process.env.FAKE_SHELL || !newStarted) && paneId===successor.paneId) return {status:0,stdout:JSON.stringify({result:{process_info:{
          pane_id:paneId,shell_pid:pids.bare,foreground_processes:[{pid:pids.bare,name:'pwsh.exe'}]}}})};
        result={process_info:{pane_id:paneId,foreground_processes:[paneId===successor.paneId&&successor.client==='codex'
          ? process.env.FAKE_CMD ? {pid:pids.shim,name:'cmd.exe',argv:['cmd.exe','/c','codex.cmd']} : {pid:pids.next,name:'codex.exe',argv:['codex.exe','--remote']}
          : paneId===successor.paneId ? {pid:pids.next,name:'claude.exe',argv:['claude.exe',...(process.env.FAKE_ARGV||'--effort medium').split(' ')]} : {pid:pids.client}],
          shell_pid:paneId===successor.paneId ? pids.nextShell : pids.shell}};
      } else if (part==='pane' && op==='read' && id===successor.paneId && newStarted && blockedReads>0) {
        blockedReads--;
        return {status:0,stdout:trustScreen};
      } else if (part==='pane' && op==='read' && process.env.FAKE_BARE && !splitAgain && id===successor.paneId && !newStarted) {
        return {status:0,stdout:'  me  临时   in pwsh at 16:30:16'+(process.env.FAKE_DRAFT||'')};
      } else if (part==='pane' && op==='read' && id===successor.paneId && !newStarted) {
        return {status:0,stdout:'PS X:/fixture>'};
      } else if (part==='pane' && op==='read' && id===local.paneId && process.env.FAKE_PATROL) {
        return {status:0,stdout:'›'};
      } else if (part==='pane' && op==='read' && ['claude','kimi'].includes(successor.client)) {
        return {status:0,stdout:newStarted ? (process.env.FAKE_ECHO ? trustScreen+'\\n' : '')+composer() : 'PS X:\\\\fixture>'};
      } else if (part==='pane' && op==='read' && successor.client==='agy') {
        return {status:0,stdout:'PS X:\\\\fixture>'};
      } else if (part==='pane' && op==='read' && successor.client==='codex') {
        if (process.env.FAKE_SHELL) return {status:0,stdout:'PS X:\\\\临时>'+ (process.env.FAKE_DRAFT||'')};
        return {status:0,stdout:'› Ask Codex to do anything\\n  gpt-6.2-sol'};
      } else if (part==='pane' && op==='split') {
        splitAgain=true; newCreated=true; result={pane:round({...successor,client:null,sessionId:null})};
      } else if (part==='agent' && op==='start') {
        if(process.env.FAKE_AGY_SELF_BACKGROUND) {
          const file=path.join(root,'.gemini','antigravity-cli','cache','runtime-'+local.sessionId+'.json');
          real.writeFileSync(file,JSON.stringify({version:1,conversationId:local.sessionId,known:true,ts:Date.now(),
            taskCount:1,runningSubagents:0,agentState:'tool_use',backgroundIdle:false}));
        }
        if(process.env.FAKE_SHELL) return {status:1,stderr:'shell launch failed'};
        if(process.env.FAKE_START_FAIL) return {status:1,stderr:'{"error":{"code":"fixture_refused"}}'};
        if (successor.client === 'codex') {
          const initial = args.at(-1);
          if (!initial.startsWith('只做启动命名')) throw Error('Codex lazy session startup needs the naming-only initial prompt');
          if (!process.env.FAKE_BAD_NAME) {
            real.appendFileSync(path.join(process.env.CODEX_HOME,'session_index.jsonl'),JSON.stringify({id:successor.sessionId, thread_name:'续2·原窗口'})+'\\n');
            named=true;
            renamedTab=true;
          }
        }
        if (successor.client === 'claude' && !process.env.FAKE_BAD_NAME) {
          if (args[args.indexOf('-n') + 1] !== '续2·原窗口') throw Error('Claude did not request its native name');
          real.writeFileSync(path.join(root,'.claude','sessions','fixture-new.json'),
            JSON.stringify({sessionId:successor.sessionId,name:'续2·原窗口',nameSource:'user'}));
          named=true;
        }
        newStarted=true; result={};
        if (successor.client==='codex') {
          const dir=path.join(process.env.CODEX_HOME,'sessions','2026','12','19');
          real.mkdirSync(dir,{recursive:true});
          const transcript=path.join(dir,'rollout-'+successor.sessionId+'.jsonl');
          const rows=[{type:'session_meta',payload:{id:successor.sessionId}},
            {type:'event_msg',payload:{type:'task_started',turn_id:'naming',root_turn_id:'naming'}},
            {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:args.at(-1)}]}},
            {type:'event_msg',payload:{type:'task_complete',turn_id:'naming',root_turn_id:'naming',last_agent_message:'命名完成'}}];
          real.writeFileSync(transcript,rows.map(row=>JSON.stringify(row)).join('\\n')+'\\n');
          if (process.env.FAKE_CODEX_START_TIMEOUT) return {status:1,stderr:'{"error":{"code":"timeout","message":"timed out waiting for agent startup"}}'};
        }
        if (process.env.FAKE_BLOCK_READS) return {status:1,stderr:'{"error":{"code":"agent_not_ready","message":"agent w1:p3 is blocked during startup"}}'};
      } else if (part==='agent' && op==='get') {
        if (id === local.paneId && process.env.FAKE_PATROL) return { status: 0, stdout: JSON.stringify({result:{agent:{...round(local),agent_status:'idle',interactive_ready:true,completion_seq:7,state_change_seq:7}}}) };
        if (id===successor.paneId && blockedReads>0) return {status:0,stdout:JSON.stringify({result:{agent:{...round(successor),agent_status:'blocked',interactive_ready:false}}})};
        const unknown=id===successor.paneId&&Boolean(process.env.FAKE_CODEX_START_TIMEOUT);
        result={agent:{...(id===successor.paneId?round(successor):round(active)),agent_status:unknown?'unknown':'idle',interactive_ready:!unknown,
          focused:id===successor.paneId&&Boolean(process.env.FAKE_FOCUSED),state_change_seq:7,name:'ho-'+aliasAt.toString(36)}};
      } else if (part==='agent' && op==='read') {
        return {status:0,stdout:'────────────────────────\\n> '+(process.env.FAKE_DRAFT||'')+'\\n────────────────────────\\nGemini 4 Neon'};
      } else if (part==='agent' && op==='prompt') {
        const appliesName=args[3].startsWith('只做启动命名')||args[3].startsWith('/title ');
        if (process.env.FAKE_BLOCK && !appliesName) return {status:1,stderr:'agent_blocked'};
        if (args[3].startsWith('只做启动命名')) {
          if (!process.env.FAKE_BAD_NAME) {
            if (successor.client === 'agy') {
              agyBootstrap(args[3]);
            } else {
              real.appendFileSync(path.join(process.env.CODEX_HOME,'session_index.jsonl'),JSON.stringify({id:successor.sessionId, thread_name:'续2·原窗口'})+'\\n');
            }
            named=true;
            renamedTab=true;
          }
        }
        if (args[3].startsWith('/title ')&&!process.env.FAKE_BAD_NAME) named=true;
        if (!appliesName && successor.client==='agy') {
          if (args.length!==4) throw Error('agy delivery must not depend on working status');
          real.mkdirSync(path.dirname(agyLog),{recursive:true});
          recordInput(args[3]);
        }
        if (!appliesName && successor.client==='codex') {
          if (args.length!==4) throw Error('Native Codex fallback must confirm the native receipt rather than wait for Herdr working');
          const transcript=path.join(process.env.CODEX_HOME,'sessions','2026','12','19','rollout-'+successor.sessionId+'.jsonl');
          real.appendFileSync(transcript,JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:args[3]}]}})+'\\n');
          const handoff={from:local.paneId,pane:successor.paneId,sessionId:successor.sessionId,body:real.readFileSync(path.join(root,'handoff.md'),'utf8')};
          const mode=process.env.FAKE_ACK;
          if(mode==='session') handoff.sessionId='wrong';
          if(mode==='body') handoff.body='other';
          const output=mode==='denied'?'认不出是哪个主窗':JSON.stringify({handoff,tasks:[]});
          const start=real.readFileSync(process.env.FAKE_CALLS,'utf8').trim().split('\\n').map(JSON.parse).find(a=>a[1]==='start');
          const rows=[
            {type:'turn_context',payload:{model:'gpt-6.2-sol',effort:mode==='model'?'low':start.find(s=>s.startsWith('model_reasoning_effort='))?.split('=')[1]}},
            {type:'response_item',payload:{type:'custom_tool_call',name:'exec',input:'text(await tools.mcp__agent_tasks__tasks(...))',call_id:'probe'}},
            {type:'response_item',payload:{type:'custom_tool_call_output',call_id:'probe',output:[{type:'input_text',text:output}]}},
            {type:'event_msg',payload:{type:'task_complete'}}];
          real.appendFileSync(transcript,rows.map(r=>JSON.stringify(r)).join('\\n')+'\\n');
        }
        result={};
      } else if (part==='pane' && op==='close' && id===successor.paneId) {
        newCreated=false; result={};
      } else if (part==='pane' && op==='list') {
        result={panes:[round(local),...(newCreated?[round(successor)]:[])]};
      } else if (part==='tab' && op==='rename') {
        if (!named) throw Error('tab before native name');
        renamedTab=args[3]==='续2·原窗口'; result={};
      } else if (part==='tab' && op==='get') {
        result={tab:{tab_id:id,workspace_id:'w1',label:renamedTab?'续2·原窗口':'原窗口'}};
      } else if (part==='notification' && op==='show') result={};
      else if (part==='pane' && op==='close' && id===local.paneId) {
        const link=path.join(root,'store','.handoff-links','w1%3Ap1.json');
        if (!real.existsSync(link)) throw Error('close before relationship is durable');
        oldClosed=true; result={};
      } else throw Error('unexpected operation '+args.join(' '));
      return {status:0,stdout:JSON.stringify({result})};
    };
    syncBuiltinESMExports();
  `);
  const environment = (overrides) => ({
      USERPROFILE: dir, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, CODEX_HOME: codexHome, AI_HOOK_SEEN_OFF:'1',
      ...(source === 'codex' ? { CODEX_THREAD_ID: local.sessionId } : source === 'agy' ? { ANTIGRAVITY_CONVERSATION_ID: local.sessionId } : {}),
      FIXTURE: dir, FAKE_SOURCE_ACCOUNT: account, AGENTS_REGISTRY_FILE: accounts.file, FAKE_CALLS: calls, HERDR_BIN_PATH: 'fake-herdr',
      HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w1', HERDR_PANE_ID: 'w1:p1',
      ...(child ? { ...childRole, AI_POOL_TASK: handoff } : {}), ...overrides,
  });
  const run = (extra = [], overrides = {}, input) => {
    fs.writeFileSync(calls, '');
    if (!overrides.FAKE_NO_RUNTIME) fs.writeFileSync(path.join(agyCache, `runtime-${local.sessionId}.json`), JSON.stringify({
      version: 1, conversationId: local.sessionId, known: true, ts: Date.now(),
      taskCount: overrides.FAKE_AGY_INITIAL_BUSY ? 1 : 0, runningSubagents: 0, agentState: 'working', backgroundIdle: !overrides.FAKE_AGY_INITIAL_BUSY,
    }));
    const [command, ...args] = extra[0] === 'resume' ? extra : [null, ...extra];
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script,
      ...(['withdraw', 'owed'].includes(extra[0]) ? extra : [...(command ? [command] : []), '--handoff', overrides.FAKE_HANDOFF || handoff, '--cwd', dir, ...args])],
      { cwd: dir, input, env: environment(overrides), encoding: 'utf8', timeout: 60000, windowsHide: true });
    assert.ifError(result.error);
    return { ...result, history: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map(JSON.parse) };
  };
  const opened = () => {
    const folder = path.join(dir,'store','.handoff-links','splits',encodeURIComponent(local.sessionId+'@'+local.terminalId));
    try { return fs.readdirSync(folder).map(name => JSON.parse(fs.readFileSync(path.join(folder,name),'utf8'))).sort((x,y) => y.at-x.at)[0] ?? null; }
    catch { return null; }
  };
  return { run, config, trust, dir, bin, local, successor, parent, active, ledger, opened, accounts, homes: accounts.homes };
}

test('巡查代写沿用交接入口，按旧窗真实终端和中断核验，确认接手前不关窗不移交', t => {
  const f = fixture(t, { target: 'claude', enableClaude: true });
  const file = putTranscript(f.homes, 'codex', 'main-codex', f.local.sessionId);
  const at = Date.now();
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date(at).toISOString(), payload: {
    type: 'task_complete', turn_id: 'cut', root_turn_id: 'cut', error: { codex_error_info: 'usage_limit_exceeded' } } }) + '\n');
  const stat = fs.statSync(file, { bigint: true });
  const cursor = { file: fs.realpathSync.native(file), offset: Number(stat.size), identity: stat.dev + '/' + stat.ino };
  const invoke = id => f.run(['--patrol-relay','--kind','claude','--account','team-claude','--effort','medium'],
    { FAKE_PATROL: '1' }, JSON.stringify({ window: f.local, cursor, account: 'main-codex', event: { at, id } }));
  const bad = invoke('earlier');
  assert.notEqual(bad.status, 0);
  assert.ok(!bad.history.some(a => a[1] === 'split'));
  const ok = invoke('cut');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.history.filter(a => a[1] === 'split').length, 1);
  assert.ok(!ok.history.some(a => ['close','transfer'].includes(a[1])));
  assert.ok(fs.existsSync(path.join(f.dir, 'store', '.handoff-links', 'w1%3Ap1.json.review')));
});

test('交接用账号登记的启动壳，缺失时即使原目录有包装器也停下', t => {
  const f = fixture(t);
  const entry = path.join(f.dir, 'AppData', 'Local', 'Herdwarden', 'launchers', 'codex');
  const item = f.accounts.data.accounts.find(a => a.id === 'main-codex');
  item.launcher = entry;
  fs.writeFileSync(f.accounts.file, JSON.stringify(f.accounts.data));
  const missing = f.run(['--dry-run']);
  assert.equal(missing.status, 3);
  assert.ok(missing.stderr.includes(entry), missing.stderr);
  for (const name of fs.readdirSync(f.bin)) fs.unlinkSync(path.join(f.bin, name));
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  for (const name of ['agy.cmd', 'claude.ps1', 'codex.cmd', 'kimi.cmd'])
    fs.writeFileSync(path.join(path.dirname(entry), name), 'fixture, never executed');
  const result = f.run(['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  const { splitArgs } = JSON.parse(result.stdout);
  assert.ok(splitArgs.includes(`PATH=${path.dirname(entry)}${path.delimiter}${process.env.PATH}`));
});

test('dry-run keeps the current account with available quota and does not request ranking', (t) => {
  const f = fixture(t);
  const result = f.run(['--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  const p = JSON.parse(result.stdout);
  assert.ok(p.splitArgs.includes(`PATH=${f.bin}${path.delimiter}${process.env.PATH}`));
  assert.ok(p.splitArgs.includes('NoDefaultCurrentDirectoryInExePath=1'));
  assert.equal(p.targetKind, 'codex');
  assert.equal(p.account, 'main-codex');
  assert.equal(p.name, '续2·原窗口');
  assert.equal(p.closePane, f.local.paneId);
  assert.equal(p.closedBy, 'successor-after-acceptance');
  assert.equal(p.naming, 'startNamedWindow');
  assert.deepEqual(p.splitArgs.slice(0, 3), ['pane', 'split', f.local.paneId]);
  assert.match(p.first, /handoff-receive/);
  assert.doesNotMatch(p.first, /上下文到|很大/, '读不到用量时整句不写');
  assert.match(p.first, /）。先读 handoff-receive/);
  assert.match(p.first, /^【自动交接】续2·原窗口 接手面板 w1:p1 的交接。正文接手时会直接给你，先不要打开存档，返回显示不全再打开（存档：.+handoff\.md）。/);
  assert.doesNotMatch(p.first, /读交接/);
  assert.deepEqual(result.history.filter(([part]) => part === 'pool'), [['pool','quota']]);
  assert.ok(result.history.every(([part, op]) => part==='pool' || op==='list' || part==='pane' && ['get','current','process-info'].includes(op)));
  assert.equal(p.trust.state, 'already');
  assert.equal(JSON.parse(result.stdout).oldPane !== undefined, true); // 预演也跑旧面板检查，结果写在 oldPane
  assert.equal(fs.readFileSync(f.config, 'utf8'), f.trust('trusted'));
});

test('Codex handoff launches the actual model and effort before the naming-only first turn', t => {
  const f = fixture(t);
  const transcript = putTranscript(f.homes, 'codex', 'main-codex', f.local.sessionId);
  fs.appendFileSync(transcript, JSON.stringify({type:'turn_context',payload:{model:'gpt-6.2-sol',effort:'high'}})+'\n');
  const preview = f.run(['--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).launchArgs, ['-m','gpt-6.2-sol','-c','model_reasoning_effort=high']);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const startup = result.history.find(([kind, op]) => kind==='agent' && op==='start');
  assert.ok(startup.includes('model_reasoning_effort=high'));
  assert.match(startup.at(-1), /^只做启动命名/);
  assert.equal(result.history.filter(([kind,op,,prompt])=>kind==='agent'&&op==='prompt'&&prompt.startsWith('只做启动命名')).length,0);
});

test('经 cmd 和 npm 启动的 Codex 只向本面板唯一的交互进程投递', t => {
  const f = fixture(t);
  const result = f.run([], { FAKE_CMD: 'interactive' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.history.filter(([kind,op]) => kind === 'agent' && op === 'prompt').length, 1);
  for (const [mode, reason] of [['server', /app-server/], ['multiple', /多个交互/], ['foreign', /不在本面板/]]) {
    const failed = fixture(t).run([], { FAKE_CMD: mode });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, reason);
    assert.ok(!failed.history.some(([kind,op]) => kind === 'agent' && op === 'prompt'));
  }
});

test('Codex handoff recovers a startup timeout with verified native naming and exact handoff receipt', t => {
  const f=fixture(t);
  const result=f.run([], {FAKE_CODEX_START_TIMEOUT:'1'});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.history.filter(([kind,op])=>kind==='agent'&&op==='start').length,1);
  const prompts=result.history.filter(([kind,op])=>kind==='agent'&&op==='prompt');
  assert.equal(prompts.length,1);
  assert.match(prompts[0][3],/handoff-receive/);
  assert.ok(!result.history.some(([kind,op])=>kind==='pane'&&op==='close'));
});

test('only exhausted quota invokes pool ranking and keeps its candidate order', (t) => {
  const f = fixture(t, { target: 'kimi' });
  for (const reason of ['5 小时额度耗尽', '周额度耗尽']) {
    const result = f.run(['--dry-run'], { FAKE_QUOTA_REASON: reason, AI_POOL_ACCOUNT: 'main-codex' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).account, 'main-kimi');
    assert.deepEqual(result.history.filter(([part]) => part === 'pool'), [['pool','quota'],['pool','pick']]);
  }
});

test('explicit --kind/--model uses only that client and skips pool ranking', (t) => {
  const f = fixture(t, { target: 'claude', enableClaude: true });
  const result = f.run(['--dry-run', '--kind', 'claude', '--model', 'opus']);
  assert.equal(result.status, 0, result.stderr);
  const p = JSON.parse(result.stdout);
  assert.deepEqual([p.targetKind, p.account, p.model], ['claude', 'team-claude', 'opus']);
  assert.deepEqual(result.history.filter(([part]) => part === 'pool'), [['pool','quota']]);
});

test('用户点名账号时换到同一家的另一个号，不可用就停', t => {
  const f = fixture(t, { source: 'claude', account: 'team-claude' });
  const env = { FAKE_EXTRA_ACCOUNT: 'extra-claude', CLAUDE_CODE_SESSION_ID: f.local.sessionId };
  const result = f.run(['--dry-run', '--account', 'extra-claude'], env);
  assert.equal(result.status, 0, result.stderr);
  const p = JSON.parse(result.stdout);
  assert.deepEqual([p.targetKind, p.account], ['claude', 'extra-claude']);
  assert.ok(p.splitArgs.includes('AI_POOL_ACCOUNT=extra-claude'));
  assert.ok(p.splitArgs.some(x => /^CLAUDE_CONFIG_DIR=.*claude-extra$/.test(x)), p.splitArgs.join('\n'));
  const blocked = f.run(['--dry-run', '--account', 'extra-claude'], { ...env, FAKE_TARGET_REASON: '周额度耗尽' });
  assert.equal(blocked.status, 7, blocked.stderr);
  assert.match(blocked.stderr, /指定的 claude（extra-claude）当前不可用/);
  assert.equal(blocked.history.some(([part, op]) => part === 'pool' && op === 'pick'), false);
});

test('首句读得到用量时写上下文到多少', t => {
  const f = fixture(t, { source: 'claude', account: 'team-claude' });
  fs.appendFileSync(putTranscript(f.homes, 'claude', 'team-claude', f.local.sessionId),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 400000 } } }) + '\n');
  const result = f.run(['--dry-run', '--account', 'team-claude'], { CLAUDE_CODE_SESSION_ID: f.local.sessionId });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).first, /）。上一个窗口上下文到 40万。先读 handoff-receive/);
});

test('客户端自带的 cua-driver 服务不算后台任务，它的别的子命令照旧算', t => {
  const f = fixture(t, { source: 'claude' });
  const oldPane = cua => JSON.parse(f.run(['--dry-run'], { FAKE_CUA: cua }).stdout).oldPane;
  assert.doesNotMatch(String(oldPane('mcp --direct')), /cua-driver/);
  assert.match(oldPane('record --out X:/tmp'), /后台进程：\d+ cua-driver\.exe/);
});

const handoffPrompts = history => history.filter(([part, op, , body]) =>
  part === 'agent' && op === 'prompt' && body.startsWith('【自动交接】'));
const linkFor = f => path.join(f.dir, 'store', '.handoff-links', 'w1%3Ap1.json');
const reviewFor = f => linkFor(f)+'.review';
test('agy native receipt delivers exactly once even if Herdr never observes working', t => {
  const f = fixture(t, { source: 'claude', target: 'agy' });
  const result = f.run(['--kind', 'agy'], { FAKE_AGY_UNKNOWN: 'once' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(handoffPrompts(result.history).length, 1);
  const prompts=result.history.filter(([part,op])=>part==='agent' && op==='prompt');
  assert.equal(prompts.length,1);
  assert.match(prompts[0][3],/第一轮并行.*window-name.mjs.*--name64 .*receive w1:p1/);
  assert.doesNotMatch(prompts[0][3],/双命名已核验/);
  assert.deepEqual(result.history.filter(([part]) => part === 'pool'), [['pool','quota'], ['pool','quota','--fresh']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(reviewFor(f))).to, f.successor);
  assert.ok(result.history.every(([,op])=>op!=='close'));
  assert.equal(fs.existsSync(linkFor(f) + '.agy-pending'), false);
});

test('agy sender background snapshot during its own handoff does not block publication; initial busy state still blocks launch',t=>{
  const f=fixture(t,{source:'agy',target:'agy'});
  const unknown = f.run(['--model', 'unknown']);
  assert.match(unknown.stderr, /不认模型/);
  assert.ok(!unknown.history.some(([,op])=>op==='split'));
  const blocked=f.run([], {FAKE_AGY_INITIAL_BUSY:'1'});
  assert.match(blocked.stderr,/后台任务或子代理/);
  assert.ok(!blocked.history.some(([,op])=>op==='split'));
  fs.rmSync(path.join(f.dir,'.gemini','antigravity-cli','cache',`runtime-${f.local.sessionId}.json`));
  const busy = f.run([], { FAKE_NO_RUNTIME:'1', FAKE_BUSY:'1' });
  assert.match(busy.stderr, /后台进程.*render/);
  const result=f.run([], {FAKE_NO_RUNTIME:'1', FAKE_AGY_SELF_BACKGROUND:'1'});
  assert.match(result.stdout, /未核到型号/);
  assert.ok(!result.history.some(args => args.includes('--model')));
  assert.equal(result.status,0,result.stderr);
  assert.equal(handoffPrompts(result.history).length,1);
  assert.ok(fs.existsSync(reviewFor(f)));
  assert.ok(!result.history.some(([,op])=>op==='close'));
});

test('agy quota still unknown after one refresh preserves original window', t => {
  const f = fixture(t, { source: 'claude', target: 'agy' });
  const result = f.run(['--kind', 'agy'], { FAKE_AGY_UNKNOWN: 'always' });
  assert.match(result.stderr, /额度未知/);
  assert.deepEqual(result.history.filter(([part]) => part === 'pool'), [['pool','quota'], ['pool','quota','--fresh']]);
  assert.equal(result.history.some(([part, op]) => part === 'pane' && op === 'split'), false);
});

function resumeArgs(f, id = f.successor.sessionId) {
  return ['resume', '--to-pane', f.successor.paneId, '--to-session', id, '--to-terminal', f.successor.terminalId];
}
test('续投：首句没投成的接着投，已经收到的只发布不重投；不另开窗、不选号', async t => {
  for (const [caseName, env, count] of [
    ['missing', {}, 1], ['already received', { FAKE_ALREADY_RECEIVED: '1' }, 0], ['旧版发起的，首句说法和现在不一样', {}, 1],
  ]) await t.test(caseName, t => {
    const f = fixture(t, { source: 'claude', target: 'agy', mainRole: true });
    const legacy = caseName.startsWith('旧版');
    const blocked = f.run(['--kind', 'agy'], { FAKE_BLOCK: '1', ...(legacy && {FAKE_LAZY_SESSION:'1'}) });
    assert.equal(blocked.status, 1);
    assert.equal(blocked.history.some(([,op,,text])=>op==='prompt' && text.startsWith('只做启动命名')),legacy);
    assert.ok(fs.existsSync(linkFor(f) + '.agy-pending'));
    const pendingFile = linkFor(f) + '.agy-pending', old = JSON.parse(fs.readFileSync(pendingFile));
    if (caseName.startsWith('旧版')) {
      old.text = old.text.replace(/返回 closed 或 accepted[\s\S]*(?=本次交接校验码)/, '核实旧窗退出后再按续窗状态继续。失败时保留两窗并报告。');
      old.text = old.text.replace(/^(【自动交接】\S+) 接手面板 [\s\S]*?（存档：(.+?)）。/, '$1 读交接 $2：上一个窗口上下文到 很大。');
      assert.match(old.text, /^【自动交接】续2·原窗口 读交接 \S+handoff\.md：上一个窗口.*核实旧窗退出/);
      fs.writeFileSync(pendingFile, JSON.stringify(old));
    }
    const preview = f.run([...resumeArgs(f), '--dry-run'], { FAKE_RECOVERY: '1', ...env });
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).wouldRepairTab, legacy);
    assert.equal(fs.existsSync(linkFor(f)), false);
    assert.ok(preview.history.every(([part, op]) => !['prompt','rename','close','split'].includes(op)));
    const result = f.run(resumeArgs(f), { FAKE_RECOVERY: '1', ...env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(handoffPrompts(result.history).length, count);
    if (count) assert.ok(JSON.stringify(handoffPrompts(result.history)[0]).includes(JSON.stringify(old.text).slice(1, -1)), '照原来那句投');
    assert.ok(!result.history.some(([part, op]) => part === 'pool' || op === 'split'));
    assert.equal(JSON.parse(fs.readFileSync(reviewFor(f))).role, 'main');
    assert.ok(result.history.every(([,op])=>op!=='close'));
  });
});

test('resume refuses changed session, draft, and unrelated input without typing or closing', async t => {
  const f = fixture(t, { source: 'claude', target: 'agy' });
  assert.equal(f.run(['--kind', 'agy'], { FAKE_BLOCK: '1' }).status, 1);
  for (const [label, env, reason] of [
    ['session', {}, /身份/], ['draft', { FAKE_DRAFT: 'draft' }, /输入框/],
    ['other input', { FAKE_OTHER_INPUT: '1' }, /不同或后续用户输入/],
  ]) await t.test(label, () => {
    const result = f.run(resumeArgs(f, label === 'session' ? 'not-the-session' : undefined), { FAKE_RECOVERY: '1', ...env });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.ok(result.history.every(([,op]) => !['prompt','rename','close','split'].includes(op)));
    assert.equal(fs.existsSync(linkFor(f)), false);
  });
});

test('main and child handoffs stage identity and await successor acceptance', async (t) => {
  for (const role of ['main', 'child']) {
    await t.test(role, (t) => {
      const isChild = role === 'child';
      const f = fixture(t, { child: isChild, mainRole: !isChild, activeTask: !isChild, target: isChild ? 'kimi' : 'codex' });
      const result = f.run([], isChild ? { FAKE_QUOTA_REASON: '周额度耗尽' } : {});
      assert.equal(result.status, 0, result.stderr);
      const record = JSON.parse(fs.readFileSync(reviewFor(f), 'utf8'));
      assert.deepEqual([record.from, record.to, record.role], [f.local, f.successor, role]);
      assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'store', '.dispatch-identity', 'w1%3Ap3.json'))).role, role);
      assert.ok(result.history.every(([,op])=>op!=='close'));
      if (role === 'main') {
        assert.deepEqual(record.ledgers, [f.ledger]);
      }
      assert.equal(result.history.some(([group, command]) => group === 'pane' && command === 'send-keys'), false);
    });
  }
});

test('active background task, failed naming and blocked submission never close old pane', (t) => {
  const f = fixture(t);
  for (const key of ['FAKE_BUSY','FAKE_BAD_NAME','FAKE_BLOCK']) {
    const result = f.run([], { [key]: '1' });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.history.every(([group, command, id]) => !(group === 'pane' && command === 'close' && id === f.local.paneId)));
    if(key==='FAKE_BLOCK') {
      assert.ok(result.history.some(([g,c,id])=>g==='pane'&&c==='close'&&id===f.successor.paneId),result.stderr);
      assert.ok(!fs.existsSync(linkFor(f)+'.agy-pending'));
    }
    assert.equal(fs.existsSync(path.join(f.dir, 'store', '.handoff-links', 'w1%3Ap1.json')), false);
  }
});

test('a launch with an unknown result keeps even a seemingly empty shell',t=>{
  for (const draft of ['', ' draft']) {
    const f=fixture(t);
    const result=f.run([],{FAKE_SHELL:'1',FAKE_DRAFT:draft});
    assert.equal(result.status,1);
    assert.deepEqual(result.history.filter(([,op])=>op==='close'),[],result.stderr);
  }
});

test('Codex will not transfer ownership or close on an identity, body, model or tasks failure', t => {
  for (const mode of ['denied','session','body','model']) {
    const f=fixture(t);
    const result=f.run([], {FAKE_ACK:mode});
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/agent_tasks|实际模型/);
    assert.ok(result.history.every(([,op])=>!['transfer','close'].includes(op)));
    assert.equal(fs.existsSync(linkFor(f)),false);
  }
});

test('no bypass, caller mismatch and unsupported override fail before split; explicit distrust is left alone', (t) => {
  const f = fixture(t, { enableClaude: true });
  for (const [args, env, code, re] of [
    [['--no-close'], {}, 2, /不支持跳过保护或保留双面板/],
    [['--self-pane','w1:p9'], {}, 2, /由续窗确认后关闭原面板/],
    [['--skip-busy-check'], {}, 2, /不支持跳过保护/],
    [['--kind','claude'], { FAKE_TARGET_REASON: '周额度耗尽' }, 7, /指定的 claude.*不可用/],
    [['--kind','gpt'], {}, 7, /指定的客户端无效/],
    [['--account','team-claude','--confirmed-override'], {}, 7, /没有免确认参数/],
    [['--account','company'], {}, 7, /指定的账号 company 不在总登记/],
    [['--account','team-claude'], { FAKE_TARGET_REASON: '周额度耗尽' }, 7, /指定的 claude（team-claude）.*不可用/],
    [[], { FAKE_NO_POOL: '1' }, 7, /额度查询失败/],
    [[], { FAKE_BAD_QUOTA: '1' }, 7, /额度响应无法读取/],
    [[], { FAKE_UNKNOWN_QUOTA: '1' }, 7, /额度未知，保留旧窗/],
    [[], { FAKE_QUOTA_REASON: '额度未知，近期有额度耗尽记录', FAKE_UNKNOWN_QUOTA: '1' }, 7, /额度未知.*保留旧窗/],
    [[], { FAKE_QUOTA_REASON: '公司网络断开' }, 7, /公司网络断开.*保留旧窗/],
    [[], { FAKE_QUOTA_REASON: '公司网络状态未知' }, 7, /公司网络状态未知.*保留旧窗/],
    [[], { FAKE_QUOTA_REASON: '周额度耗尽', FAKE_NO_CANDIDATE: '1' }, 7, /没有其他可用候选/],
    [[], { FAKE_QUOTA_REASON: '周额度耗尽', FAKE_PICK_ERROR: '1' }, 7, /候补查询失败/],
    [[], { CODEX_THREAD_ID: 'other' }, 3, /身份未核验/],
  ]) {
    const result = f.run(args, env);
    assert.equal(result.status, code, result.stderr);
    assert.match(result.stderr, re);
    assert.equal(result.history.some(([group, command]) => group === 'pane' && command === 'split'), false);
    if (!env.FAKE_NO_CANDIDATE && !env.FAKE_PICK_ERROR) {
      assert.equal(result.history.some(([group, command]) => group === 'pool' && command === 'pick'), false);
    }
  }
  // 没有会话记录可核时，环境变量写着别家的号就停下。
  const unmarked = fixture(t, { record: false }).run([], { AI_POOL_ACCOUNT: 'main-kimi' });
  assert.equal(unmarked.status, 7, unmarked.stderr);
  assert.match(unmarked.stderr, /账号无法与号池核对/);
  const kimi = fixture(t, { source: 'kimi', target: 'codex' });
  fs.writeFileSync(kimi.config, kimi.trust('untrusted'));
  const result = kimi.run(['--dry-run'], { FAKE_QUOTA_REASON: '5 小时额度耗尽' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).trust.reason, /明确标为不信任/);
  assert.equal(fs.readFileSync(kimi.config, 'utf8'), kimi.trust('untrusted'));
});

test('finished small tasks still hand off once, with a short result report', async t => {
  for (const source of ['codex','claude','agy','kimi']) await t.test(source, t => {
    const f = fixture(t, {source});
    fs.writeFileSync(path.join(f.dir,'handoff.md'), '\uFEFF# 上下文交接\r\n> 续窗状态：已完成\r\n## 已完成\r\n多个小任务均已交付。');
    const preview = f.run(['--dry-run']);
    assert.equal(preview.status, 0, preview.stderr);
    const plan = JSON.parse(preview.stdout);
    assert.equal(plan.targetKind,source);
    assert.match(plan.first,/续窗状态：已完成.*第一条回复用一两句汇报上一件的结果.*等待用户新指令.*不重做/);
    assert.doesNotMatch(plan.first,/直接继续|请接续完成|再接着做/);
    const result = f.run();
    assert.equal(result.status,0,result.stderr);
    assert.equal(handoffPrompts(result.history).length,1);
    assert.ok(result.history.every(([,op])=>op!=='close'));
  });
});

test('名单里没有 agy 账号：另外三家照样交接得完', async t => {
  for (const source of ['codex','claude','kimi']) await t.test(source, t => {
    const f = fixture(t, {source, without: 'agy'});
    assert.ok(!f.accounts.data.accounts.some(a => a.client === 'agy'));
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(handoffPrompts(result.history).length, 1);
    assert.equal(fs.existsSync(reviewFor(f)), true);
  });
});

test('旧窗只登记待接请求，续窗确认前不移交后台任务，不关窗', async t => {
  for (const down of [false, true]) await t.test(down ? '没在跑' : '在跑', t => {
    const f = fixture(t);
    const result = f.run([], down ? { FAKE_SCHEDULER_DOWN: '1' } : {});
    assert.equal(result.status, 0, result.stderr);
    const calls = result.history.filter(([kind]) => kind === 'scheduler');
    assert.deepEqual(calls, []);
    assert.equal(fs.existsSync(linkFor(f)),false);
    assert.equal(fs.existsSync(reviewFor(f)),true);
    const splits=path.join(path.dirname(linkFor(f)),'splits',encodeURIComponent(f.local.sessionId+'@'+f.local.terminalId));
    const [entry]=fs.readdirSync(splits).map(name=>JSON.parse(fs.readFileSync(path.join(splits,name),'utf8')));
    assert.equal(entry.paneId,f.successor.paneId,'分出面板就按旧窗登记');
    assert.equal(entry.terminalId,f.successor.terminalId);
    assert.match(handoffPrompts(result.history)[0][3],/receive w1:p1.*accept.*本次交接校验码 [a-f0-9]{64}/);
    assert.ok(result.history.every(([,op])=>op!=='close'));
  });
  const f = fixture(t), failed = f.run([], { FAKE_BAD_NAME: '1' });
  assert.notEqual(failed.status, 0);
  assert.equal(failed.history.some(([kind]) => kind === 'scheduler'), false);
});

test('a historical standby quote does not suspend active or pending work', t => {
  const f=fixture(t);
  fs.writeFileSync(path.join(f.dir, 'handoff.md'), '# 交接\n## 讨论背景\n> 续窗状态：已完成\n## 待办\n等待用户批准');
  const result=f.run(['--dry-run']);
  assert.equal(result.status,0,result.stderr);
  const {first}=JSON.parse(result.stdout);
  assert.match(first,/有已授权未完事项直接继续.*待拍板则第一条回复完整重新汇报/);
  assert.doesNotMatch(first,/续窗状态：已完成/);
});

test('explicit pending and active handoff states select the first response', t => {
  const f = fixture(t);
  for (const [state, expected] of [
    ['待拍板', /续窗状态：待拍板.*第一条回复完整重新汇报.*背景、选项、推荐和理由、需要用户回答什么/],
    ['接着做', /续窗状态：接着做.*直接继续已获授权的未完事项/],
  ]) {
    fs.writeFileSync(path.join(f.dir, 'handoff.md'), '# 交接\n> 续窗状态：' + state + '\n## 待办\n原问题与完整汇报');
    const result = f.run(['--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).first, expected);
  }
});

test('all four source types accept the same pool-driven path without explicit account', async t => {
  for (const source of ['codex', 'claude', 'agy', 'kimi']) await t.test(source, (t) => {
    const f = fixture(t, { source });
    const result = f.run(['--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    const p = JSON.parse(result.stdout);
    assert.equal(p.sourceKind, source);
    assert.equal(p.targetKind, source);
    assert.equal(p.closePane, f.local.paneId);
    assert.ok(p.splitArgs.includes('AI_POOL_ACCOUNT=' + p.account));
  });
});

test('续窗沿用会话所在的账号，第二个号不落回默认号', async t => {
  for (const [source, account, marker] of [['claude', 'extra-claude'], ['agy', 'team-agy'], ['claude', 'extra-claude', 'team-claude']]) {
    await t.test(account + (marker ? '，环境变量写着别的号' : ''), t => {
      const f = fixture(t, { source, account });
      // Claude 的任务清单存在会话所在账号的目录里，没做完的要带进首句。
      const tasks = path.join(f.dir, 'appdata', 'claude-extra', 'tasks', f.local.sessionId);
      if (source === 'claude') {
        fs.mkdirSync(tasks, { recursive: true });
        fs.writeFileSync(path.join(tasks, '1.json'), JSON.stringify({ id: '1', subject: '没做完的一步', status: 'in_progress' }));
      }
      const result = f.run(['--dry-run'], { ...(marker ? { AI_POOL_ACCOUNT: marker } : {}),
        ...(source === 'claude' ? { CLAUDE_CODE_SESSION_ID: f.local.sessionId } : {}) });
      assert.equal(result.status, 0, result.stderr);
      const p = JSON.parse(result.stdout);
      assert.equal(p.account, account);
      if (source === 'claude') assert.match(result.stdout, /进行中\] 没做完的一步/);
      const home = path.join(f.dir, 'appdata', source === 'agy' ? 'agy-team' : 'claude-extra').replace(/\\/g, '/');
      if (source === 'claude') assert.ok(p.splitArgs.includes('CLAUDE_CONFIG_DIR=' + path.normalize(home)), p.splitArgs.join('\n'));
      else {
        assert.ok(p.splitArgs.includes('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true'));
        assert.equal(p.launchArgs[0], '--gemini_dir=' + home);
      }
    });
  }
});

test('同家有几个号又认不出本窗是哪个时停下，不猜默认号', t => {
  const f = fixture(t, { source: 'claude', record: false });
  const result = f.run(['--dry-run']);
  assert.equal(result.status, 7);
  assert.match(result.stderr, /无法与号池核对，保留旧窗/);
  assert.equal(f.run(['--dry-run'], { AI_POOL_ACCOUNT: 'team-claude' }).status, 0);
});

test('disabled Claude account may continue its own window but cannot be selected for a new client', t => {
  const f = fixture(t, {source:'claude'});
  const registry = JSON.parse(fs.readFileSync(path.join(f.dir, 'agents-registry.json'), 'utf8'));
  const item = registry.accounts.find(a => a.id === 'team-claude');
  item.dispatch = 'off';
  delete item.schedule;
  fs.writeFileSync(path.join(f.dir, 'agents-registry.json'), JSON.stringify(registry));
  const result = f.run(['--dry-run'], {FAKE_SEARCH_HELPER:'1'});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).account, 'team-claude');
  assert.deepEqual(result.history.filter(([part])=>part==='pool'), [['pool','quota']]);
  const other = fixture(t, {target:'claude'});
  const data = JSON.parse(fs.readFileSync(path.join(other.dir, 'agents-registry.json'), 'utf8'));
  for (const a of data.accounts.filter(a=>a.client==='claude')) {
    a.dispatch='off';
    delete a.schedule;
  }
  fs.writeFileSync(path.join(other.dir, 'agents-registry.json'), JSON.stringify(data));
  const denied = other.run(['--dry-run','--kind','claude']);
  assert.equal(denied.status,7,denied.stderr);
  assert.match(denied.stderr,/指定的 claude 账号无法与号池核对/);
  assert.ok(denied.history.every(([,op])=>op!=='split'));
});

test('Kimi monthly quota exhaustion permits a verified candidate', t => {
  const f = fixture(t, {source:'kimi', target:'codex'});
  const result = f.run(['--dry-run'], {FAKE_QUOTA_REASON:'月度额度耗尽'});
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).account,'main-codex');
  assert.deepEqual(result.history.filter(([part])=>part==='pool'), [['pool','quota'],['pool','pick']]);
});

// Claude 第一句话之前靠目标账号目录里按进程号写的登记认出会话开着。
const running = (f, extra = {}) => {
  const folder = path.join(f.homes[f.opened()?.account ?? 'team-claude'], 'sessions');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: f.successor.sessionId, name: '续2·原窗口', nameSource: 'user', ...extra }));
};
const quick = { HERDWARDEN_STARTUP_WAIT_MS: '300', HERDWARDEN_STARTUP_POLL_MS: '20' };
const did = (result, part, op) => result.history.filter(([a, b]) => a === part && b === op);
const delivered = (result) => did(result, 'agent', 'prompt').filter((args) => args[3].startsWith('【自动交接】'));

for (const kind of ['claude', 'codex', 'agy', 'kimi']) {
  test(`启动停在提示上：等用户点完接着投递，只通知一次（${kind}）`, (t) => {
    const f = fixture(t, { source: kind });
    const result = f.run([], { ...quick, HERDWARDEN_STARTUP_WAIT_MS: '30000', FAKE_BLOCK_READS: '4' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /停在「信任此文件夹」/);
    assert.equal(did(result, 'notification', 'show').length, 1);
    assert.equal(delivered(result).length, 1);
    // 提示还在屏上时一个字都没发。
    const reads = result.history.map(([a, b], i) => a === 'pane' && b === 'read' ? i : -1).filter((i) => i >= 0);
    const firstPrompt = result.history.findIndex(([a, b]) => a === 'agent' && b === 'prompt');
    assert.ok(firstPrompt < 0 || firstPrompt > reads[3]);
    assert.equal(f.opened().paneId, f.successor.paneId);
  });
}

test('等满没点：两窗保留、不投递；点完原样重跑接着用同一个窗口，首句只投一次', (t) => {
  const f = fixture(t, { source: 'claude' });
  const first = f.run([], { ...quick, FAKE_BLOCK_READS: 'forever' });
  assert.equal(first.status, 1, first.stdout);
  assert.match(first.stderr, /停在「信任此文件夹」超过/);
  assert.match(first.stderr, /原样重跑同一条交接命令/);
  assert.equal(did(first, 'agent', 'prompt').length, 0);
  assert.equal(did(first, 'pane', 'close').length, 0);
  assert.equal(f.opened().paneId, f.successor.paneId);
  assert.equal(f.opened().touched, true);
  running(f);

  const second = f.run([], { ...quick, FAKE_LEFTOVER: '1' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(did(second, 'pane', 'split').length, 0);
  assert.equal(did(second, 'agent', 'start').length, 0);
  assert.equal(delivered(second).length, 1);
});

test('非信任类提示只等不点', (t) => {
  const f = fixture(t, { source: 'claude' });
  const result = f.run([], { ...quick, FAKE_BLOCK_READS: 'forever', FAKE_PROMPT: 'Select login method:\n❯ 1. Claude account' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /停在「登录」/);
  assert.equal(did(result, 'agent', 'prompt').length, 0);
});

test('Claude、Kimi 补投：resume 认本次留下的窗，各项核不过都不投、不关', (t) => {
  for (const kind of ['claude', 'kimi']) {
    const f = fixture(t, { source: kind });
    assert.equal(f.run([], { ...quick, FAKE_BLOCK_READS: 'forever' }).status, 1);
    const argv = kind === 'kimi' ? '--model fixture' : '--effort medium';
    if (f.opened().launchArgs.length) assert.equal(f.opened().launchArgs.join(' '), argv);
    const resume = ['resume', '--to-pane', f.successor.paneId, '--to-terminal', f.successor.terminalId];
    // 没对话过的正面证据：Claude 是按进程号的会话登记，Kimi 是只有开场记录的会话文件。
    if (kind === 'claude') running(f);
    else fs.writeFileSync(putTranscript(f.homes, kind, f.opened().account, f.successor.sessionId, ''), '{"type":"metadata"}\n');
    for (const [env, reason] of [
      [{ FAKE_DRAFT: '半句话' }, /输入框有草稿|输入框无法核实/],
      ...(f.opened().launchArgs.length ? [[{ FAKE_ARGV: '--effort low' }, /模型或档位核不上/]] : []),
    ]) {
      const refused = f.run(resume, { ...quick, FAKE_LEFTOVER: '1', FAKE_ARGV: argv, ...env });
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, reason);
      assert.equal(did(refused, 'agent', 'prompt').filter((a) => a[3].startsWith('【')).length, 0);
      assert.equal(did(refused, 'pane', 'close').length, 0);
    }
    const wrong = f.run(['resume', '--to-pane', f.successor.paneId, '--to-terminal', 'term-else'], { ...quick, FAKE_LEFTOVER: '1' });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /无法核验/);

    const preview = f.run([...resume, '--dry-run'], { ...quick, FAKE_LEFTOVER: '1', FAKE_DRAFT: '半句话' });
    assert.match(JSON.parse(preview.stdout).reuseProblem, /输入框有草稿/);

    // 客户端退了只剩命令行：不往里投
    const left = f.run(resume, { ...quick, FAKE_LEFTOVER: 'shell' });
    assert.equal(left.status, 1);
    assert.match(left.stderr, /无法核验/);
    assert.equal(did(left, 'agent', 'prompt').length, 0);

    // 用户已经在续窗里说过话。
    const log = putTranscript(f.homes, kind, f.opened().account, f.successor.sessionId, '');
    fs.writeFileSync(log, JSON.stringify(kind === 'claude' ? { type: 'user', message: { role: 'user', content: '先看看这个' } }
      : { type: 'turn.prompt', trigger: 'normal', origin: { kind: 'user' }, agentId: 'main', input: [{ type: 'text', text: '先看看这个' }] }) + '\n');
    const used = f.run(resume, { ...quick, FAKE_LEFTOVER: '1', FAKE_ARGV: argv });
    assert.equal(used.status, 1);
    assert.match(used.stderr, /已经对话过/);
    fs.writeFileSync(log, kind === 'claude' ? '' : '{"type":"metadata"}\n');
    if (kind === 'claude') fs.rmSync(log);

    const ok = f.run(resume, { ...quick, FAKE_LEFTOVER: '1', FAKE_ARGV: argv });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(delivered(ok).length, 1);
  }
});

test('开窗前避开活着的同名会话；--name 点了被占的名字就不开窗', (t) => {
  const f = fixture(t, { source: 'claude' });
  fs.writeFileSync(path.join(f.dir, '.claude', 'sessions', `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: 'someone-else', name: '续2·原窗口', nameSource: 'user' }));
  assert.equal(JSON.parse(f.run(['--dry-run']).stdout).name, '续3·原窗口');
  const named = f.run(['--name', '续2·原窗口']);
  assert.equal(named.status, 2, named.stderr);
  assert.match(named.stderr, /已被另一个窗口占用/);
  assert.equal(did(named, 'pane', 'split').length, 0);
});

test('首句投出去之前失败的空 Claude 续窗自己收掉', (t) => {
  const f = fixture(t, { source: 'claude' });
  running(f, { name: '别的名字', nameSource: 'collision' });
  const result = f.run([], { FAKE_BAD_NAME: '1' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /空白，已清理/);
  assert.equal(did(result, 'pane', 'close').length, 1);
  assert.equal(delivered(result).length, 0);
  assert.equal(f.opened(), null);
});

const said = (f, text) => fs.writeFileSync(putTranscript(f.homes, 'claude', f.opened().account, f.successor.sessionId, ''),
  JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');

test('超时后重跑、用户还停在续窗上点提示：等过提示的窗不因焦点拒投', (t) => {
  const f = fixture(t, { source: 'claude' });
  assert.equal(f.run([], { ...quick, FAKE_BLOCK_READS: 'forever' }).status, 1);
  running(f);
  const again = f.run([], { ...quick, FAKE_LEFTOVER: '1', FAKE_FOCUSED: '1' });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(delivered(again).length, 1);
});

test('首句投过后重跑：正文里的提示字样不当启动提示，直接核回执', (t) => {
  const f = fixture(t, { source: 'claude' });
  assert.equal(f.run([], { FAKE_BLOCK: '1' }).status, 1);
  assert.equal(f.opened().sent, true);
  running(f);
  said(f, f.opened().text);
  const again = f.run([], { ...quick, FAKE_LEFTOVER: '1', FAKE_TAB_NAMED: '1', FAKE_ECHO: '1' });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(did(again, 'notification', 'show').length, 0);
  assert.equal(delivered(again).length, 0);
});

test('续窗里已经对话过：屏上的提示字样不认，不等不通知', (t) => {
  const f = fixture(t, { source: 'claude' });
  assert.equal(f.run([], { ...quick, FAKE_BLOCK_READS: 'forever' }).status, 1);
  running(f);
  said(f, '启动时的 Trust this folder? 和 No, exit 是什么');
  const again = f.run([], { ...quick, FAKE_LEFTOVER: '1', FAKE_ECHO: '1' });
  assert.equal(again.status, 1, again.stdout);
  assert.match(again.stderr, /已经对话过/);
  assert.equal(did(again, 'notification', 'show').length, 0);
});

test('换了交接文件不接着用上次的窗；上次投过首句的报出面板', (t) => {
  const next = (f) => {
    const file = path.join(f.dir, 'handoff-2.md');
    fs.writeFileSync(file, '# Another handoff\n建议思考程度：`medium`\n');
    return file;
  };
  const unsent = fixture(t, { source: 'claude' });
  assert.equal(unsent.run([], { ...quick, FAKE_BLOCK_READS: 'forever' }).status, 1);
  const preview = unsent.run(['--dry-run'], { FAKE_LEFTOVER: '1', FAKE_HANDOFF: next(unsent) });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).reuse, null);

  const sent = fixture(t, { source: 'claude' });
  assert.equal(sent.run([], { FAKE_BLOCK: '1' }).status, 1);
  const refused = sent.run([], { ...quick, FAKE_LEFTOVER: '1', FAKE_HANDOFF: next(sent) });
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /面板 w1:p3）已经投过另一份交接的首句/);
  assert.equal(did(refused, 'pane', 'split').length, 0);
  assert.equal(delivered(refused).length, 0);
});

// ---- 交接的收场 ----
const told = (f) => {
  const folder = path.join(f.dir, 'store', '.window-notices');
  try { return fs.readdirSync(folder).map((name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'))); } catch { return []; }
};
test('待接的请求：续窗还在就不许重复交接，能撤回；撤回以后重新交接会另开新窗', (t) => {
  const f = fixture(t, { source: 'claude' });
  assert.equal(f.run().status, 0);
  assert.ok(fs.existsSync(reviewFor(f)));
  const again = f.run([], { FAKE_LEFTOVER: '1' });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /正等它接手.*withdraw/);
  assert.equal(did(again, 'pane', 'split').length, 0);

  const back = f.run(['withdraw'], { FAKE_LEFTOVER: '1' });
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual([JSON.parse(back.stdout).state, JSON.parse(back.stdout).successor], ['withdrawn', f.successor.paneId]);
  assert.equal(did(back, 'pane', 'close').length, 0, '不自动关续窗');
  assert.equal(fs.existsSync(reviewFor(f)), false);
  const preview = f.run(['--dry-run'], { FAKE_LEFTOVER: '1' });
  assert.equal(JSON.parse(preview.stdout).reuse, null);
  assert.equal(JSON.parse(f.run(['withdraw']).stdout).state, 'none');
});

test('续窗没接手就没了：原样重跑就能重新交接，不用手工清', (t) => {
  const f = fixture(t, { source: 'claude' });
  assert.equal(f.run().status, 0);
  const before = JSON.parse(fs.readFileSync(reviewFor(f), 'utf8')).startedAt;
  const again = f.run(); // 假环境每次从头开始，上一个续窗已经不在
  assert.equal(again.status, 0, again.stderr);
  assert.equal(did(again, 'pane', 'split').length, 1);
  assert.notEqual(JSON.parse(fs.readFileSync(reviewFor(f), 'utf8')).startedAt, before);
});

test('面板号换了主人：以前那个窗口的登记不挡新窗口交接，也不挡撤回，归档以后按编号还查得到', (t) => {
  const f = fixture(t, { source: 'claude', target: 'claude' }), folder = path.dirname(linkFor(f));
  const gone = { ...f.local, sessionId: 'someone-before', terminalId: 'term-before' }, heir = { ...f.parent, paneId: 'w1:p7', tabId: f.local.tabId, client: 'claude', sessionId: 'heir' };
  fs.mkdirSync(folder, { recursive: true });
  const leave = (part, data) => fs.writeFileSync(linkFor(f) + part, JSON.stringify(data));
  leave('', { version: 1, from: gone, to: heir, role: 'ordinary', handoff: 'C:/x.md', closes: true });
  leave('.review', { from: gone, to: heir, handoff: 'C:/x.md' });
  const seen = f.run(['--dry-run']);
  assert.equal(seen.status, 0, seen.stderr);
  assert.equal(JSON.parse(fs.readFileSync(linkFor(f))).from.sessionId, gone.sessionId, '预演不动登记');
  const withdrawn = f.run(['withdraw']);
  assert.equal(withdrawn.status, 0, withdrawn.stderr);
  assert.equal(JSON.parse(withdrawn.stdout).state, 'none');
  assert.equal(fs.existsSync(linkFor(f)), false);
  // 又留一份在原位，直接交接
  leave('', { version: 1, from: gone, to: heir, role: 'ordinary', handoff: 'C:/x.md', closes: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(reviewFor(f))).from.sessionId, f.local.sessionId);
  assert.equal(fs.readdirSync(path.join(folder, 'archive')).length, 2);
});

test('续窗分到用过的面板号：以前那个会话的身份登记不算数，换成续窗自己的', (t) => {
  const f = fixture(t, { source: 'claude', target: 'claude', mainRole: true });
  const file = path.join(f.dir, 'store', '.dispatch-identity', encodeURIComponent(f.successor.paneId) + '.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, role: 'child', window: { ...f.successor, sessionId: 'someone-before' }, parent: f.parent, task: 'C:/x.md', token: 'old' }));
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const now = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([now.role, now.window.sessionId, now.token], ['main', f.successor.sessionId, undefined]);
});

test('续窗接手以后又没了：先提示撤登记，撤的时候把后台任务转回来；还在的撤不回', (t) => {
  const f = fixture(t, { source: 'claude' });
  const link = () => { fs.mkdirSync(path.dirname(linkFor(f)), { recursive: true });
    fs.writeFileSync(linkFor(f), JSON.stringify({ version: 1, from: f.local, to: f.successor, role: 'ordinary', handoff: 'x', closes: true, acceptance: { offer: 'x' } })); };
  link();
  const live = f.run(['withdraw'], { FAKE_LEFTOVER: '1' });
  assert.equal(live.status, 3);
  assert.match(live.stderr, /已经接手，撤不回/);
  const blocked = f.run();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /接手以后已经不在了.*withdraw/);
  const back = f.run(['withdraw']);
  assert.equal(back.status, 0, back.stderr);
  assert.equal(JSON.parse(back.stdout).state, 'revoked');
  const [moved] = back.history.filter(([kind]) => kind === 'scheduler');
  assert.deepEqual([moved[moved.indexOf('--from') + 1], moved[moved.indexOf('--to') + 1]], [f.successor.sessionId, f.local.sessionId]);
  assert.equal(fs.existsSync(linkFor(f)), false);
});

test('没交接成、两窗都留着：记进告知；之后交接成了就撤掉。空窗自己收掉的不记', (t) => {
  const f = fixture(t, { source: 'claude' });
  assert.equal(f.run([], { ...quick, FAKE_BLOCK_READS: 'forever' }).status, 1);
  assert.deepEqual(told(f).map((x) => x.kind).sort(), ['handoff-failed', 'startup']);
  assert.match(told(f).find((x) => x.kind === 'handoff-failed').text, /w1:p1.*w1:p3.*两个窗口都留着/);
  running(f);
  assert.equal(f.run([], { ...quick, FAKE_LEFTOVER: '1' }).status, 0);
  assert.deepEqual(told(f), []);
  const g = fixture(t, { source: 'claude' });
  running(g, { name: '别的名字', nameSource: 'collision' });
  assert.equal(g.run([], { FAKE_BAD_NAME: '1' }).status, 1);
  assert.deepEqual(told(g), []);
});

test('Herdr 重启后终端号变了，按会话认得上次留下的续窗', (t) => {
  const f = fixture(t, { source: 'claude' });
  assert.equal(f.run([], { FAKE_BLOCK: '1' }).status, 1);
  assert.equal(f.opened().sessionId, f.successor.sessionId);
  const folder = path.join(f.dir, 'store', '.handoff-links', 'splits');
  const from = path.join(folder, encodeURIComponent(f.local.sessionId + '@' + f.local.terminalId)), [name] = fs.readdirSync(from);
  // 登记时两边都是旧终端号，现在的是重启后的
  const entry = JSON.parse(fs.readFileSync(path.join(from, name), 'utf8'));
  const old = path.join(folder, encodeURIComponent(f.local.sessionId + '@before-restart'));
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, encodeURIComponent(entry.paneId + '@before') + '.json'), JSON.stringify({ ...entry, terminalId: 'before' }));
  fs.rmSync(from, { recursive: true });
  running(f);
  // 4300 是以前写死在假进程表里的号：本进程正好分到它时也得过
  for (const FAKE_PID of ['', '4300']) {
    const preview = f.run(['--dry-run'], { FAKE_LEFTOVER: '1', FAKE_PID });
    assert.equal(preview.status, 0, preview.stderr);
    assert.deepEqual([JSON.parse(preview.stdout).reuse, JSON.parse(preview.stdout).oldPane], [f.successor.paneId, 'ok']);
  }
});

test('owed 列出还欠着没移交的后台任务，后台任务里也能查', (t) => {
  const f = fixture(t, { source: 'claude' });
  fs.mkdirSync(path.dirname(linkFor(f)), { recursive: true });
  fs.writeFileSync(linkFor(f) + '.transfer', JSON.stringify({ offer: 'x', ids: ['t1'], owed: true, from: f.local.sessionId, to: f.successor, name: '续2·原窗口', at: 1000 }));
  const seen = f.run(['owed'], { AGENT_TASK_ID: 'task' });
  assert.equal(seen.status, 0, seen.stderr);
  assert.deepEqual(JSON.parse(seen.stdout), [{ pane: f.local.paneId, from: f.local.sessionId, to: f.successor.paneId, session: f.successor.sessionId, name: '续2·原窗口', tasks: ['t1'], since: '1970-01-01T00:00:01.000Z' }]);
});

test('客户端没起来的空终端：原样重跑直接在里面起，不另开；里面打了半句话的才另开', (t) => {
  for (const draft of ['', ' git status']) {
    const f = fixture(t, { source: 'claude' });
    const first = f.run([], { ...quick, FAKE_OCCUPIED: '1' });
    assert.equal(did(first, 'agent', 'start').length, 0);
    assert.equal(first.status, 1, first.stdout);
    assert.equal(did(first, 'pane', 'close').length, 0);
    assert.equal(f.opened().paneId, f.successor.paneId);

    const second = f.run([], { ...quick, FAKE_LEFTOVER: 'bare', FAKE_BARE: '1', FAKE_DRAFT: draft });
    assert.equal(did(second, 'pane', 'split').length, draft ? 1 : 0, second.stderr);
    if (draft) continue;
    assert.equal(second.status, 0, second.stderr);
    assert.equal(did(second, 'agent', 'start').length, 1);
    assert.equal(delivered(second).length, 1);
  }
});

test('启动请求丢回执，重跑看到空终端也不重复启动、不另开、不收窗', t => {
  const f = fixture(t, { source: 'claude' });
  const first = f.run([], { ...quick, FAKE_START_FAIL: '1' });
  assert.equal(did(first, 'agent', 'start').length, 1);
  assert.equal(f.opened().startRequested, true);
  const second = f.run([], { ...quick, FAKE_LEFTOVER: 'bare', FAKE_BARE: '1' });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /已发过启动请求/);
  for (const [area, op] of [['pane', 'split'], ['pane', 'close'], ['agent', 'start']])
    assert.equal(did(second, area, op).length, 0);
});
