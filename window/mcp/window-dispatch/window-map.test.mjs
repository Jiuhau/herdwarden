import '../../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {snapshot,subset,publishSnapshot} from './window-map.mjs';
const identity=(n,space='w1')=>({paneId:space+':p'+n,terminalId:'term'+n,tabId:space+':t'+n,client:'codex',workspaceId:space,sessionId:'session-'+n});
const pane=(w,extra={})=>({pane_id:w.paneId,workspace_id:w.workspaceId,tab_id:w.tabId,terminal_id:w.terminalId,agent:'codex',
 agent_session:{kind:'id',agent:'codex',source:'herdr:codex',value:w.sessionId},agent_status:'working',terminal_title_stripped:'只做启动命名。',...extra});
const A=identity(1), B=identity(2,'w6'), C=identity(3), D=identity(4);
async function fixture({owner=A,missing=false,unverified=false,replaced=false,broken=false,stale=false,stage='done',answered=false,taken=false,accepted=false,continued=false,live='working',stop,recovery,nativeStatus}={}){
 const task='X:/fixtures/test',r={task,role:'child',parent:A,token:'do-not-print',window:C};
 const panes=[pane(A),pane(B),pane(C,{agent_status:live}),pane(D),{pane_id:'w1:p9',agent:null}];
 if(missing)panes.shift();
 if(replaced)panes[0].agent_session.value='different';
 if(unverified)delete panes[0].agent_session;
 if(stale)panes[2].agent_session.value='reused';
 const tables={pane:{panes},workspace:{workspaces:[{workspace_id:'w1',label:'示例游戏'},{workspace_id:'w6',label:'平台'}]},
   tab:{tabs:panes.map(p=>({tab_id:p.tab_id,label:p.pane_id===A.paneId?'旧主窗':'标签 '+p.pane_id,pane_count:1}))}};
 const calls=[];
 const result=await snapshot({notices:()=>[{id:'n',kind:'handoff-open',title:'旧窗没关',text:'有草稿',name:'续2',pane:'w1:p1',session:'session-1',client:'codex',at:5,visible:false,user:null}],herdr:(cmd,op)=>{assert.equal(op,'list');calls.push(cmd);return {result:tables[cmd]};},
  displayStatus:p=>p.agent_status==='unknown'&&nativeStatus ? nativeStatus : p.agent_status,
  registration:id=>id===C.paneId?r:null,
  links:{follow:w=>continued?C:w},
  journal:()=>({name:'验收窗口',task,parent:A,child:continued?identity(5):C,model:'fixture-model',dispatchedAt:10}),
  store:{binding:()=>({task,owner:broken?B:A}),ownerOf:()=>owner,latest:()=>stage?{id:'101',at:11,disposition:stage,summary:'do-not-print'}:null,
     wasTaken:()=>taken},
  readState:(_,k)=>({'message-summary':answered?[{state:'accepted-by-session',submittedAt:12}]:[],accepted:accepted?{id:'101'}:null,
    'stop-result':{state:stop},'transport-recovery':{stage:recovery}})[k]
 });
 assert.deepEqual(calls,['workspace','tab','pane']);
 assert.doesNotMatch(JSON.stringify(result),/do-not-print|session-|fixtures|term[1-9]/);
 return {result,at:id=>result.items.find(x=>x.id===id.paneId)};
}
test('cross-workspace ownership follows a manual takeover, including reverse lookup',async()=>{
 const {result,at}=await fixture({owner:B});
 assert.equal(result.items.length,4);assert.equal(at(B).role,'main');assert.equal(at(C).parent,B.paneId);
 assert.equal(at(A).role,'standalone');assert.equal(at(C).from,A.paneId);assert.equal(at(C).changed,true);
 assert.deepEqual(at(B).children,[C.paneId]);assert.equal(at(B).workspace,'平台');assert.equal(at(C).workspace,'示例游戏');
 for(const q of ['验收','w1:p3','W6:P2','平台'])assert.deepEqual(subset(result,q).items.map(r=>r.id),[B.paneId,C.paneId]);
 assert.equal(subset(result,'nonexistent').items.length,0);
});
test('要让用户知道的窗口事项跟着窗口清单一起出来，不带会话编号',async()=>{
 const {result}=await fixture();
 assert.deepEqual(result.notices,[{id:'n',kind:'handoff-open',title:'旧窗没关',text:'有草稿',name:'续2',pane:'w1:p1',at:5,details:undefined,visible:false,user:null}]);
 assert.equal(subset(result,'nonexistent').notices.length,1);
});
test('current child after a continuation stays bound',async()=>assert.equal((await fixture({continued:true})).at(C).parent,A.paneId));
test('an unavailable, replaced, or unverified parent is never given a live edge',async()=>{
 for(const opts of [{missing:true},{replaced:true},{unverified:true},{broken:true}]){
  const {at}=await fixture(opts);assert.equal(at(C).parent,null);
  assert.equal(at(C).role,opts.unverified||opts.broken?'unknown':'orphan');
 }
});
test('reused child pane cannot inherit an earlier relationship',async()=>{
 const {at}=await fixture({stale:true});assert.equal(at(A).role,'standalone');assert.equal(at(C).role,'standalone');
});
test('idle children show outstanding work until a reply or explicit acceptance',async()=>{
 for(const [opts,expected] of [[{},'待取件'],[{taken:true},'待验收'],[{taken:true,accepted:true},'待关窗'],
   [{stage:'wait',taken:true},'待答复'],[{stage:'wait',answered:true},'空闲'],[{stage:null},'空闲']]){
    for(const live of ['idle','done'])assert.equal((await fixture({...opts,live})).at(C).status,expected);
 }
});
test('a previous report cannot mask current work or an input prompt',async()=>{
 for(const opts of [{stage:'wait',taken:true},{stage:'wait',answered:true},{},{taken:true},{taken:true,accepted:true},{stage:null}]){
   assert.equal((await fixture({...opts,live:'working'})).at(C).status,'运行中');
   assert.equal((await fixture({...opts,live:'blocked'})).at(C).status,'等输入');
 }
});
test('explicit stop and transfer states take priority over pane activity',async()=>{
 assert.equal((await fixture({stop:'stopped'})).at(C).status,'已停止');
 assert.equal((await fixture({stop:'stop-unconfirmed'})).at(C).status,'停止待确认');
 for(const recovery of ['launching','stopping'])assert.equal((await fixture({stage:null,recovery})).at(C).status,'换窗中');
});
test('live activity and report backlog stay independent across turns',async()=>{
 for(const [opts,pending] of [[{stage:'wait',taken:true},'待答复'],[{stage:'wait',answered:true},null],
   [{},'待取件'],[{taken:true},'待验收'],[{accepted:true,taken:true},'待关窗'],[{stage:null},null]]){
   for(const [live,activity] of [['working','运行中'],['blocked','等输入'],['idle','空闲'],['unknown','待核实']]){
     const item=(await fixture({...opts,live})).at(C);
     assert.deepEqual([item.activity,item.pending,item.reportedAt],[activity,pending,pending?11:null]);
   }
 }
 assert.equal((await fixture({stop:'stopped'})).at(C).pending,null);
 assert.equal((await fixture({recovery:'launching'})).at(C).pending,null);
 assert.equal((await fixture({stale:true})).at(C).pending,null);
});

