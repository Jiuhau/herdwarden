import {withNativeIdle} from '../../bin/dispatch-native-idle.mjs';
// Read-only relationship view. No report consumption, terminal input or pane control.
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {isEntry,SETTINGS} from '../../lib/settings.mjs';
import {currentHome} from '../../bin/agents-registry.mjs';
import {agentList} from '../../../src/agents/index.mjs';
import {paneIdentity,readWindowRegistration,sameWindow} from '../../bin/window-identity.mjs';
import {runtimeHerdr,createReportStore} from '../../hooks/dispatch-reports.mjs';
import {createHandoffLinks} from '../../skills/handoff/scripts/handoff-links.mjs';
import {listNotices} from '../../lib/notices.mjs';
import {readState} from '../../bin/dispatch-control-state.mjs';
import {codexDisplayStatus,displayEndpointBatch} from '../../bin/codex-native-handoff.mjs';

const directory=SETTINGS.windowMap;
export const page=path.join(directory,'窗口关系.html');
const dataset=path.join(directory,'data','windows.js');
const html=fileURLToPath(new URL('window-map.html',import.meta.url));
export const mapTool={name:'window_map',description:'只读查看所有 Herdr AI 窗口和当前管理关系；notices 是窗口事项的完整记录，visible 表示用户能否看到，user 是给用户看的文案。可按面板、窗口名或工作区筛选，返回本机可视化页面。不会接管、签收或关闭窗口。',
  inputSchema:{type:'object',additionalProperties:false,properties:{query:{type:'string',maxLength:160,description:'面板号、名称或工作区，留空返回全部'}}}};
