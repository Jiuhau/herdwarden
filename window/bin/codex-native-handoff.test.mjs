import '../test/guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadedCodexThread, displayEndpointBatch, codexDisplayStatus, codexHandoffReceipt, hasExactCodexInput, nativeCodexStartupComplete, sharedCodexTuiMatches, submitSharedCodexHandoff, verifiedSharedCodexDisplayEndpoint } from './codex-native-handoff.mjs';
import { SETTINGS } from '../lib/settings.mjs';

const window = { client: 'codex', sessionId: 'fixture-session', paneId: 'w1:p1' };
const prompt = '只做启动命名。';
const started = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1', root_turn_id: 'turn-1' } };
const complete = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', root_turn_id: 'turn-1', last_agent_message: '命名完成' } };
const input = text => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-native-handoff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  const write = (...rows) => fs.writeFileSync(file, lines(rows));
  const append = (...rows) => fs.appendFileSync(file, lines(rows));
  const cursor = () => {
    const stat = fs.statSync(file, { bigint: true });
    return { file, identity: `${stat.dev}/${stat.ino}`, offset: Number(stat.size) };
  };
  return { write, append, cursor };
}

test('a completed exact naming turn proves native startup, not a quoted prompt or an unfinished turn', t => {
  const f = fixture(t);
  const check = () => nativeCodexStartupComplete(window, prompt, { cursor: f.cursor() });
  f.write({ type: 'session_meta', payload: { id: window.sessionId } }, started, input('入口指令'), input(prompt), complete);
  assert.equal(check(), true);
  f.write(started, input(prompt));
  assert.equal(check(), false);
  f.write(started, input('别的任务'), { ...complete, payload: { ...complete.payload, last_agent_message: prompt } });
  assert.equal(check(), false);
  f.write(started, input(prompt), { ...complete, payload: { ...complete.payload, error: { message: 'failed' } } });
  assert.equal(check(), false);
  f.write(started, input(prompt), complete, input('用户随后提交的任务'));
  assert.equal(check(), false);
  f.write({ type:'session_meta', payload: { id:'different-session' } }, started, input(prompt), complete);
  assert.equal(check(), false);
});

test('handoff receipt must be new, exact native user input, not the assistant quoting it', t => {
  const f = fixture(t), handoff = '【自动交接】\n读交接文件';
  f.write(input(handoff), complete);
  const cursor = f.cursor();
  assert.equal(hasExactCodexInput(cursor, handoff), false);
  f.append({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: handoff }] } });
  assert.equal(hasExactCodexInput(cursor, handoff), false);
  f.append(input(handoff + '（其他内容）'));
  assert.equal(hasExactCodexInput(cursor, handoff), false);
  f.append(input(handoff));
  assert.equal(hasExactCodexInput(cursor, handoff), true);
});

test('shared Codex readiness proves the registered server and unique interactive TUI are siblings of the exact pane wrapper', () => {
  const record = { paneId: window.paneId, cwd: 'X:/scratch', serverPid: 12, endpoint: 'ws://127.0.0.1:12345', serverStartTime: '2026-12-19T09:39:41.087Z' };
  const wrapper = { ProcessId: 11, ParentProcessId: 10, Name: 'node.exe', CreationDate:'2026-12-19T09:39:40Z', CommandLine: 'node ' + SETTINGS.codexShared.wrapper };
  const server = { ProcessId: 12, ParentProcessId: 11, Name: 'codex.exe', CreationDate: '2026-12-19T17:39:41.087+08:00', CommandLine: 'codex.exe app-server --listen ws://127.0.0.1:12345' };
  const tui = { ProcessId: 13, ParentProcessId: 11, Name: 'codex.exe', CreationDate:'2026-12-19T09:39:42Z', CommandLine: 'codex.exe --remote ws://127.0.0.1:12345' };
  const check = (processes, value = record) => sharedCodexTuiMatches({ window, cwd: 'X:\\scratch', shellPid: 10, record: value, processes });
  assert.equal(check([wrapper, server, tui]), true);
  assert.equal(check([wrapper, server]), false);
  assert.equal(check([wrapper, server, { ...tui, ParentProcessId: 99 }]), false);
  assert.equal(check([wrapper, server, { ...tui, CommandLine: 'codex.exe --remote ws://127.0.0.1:33333' }]), false);
  assert.equal(check([wrapper, server, tui], { ...record, paneId: 'w1:p2' }), false);
  assert.equal(check([wrapper, server, tui], { ...record, serverStartTime: '2026-12-18T09:39:41Z' }), false);
  assert.equal(check([wrapper, server, tui, { ...tui, ProcessId: 14 }]), false);
  const detached={...server,ParentProcessId:99};
  assert.equal(check([wrapper,detached,tui],{...record,wrapperPid:11}),true);
  assert.equal(check([wrapper,detached,tui]),false);
  assert.equal(check([wrapper,detached,tui],{...record,wrapperPid:88}),false);
  assert.equal(check([wrapper,detached,{...tui,CreationDate:'2026-12-19T09:39:39Z'}],{...record,wrapperPid:11}),false);
  assert.equal(check([wrapper,{...detached,CommandLine:'codex.exe app-server --listen ws://127.0.0.1:5555'},tui],{...record,wrapperPid:11}),false);
});

