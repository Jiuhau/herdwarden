import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createControl} from '../agent-control.mjs';
import {TOOLS} from '../mcp.mjs';
const {launchTools} = await import('../../window/bin/dispatch-launch.mjs');
const {controlTools} = await import('../../window/bin/dispatch-control.mjs');
const {manualTools} = await import('../../window/bin/dispatch-manual.mjs');
const windowTools = [...launchTools, ...controlTools, ...manualTools];
const task = '01234567-1234-1234-1234-123456789abc';
const windowTask = 'X:\\scratch\\task\\任务.md';
const dispatch = {request_id:'once',name:'test',category:'dev',difficulty:'normal',cwd:'X:\\test',client:'codex',model:'offline',effort:'medium',chosen_by:'main',reason:'offline',prompt:'offline'};
function fixture(env={}) {
  const calls=[];
  const background=Object.fromEntries(TOOLS.map(t=>[t.name,async a=>{calls.push(['background',t.name,a]);return {ok:true};}]));
  const c=createControl({windowTools,background,windowCall:async(n,a)=>{calls.push(['window',n,a]);return {ok:true};},env});
  return {...c,calls,background};
}
test('one tool each; defaults background and independent window dispatch uses original args',async()=>{
  const c=fixture();
  assert.equal(new Set(c.tools.map(t=>t.name)).size,c.tools.length);
  assert.ok(!c.tools.some(t=>['send','status','reports','candidates'].includes(t.name)));
  await c.invoke('dispatch',dispatch);
  await c.invoke('dispatch',{mode:'window',request_id:'window-once',independent:true,project:'offline',category:'dev',task:'body',completion:'done',difficulty:'normal',model:'offline'});
  assert.deepEqual(c.calls.map(x=>x.slice(0,2)),[['background','dispatch'],['window','dispatch']]);
  assert.equal(c.calls[0][2].request_id,'once');
  assert.equal(c.calls[1][2].mode,undefined);
});
test('dispatch 声明共同必填项和各模式必填项，缺字段仍按原定义拦截', async () => {
  const c = fixture();
  const { required, properties } = c.tools.find(t => t.name === 'dispatch').inputSchema;
  assert.deepEqual(required, ['request_id', 'category', 'difficulty', 'model']);
  for (const key of ['name', 'cwd', 'client', 'effort', 'chosen_by', 'reason'])
    assert.match(properties[key].description, /后台必填/);
  for (const key of ['project', 'task', 'completion', 'independent'])
    assert.match(properties[key].description, /独立窗口必填/);
  await assert.rejects(c.invoke('dispatch', { ...dispatch, cwd: undefined }), /缺少参数 cwd/);
  await assert.rejects(c.invoke('dispatch', { mode:'window', request_id:'x', independent:true,
    category:'dev', task:'body', completion:'done', difficulty:'normal', model:'offline' }), /缺少参数 project/);
  assert.equal(c.calls.length, 0);
});

test('mode 的说明：两边都有的写默认值，只有一边有的说不用填',()=>{
 const of=Object.fromEntries(fixture().tools.map(t=>[t.name,t.inputSchema.properties.mode.description]));
 for(const name of ['dispatch','options','tasks','say','inbox','result']) assert.match(of[name],/^默认 background/,name);
 for(const name of ['close_window','takeover','tell','report']) assert.equal(of[name],'不用填，这个工具只管窗口',name);
 for(const name of ['reassign','merge','resume','permit','outcome']) assert.equal(of[name],'不用填，这个工具只管后台任务',name);
});
test('旧功能的退回提示写全要填什么，漏了难度又会被退一次',async()=>{
 const c=fixture();
 for(const a of [{mode:'window',request_id:'x'},{mode:'window',request_id:'x',takeover_of:windowTask},{mode:'window',request_id:'x',retry_of:windowTask}]) await assert.rejects(c.invoke('dispatch',a),/写明难度、AI、模型、档位和理由/);
});
test('task UUID, task path and explicit list mode route without probing another backend',async()=>{
 const c=fixture();
 await c.invoke('tasks',{task});await c.invoke('tasks',{task:windowTask});
 await c.invoke('say',{task:windowTask,request_id:'start-independent-once',text:'开始'});
 await c.invoke('inbox',{mode:'window',include_read:true});
 await c.invoke('result',{task:windowTask});await c.invoke('stop',{task});
 assert.deepEqual(c.calls.map(x=>x.slice(0,2)),[['background','tasks'],['window','status'],['window','send'],['window','reports'],['window','reports'],['background','stop']]);
});
test('bad arguments, pane IDs, wrong type, wrong mode and missing independent fail before execution',async()=>{
 const c=fixture();
 for(const [n,a] of [['tasks',{task:'w1:p2'}],['stop',{task,mode:'window'}],['dispatch',{mode:'window',request_id:'x'}],['dispatch',{request_id:'x'}],['tasks',{mode:'other'}],['stop',{task:windowTask,why:'bg-only'}]]) await assert.rejects(c.invoke(n,a));
 assert.equal(c.calls.length,0);
});
test('旧子窗的名字和参数：不报没有这个工具，回一句现在怎么做，也不往窗口那边传',async()=>{
 const c=fixture();
 for(const name of ['recover','accept','close']) assert.ok(!c.tools.some(t=>t.name===name),name+' 不在清单里');
 for(const [n,a] of [['recover',{task:windowTask}],['recover',{task:windowTask,from_pane:'w1:p1'}],['accept',{task:windowTask,report_id:'x'}],['close',{task:windowTask}],['stop',{task:windowTask}],
   ['say',{task:windowTask,request_id:'r',text:'补充一句'}],['options',{mode:'window',retry_of:windowTask}],['options',{mode:'window',independent:false}],
   ['dispatch',{mode:'window',request_id:'x'}],['dispatch',{mode:'window',request_id:'x',independent:false,takeover_of:windowTask}]])
  await assert.rejects(c.invoke(n,a),/^Error: 旧子窗派活已停用，改用后台任务。/,n+JSON.stringify(a));
 await assert.rejects(c.invoke('no_such_tool',{}),/没有这个工具/);
 assert.equal(c.calls.length,0);
 for(const t of c.tools) assert.doesNotMatch(JSON.stringify(t),/旧子窗|旧窗口|子窗派/,t.name);
});
test('identity/permission failures never retry other backend; background cannot dispatch or operate windows',async()=>{
 const c=fixture();c.background.stop=async()=>{throw Error('identity denied')};
 await assert.rejects(c.invoke('stop',{task}),/identity denied/);assert.equal(c.calls.length,0);
 const b=fixture({AGENT_TASK_ID:'self'});
 for(const [n,a] of [['dispatch',dispatch],['stop',{task:windowTask}],['report',{request_id:'r',disposition:'done',summary:'done',body:'body'}]]) await assert.rejects(b.invoke(n,a),/后台任务/);
 await b.invoke('options',{});assert.equal(b.calls.length,1);
});
test('handoff payload and result/inbox acknowledgements pass through unchanged once',async()=>{
 const c=fixture();let n=0;
 c.background.tasks=async a=>({tasks:[],handoff:{from:a.handoff_from,body:'entire-body'}});
 assert.equal((await c.invoke('tasks',{handoff_from:'w1:p2'})).handoff.body,'entire-body');
 c.background.inbox=async a=>({acked:a.ack,messages:n++?[]:[{id:1}]});
 assert.deepEqual((await c.invoke('inbox',{})).messages,[{id:1}]);
 assert.deepEqual(await c.invoke('inbox',{ack:[1]}),{acked:[1],messages:[]});
});
