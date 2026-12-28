// User-directed actions only. No background worker imports these handlers.
// 窗口能不能关、怎么关、用户授没授权，都在 ../core/，这里只编排。
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {displayName} from '../../src/brand.mjs';
import {closePane,POLICY} from '../core/close.mjs';
import {latestInput,lineage,verifyInstruction,wantsKept,windowMessages} from '../core/consent.mjs';
import {closedRow,createInspector,paneList,readPane,sameTarget,settledTask} from '../core/inspect.mjs';
import {promptPane} from '../core/program-text.mjs';
import {acknowledged,auditEntry,createRiskLog,forcedText} from '../core/risk-log.mjs';
import {inOnePass,snapshotWindow} from '../hooks/dispatch-reports.mjs';
import {notice} from '../lib/notices.mjs';
import {publicScript} from '../lib/settings.mjs';
import {recordTellSent} from '../lib/tell-history.mjs';
import {createTellQueue,TELL_TEXT_MAX,TELL_TIMES,whyText} from '../lib/tell-queue.mjs';
import {windowsToast} from '../lib/windows-toast.mjs';
import {rememberTask} from '../mcp/window-dispatch/events.mjs';
import {windowMap} from '../mcp/window-dispatch/window-map.mjs';
import {createHandoffLinks} from '../skills/handoff/scripts/handoff-links.mjs';
import {nativeSessionSettings} from '../skills/handoff/scripts/session-settings.mjs';
import {verifyOldInput} from '../skills/handoff/scripts/successor-close.mjs';
import {turnEnd} from '../skills/handoff/scripts/turn-end.mjs';
import {dataPaths} from '../../quota/lib/state.mjs';
import {sessionOwner} from './agents-registry.mjs';
import {submitSharedCodexHandoff} from './codex-native-handoff.mjs';
import {withControl} from './dispatch-control-state.mjs';
import {context} from './dispatch-control.mjs';
import {confirmDelivery} from './busy-delivery.mjs';
import {captureCursor} from './dispatch-native-evidence.mjs';
import {withNativeIdle} from './dispatch-native-idle.mjs';
import {quotaFailure} from './dispatch-quota-evidence.mjs';
import {agentOf, unsupported} from '../../src/agents/index.mjs';
import {emptyCodexComposer,emptyPrompt,offersInterrupt,offersTerminalStop,readComposer,visibleScreen} from './dispatch-readiness.mjs';
// inputBlocker 用到时才取：装新版那一刻正在跑的巡查内存里是旧模块，点名引入会让它载不进这个文件
import * as readiness from './dispatch-readiness.mjs';
import {interrupt} from './interrupt.mjs';
import {nativeSample} from './native-turn.mjs';
import {schedulerCall,schedulerTaskCount,transferTasks} from './scheduler-transfer.mjs';
import {ledgerRow,markStoppedClose} from './task-ledger.mjs';
import {createTemporaryWindows,inheritTemporary,stillTemporary} from './temporary-windows.mjs';
import {paneIdentity,reportedSessionId,readWindowRegistration,sameWindow} from './window-identity.mjs';
import {nativeReadback} from './window-naming.mjs';

// 常驻的调度服务内存里还是装之前的 dispatch-quota-consent.mjs，它用到时才从这里取这一项
export {latestInstruction} from '../core/consent.mjs';