test('shared Codex submits one native turn to its verified idle thread and refuses a busy thread', async () => {
  for (const busy of [false, true]) {
    const asks = [];
    let closed = false, submitted = false;
    const thread = { id: window.sessionId, status: {type: busy ? 'active' : 'idle'}, turns:[{id:'naming',status:'completed'}] };
    const rpc = { async connect(){}, async initialize(){}, close(){closed=true;}, async request(method,params){
      asks.push([method,params]);
      if(method==='thread/loaded/list')return {data:[window.sessionId]};
      if(method==='turn/start'){submitted=true;return {turn:{id:'handoff'}};}
      return {thread};
    }};
    const run = submitSharedCodexHandoff(window,prompt,'【自动交接】正文',{ready:()=>true,endpointFor:()=>({token:'fixture'}),
      cursorFor:()=>({offset:1}),receipt:()=>submitted,createClient:async()=>rpc});
    if(busy) await assert.rejects(run,/正在运行/);
    else await run;
    const sends=asks.filter(([method])=>method==='turn/start');
    assert.equal(sends.length,busy?0:1);
    if(!busy) assert.deepEqual(sends[0][1],{threadId:window.sessionId,input:[{type:'text',text:'【自动交接】正文',text_elements:[]}]});
    assert.equal(closed,true);
  }
});

test('multiple loaded threads require the exact uniquely active native caller', async () => {
  const statuses = {one:'active', two:'idle'};
  const rpc = {request:async (method,args)=>method==='thread/loaded/list'
    ? {data:Object.keys(statuses)} : {thread:{id:args.threadId,status:{type:statuses[args.threadId]}}}};
  assert.equal((await loadedCodexThread(rpc,'one','active')).id,'one');
  assert.equal(await loadedCodexThread(rpc,'two','active'),null);
  assert.equal(await loadedCodexThread(rpc,'foreign','active'),null);
  statuses.two='active';
  assert.equal(await loadedCodexThread(rpc,'one','active'),null);
  statuses.two=statuses.one='idle';
  assert.equal(await loadedCodexThread(rpc,'one','active'),null);
  assert.equal((await loadedCodexThread(rpc,'two','idle')).id,'two');
});

