import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {controlTools,createControlHandlers,wakeReportOwner} from './dispatch-control.mjs';
import {launchTools} from './dispatch-launch.mjs';
import {manualTools} from './dispatch-manual.mjs';
import {compatTools,retiredCall} from './dispatch-retired.mjs';
import {createReportStore} from '../hooks/dispatch-reports.mjs';
import {userTurnText,hasReceipt} from './dispatch-native-evidence.mjs';
import {idleEditor,offersInterrupt,offersTerminalStop,emptyCodexComposer} from './dispatch-readiness.mjs';
import {openTasks,pendingEvents} from '../mcp/window-dispatch/events.mjs';
import {oldReport,oldTask} from '../test/old-child.mjs';

function rig(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-control-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const task=path.join(dir,'任务.md'), ledger=path.join(dir,'台账.md'), saved=path.join(dir,'reports');
  fs.writeFileSync(task,'ordinary task');
  const window=(n,role) => ({paneId:'w1:p'+n,workspaceId:'w1',tabId:'w1:t'+n,terminalId:'term'+n,sessionId:'fixture'+n,client:'codex',role,verified:true});
  const owner={...window(1,'main'),canDispatch:true}, child=window(2,'child'), stranger={...window(3,'main'),canDispatch:true};
  fs.writeFileSync(path.join(dir,'启动状态.json'),JSON.stringify({task,name:'fixture',pane:child.paneId,parent:owner,child,stage:'task-confirmed'}));
  const store=createReportStore({root:saved});
  const fake={actor:owner,live:'idle',sends:[]};
  const agent=()=>({pane_id:child.paneId,terminal_id:child.terminalId,tab_id:child.tabId,workspace_id:'w1',agent:'codex',
    agent_session:{kind:'id',source:'herdr:codex',agent:'codex',value:child.sessionId},
    agent_status:fake.live,interactive_ready:true,state_change_seq:3,completion_seq:2});
  const context=()=>({store,actor:fake.actor,probe:()=>'live',links:{follow:w=>w},
    herdr(what,command,p,...args) {
      if(what==='agent' && command==='get') return {result:{agent:agent()}};
      if(what==='agent' && command==='prompt') {fake.sends.push(args[0]);return {ok:true};}
      if(what==='notification') return {ok:true};
      throw Error('unexpected fixture operation '+what+' '+command);
    }});
  const {handlers}=createControlHandlers({context,taskPath:t=>t,readScreen:()=>fake.screen||'',independentStartup:()=>fake.startup||'unknown'});
  return {h:handlers,owner,child,stranger,task,ledger,saved,fake,store};
}
test('任务索引只重读变动的登记，增删和原地覆盖即时生效',t=>{
  const {task,owner,child,stranger,store}=rig(t);
  store.prepareReturn(task,owner,child);
  const root=path.join(path.dirname(task),'requests'), dir=path.join(root,'one'), file=path.join(dir,'request.json');
  fs.mkdirSync(root);
  const tasks=()=>openTasks(owner,{root,store});
  assert.deepEqual(tasks(),[]);
  fs.mkdirSync(dir);
  fs.writeFileSync(file,JSON.stringify({owner,task}));
  const read=t.mock.method(fs,'readFileSync');
  assert.deepEqual(tasks(),[task]);
  assert.deepEqual(tasks(),[task]);
  assert.equal(read.mock.calls.filter(c=>c.arguments[0]===file).length,1);
  fs.writeFileSync(file,JSON.stringify({owner:stranger,task}));
  assert.deepEqual(tasks(),[]);
  fs.writeFileSync(file,JSON.stringify({owner,task}));
  assert.deepEqual(tasks(),[task]);
  fs.unlinkSync(file);
  assert.deepEqual(tasks(),[]);
  fs.writeFileSync(file,JSON.stringify({owner,task}));
  assert.deepEqual(tasks(),[task]);
  fs.rmSync(dir,{recursive:true});
  assert.deepEqual(tasks(),[]);
});

test('unread results wake only the bound idle owner once, without taking its report', async t => {
  const {task,owner} = rig(t);
  const id='a'.repeat(64), event={type:'report',task,id};
  let unread=true, live=true, draft=false, busy=true, sent=0;
  const c={actor:owner, probe:()=>live?'live':'gone',
    store:{binding:()=>({task,returnReporter:owner}),ownerOf:()=>owner,list:()=>unread?[{id}]:[]},
    herdr:()=>({result:{agent:{pane_id:owner.paneId,workspace_id:owner.workspaceId,terminal_id:owner.terminalId,
      tab_id:owner.tabId,agent:'codex',agent_session:{kind:'id',agent:'codex',source:'herdr:codex',value:owner.sessionId},
      interactive_ready:true,agent_status:busy?'working':'idle'}}}),
    action:(group,cmd,pane,text)=>{assert.equal(pane,owner.paneId);assert.equal(cmd,'prompt');assert.match(text,/inbox/);sent++;}};
  const attempt=()=>wakeReportOwner(event,c,()=>draft?'› 我的草稿':'› Ask Codex to do anything');
  await attempt();busy=false;draft=true;await attempt();
  draft=false;live=false;await attempt();live=true;unread=false;await attempt();unread=true;
  assert.equal(sent,0);
  await Promise.all([attempt(),attempt()]);await attempt();
  assert.equal(sent,1);assert.equal(unread,true);
});