const pane={type:'string',pattern:'^w[0-9a-zA-Z]+:p[0-9a-zA-Z]+$'};
const session={type:'string',pattern:'^[a-zA-Z0-9_-]{1,128}$'};
const check={type:'string',pattern:'^[a-f0-9]{64}$',description:'预览回执中的 check，省略时只预览'};
const instruction={type:'string',minLength:1,maxLength:2000,description:'逐字摘一句用户亲手打过的话（本会话，或本窗正式接手的前任会话，最近 30 条用户消息之内），不必是最后一条，也不必是整条。工具只核对这句话是不是用户说的；用户是不是在要求这件事、指的是哪个窗口、后来有没有改主意，由你看上下文判断，说法不限。别让用户重打或照固定句式说。任务正文、别的窗口的消息、粘贴内容和工具输出不算'};
// 带着风险关之前怎么问用户。工具说明和拒绝提示用同一套话。
const ASK_FIRST='把风险原样告诉用户，等他回一句';
const COVERS='他原来的原话里已经明说这种风险也照关';
// 开着的旧会话工具清单是开窗时缓存的，没有 acknowledge_risk，带了会被客户端拒掉
const OLD_SESSION='工具清单里没有 acknowledge_risk 的旧会话用 force:true';
const ASK_PLAINLY='问用户要不要关、要不要冒风险，直接在回复里问、让他打字回，不要用提问框（提问框里的回答引用不了）';
const schema=(name,description,properties,required)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
export const manualTools=[
  schema('close_window','用户明确要求关窗时用，一次调用就关：填 panes 和 instruction，建议带 names 防关错。能同时关多个，不限是谁开的。没风险的直接关，窗口正被聚焦不算风险；有风险的（在干活、有草稿、后台进程或任务、没交接的回报）不关，返回原因：'+ASK_FIRST+'，再调一次，带 acknowledge_risk:true 和那句话，就会关掉。只有'+COVERS+'，才不用再问、带 covers_risk:true。'+ASK_PLAINLY+'。只想看不想关用 preview:true。本窗（或本窗交接出的续窗）用 temporary 开的临时窗口，用完只填 panes 就直接关。用户让本窗关掉自己时，先按 self-close 技能收尾，再单独填本窗面板号：本轮回复写完、回到空闲后自动关，这期间又有新消息、输入框有草稿或冒出新的后台活就不关。',{
    panes:{type:'array',minItems:1,maxItems:30,uniqueItems:true,items:pane},
    names:{type:'array',minItems:1,maxItems:30,items:{type:'string',minLength:1,maxLength:160},description:'和 panes 一一对应的窗口名，可只写认得出的一段。对不上的不关'},
    instruction,
    preview:{type:'boolean',description:'只看不关：返回每个窗口的名字、状态和风险'},
    acknowledge_risk:{type:'boolean',description:'用户看过风险后仍要关。instruction 填用户看过之后说的那句'},
    covers_risk:{type:'boolean',description:'和 acknowledge_risk 一起用，只在 instruction 那句话虽然早于风险汇报、但'+COVERS+'时填。只是说了要关不算：'+ASK_FIRST},
    force:{type:'boolean',description:'旧写法，等同 acknowledge_risk'},check:{type:'string',description:'旧写法，收下不用'}
  },['panes']),
  schema('takeover','用户明确指定本窗接手原主窗时才用。先预览，再带 check 和 instruction 执行。接管其任务及回报；老窗口在干活、输入框确实空着的，先让它停下；输入框有字、排着消息、停在提示上或认不准的，不送任何键。接管完整成功后核实空闲并自动关掉老窗口；用户说了要保留老窗口就带 keep_source:true。老窗口有草稿、后台进程，或没停下：照样接管，老窗口保留，reason 里写原因；source 是 running-kept 说明它这一轮可能还在跑，先别动同一批文件。只有老窗口的身份或任务归属核不准才不接管，报错写明是哪一项。单纯读会话不接管。',{
    from_pane:pane,session_id:session,instruction,check,keep_source:{type:'boolean',description:'用户说了要保留老窗口填 true，接管完不关它；要关填 false。不填时，用户的话里有保留、别关的意思就不关'}
  },['from_pane','session_id']),
  schema('tell','给本机任意 AI 窗口说事：答复、告知影响手上工作的情况、问必须答的问题，不派新活。要对方改或测，派 agent_tasks 后台任务，工作目录写目标项目。对方输入框里有没发出去的字、停在选择或审批上，就不投，先短等一会儿；还是不行返回 state:"queued"，等它空下来由窗口巡查按先后投，不用重发。',{
    to:{type:'string',minLength:1,maxLength:160,description:'窗口名，可只写认得出的一段；也可以直接写面板号，如 w4:pGB'},
    urgent:{type:'boolean',default:false,description:'普通消息不填。撞设备、立即停手、文件冻结变更等急事填 true。忙时确认仍排队才按立即送出快捷键插进当前轮，Codex 原生在当前步骤后读取。'},
    text:{type:'string',minLength:1,maxLength:8000,description:'要说的话。第一句写清什么事，对方只看得到文字'}
  },['to','text'])
];
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
// 投话出口不收的那些字符（和 notify-window 的 checkText 同一份）：入口就拒，不收下再丢
const CONTROL_CHARS=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const exact=sameTarget;
function poolQuotaExhausted(w,deps) {
  try {
    // Resolve the recipient's account from its bound session, never from the sender's defaults.
    const owner=(deps.sessionOwner||sessionOwner)(w.client,w.sessionId);
    if(!owner?.account) return false;
    const snapshot=JSON.parse(fs.readFileSync(dataPaths().quotaLatest,'utf8'));
    if(!snapshot?.accounts || !Object.hasOwn(snapshot.accounts,owner.account)) return false;
    const quota=snapshot.accounts[owner.account], now=Date.now();
    // Use the pool's existing reading for up to ten minutes. A depleted window
    // is evidence only while its reset time is still in the future.
    return quota?.status==='ok' && Number.isFinite(quota.observedAt) &&
      quota.observedAt<=now && now-quota.observedAt<=600000 && Array.isArray(quota.windows) &&
      quota.windows.some(window=>window.state==='known' && window.remainingPercent===0 &&
        Number.isFinite(window.resetsAt) && window.resetsAt>now);
  } catch {return false;}
}

function nativeQuotaExhausted(w,deps) {
  try {
    return Boolean((deps.quotaFailure||quotaFailure)(w) ||
      (agentOf(w.client).window?.strictTurn && (deps.sample||nativeSample)(w)?.quotaExhausted));
  } catch {return false;}
}

export const manualActions=deps=>build(deps).tools;
// 给窗口巡查用：同一套核查和关窗步骤，不需要主窗身份。
export function temporaryCloser({herdr,store,...deps}) {
  const {closeTemporary}=build(deps);
  return (w,options)=>closeTemporary({herdr,store,actor:null},w,options);
}