test('read-only Codex display status uses the exact loaded thread even with other active threads', async () => {
  const pane={pane_id:window.paneId,tab_id:'w1:t1',workspace_id:'w1',terminal_id:'term1',agent:'codex',agent_status:'unknown',
    agent_session:{agent:'codex',kind:'id',source:'herdr:codex',value:window.sessionId}};
  let status, loaded=true, replaced=false, endpoint=true, mismatch=false, failed=false;
  let connected=0, closed=0;
  const options={wait:async()=>{},endpointFor:async w=>{
    assert.equal(w.sessionId,window.sessionId);
    return endpoint?{token:'fixture'}:null;
  },herdr:(command,op,paneId)=>{
    assert.deepEqual([command,op,paneId],['pane','get',pane.pane_id]);
    return {result:{pane:replaced?{...pane,terminal_id:'term2'}:pane}};
  },createClient:async()=>({connect:async()=>{connected++;},initialize:async()=>{},close:()=>{closed++;},
    request:async(method,params)=>{
      if(failed) throw Error('endpoint unavailable');
      if(method==='thread/loaded/list') return {data:loaded?[window.sessionId,'other-active-thread']:['other-active-thread']};
      const thread={id:mismatch?'other-active-thread':window.sessionId,status};
      if(method==='thread/list'){
        assert.deepEqual(params,{includedThreadIds:[window.sessionId],useStateDbOnly:true});
        return {data:[thread]};
      }
      assert.equal(method,'thread/read');
      assert.deepEqual(params,{threadId:window.sessionId,includeTurns:false});
      return {thread};
    }})};
  for(const [value,expected] of [[{type:'idle'},'idle'],[{type:'active',activeFlags:[]},'working'],
    [{type:'active',activeFlags:['waitingOnApproval']},'blocked'],[{type:'active',activeFlags:['waitingOnUserInput']},'blocked'],
    [{type:'notLoaded'},'unknown'],[{type:'active'},'unknown']]){
    status=value;
    assert.equal(await codexDisplayStatus(pane,options),expected);
  }
  status={type:'idle'};
  loaded=false;assert.equal(await codexDisplayStatus(pane,options),'unknown');loaded=true;
  mismatch=true;assert.equal(await codexDisplayStatus(pane,options),'unknown');mismatch=false;
  replaced=true;assert.equal(await codexDisplayStatus(pane,options),'unknown');replaced=false;
  failed=true;assert.equal(await codexDisplayStatus(pane,options),'unknown');failed=false;
  endpoint=false;assert.equal(await codexDisplayStatus(pane,options),'unknown');
  assert.equal(await codexDisplayStatus({...pane,agent_session:null},options),'unknown');
  assert.equal(await codexDisplayStatus({...pane,agent_status:'working'},options),'working');
  assert.equal(connected,15);
  assert.equal(closed,connected);
});

test('display verifies the exact shared TUI even when Herdr omits the foreground or shows a running tool', {skip:process.platform!=='win32'}, async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-display-endpoint-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const pane={pane_id:window.paneId,tab_id:'w1:t1',workspace_id:'w1',terminal_id:'term1',cwd:'X:/scratch',agent:'codex',agent_status:'unknown',
    agent_session:{agent:'codex',kind:'id',source:'herdr:codex',value:window.sessionId}};
  const record={paneId:pane.pane_id,cwd:pane.cwd,serverPid:12,endpoint:'ws://127.0.0.1:12345',token:'fixture',serverStartTime:'2026-12-19T09:39:41Z'};
  fs.writeFileSync(path.join(dir,'w1_p1.json'),JSON.stringify(record));
  const rows=[{ProcessId:11,ParentProcessId:10,Name:'node.exe',CreationDate:'2026-12-19T09:39:40Z',CommandLine:'node ' + SETTINGS.codexShared.wrapper},
    {ProcessId:12,ParentProcessId:11,Name:'codex.exe',CreationDate:record.serverStartTime,CommandLine:'codex.exe app-server --listen '+record.endpoint},
    {ProcessId:13,ParentProcessId:11,Name:'codex.exe',CreationDate:'2026-12-19T09:39:42Z',CommandLine:'codex.exe --remote '+record.endpoint}];
  let foreground=[], processes=rows, livePane=pane, status={type:'active',activeFlags:[]};
  const herdr=(cmd,op)=>({result:op==='process-info'?{process_info:{pane_id:pane.pane_id,shell_pid:10,foreground_processes:foreground}}:{pane:livePane}});
  const calls=[];
  const batch=displayEndpointBatch(async (program,args)=>{
    calls.push(args.at(-1));
    return {stdout:JSON.stringify(rows)};
  });
  const second={...pane,pane_id:'w1:p2'};
  fs.writeFileSync(path.join(dir,'w1_p2.json'),JSON.stringify({...record,paneId:second.pane_id,serverPid:22}));
  const other=(cmd,op)=>({result:op==='process-info'?{process_info:{pane_id:second.pane_id,shell_pid:20}}:{pane:second}});
  const env={CODEX_SHARED_ENDPOINTS_DIR:dir};
  const [first,missing]=await Promise.all([batch({...window,tabId:pane.tab_id,terminalId:'term1',workspaceId:'w1'},{herdr,env}),
    batch({...window,paneId:second.pane_id,tabId:pane.tab_id,terminalId:'term1',workspaceId:'w1'},{herdr:other,env})]);
  assert.equal(first?.serverPid,12);
  assert.equal(missing,null);
  assert.equal(calls.length,1);
  assert.match(calls[0],/ParentProcessId=10.*ProcessId=12.*ParentProcessId=20.*ProcessId=22/);
  let stalled=false;
  const options={herdr,env:{CODEX_SHARED_ENDPOINTS_DIR:dir},wait:async()=>{},endpointFor:(w,o)=>verifiedSharedCodexDisplayEndpoint(w,{...o,runProcesses:async()=>{
    if(stalled){stalled=false;throw Error('CIM timeout');}
    return {stdout:JSON.stringify(processes)};
  }}),
    createClient:async()=>({connect:async()=>{},initialize:async()=>{},close(){},request:async(method)=>method==='thread/loaded/list'?{data:[window.sessionId]}:{thread:{id:window.sessionId,status}}})};
  for(const foregroundSample of [[],[{pid:99,name:'tool.exe'}],[{pid:10,name:'pwsh.exe'}]]){
    foreground=foregroundSample;
    for(const [s,expected] of [[{type:'active',activeFlags:[]},'working'],[{type:'active',activeFlags:['waitingOnApproval']},'blocked'],[{type:'idle'},'idle']]){
      status=s;
      assert.equal(await codexDisplayStatus(pane,options),expected);
    }
  }
  stalled=true;status={type:'active',activeFlags:[]};
  assert.equal(await codexDisplayStatus(pane,options),'working');
  processes=[...rows.slice(0,2),{...rows[2],CommandLine:'codex.exe --remote ws://127.0.0.1:9999'}];
  assert.equal(await codexDisplayStatus(pane,options),'unknown');
  processes=rows;livePane={...pane,terminal_id:'replacement'};
  assert.equal(await codexDisplayStatus(pane,options),'unknown');
});

