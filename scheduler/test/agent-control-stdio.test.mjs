// 统一入口的外壳：标准输入输出跑通、换了新版刷新清单、慢调用报进度、没有窗口的脚本也能插队。
// 窗口工具进程用假的（fixtures 写在临时目录），后台派活也用假的。真的那份工具进程在第一条里只取清单。
import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {spawn} from 'node:child_process';
import {PassThrough} from 'node:stream';
import {createReportStore,reportDirectory} from '../../window/hooks/dispatch-reports.mjs';
import {withControl} from '../../window/bin/dispatch-control-state.mjs';
import {serve} from '../agent-control.mjs';
import {SHELL} from '../../window/bin/dispatch-retired.mjs';

/** 一头写请求、一头按编号等答复；没有编号的是通知，都收进 notices。 */
function client(input,output) {
 const pending=new Map(), notices=[];let seq=0;
 readline.createInterface({input:output}).on('line',l=>{const m=JSON.parse(l);if(m.id===undefined)notices.push(m);else pending.get(m.id)?.(m);});
 const ask=(method,params)=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>reject(Error('没等到 '+method)),20000);
  pending.set(id,m=>{clearTimeout(timer);resolve(m);});input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});
 return {ask,notices,call:(name,args,meta)=>ask('tools/call',{name,arguments:args,...(meta?{_meta:meta}:{})}).then(m=>m.result)};
}
const until=async(check,why)=>{for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,25));}assert.fail(why);};

test('真的入口：不靠公共目录里的外壳就能起；后台任务里只看得了名单',async()=>{
 const child=spawn(process.execPath,['--no-warnings',path.join(import.meta.dirname,'..','agent-control.mjs')],{env:{...process.env,AGENT_TASK_ID:'offline-test'},windowsHide:true,stdio:['pipe','pipe','ignore']});
 const {ask,call}=client(child.stdin,child.stdout);
 try{
  const init=await ask('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'offline',version:'1'}});
  assert.equal(init.result.serverInfo.name,'agent_control');assert.equal(init.result.capabilities.tools.listChanged,true);
  assert.doesNotMatch(init.result.instructions,/旧窗口|recover|close/);
  const list=(await ask('tools/list',{})).result.tools;
  for(const name of ['close_window','takeover','tell','window_map','report']) assert.ok(list.some(t=>t.name===name),name);
  for(const name of ['recover','accept','close','send','status']) assert.ok(!list.some(t=>t.name===name),name);
  assert.equal(list.filter(t=>t.name==='dispatch').length,1);
  for(const [n,a] of [['stop',{task:'w1:p2'}],['dispatch',{mode:'window',independent:true,request_id:'offline'}],['tasks',{handoff_from:'w1:p2'}],['close',{task:'X:\\a\\任务.md'}]]) assert.equal((await call(n,a)).isError,true,n);
 } finally {child.kill();await new Promise(r=>child.once('exit',r));}
});

/** 起一个只换掉窗口工具进程的外壳。tools.json 是它盘上的清单，改了就等于装了新版。 */
async function shell(t,io={}) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agent-control-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
 const at=name=>path.join(dir,name), schema=(properties={},required=[])=>({type:'object',properties,required,additionalProperties:false});
 const install=(names,hash)=>fs.writeFileSync(at('tools.json'),JSON.stringify({hash,tools:names.map(name=>({name,description:name,inputSchema:schema(
  name==='dispatch'?{independent:{type:'boolean'}}:name==='request_update_priority'?{action:{type:'string'},id:{type:'string'}}:name==='takeover'?{from_pane:{type:'string'}}:{})}))}));
 fs.writeFileSync(at('worker.mjs'),`import fs from 'node:fs';
  process.once('message',async({name,args,validate,shell})=>{
   const {tools,hash}=JSON.parse(fs.readFileSync(${JSON.stringify(at('tools.json'))},'utf8'));
   fs.appendFileSync(${JSON.stringify(at('calls.txt'))},JSON.stringify([name,args,!!validate])+'\\n');
   fs.appendFileSync(${JSON.stringify(at('shells.txt'))},shell+'\\n');
   if(name==='takeover') await new Promise(r=>setTimeout(r,400));
   const response=JSON.parse(fs.readFileSync(${JSON.stringify(at('reply.json'))},'utf8'));
   process.send({value:name==='__list_tools'?tools:response[name]??{did:name},toolsHash:hash},()=>process.disconnect());
  });`);
 fs.writeFileSync(at('reply.json'),'{}');
 fs.writeFileSync(at('shell.txt'),'1');
 install(io.names??['takeover','request_update_priority'],'v1');
 const input=new PassThrough(), output=new PassThrough(), pins=[];
 const caller={env:process.env,pin:async()=>{pins.push(1);if(io.noWindow)throw Error('没有窗口');return io.actor??{client:'codex',paneId:'w1:p1',sessionId:'fixture'};}};
 const lines=await serve({background:{options:async()=>[{client:'codex'}]},input,output,worker:at('worker.mjs'),shell:[at('shell.txt')],caller,interval:3600_000,heartbeat:50,env:{}});
 t.after(()=>lines.close());
 return {...client(input,output),install,at,pins,calls:()=>fs.readFileSync(at('calls.txt'),'utf8').trim().split('\n').map(l=>JSON.parse(l))};
}