function build(deps={}) {
 const temporary=deps.temporary||createTemporaryWindows();
 const tells=deps.tells||createTellQueue();
 const get=deps.context||context, sleep=deps.sleep||wait, read=deps.screen||visibleScreen;
 const messages=deps.messages||windowMessages;
 const riskLog=deps.riskLog||createRiskLog();
 const background={transfer:transferTasks,count:schedulerTaskCount,...deps.background};
 const tasksOf=deps.background?.count
   ? session=>({ok:true,value:Array.from({length:background.count(session)},(_,i)=>({name:String(i+1)}))})
   : deps.background?.list ? session=>deps.background.list(['list','--parent',session]) : undefined;
 const inspectorFor=(c,sample=deps.sample)=>createInspector({herdr:c.herdr,store:c.store,sleep,screen:read,pause:deps.pause,
   ...(sample&&{sample}),...(deps.blank&&{blank:deps.blank}),...(tasksOf&&{tasks:tasksOf}),
   ...(deps.tree&&{processes:(_,w)=>deps.tree(w)}),
   lastRequest:w=>{const last=messages(w)?.[Symbol.iterator]().next().value;return last?.source==='user'?last.text:undefined;}});
 const windowsOf=c=>lineage(c.actor,deps.links||c.links||createHandoffLinks());
 const consent=(text,windows)=>verifyInstruction(text,windows,{read:messages});
 function main() {
   const c=get();
   if(!c.actor?.verified||!c.actor.canDispatch||c.probe(c.actor)!=='live') throw Error('需要已核验的普通窗口或主窗');
   return c;
 }
 function getPane(c,id) {
   const raw=readPane(c.herdr,id);
   if(!raw) return null;
   const w=paneIdentity(raw);
   if(!w||!w.sessionId&&raw.agent_session?.value) throw Error('没有可核实的面板身份');
   return w;
 }
 function ioFor(c,w) {
   const check=()=>{
     if(c.actor&&(c.probe(c.actor)!=='live'||c.actor.paneId===w.paneId)||!exact(getPane(c,w.paneId),w)) throw Error('窗口身份变化');
   };
   const readAgent=()=>{
     check();
     const a=c.herdr('agent','get',w.paneId)?.result?.agent;
     if(!exact(paneIdentity(a),w)) throw Error('目标身份已变');
     return withNativeIdle(a,{read});
   };
   return {pane:w.paneId,expected:w,check,readAgent,readScreen:()=>read(w.paneId),
     sendKeys:(id,...keys)=>{if(readAgent().focused!==false) throw Error('目标正在使用，无法发送停止键');(c.action||c.herdr)('pane','send-keys',id,...keys);}};
 }
 // 回给调用方看的那部分
 const report=({pane,name,status,composer,turn,lastRequest,reasons,kinds})=>
   ({pane,name,status,composer,turn,...(lastRequest&&{last_request:lastRequest}),reasons,kinds});
 // 临时窗口直接关的条件就是「一条风险都没有」。apply=false 只核查；beforeClose 在发关闭命令前调用。
 async function closeTemporary(c,w,{apply=true,beforeClose}={}) {
   const pane=w.paneId;
   let seen;
   try { seen=await inspectorFor(c).settle(w,POLICY.temporary); }
   catch(e) { return {pane,name:pane,state:'preserved',reasons:[e.message],kinds:['unverified']}; }
   if(seen.risks.length) return {...report(seen),state:'preserved'};
   if(!apply) return {pane,name:seen.name,state:'closable'};
   beforeClose?.();
   const closed=await closePane(w,{herdr:c.herdr,sleep});
   if(closed.state==='closed') temporary.markClosed(pane);
   return {pane,name:seen.name,...closed};
 }
 // 记录是不是本窗开的临时窗口。开窗的旧窗已经交接掉的，续窗算它；临时窗口自己交接出的续窗也算。
 function ownTemporary(c,w) {
   const links=deps.links||c.links||createHandoffLinks();
   if(!w.absent&&!w.sessionId) {
     const launch=temporary.fromLaunch(w);
     return Boolean(launch && (sameWindow(launch.owner,c.actor) || sameWindow(links.follow(launch.owner,c.probe),c.actor)));
   }
   const saved=temporary.read(w.paneId);
   const missing=!w.absent && !(saved && stillTemporary(saved,w));
   const found=missing ? temporary.fromLaunch(w) : null;
   const record=found || (missing && inheritTemporary(temporary,links,w,from=>c.probe(from)==='gone')) || saved;
   if(!record || (w.absent ? !record.closedAt : !stillTemporary(record,w))) return false;
   if(!sameWindow(record.owner,c.actor) && !sameWindow(links.follow(record.owner,c.probe),c.actor)) return false;
   if(found) temporary.write(found); // 补登记，关掉后才记得住
   return true;
 }
 // 给的名字对不对得上：标签名、客户端标题有一个包含就算。对得上返回 null。
 function wrongName(c,w,want) {
   if(want===undefined||w.absent) return null;
   const plain=x=>String(x??'').replace(/\s+/g,' ').trim();
   const raw=readPane(c.herdr,w.paneId), names=[raw?.terminal_title_stripped,raw?.title];
   try { names.push(c.herdr('tab','get',w.tabId)?.result?.tab?.label); } catch { /* 读不到标签就只看标题 */ }
   const known=[...new Set(names.map(plain).filter(Boolean))];
   return plain(want)&&known.some(name=>name.includes(plain(want))) ? null :
     '名字对不上，没关：给的是「'+want+'」，这个面板现在是「'+(known.join('／')||'没有名字')+'」';
 }
 // 用户指定关掉的是旧子窗时，在它的台账上记一笔
 async function recordChildClosed(c,w) {
   const reg=(deps.registration||readWindowRegistration)(w.paneId);
   if(reg?.role!=='child' || !reg.token || !sameWindow(reg.window,w)) return;
   const binding=c.store.binding(reg.task);
   if(!binding||binding.returnReporter||!sameWindow(binding.owner,reg.parent)) return;
   await withControl(reg.task,db=>{
     const row=ledgerRow(binding);
     if(!row||closedRow(row)||row[1]!==w.paneId||getPane(c,w.paneId))return;
     markStoppedClose(binding,row,'closed','用户指定');
     db.set('close',{state:'closed-recorded',detail:'用户指定，已关闭',at:Date.now()});
   });
 }
 const toast=(title,text)=>{try{(deps.toast||windowsToast)(title,text);}catch{/* 通知弹不出不影响结果 */}};
 // 等本轮写完再关，交给后台进程：写完之前会话里不能再有新的输入。
 function closeSelf(c,w,name,audit,risks) {
   // 用户确认时具体是哪几个进程和任务：等待期间多出来的不在里面
   const confirmed={};
   for(const r of audit?risks:[]) if(r.items) (confirmed[r.kind]??=[]).push(...r.items);
   const req=Buffer.from(JSON.stringify({window:w,name,lastInput:latestInput(w,messages),audit,...(audit&&{confirmed}),maxMs:10*60_000})).toString('base64url');
   const child=(deps.spawn||spawn)(process.execPath,[publicScript('bin/window-self-close.mjs'),req],{detached:true,stdio:'ignore',windowsHide:true,env:process.env});
   child.on?.('error',()=>{});child.unref?.();
   return {pane:w.paneId,state:'closing-self',note:'本轮回复写完、回到空闲后自动关；这期间又有新消息进来、输入框有草稿、冒出新的后台进程或任务，或 10 分钟内没空下来，就不关并弹通知'};
 }
 async function close_window(args) {
   const c=get(), alone=args.panes.length===1&&args.panes[0]===c.actor?.paneId;
   // 关自己不需要能派活：子窗也能关自己
   if(!c.actor?.verified||!(c.actor.canDispatch||alone)||c.probe(c.actor)!=='live') throw Error('需要已核验的普通窗口或主窗');
   if(!alone&&args.panes.includes(c.actor.paneId)) throw Error('关本窗要单独做：先关别的窗，最后再关本窗');
   if(args.names&&args.names.length!==args.panes.length) throw Error('names 要和 panes 一一对应');
   const inspector=inspectorFor(c), policy=alone?POLICY.self:POLICY.named;
   const all=args.panes.map((id,i)=>{
     try {
       const w=getPane(c,id)||{paneId:id,absent:true};
       return {w,wrong:wrongName(c,w,args.names?.[i]),temporary:!alone&&args.preview!==true&&ownTemporary(c,w)};
     } catch(e) {return {w:{paneId:id},failed:e.message};}
   });
   // 旧写法第一次调用只有 panes：当预览。临时窗口没有这一步，直接关。
   const preview=args.preview===true||!args.instruction;
   const results=[], targets=[];
   for(const item of all) {
     if(item.wrong||!item.temporary) {targets.push(item);continue;}
     const done=item.w.absent?{pane:item.w.paneId,state:'absent'}:await closeTemporary(c,item.w);
     // 不满足直接关的条件：用户这次说了要关，就和别的窗口一样由用户看过风险决定；
     // 没说的是主窗自己收临时窗口，照实回原因，不叫它去问用户
     if(done.state!=='preserved') results.push(done);
     else if(args.instruction) targets.push(item);
     else results.push({...done,next:'这是你开的临时窗口，这次没关成的原因是：'+done.reasons.join('，')+'。不用问用户；条件满足后再调一次，或等巡查收。'});
   }
   if(!targets.length) return {results};
   // 旧写法要带回一个凭据，只求格式对，执行时不看
   const token=(...ids)=>hash([c.actor.sessionId,...ids])+'.'+hash('');
   const remember=(w,seen)=>{if(seen.kinds.length&&!seen.kinds.includes('identity')) riskLog.report(c.actor,w,seen.kinds);};
   if(preview) {
     const looked=targets.filter(({w,failed})=>!w.absent&&!failed), views=inspector.inspectAll(looked.map(x=>x.w),policy);
     const details=targets.map(item=>{
       const {w,wrong,failed}=item;
       const base={pane:w.paneId,check:token(w.paneId)};
       if(w.absent) return {...base,state:'absent',reasons:[]};
       try {
         if(failed) throw Error(failed);
         const seen=views[looked.indexOf(item)];
         if(seen.error) throw seen.error;
         remember(w,seen);
         return {...base,...report(seen),...(wrong&&{name_mismatch:wrong})};
       } catch(e) {return {...base,reasons:[e.message],kinds:['identity']};}
     });
     return {state:'preview',check:token(...targets.map(x=>x.w.paneId)),targets:targets.map(x=>x.w),details,
       note:(alone?'这是本窗，执行后等本轮回复写完、回到空闲就自动关。':'')+'还没关。用户要求关就带 instruction 再调一次；reasons 里有风险的，先'+ASK_FIRST+'，再带 acknowledge_risk:true 和那句话。'+ASK_PLAINLY+'。'+OLD_SESSION,
       ...(results.length?{results}:{})};
   }
   const kin=windowsOf(c), message=consent(args.instruction,kin), accept=args.acknowledge_risk===true||args.force===true;
   const forced=[];
   for(const {w,wrong,failed} of targets) {
     const pane=w.paneId;
     if(w.absent){results.push({pane,state:'absent'});continue;}
     if(wrong||failed){results.push({pane,state:'preserved',reason:wrong||failed});continue;}
     try {
       const seen=alone?inspector.inspect(w,policy):await inspector.settle(w,policy);
       if(seen.gone){results.push({pane,name:seen.name,state:'absent'});continue;}
       if(seen.kinds.includes('identity')) throw Error(seen.reasons.join('，'));
       let audit;
       if(seen.risks.length) {
         const why=accept?acknowledged(seen.kinds,riskLog.reported(kin,w),message,args.covers_risk===true):'fresh';
         remember(w,seen);
         if(why) {
           results.push({...report(seen),state:'preserved',check:token(pane),next:why==='early'
             ? '没关：引用的这句话早于风险汇报。'+ASK_FIRST+'，用那句话再调。只有'+COVERS+'，才用原句加 covers_risk:true。'+ASK_PLAINLY+'。'+OLD_SESSION
             : (accept?'没关：这次有以前没报过的风险。':'没关。')+ASK_FIRST+'，再带 acknowledge_risk:true 和那句话调。只有'+COVERS+'，才直接带 acknowledge_risk:true 和 covers_risk:true。'+ASK_PLAINLY+'。'+OLD_SESSION});
           continue;
         }
         audit=auditEntry(c.actor,w,seen.kinds,message);
         // 用户看过风险后确认：正在生成也照关（用户 2026-12-20「我说关那就必须能关」），只要身份没变。
         if(!exact(getPane(c,pane),w)) throw Error('窗口身份变化');
       }
       if(alone) {results.push(closeSelf(c,w,seen.name,audit,seen.risks));continue;}
       const item={pane,name:seen.name,...await closePane(w,{herdr:c.herdr,sleep})};
       // 没核实到退出的也要留底、告诉用户：命令已经发出去了
       if(audit) {
         forced.push({state:item.state,name:seen.name});
         (deps.notice||notice)('close/'+pane+'/'+w.sessionId,{kind:item.state==='closed'?'close-risk':'close-unverified',window:w,name:seen.name,
           text:forcedText(item.state,[(seen.name===pane?'':'「'+seen.name+'」')+'（面板 '+pane+'）'])+'。当时的风险：'+seen.reasons.join('，').slice(0,300)});
         try{riskLog.audit({...audit,result:item.state});}catch(e){item.audit_warning='审计没记上：'+e.message;}
       }
       if(item.state==='closed'){
         try{await recordChildClosed(c,w);}catch(e){item.ledger_warning=e.message;}
       }
       results.push(item);
     } catch(e){results.push({pane,state:'preserved',reason:e.message});}
   }
   for(const state of new Set(forced.map(x=>x.state))) toast(displayName(),forcedText(state,forced.filter(x=>x.state===state).map(x=>x.name)));
   return {results};
 }
 async function takeover(args) {
   const c=main(), id=args.from_pane;
   if(id===c.actor.paneId) throw Error('不能接管本窗');
   const live=getPane(c,id);
   if(live&&live.sessionId!==args.session_id) throw Error('原面板已换会话');
   const bindings=[], panes=paneList(c.herdr);
   inOnePass(c.store,()=>{ for(const t of c.store.tasks()) {
     const b=c.store.binding(t);
     if(!b || b.returnReporter && settledTask(c.store,b,null,panes))continue;
     const prev=c.store.ownerOf(b);
     if(!b.returnReporter && settledTask(c.store,b,prev))continue;
     if(prev.paneId===id && prev.sessionId===args.session_id && (!live||sameWindow(live,prev))) bindings.push({b,prev});
   } });
   // 原主窗已关、也没有旧系统任务时，只要调度程序里还有它派的后台任务，照样可以接管。
   const listTasks=(session)=>{
     const response=(deps.background?.list||schedulerCall)(['list','--parent',session]);
     if(!response.ok||!Array.isArray(response.value)||response.value.some(t=>!t.id||t.parent!==session))
       throw Error('后台任务归属无法核实：'+(response.reason||'清单不可用'));
     return response.value;
   };
   const originalTasks=deps.background?.count?null:listTasks(args.session_id);
   const queued=originalTasks?.length??background.count(args.session_id);
   const source=live||bindings[0]?.prev||(queued?{paneId:id,sessionId:args.session_id,absent:true}:null);
   if(source?.absent && c.herdr('agent','list')?.result?.agents?.some(a=>a.agent_session?.value===args.session_id||reportedSessionId(a)===args.session_id)) throw Error('这个会话还开在别的面板里，请写那个面板号');
   if(!source||bindings.some(({prev})=>!sameWindow(prev,source))) throw Error('没有可核验的原主窗');
   const reg=(deps.registration||readWindowRegistration)(id);
   if(reg?.role==='child'&&(sameWindow(reg.window,source)||source.absent&&reg.window?.sessionId===source.sessionId)) throw Error('目标是子窗，请通过原主窗管理');
   const tasks=bindings.map(({b})=>b.task).sort();
   const items=[{...source,tasks}];
   // 指纹只认目标本身，不掺用户消息 ID：预览就是给用户看完再执行的，本来就要跨轮。
   const fingerprint=hash([c.actor.sessionId,'takeover',items,false]);
   if(!args.check) return {state:'preview',check:fingerprint,targets:items,...(queued?{background_tasks:queued}:{}),
     session_log:source.absent?undefined:captureCursor(source)?.file,note:'接管成功后自动关老窗口；用户说了要保留它，执行时带 keep_source:true'};
   if(args.check!==fingerprint) throw Error('目标已变，重新预览后再执行');
   const kin=windowsOf(c), request=consent(args.instruction,kin), inspector=inspectorFor(c);
   const oldCursor=live ? captureCursor(live) : null;
   // 接管期间用户又往老窗口说了话，就不关它
   const oldInput=live ? (deps.oldInput||(w=>()=>verifyOldInput({from:w,cursor:oldCursor})))(live) : null;
   // 这几类过一会儿自己会好，值得再看几次
   const passing=e=>Array.isArray(e.kinds)&&e.kinds.every(kind=>['busy','focused'].includes(kind));
   const clear=seen=>{if(seen.risks.length) throw Object.assign(Error(seen.reasons.join('，')),{kinds:seen.kinds});return seen;};
   async function patiently(step) {
     for(let attempt=0;;attempt++){
       try{return await step();}
       catch(e){if(attempt>=5||!passing(e)) throw e;await sleep(500);}
     }
   }
   // 接不接只看身份和归属：老窗口停没停稳不影响接管，任务转走以后它再动这些任务会被归属检查拒掉。
   const check=()=>live ? exact(getPane(c,id),live) : !getPane(c,id);
   let wasWorking=false, unstopped=null; // unstopped：它没停下的原因，写给用户看
   /**
    * 干活时能不能按停，能就返回 null。会排队的用到线提醒那一套看输入框（底栏的「esc to interrupt」不算提示）；
    * 还排着消息时也不按：按停会把排着的话退回输入框。
    */
   function untouchable(agent) {
     const own=agentOf(live.client).window;
     if(!own?.interruptHint&&!own?.tui) return unsupported(live.client,'按停');
     if(!own.queueLogged) return emptyPrompt(live.client,read(id)) ? null : '输入框里有字或停在提示上';
     const blocker=readiness.inputBlocker(agent,read);
     if(blocker) return {draft:'输入框里有没发出去的字',approval:'停在等选择或审批的提示上'}[blocker] ?? '认不准它的输入框是不是空的';
     return own.composer.queuedHint.test(readComposer(live.client,id,read)??'') ? '还排着没处理的消息' : null;
   }
   /** 能安全按停就先按停。输入框有字、停在选择或审批提示上、认不准的一个键都不送。返回没停下的原因，停稳了返回 null。 */
   async function stopOld() {
     try {
       const channel=ioFor(c,live), agent=channel.readAgent(), status=agent.agent_status;
       if(status==='blocked') return '老窗口停在等选择或审批的提示上，没有碰它';
       if(status==='working'){
         wasWorking=true;
         const held=untouchable(agent);
         if(held) return '老窗口还在干活，'+held+'，没有打断它，它这一轮还在跑';
         const result=await interrupt(live,channel);
         if(!result.ready) return '老窗口还在干活，没能让它停下（'+result.reason+'），它这一轮可能还在跑';
       }
       // 停没停用交接那一份判断：被按停、额度用完、出错停下也算停了
       const halted=inspectorFor(c,deps.turnEnd||deps.sample||turnEnd);
       await patiently(async()=>clear(await halted.settle(live,POLICY.adopt)));
       return null;
     } catch(e) {return '老窗口停没停核不准：'+e.message;}
   }
   if(live) {
     unstopped=await stopOld();
     // 身份再单独核一遍：面板和客户端两处报的都得是那个会话
     let seen;
     try {seen=inspector.look(live,POLICY.adopt);} catch(e) {throw Error('没接管：老窗口的身份核不准（'+e.message+'）');}
     if(seen.kinds.includes('identity')) throw Error('没接管：老窗口的身份核不准（'+seen.risks.find(r=>r.kind==='identity').text+'）');
   }
   const results=[];
   for(const {b} of bindings) {
     try {
       await withControl(b.task,db=>{
         if(!check()) throw Error('老窗口的身份核不准：面板里的会话、终端或标签变了');
         if(!sameWindow(c.store.ownerOf(b),source) || (!b.returnReporter&&settledTask(c.store,b,source))) throw Error('任务归属核不准：它已经不在老窗口名下，或刚了结');
         (deps.remember||rememberTask)(c.actor,b.task);
         const moved=c.store.adopt(b.task,{ledger:b.ledger,fromPane:id,next:c.actor,probe:c.probe,supervised:{source,recheck:check}});
         if(!moved||!sameWindow(c.store.ownerOf(b),c.actor)) throw Error('接管登记未通过');
         for(const k of ['stop','close']) {
           const v=db.get(k);
           if(v && sameWindow(v.owner,source)) db.set(k,{...v,owner:snapshotWindow(c.actor)});
         }
         db.set('manual-transfer',{from:source.sessionId,to:c.actor.sessionId,at:Date.now()});
       });
       const last=c.store.latest(b.task);
       results.push({task:b.task,state:'adopted',report:last?.disposition,unread:c.store.list(b.task,c.actor,c.probe).length});
     } catch(e){results.push({task:b.task,state:'preserved',reason:e.message});}
   }
   // 旧系统的任务都接过来了，才转后台任务的归属；有没接成的就都留在原窗，处理完再接一次。
   let moved;
   if(queued && results.every(x=>x.state==='adopted')) {
     if(check()) {
       let toName;try{toName=nativeReadback(c.actor).title||undefined;}catch{/* 没名字就不带 */}
       moved=background.transfer({from:args.session_id,to:c.actor.sessionId,toName,toClient:c.actor.client});
     } else moved={state:'skipped',reason:'老窗口的身份核不准：面板里的会话、终端或标签变了'};
   }
   if(originalTasks && moved?.state==='moved'){
     try {
       const received=new Set(listTasks(c.actor.sessionId).map(t=>t.id));
       if(listTasks(args.session_id).length||originalTasks.some(t=>!received.has(t.id)))
         moved={state:'skipped',reason:'后台任务接管回读不一致'};
     }catch(e){moved={state:'skipped',reason:e.message};}
   }
   const complete=results.every(x=>x.state==='adopted')&&(!queued||moved?.state==='moved');
   let closure=live?unstopped?'running-kept':'stopped-kept':'gone', reason;
   if(live) {
     try {
       if(!complete) throw Error('接管没有全部完成');
       if(args.keep_source) throw Error('用户要求保留老窗口');
       // 开着的旧会话不知道有 keep_source：没带这一项，用户又说过要保留，就不关。带了只认参数
       if(args.keep_source===undefined&&wantsKept(request,kin,{read:messages}))
         throw Error('用户的话里有保留窗口的意思，老窗口没关。他要关就带 keep_source:false 或用 close_window');
       if(unstopped) throw Error(unstopped);
       if(wasWorking) throw Error('接管时老窗口正在干活，保留现场');
       const guard=()=>{
         ioFor(c,live).check();
         if(consent(args.instruction,kin).id!==request.id) throw Error('用户指令有变化');
         oldInput();
         const pending=(tasksOf||(session=>schedulerCall(['list','--parent',session])))(live.sessionId);
         if(!pending.ok||!Array.isArray(pending.value)||pending.value.length) throw Error('后台任务归属未核实移交完成');
       };
       await patiently(async()=>{
         guard();
         const settled=clear(await inspector.settle(live,POLICY.takeover));
         if(settled.focused===true){
           guard();
           c.herdr('agent','focus',c.actor.paneId);
           await sleep(500);
           const next=c.herdr('pane','get',c.actor.paneId)?.result?.pane;
           if(!exact(paneIdentity(next),c.actor)||next.focused!==true) throw Object.assign(Error('接管窗口焦点未核实'),{kinds:['focused']});
         }
         guard();
         // 关之前最后看一眼，这次焦点也要在别处
         if(clear(inspector.look(live)).mark!==settled.mark) throw Object.assign(Error('状态在变化'),{kinds:['busy']});
       });
       ({state:closure,reason}=await closePane(live,{herdr:c.herdr,sleep}));
       if(closure!=='closed') reason='原窗口退出未核实'+(reason?'：'+reason:'');
     }catch(e){reason=unstopped&&e.message!==unstopped?e.message+'；'+unstopped:e.message;}
     if(closure==='running-kept') reason+='。它可能还在动，你看不到它做了什么：先别动同一批文件，别重复处理同一条消息';
   }
   return {state:complete?'adopted':'partial',results,...(moved?{background:moved}:{}),source:closure,...(reason?{reason}:{}),session_log:oldCursor?.file};
 }
 const allWindows=async()=>((await (deps.map||windowMap)()).items||[]);
 // 按窗口名或面板号找一个活着的 AI 窗口。名字可以只写一段，但必须只对上一个。
 async function findWindow(c,to) {
   const want=String(to).trim();
   if(/^w[0-9a-zA-Z]+:p[0-9a-zA-Z]+$/.test(want)) {
     const w=getPane(c,want);
     if(!w?.sessionId) throw Error('没有这个面板：'+want);
     return w;
   }
   const list=(await allWindows()).filter(x=>x.name&&x.id!==c.actor.paneId);
   const same=list.filter(x=>x.name===want);
   const near=same.length?same:list.filter(x=>x.name.includes(want));
   if(!near.length) throw Error('没有叫这个名字的窗口，先用 window_map 看现在都有谁');
   if(near.length>1) throw Error('这个名字对上了好几个窗口，写全名或直接写面板号：'+near.map(x=>x.name+'（'+x.id+'）').join('；'));
   const w=getPane(c,near[0].id);
   if(!w?.sessionId) throw Error('这个窗口已经不在了：'+near[0].name);
   return w;
 }
 async function tell(args) {
   const c=main();
   const w=await findWindow(c,args.to);
   if(w.paneId===c.actor.paneId) throw Error('不能发给本窗');
   if(!agentOf(w.client).window?.composer) throw Error(unsupported(w.client,'往窗口里投话')+'，没发');
   const agent=c.herdr('agent','get',w.paneId)?.result?.agent;
   if(!exact(paneIdentity(agent),w)) throw Error('目标窗口的身份已经变了，没发');
   // 四家均使用原生会话终止证据或该账号尚未重置的耗尽快照。
   if(nativeQuotaExhausted(w,deps)||poolQuotaExhausted(w,deps))
     throw Error('对方额度耗尽，没人会处理，消息未投递。要它做的事请改派 agent_tasks 后台任务。');
   // 换行在有的客户端等于「发送」，整条压成一行再投。
   // 让对方一眼看出是谁发的：先用窗口名，查不到才退回面板号。
   const known=await allWindows();
   const fromWin=known.find(x=>x.id===c.actor.paneId);
   const toWin=known.find(x=>x.id===w.paneId);
   const me=fromWin?.name||c.actor.name||c.actor.paneId;
   const toName=toWin?.name??null;
   const fromWorkspace=fromWin?.workspace??c.actor.workspaceId??null;
   const toWorkspace=toWin?.workspace??w.workspaceId??null;
   const body='【窗口消息·来自 '+me+'】'+String(args.text).trim().replace(/\s*\n\s*/g,'；');
   // 收下就得投得出去：排队那条路也是这一关，入口拒掉的不会变成「收了又丢」
   if(CONTROL_CHARS.test(body)) throw Error('要说的话里有控制字符，没发：去掉再说一次');
   if(body.length>TELL_TEXT_MAX) throw Error('要说的话太长了（连上开头 '+body.length+' 字），没发：分几条说');
   const urgent=args.urgent===true;
   const queued=why=>{
     tells.add({to:w,toName,toWorkspace,from:c.actor,fromName:me,fromWorkspace,text:body,why,urgent});
     return {state:'queued',urgent,pushed:false,pane:w.paneId,client:w.client,to:toName??w.paneId,reason:why,
       note:'没投，先排着：等它输入框空下来由窗口巡查按先后投，最多排 30 分钟，没送到会回话告诉你。不用重发。'};
   };
   const recordSent=(at)=>recordTellSent({
     at,from:c.actor,fromName:me,fromWorkspace,to:w,toName,toWorkspace,summary:body,urgent,
   },{root:tells.root});
   const readAgent=()=>c.herdr('agent','get',w.paneId)?.result?.agent;
   const gate=()=>{
     const live=readAgent();
     if(!exact(paneIdentity(live),w)) throw Error('目标窗口的身份已经变了，没发');
     // Herdr 仍报忙时必须检查忙时输入框，不能用历史空闲证据绕过。
     return {effective:live,why:readiness.inputBlocker(live,read)};
   };
   // 前面还排着给它的话，这条跟在后面，不插队
   const ahead=tells.pending(w);
   if(ahead.length) return queued('前面还有 '+ahead.length+' 条排着给它的消息');
   // 用户多半马上就把手上这句发出去了，先短等一会儿
   let seen=gate();
   for(let waited=0;seen.why&&waited<TELL_TIMES.waitMs;waited+=TELL_TIMES.pollMs) {
     await sleep(TELL_TIMES.pollMs);
     seen=gate();
   }
   if(seen.why) return queued(whyText(seen.why));
   const own=agentOf(w.client).window;
   const cursor=urgent && own.pushKeys ? (deps.cursor||captureCursor)(w) : null;
   // 提交前最后一刻再看一眼：这会儿用户可能刚敲下第一个字
   seen=gate();
   if(seen.why) return queued(whyText(seen.why));
   // 只有空闲时才等它开始干活来确认送达。
   const idle=seen.effective.agent_status!=='working';
   const sentAt=Date.now();
   // Only retry a definite foreground rejection, never a timeout or ambiguous delivery.
   try {
     promptPane(c.action||c.herdr,w.paneId,body,...(idle?['--wait','--until','working','--timeout','30000']:[]));
   } catch (e) {
     if(!agentOf(w.client).window?.sharedSubmit||!/(?:^|：)agent_not_ready$/.test(e.message)) throw e;
     const ready=()=>{
       const live=c.herdr('agent','get',w.paneId)?.result?.agent;
       const screen=read(w.paneId);
       return exact(paneIdentity(live),w)&&live.focused===false&&['unknown','idle','done'].includes(live.agent_status)&&
         emptyCodexComposer(screen,w.client)&&!offersInterrupt(w.client,screen)&&!offersTerminalStop(screen,w.client);
     };
     const check=()=>{if(!exact(getPane(c,w.paneId),w)) throw Error('目标会话已变化');};
     const settings=nativeSessionSettings(w.client,w.sessionId);
     await (deps.submitShared||submitSharedCodexHandoff)(w,null,body,{herdr:c.herdr,message:true,ready,check,settings});
     recordSent(sentAt);
     return {state:'sent',pane:w.paneId,client:w.client,text:body,native:true,urgent,pushed:false};
   }
   recordSent(sentAt);
   if(urgent) {
     const result=!idle && cursor ? await confirmDelivery({target:w,cursor,marker:body,sentAt,whenBusy:'now',
       readAgent,box:id=>readComposer(w.client,id,read),action:c.action||c.herdr,sleep,attempts:8,interval:150,
       receipt:deps.receipt,queued:deps.queued}) : {};
     const note=idle?'提交时对方空闲，无需补按':own.busySteers?'已提交，由客户端在当前步骤后读取':
       result.consumed?'已进入会话记录，无需补按':result.pushed?'确认仍在排队，已按一次立即送出键':
       result.attempted?'已提交，立即送出按键结果未确认，不重试':'已提交，未核实仍可安全立即送出，未补按';
     return {state:'sent',pane:w.paneId,client:w.client,text:body,urgent,pushed:Boolean(result.pushed),note};
   }
   const note=seen.effective.agent_status==='working'?'对方正在忙，消息已提交':'消息已提交，未核实对方是否开始处理';
   return {state:'sent',pane:w.paneId,client:agent.agent,text:body,...(idle?{}:{note})};
 }
 return {tools:{close_window,takeover,tell},closeTemporary};
}