test('medium-integrity display proves old and detached elevated Codex over the actual TCP pair, never for interactive control', {skip:process.platform!=='win32'},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-display-tcp-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const pane={pane_id:window.paneId,tab_id:'w1:t1',workspace_id:'w1',terminal_id:'term1',cwd:'X:/scratch',agent:'codex',agent_status:'unknown',
    agent_session:{agent:'codex',kind:'id',source:'herdr:codex',value:window.sessionId}};
  const record={paneId:pane.pane_id,cwd:pane.cwd,serverPid:12,endpoint:'ws://127.0.0.1:12345',token:'fixture',serverStartTime:'2026-12-19T09:39:41Z'};
  const wrapper={ProcessId:11,ParentProcessId:10,Name:'node.exe',CreationDate:'2026-12-19T09:39:40Z',CommandLine:null};
  const server={ProcessId:12,ParentProcessId:11,Name:'codex.exe',CreationDate:record.serverStartTime,CommandLine:null};
  const tui={ProcessId:13,ParentProcessId:11,Name:'codex.exe',CreationDate:'2026-12-19T09:39:42Z',CommandLine:null};
  const socketRows=['TCP 127.0.0.1:12345 0.0.0.0:0 LISTENING 12','TCP 127.0.0.1:5555 127.0.0.1:12345 ESTABLISHED 13',
    'TCP 127.0.0.1:12345 127.0.0.1:5555 ESTABLISHED 12'];
  let processes,tcp,status={type:'active',activeFlags:[]},saved;
  const herdr=(cmd,op)=>({result:op==='process-info'?{process_info:{pane_id:pane.pane_id,shell_pid:10,foreground_processes:[{pid:10}]}}:{pane}});
  const options={herdr,env:{CODEX_SHARED_ENDPOINTS_DIR:dir},wait:async()=>{},endpointFor:(w,o)=>verifiedSharedCodexDisplayEndpoint(w,{...o,runProcesses:async()=>({stdout:JSON.stringify(processes)}),runTcp:async()=>({stdout:tcp.join('\n')})}),
    createClient:async()=>({connect:async()=>{},initialize:async()=>{},close(){},request:async(method)=>method==='thread/loaded/list'?{data:[window.sessionId]}:{thread:{id:window.sessionId,status}}})};
  for(const detached of [false,true]){
    saved=detached?{...record,wrapperPid:11}:record;
    fs.writeFileSync(path.join(dir,'w1_p1.json'),JSON.stringify(saved));
    processes=[wrapper,detached?{...server,ParentProcessId:97}:server,tui];tcp=socketRows;
    assert.equal(sharedCodexTuiMatches({window,cwd:pane.cwd,shellPid:10,record:saved,processes}),false);
    for(const [s,expected] of [[{type:'active',activeFlags:[]},'working'],[{type:'active',activeFlags:['waitingOnApproval']},'blocked'],[{type:'idle'},'idle']]){
      status=s;assert.equal(await codexDisplayStatus(pane,options),expected);
    }
    tcp=socketRows.slice(0,2);assert.equal(await codexDisplayStatus(pane,options),'unknown');
    tcp=[socketRows[0],socketRows[1].replace(/13$/,'90'),socketRows[2]];assert.equal(await codexDisplayStatus(pane,options),'unknown');
    tcp=socketRows;processes=[...processes.slice(0,2),{...tui,CommandLine:'codex.exe --remote ws://127.0.0.1:9999'}];
    assert.equal(await codexDisplayStatus(pane,options),'unknown');
  }
});