test('工具换了新版：清单跟着换并通知客户端，外壳自己变了提示重连',async t=>{
 const c=await shell(t), names=async()=>(await c.ask('tools/list',{})).result.tools.map(x=>x.name);
 assert.ok((await names()).includes('takeover'));assert.ok(!(await names()).includes('brand_new'));
 assert.deepEqual(c.calls()[0],['__list_tools',{clean:true},false],'取的是不带旧名的那份');
 const plain=await c.call('takeover',{from_pane:'w1:p2'});
 assert.equal(plain.content.length,1);assert.deepEqual(c.notices.filter(n=>n.method.includes('list_changed')),[]);
 c.install(['takeover','request_update_priority','brand_new'],'v2');
 await c.call('takeover',{from_pane:'w1:p2'});
 await until(()=>c.notices.some(n=>n.method==='notifications/tools/list_changed'),'没通知清单变了');
 assert.ok((await names()).includes('brand_new'));
 await c.call('brand_new',{});
 assert.equal(c.notices.filter(n=>n.method==='notifications/tools/list_changed').length,1,'一个版本只通知一次');
 fs.utimesSync(c.at('shell.txt'),new Date(),new Date(Date.now()+60_000));
 assert.match((await c.call('takeover',{from_pane:'w1:p2'})).content[1].text,/重连 MCP/);
});

test('每次调用都带上外壳版本，工具那边才认得出没重连的旧窗口；设日志级别不报错',async t=>{
 const c=await shell(t);
 await c.call('takeover',{from_pane:'w1:p2'});
 assert.deepEqual([...new Set(fs.readFileSync(c.at('shells.txt'),'utf8').trim().split('\n'))],[String(SHELL)]);
 const init=await c.ask('initialize',{});assert.ok(init.result.capabilities.logging);
 assert.deepEqual((await c.ask('logging/setLevel',{level:'info'})).result,{});
});

test('慢调用定时报进度；没要进度的不报',async t=>{
 const c=await shell(t), beats=()=>c.notices.filter(n=>n.method==='notifications/progress');
 await c.call('takeover',{from_pane:'w1:p2'});assert.equal(beats().length,0);
 await c.call('takeover',{from_pane:'w1:p2'},{progressToken:'p1'});
 const seen=beats();
 assert.ok(seen.length>=2);assert.deepEqual([seen[0].params.progressToken,seen[0].params.progress],['p1',1]);
 await new Promise(r=>setTimeout(r,120));assert.equal(beats().length,seen.length,'做完就停');
});

test('没有窗口的更新脚本能插队和查询，登记用户的答复才核窗口',async t=>{
 const c=await shell(t,{noWindow:true});
 for(const action of ['request','show']) assert.equal((await c.call('request_update_priority',{action,id:'x'})).isError,undefined,action);
 assert.equal(c.pins.length,0);
 assert.match((await c.call('request_update_priority',{action:'answer',id:'x'})).content[0].text,/没有窗口/);
 assert.match((await c.call('takeover',{from_pane:'w1:p2'})).content[0].text,/没有窗口/);
 assert.equal((await c.call('options',{})).content[0].text,'[{"client":"codex"}]','后台派活不核窗口');
});

test('普通调用逐次核验，只有待收回传才轮询，空闲不核验也不起进程，结案停表',async t=>{
 const actor={client:'codex',paneId:'w1:p1',sessionId:'fixture-main',workspaceId:'w1',terminalId:'main'};
 const schedule=setInterval;
 let tick,timer;
 t.mock.method(globalThis,'setInterval',(fn,ms,...args)=>{
  const handle=schedule(fn,ms,...args);
  if(ms===3600_000){tick=fn;timer=handle;}
  return handle;
 });
 const c=await shell(t,{actor,names:['tell','window_map','dispatch','reports']});
 await tick(); // 首次恢复，没有登记
 assert.equal(c.pins.length,1);
 const stopped=timer;
 for(const name of ['tell','window_map','dispatch']){
  assert.equal((await c.call(name,name==='dispatch'?{mode:'window',independent:true}:{mode:'window'})).isError,undefined);
  assert.equal(timer,stopped);
 }
 assert.equal(c.pins.length,4);
 const task=c.at('task.md'), id='a'.repeat(64), dir=reportDirectory(task);
 const reply=events=>fs.writeFileSync(c.at('reply.json'),JSON.stringify({dispatch:{task,return_to_launcher:true},servicePending:events}));
 reply([]);
 createReportStore().prepareReturn(task,actor,{...actor,paneId:'w1:p2',sessionId:'fixture-reporter'});
 assert.equal((await c.call('dispatch',{mode:'window',independent:true})).isError,undefined);
 assert.notEqual(timer,stopped);
 const pending=()=>c.calls().filter(([n])=>n==='servicePending').length;
 await tick();
 assert.equal(pending(),1);
 for(let i=0;i<10;i++)await tick();
 assert.equal(c.pins.length,6);
 assert.equal(pending(),1);
 fs.mkdirSync(path.join(dir,'records'),{recursive:true});
 fs.writeFileSync(path.join(dir,'records',id+'.json'),'{}');
 reply([{type:'report',task,id}]);
 await tick();
 assert.equal(pending(),2);
 assert.equal(c.notices.find(n=>n.method==='notifications/message')?.params.data.events[0].id,id);
 const time=Date.now();
 const clock=t.mock.method(Date,'now',()=>time+61_000);
 await tick();
 clock.mock.restore();
 assert.equal(pending(),3);
 assert.equal(c.notices.filter(n=>n.method==='notifications/message').length,1);
 await withControl(task,db=>db.set('final-report',{id}));
 fs.mkdirSync(path.join(dir,'model-receipts'),{recursive:true});
 fs.writeFileSync(path.join(dir,'model-receipts',id+'.json'),'{}');
 const cleared=t.mock.method(globalThis,'clearInterval');
 await tick();
 assert.ok(cleared.mock.calls.some(c=>c.arguments[0]===timer));
 assert.equal(pending(),3);
});