test('an opted-in independent main returns its own result without granting the launcher window controls',async t=>{
  const {h,task,fake,owner,child,stranger,store}=rig(t);
  const independent={...child,role:'main',canDispatch:true,registration:undefined,task:undefined};
  const result={request_id:'final-1',summary:'算术验收完成',body:'17＋25＝42。',disposition:'done'};
  fake.actor=independent;
  await assert.rejects(h.report(result),/独立窗/);
  store.prepareReturn(task,owner,independent);
  store.prepareReturn(task,owner,independent);
  assert.throws(()=>store.prepareReturn(task,stranger,independent));
  fake.actor=stranger;await assert.rejects(h.report(result),/独立窗/);
  fake.actor=independent;
  const saved=await h.report(result);
  assert.equal(saved.state,'saved');
  assert.equal((await h.report(result)).id,saved.id);
  fake.actor=owner;
  const reqRoot=path.join(path.dirname(task),'requests');
  fs.mkdirSync(path.join(reqRoot,'1'),{recursive:true});
  fs.writeFileSync(path.join(reqRoot,'1','request.json'),JSON.stringify({owner,task}));
  const tasks=()=>openTasks(owner,{root:reqRoot,store});
  assert.deepEqual(tasks(),[task]);
  const events=pendingEvents(owner,{tasks:tasks(),store,probe:()=>'live'});
  assert.equal(events.length,1);
  let reminders=0;
  const ctx={actor:owner,store,probe:()=>'live',
    herdr:()=>({result:{agent:{pane_id:owner.paneId,terminal_id:owner.terminalId,tab_id:owner.tabId,
      workspace_id:owner.workspaceId,agent:'codex',agent_session:{kind:'id',agent:'codex',source:'herdr:codex',value:owner.sessionId},
      agent_status:'done',interactive_ready:true}}}),action:()=>{reminders++;}};
  await wakeReportOwner(events[0],ctx,()=> '›');await wakeReportOwner(events[0],ctx,()=> '›');
  assert.equal(reminders,1);
  assert.equal((await h.status({task})).tasks[0].taken,false);
  await assert.rejects(h.send({task,request_id:'no-control',text:'test'}),/旧子窗派活已停用/);
  const {reports}=await h.reports({task});
  assert.equal(reports.length,1);assert.equal(reports[0].body,result.body);
  assert.equal((await h.reports({})).reports.length,0);
  assert.equal((await h.status({task})).tasks[0].taken,true);
  assert.deepEqual(tasks(),[]);
});

test('authorized independent start is exact, only before a user turn, and only once',async t=>{
  const {task,h,owner,child,store,fake}=rig(t);
  store.prepareReturn(task,owner,child);
  const cmd={task,request_id:'start-independent-once',text:'开始'};
  fake.startup='already-started';assert.equal((await h.send(cmd)).state,'already-started');
  fake.startup='awaiting-start';fake.screen='› user draft';assert.equal((await h.send(cmd)).state,'busy-or-draft');
  await assert.rejects(h.send({...cmd,text:'别的命令'}),/旧子窗派活已停用/);
  fake.screen='›';await Promise.all([h.send(cmd),h.send(cmd)]);
  assert.deepEqual(fake.sends,['【独立窗口】开始']);
});

test('旧子窗的任务只能看记录：状态、回报和工具代发的通知都还读得出来，别的主窗看不到',async t=>{
  const {h,task,ledger,saved,owner,child,stranger,store,fake}=rig(t);
  oldTask(saved,task,owner,ledger);
  fs.writeFileSync(ledger,'| 子·fixture | '+child.paneId+' | model | '+task+' | 做完已关 |');
  // 两份落在同一毫秒，通知的文件名还排在前面：照样先回报、后通知
  const at=Date.now();
  oldReport(saved,task,{child,at,id:'f'.repeat(64),summary:'第一次',body:'等你定',disposition:'wait',refusal:{reason:'不做存档',partial:true}});
  oldReport(saved,task,{child,at,id:'0'.repeat(64),summary:'被手动关掉',body:'最后的话',disposition:'info',notice:true,notice_kind:'manual-close'});
  const [row]=(await h.status({task})).tasks;
  assert.deepEqual([row.ledger_state,row.report.summary,row.taken],['做完已关','第一次',false]);
  assert.match(row.detail,/只能看记录/);
  assert.deepEqual((await h.status({})).tasks,[],'没写任务时只列独立窗口');
  const {reports}=await h.reports({task});
  assert.deepEqual(reports.map(r=>[r.summary,r.notice,r.refusal?.reason]),[['第一次',undefined,'不做存档'],['被手动关掉','manual-close',undefined]]);
  assert.equal((await h.reports({task,include_read:true})).reports.length,2);
  fake.actor=stranger;await assert.rejects(h.reports({task}),/属于其他主窗/);
  assert.deepEqual(openTasks(owner,{root:path.join(saved,'none'),store}),[],'不再定时收旧子窗的回报');
});