test('a just-starting thread and a slow or busy native read recover without publishing unknown',async()=>{
  const pane={pane_id:window.paneId,tab_id:'w1:t1',workspace_id:'w1',terminal_id:'term1',agent:'codex',agent_status:'unknown',
    agent_session:{agent:'codex',kind:'id',source:'herdr:codex',value:window.sessionId}};
  let attempt=0, closed=0;
  const calls=[];
  const options={wait:async()=>{},endpointFor:async()=>({token:'fixture'}),herdr:()=>({result:{pane}}),createClient:async()=>{
    const current=++attempt;
    return {connect:async()=>{},initialize:async()=>{if(current===1)await new Promise(resolve=>setTimeout(resolve,1100));},close:()=>{closed++;},
      request:async(method,params)=>{
        calls.push([current,method]);
        if(method==='thread/loaded/list')return {data:current===1?[]:[window.sessionId]};
        if(method==='thread/read')throw Error('rollout busy');
        assert.deepEqual([method,params],['thread/list',{includedThreadIds:[window.sessionId],useStateDbOnly:true}]);
        return {data:[{id:window.sessionId,status:{type:'active',activeFlags:['waitingOnApproval']}}]};
      }};
  }};
  assert.equal(await codexDisplayStatus(pane,options),'blocked');
  assert.deepEqual(calls,[[1,'thread/loaded/list'],[2,'thread/loaded/list'],[2,'thread/read'],[2,'thread/list']]);
  assert.equal(closed,2);
});

test('require the matching tasks call and exact native tool output after submission', t=>{
  const f=fixture(t), expected={from:'w1:p2',pane:'w1:p3',sessionId:'s',body:'中文\n下一行'};
  const result={handoff:expected,tasks:[]};
  const call={type:'response_item',payload:{type:'custom_tool_call',input:'text(await tools.mcp__agent_tasks__tasks({}))',call_id:'id'}};
  const reply=(id,text)=>({type:'response_item',payload:{type:'custom_tool_call_output',call_id:id,output:[{type:'input_text',text}]}});
  f.write(input(prompt),call,reply('id',JSON.stringify(result)));
  const cursor=f.cursor();
  f.append(input(prompt),reply('id',JSON.stringify(result)),call,reply('other',JSON.stringify(result)));
  assert.equal(codexHandoffReceipt(cursor,prompt,expected),false);
  f.append(reply('id',JSON.stringify({content:[{text:JSON.stringify(result)}]})));
  assert.equal(codexHandoffReceipt(cursor,prompt,expected),true);
  assert.equal(codexHandoffReceipt(cursor,prompt,{...expected,body:'other'}),false);
});