const clean=x=>String(x||'').replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,108);
const pathEqual=(a,b)=>a&&b&&path.relative(a,b)==='';
function activityOf(live,stopped,stage){
  if(stopped==='stopped')return '已停止';
  if(stopped==='stop-unconfirmed')return '停止待确认';
  if(stage==='launching'||stage==='stopping')return '换窗中';
  if(live==='working')return '运行中';
  if(live==='blocked')return '等输入';
  return live==='idle'||live==='done'?'空闲':'待核实';
}
function pendingOf(last,answered,accepted,taken){
  if(last?.disposition==='done')return accepted===last.id?'待关窗':taken?'待验收':'待取件';
  if(last?.disposition==='wait'&&!answered)return '待答复';
  return null;
}
export function nameOf(p,reg,tab){
  const label=clean(tab?.label);
  const terminal=clean(p.terminal_title_stripped).replace(/^[⠁-⣿◐◓◑◒✳✻✶✽•·\s]+/u,'').replace(/\s+\|\s+[^|]+$/,'');
  const title=clean(reg?.window?.name).replace(/\s+\|\s+[^|]+$/,'');
  const choices=tab?.pane_count===1?[label,title,terminal]:[title,terminal];
  return choices.find(x=>x && !/^(?:\d+$|只做启动命名|【分发】|【独立窗口】|dp-)/.test(x))||p.pane_id;
}
// A split tab only has one shared label. Prefer the named thread where the client keeps one;
// never read chat messages or infer ownership from a similar title.
function threadNames(panes){
  const names=new Map();
  for(const {id,window} of agentList.filter(a=>a.window?.threadNames)){
    const ids=panes.map(paneIdentity).filter(w=>w?.client===id&&w.sessionId);
    if(!ids.length)continue;
    let db;
    try{
      const file=path.join(currentHome(id),window.threadNames);
      if(!fs.existsSync(file))continue;
      db=new DatabaseSync(file,{readOnly:true});
      const get=db.prepare('select name from threads where id=?');
      for(const w of ids){
        const display=clean(get.get(w.sessionId)?.name);
        if(display&&!display.startsWith('只做启动命名'))names.set(w.sessionId,display);
      }
    } catch { /* registration and tab labels remain available */ }
    finally{db?.close();}
  }
  return names;
}
export async function snapshot(deps={}) {
  const at=Date.now();
  const herdr=deps.herdr||runtimeHerdr();
  const list=(command,key)=>{
    const value=herdr(command,'list')?.result?.[key];
    if(!Array.isArray(value))throw Error('Herdr 未返回完整窗口清单');
    return value;
  };
  const workspaces=list('workspace','workspaces');
  const spaces=new Map(workspaces.map(r=>[r.workspace_id,clean(r.label)||r.workspace_id]));
  const tabList=list('tab','tabs');
  const tabs=new Map(tabList.map(r=>[r.tab_id,r]));
  const panes=list('pane','panes');
  // Where each pane stands in Herdr's sidebar: its workspace, then its tab, then its place in the tab.
  const rank=(rows,key)=>{const at=new Map(rows.map((r,i)=>[r[key],i]));return id=>at.get(id)??rows.length;};
  const spaceAt=rank(workspaces,'workspace_id'),tabAt=rank(tabList,'tab_id');
  const places=new Map([...panes].sort((a,b)=>spaceAt(a.workspace_id)-spaceAt(b.workspace_id)||tabAt(a.tab_id)-tabAt(b.tab_id))
    .map((p,i)=>[p.pane_id,i]));
  const endpointFor=displayEndpointBatch();
  const statuses=await Promise.all(panes.map(p=>{
    // Display-only Codex recovery never authorizes a write.
    const live=(deps.nativeIdle||withNativeIdle)(p);
    return (deps.displayStatus||codexDisplayStatus)(live,{herdr,endpointFor});
  }));
  const names=deps.herdr?new Map():threadNames(panes);
  const live=new Map(panes.map(raw=>[raw.pane_id,paneIdentity(raw)]));
  const probe=w=>{
    const a=live.get(w.paneId);
    if(!live.has(w.paneId))return 'gone';
    return !a?.sessionId?'unknown':sameWindow(a,w)?'live':'gone';
  };
  const links=deps.links||createHandoffLinks();
  const store=deps.store||createReportStore({resolveHandoff:w=>links.follow(w,probe)});
  const reg=deps.registration||readWindowRegistration;
  const journal=deps.journal||(task=>JSON.parse(fs.readFileSync(path.join(path.dirname(task),'启动状态.json'),'utf8')));
  const state=deps.readState||readState;
  const items=[];
  for(const [index,p] of panes.entries()){
    if(!p.agent)continue;
    const w=live.get(p.pane_id);
    const liveStatus=statuses[index];
    const activity=activityOf(liveStatus);
    const item={id:p.pane_id,workspace:spaces.get(p.workspace_id)||p.workspace_id,
      client:clean(w?.client||p.agent),name:names.get(w?.sessionId)||nameOf(p,null,tabs.get(p.tab_id)),role:'standalone',
      status:activity,activity,pending:null,parent:null,order:places.get(p.pane_id)};
    items.push(item);
    try{
      if(!w?.sessionId){item.role='unknown';continue;}
      const r=reg(w.paneId);
      if(!r||!sameWindow(w,r.window))continue;
      item.name=names.get(w.sessionId)||nameOf(p,r,tabs.get(p.tab_id));
      if(r.role!=='child')continue;
      const task=r.task;
      const b=store.binding(task);
      const j=journal(task);
      if(!r.token||!pathEqual(task,j.task)||!sameWindow(j.parent,r.parent)||
          (b && (!sameWindow(b.owner,r.parent)||b.returnReporter||!pathEqual(task,b.task))))throw Error('binding');
      const active=links.follow(j.child,probe);
      if(!sameWindow(active,w))throw Error('identity');
      const owner=b?store.ownerOf(b):links.follow(r.parent,probe);
      if(!sameWindow(owner,owner)||owner.paneId===w.paneId)throw Error('owner');
      const last=b?store.latest(task):null;
      const answered=last?.disposition==='wait'&&(state(task,'message-summary')||[]).some(v=>v.state==='accepted-by-session'&&v.submittedAt>last.at);
      const current=activityOf(liveStatus,state(task,'stop-result')?.state,state(task,'transport-recovery')?.stage);
      const pending=current===activity?pendingOf(last,answered,state(task,'accepted')?.id,last&&store.wasTaken(task,last.id)):null;
      // Legacy consumers use one label. Keep both dimensions for the console.
      const status=current==='空闲'&&pending?pending:current;
      const ownerState=probe(owner);
      const original=clean(j.parent.name||r.parent.name);
      Object.assign(item,{name:clean(j.name)||item.name,status,activity:current,pending,
        reportedAt:pending&&Number.isFinite(last?.at)?last.at:null,model:clean(j.model),
        started:Number.isFinite(j.dispatchedAt)?j.dispatchedAt:null,from:r.parent.paneId,
        fromName:original,changed:!sameWindow(owner,r.parent),role:ownerState==='live'?'child':ownerState==='gone'?'orphan':'unknown',
        parent:ownerState==='live'?owner.paneId:null,lastParent:owner.paneId,lastParentName:clean(owner.name)||(sameWindow(owner,r.parent)?original:'')});
    }catch{item.role='unknown';item.parent=null;}
  }
  const byId=new Map(items.map(x=>[x.id,x]));
  for(const item of items.filter(x=>x.parent)){
    const parent=byId.get(item.parent);
    if(!parent||!['standalone','main'].includes(parent.role)){item.role='unknown';item.parent=null;continue;}
    parent.role='main';
    item.parentName=parent.name;
  }
  for(const item of items.filter(x=>x.role==='main'))item.children=items.filter(r=>r.parent===item.id).map(r=>r.id);
  // AI 看完整记录，关系页只展示给用户的文案。
  let notices=[];
  try{
    notices=(deps.notices||listNotices)().map(({id,kind,title,text,name,pane,at,details,visible,user})=>
      ({id,kind,title,text,name,pane,at,details,visible,user}));
  }catch{/* 读不了不影响窗口清单 */}
  return {at,items,notices};
}
export function subset(data,query){
  const q=String(query||'').trim().toLowerCase();
  if(!q)return data;
  const exact=data.items.find(x=>x.id.toLowerCase()===q);
  const matches=exact?[exact]:data.items.filter(x=>[x.id,x.name,x.workspace,x.client].some(v=>v.toLowerCase().includes(q)));
  const ids=new Set(matches.flatMap(x=>[x.id,x.parent,...(x.children||[])]));
  return {...data,items:data.items.filter(x=>ids.has(x.id))};
}
function write(file,data){
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(tmp,data,{flag:'wx'});fs.renameSync(tmp,file);}
  finally{fs.rmSync(tmp,{force:true});}
}
// The workbench can refresh the relationship page from the same live sample
// before it reads optional conversation details. Keep newer snapshots intact.
export function publishSnapshot(value,{pageFile=page,dataFile=dataset}={}){
  if(!fs.existsSync(pageFile))return;
  fs.mkdirSync(path.dirname(dataFile),{recursive:true});
  if((fs.statSync(dataFile,{throwIfNoEntry:false})?.mtimeMs||0)<=value.at)
    write(dataFile,'window.paintMap('+JSON.stringify(value).replaceAll('<','\\u003c')+');\n');
}
export async function publish({force=false}={}){
  if(!force&&!fs.existsSync(page))return;
  if(!force&&Date.now()-(fs.statSync(dataset,{throwIfNoEntry:false})?.mtimeMs||0)<12000)return;
  fs.mkdirSync(path.dirname(dataset),{recursive:true});
  const value=await snapshot();
  if(force){
    const template=fs.readFileSync(html,'utf8');
    if(!fs.existsSync(page)||fs.readFileSync(page,'utf8')!==template)write(page,template);
  }
  publishSnapshot(value);
  return value;
}
export async function windowMap({query}={}) {
  return {page,url:pathToFileURL(page).href,...subset(await publish({force:true}),query)};
}
if(isEntry(import.meta.url)){
  if(process.argv[2]==='--snapshot')console.log(JSON.stringify(await snapshot()));
  else {
    const result=await windowMap();
    console.log(JSON.stringify({page:result.page,count:result.items.length}));
  }
}