test('旧子窗的调用都回一句人话和现在的做法，独立窗口的不受影响',()=>{
  for(const [name,args] of [['recover',{task:'x'}],['accept',{task:'x',report_id:'y'}],['stop',{task:'x'}],['close',{task:'x'}],
    ['send',{task:'x',request_id:'r',text:'补充'}],['send',{task:'x',request_id:'start-independent-once',text:'开始',priority:'urgent'}],
    ['candidates',{independent:false}],['candidates',{category:'dev',retry_of:'x'}],['candidates',{takeover_of:'x'}],
    ['dispatch',{request_id:'r'}],['dispatch',{request_id:'r',independent:false}],['dispatch',{request_id:'r',independent:true,retry_of:'x'}],['dispatch',{request_id:'r',independent:true,takeover_of:'x'}]])
    assert.match(retiredCall(name,args)??'放过了',/^旧子窗派活已停用，改用后台任务。.*(?:agent_control|close_window)/,name+JSON.stringify(args));
  for(const [name,args] of [['candidates',{}],['candidates',{independent:true}],['dispatch',{request_id:'r',independent:true}],['close_window',{}],['takeover',{}],['tell',{}],['reports',{}],
    ['send',{task:'x',request_id:'start-independent-once',text:'开始'}]]) assert.equal(retiredCall(name,args),null,name);
});

test('给旧外壳的清单：停用的名字和参数都还在，不会报没有这个工具或参数',()=>{
  const list=compatTools([...launchTools,...controlTools,...manualTools]), of=name=>list.find(t=>t.name===name).inputSchema;
  assert.deepEqual(list.map(t=>t.name).sort(),['accept','candidates','close','close_window','dispatch','recover','report','reports','send','status','stop','takeover','tell']);
  for(const key of ['retry_of','takeover_of','company_claude_confirmed']) assert.ok(of('dispatch').properties[key],key);
  for(const key of ['independent','retry_of','takeover_of']) assert.ok(of('candidates').properties[key],key);
  assert.deepEqual(of('dispatch').required,['request_id'],'旧会话没带新的必填项时，也要走得到那句人话');
  assert.ok(of('send').properties.priority&&of('report').properties.safe_remainder);
  for(const tool of [...launchTools,...controlTools,...manualTools]) assert.doesNotMatch(JSON.stringify(tool),/子窗(?!也)/,tool.name+' 的说明还在提旧子窗');
});

test('native acknowledgement requires appended user input from the specified session log',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-ack-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=path.join(dir,'log');fs.writeFileSync(f,'');
  const st=fs.statSync(f,{bigint:true}),cursor={file:f,offset:0,identity:st.dev+'/'+st.ino};
  const marker='[dispatch test]',text='body';
  const row=role=>JSON.stringify({type:'response_item',payload:{type:'message',role,content:[{type:'input_text',text:marker+'\n'+text}]}});
  fs.appendFileSync(f,row('assistant')+'\n'); assert.equal(hasReceipt('codex',cursor,marker,text),false);
  fs.appendFileSync(f,row('user')+'\n'); assert.equal(hasReceipt('codex',cursor,marker,text),true);
  assert.equal(userTurnText('kimi',{type:'turn.prompt',input:[{type:'text',text}]}),'');
});

test('missing ready field requires both a finished native sequence and a blank client editor',()=>{
  const agent={agent:'codex',agent_status:'idle',state_change_seq:10,completion_seq:10};
  assert.equal(idleEditor(agent,()=> '› Ask Codex to do anything'),true);
  assert.equal(idleEditor({...agent,interactive_ready:false},()=> '› Ask Codex to do anything'),false);
  assert.equal(idleEditor({...agent,completion_seq:9},()=> '› Ask Codex to do anything'),false);
  assert.equal(idleEditor(agent,()=> '› pending user draft'),false);
  assert.equal(idleEditor({...agent,agent:'kimi'},()=> '│ >       │'),true);
  assert.equal(idleEditor({...agent,agent:'agy'},()=> 'do you trust this project?'),false);
});

test('only a live Codex progress indicator followed by its composer authorizes Esc',()=>{
  const status='• Refining active-state handling (12m 59s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close';
  const footer=status+'\n  └ Tip: Use /theme\n\n\n› Ask Codex to do anything\n\n  GPT-6.2-Astra\n  ← for agents · ? for shortcuts';
  assert.equal(offersInterrupt('codex',footer),true);
  assert.equal(offersTerminalStop(footer),true);
  assert.equal(offersTerminalStop('> '+footer),false);
  assert.equal(emptyCodexComposer('› user typing a draft'),false);
  assert.equal(offersInterrupt('codex','> '+footer),false);
  assert.equal(offersInterrupt('codex',footer.replace('esc to interrupt','ctrl+c to interrupt')),false);
  assert.equal(offersInterrupt('codex',footer.replace('› Ask Codex to do anything','Do you approve this command?')),false);
});