test('Herdr unknown uses verified Codex activity in both status and activity',async()=>{
 for(const [nativeStatus,expected] of [['idle','空闲'],['working','运行中'],['blocked','等输入'],['unknown','待核实']]){
   const item=(await fixture({live:'unknown',nativeStatus,stage:null})).at(C);
   assert.deepEqual([item.status,item.activity],[expected,expected]);
 }
});

test('the workbench live sample refreshes the HTML cache without an older slow sample replacing it',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'window-map-publish-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const pageFile=path.join(dir,'map.html'),dataFile=path.join(dir,'data','windows.js');
 fs.writeFileSync(pageFile,'map');
 const older={...(await fixture({live:'unknown',stage:null})).result,at:Date.now()-10000};
 const current=(await fixture({live:'unknown',nativeStatus:'working',stage:null})).result;
 publishSnapshot(current,{pageFile,dataFile});
 publishSnapshot(older,{pageFile,dataFile});
 const cached=JSON.parse(fs.readFileSync(dataFile,'utf8').slice('window.paintMap('.length,-3));
 assert.equal(cached.items.find(item=>item.id===C.paneId).activity,'运行中');
});

test('each window carries its place in the Herdr sidebar: workspace, then tab, then pane',async()=>{
 const p=(space,tab,n,agent='codex')=>({pane_id:space+':p'+n,workspace_id:space,tab_id:space+':t'+tab,terminal_id:'term'+n,agent,agent_status:'idle'});
 // the pane list is deliberately not grouped, so the place cannot come from it by luck
 const tables={workspace:{workspaces:[{workspace_id:'w9',label:'后建的排前面'},{workspace_id:'w1',label:'A'}]},
   tab:{tabs:[{tab_id:'w9:t2'},{tab_id:'w9:t1'},{tab_id:'w1:t1'}]},
   pane:{panes:[p('w1',1,1),p('w9',1,2),p('w9',2,3),p('w9',2,4),p('w9',2,5,null)]}};
 const result=await snapshot({herdr:cmd=>({result:tables[cmd]}),displayStatus:x=>x.agent_status,registration:()=>null,
   links:{follow:w=>w},store:{},journal:()=>({}),readState:()=>null});
 assert.deepEqual([...result.items].sort((a,b)=>a.order-b.order).map(x=>x.id),['w9:p3','w9:p4','w9:p2','w1:p1']);
});
