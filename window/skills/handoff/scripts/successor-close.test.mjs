import '../../../test/guarded.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import {captureCursor} from '../../../bin/dispatch-native-evidence.mjs';
import {createHandoffLinks} from './handoff-links.mjs';
import {createTemporaryWindows} from '../../../bin/temporary-windows.mjs';
import {closeAccepted, digest, lateInput, nativeInputs, openings, printed, reapSplits, reviewPrompt, settleOwed, successorClose} from './successor-close.mjs';
import {codexNamingPrompt} from '../../../bin/window-naming.mjs';
import {sandboxRegistry,putTranscript} from '../../../bin/agents-registry.fixture.mjs';
import {withNativeIdle} from '../../../bin/dispatch-native-idle.mjs';
import {primaryAccount} from '../../../bin/agents-registry.mjs';
import {inspectEditor} from '../../../bin/dispatch-readiness.mjs';
import {agyRow, agyScreen, codexScreen, kimiScreen} from '../../../test/queue-screens.mjs';

// 一个用例里可能建几次夹具，还原一律回到最初的值
const realEnv=Object.fromEntries(['USERPROFILE','AGENTS_REGISTRY_FILE','CODEX_HOME','KIMI_CODE_HOME','CLAUDE_CONFIG_DIR']
  .map(key=>[key,process.env[key]]));
const restoreEnv=()=>{for (const [key,value] of Object.entries(realEnv)) {
  if (value===undefined) delete process.env[key]; else process.env[key]=value;
}};
function fixture(t,client='codex',native=false,pending=false,combined=false) {
  t.after(restoreEnv);
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'successor-close-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const links=createHandoffLinks(folder);
  const from={client,paneId:'w1:p1',tabId:'w1:t1',workspaceId:'w1',terminalId:'T1',sessionId:'aaa'};
  const to={...from,paneId:'w1:p2',terminalId:'T2',sessionId:'bbb'};
  const handoff=path.join(folder,'handoff.md'), ledger=path.join(folder,'ledger.md');
  fs.writeFileSync(handoff,'handoff body');
  fs.writeFileSync(ledger,'active');
  const offer={from,to,...(combined && {combinedNaming:true}),role:'ordinary',handoff,ledgers:[ledger],name:'next',bodyHash:digest('handoff body')};
  let inputFile;
  if (native && client==='agy') {
    const sandbox=sandboxRegistry(folder);
    process.env.USERPROFILE=folder;
    process.env.AGENTS_REGISTRY_FILE=sandbox.file;
    const owner=primaryAccount('agy');
    putTranscript(sandbox.homes,'agy',owner,from.sessionId);
    inputFile=putTranscript(sandbox.homes,'agy',owner,to.sessionId);
    offer.cursor=captureCursor(from);
    const message=openings(offer)[0]+reviewPrompt(offer);
    if (!pending) offer.receiptHash=digest(message);
    for (const text of combined ? [message] : [codexNamingPrompt(offer.name),message])
      fs.appendFileSync(inputFile,JSON.stringify({type:'USER_INPUT',status:'DONE',content:'<USER_REQUEST>\n26;2$y'+text+'\n</USER_REQUEST>\n<ADDITIONAL_METADATA>'})+'\n');
    if (pending) links.savePending({from,to,handoff,name:offer.name,text:message,review:offer,startedAt:Date.now()});
  } else if (native && client==='kimi') {
    process.env.KIMI_CODE_HOME=folder;
    const log=w=>path.join(folder,'sessions','test',w.sessionId,'agents','main','wire.jsonl');
    for (const w of [to,from]) {
      fs.mkdirSync(path.dirname(log(w)),{recursive:true});
      fs.writeFileSync(log(w),'{}\n');
    }
    offer.cursor=captureCursor(from);
    inputFile=log(to);
    const text=openings(offer)[0]+reviewPrompt(offer);
    fs.appendFileSync(log(to),JSON.stringify({type:'turn.prompt',origin:{kind:'user'},input:[{type:'text',text}]})+'\n');
  }
  if (native && client==='codex') {
    const sandbox=sandboxRegistry(folder);
    process.env.USERPROFILE=folder;process.env.AGENTS_REGISTRY_FILE=sandbox.file;delete process.env.CODEX_HOME;
    const owner=primaryAccount('codex');
    putTranscript(sandbox.homes,'codex',owner,from.sessionId);
    inputFile=putTranscript(sandbox.homes,'codex',owner,to.sessionId);
    offer.cursor=captureCursor(from);
  }
  if (native && client==='claude') {
    // 两个窗口的原生记录先放空，首句由用例自己写
    process.env.CLAUDE_CONFIG_DIR=folder;
    const log=w=>path.join(folder,'projects','test',w.sessionId+'.jsonl');
    fs.mkdirSync(path.dirname(log(to)),{recursive:true});
    for (const w of [to,from]) fs.writeFileSync(log(w),'{}\n');
    offer.cursor=captureCursor(from);
    inputFile=log(to);
  }
  if (!pending) links.offer(offer);
  const pane=w=>({pane_id:w.paneId,tab_id:w.tabId,workspace_id:w.workspaceId,terminal_id:w.terminalId,
    agent:client,agent_session:{agent:client,kind:'id',source:'herdr:'+(client==='agy'?'antigravity_cli':client),value:w.sessionId},
    agent_status:'idle',focused:false,state_change_seq:1,completion_seq:1,interactive_ready:true});
  const temporary=createTemporaryWindows(path.join(folder,'temporary'));
  const state={old:pane(from),next:pane(to),tasks:[{id:'one',unread:1}],commands:[]};
  const deps={temporary,actor:{...to,role:'ordinary',verified:true},
    identify: async()=>({pane:to.paneId,sessionId:to.sessionId,client}),
    herdr:(kind,action,id)=>{
      if (action==='get') {
        if (kind==='tab') return {result:{tab:{label:state.label ?? 'next',tab_id:from.tabId,workspace_id:from.workspaceId,focused:state.tabFocused===true}}};
        const found=id===from.paneId?state.old:state.next;
        if (!found) throw Object.assign(Error('gone'),{code:'pane_not_found'});
        return {result:{[kind]:found}};
      }
      if (kind==='agent'&&action==='focus') {
        assert.equal(id,to.paneId);
        assert.equal(state.tabFocused,true);
        assert.equal(state.old.focused,true);
        state.commands.push('focus');
        if (!state.failFocus) {state.old.focused=false;state.next.focused=true;}
        return {};
      }
      if (kind==='pane'&&action==='close') {
        assert.equal(id,from.paneId);
        assert.equal(links.read(id).acceptance.offer,digest(offer));
        assert.equal(state.tasks.length,0);
        state.commands.push('close');
        if (!state.failClose) state.old=null;
        return {};
      }
      throw Error('Unexpected '+kind+' '+action);
    }, wait:async()=>{}, title:()=>({title:'next'}), delivery:()=>{},input:()=>{},
    list:session=>session===from.sessionId?state.tasks:(state.received || []), owner:id=>state.owners?.[id], transfer:params=>{
      assert.equal(params.from,from.sessionId);assert.equal(params.to,to.sessionId);
      state.commands.push('transfer');
      const moved=state.tasks.length;state.received=[...state.received || [],...state.tasks];state.tasks=[];
      return {state:'moved',moved,unread:1};
    }, processes:()=>[[1,2]],editor:()=>({composer:'empty'}),sample:()=>({id:'turn',ended:true,outcome:'complete'}),
    ...(client!=='claude' && {screen:()=>null})};
  if (native) {delete deps.delivery;delete deps.input;}
  const run=(command,check)=>successorClose(links,command,from.paneId,check,deps);
  const review=async()=> (await run('receive')).accept.split(' ').at(-1);
  return {links,state,deps,offer,run,review,inputFile};
}

for (const client of ['codex','claude','kimi','agy']) {
  test(client+' successor owns the verified close and replays safely',async t=>{
    const {state,run,review,links,offer}=fixture(t,client);
    const check=await review();
    assert.match(check,/^[a-f0-9]{64}$/);
    assert.equal(links.read(offer.from.paneId),null);
    assert.ok(links.busy(offer.from.paneId));
    assert.deepEqual(state.commands,[]);
    assert.equal((await run('accept',check)).state,'closed');
    assert.equal((await run('accept',check)).alreadyClosed,true);
    assert.deepEqual(state.commands,['transfer','close']);
    assert.equal(links.busy(offer.from.paneId),false);
  });
}
// 旧窗现在关不了：接手照样登记、任务照样转，旧窗不关，留给巡查接着核
const notYet={
  'draft': [f=>{f.deps.editor=()=>({composer:'draft'});},/没发出去的字/],
  'occupied': [f=>{f.state.old.focused=true;},/聚焦/],
  'still working': [f=>{f.state.old.agent_status='working';f.deps.editor=()=>({blocker:'working'});},/working/],
  'session still open': [f=>{f.deps.sample=()=>({ended:false});},/还没结束/],
  'background process': [f=>{f.deps.processes=()=>null;},/后台/],
  'changed input in final check': [f=>{f.deps.wait=async()=>{f.state.old.state_change_seq++;};},/占用变化/],
};
for (const [name,[change,reason]] of Object.entries(notYet)) {
  test('accepted, closing left to the patrol: '+name,async t=>{
    const f=fixture(t), {editor,sample,processes,wait}=f.deps, check=await f.review(), pane=f.offer.from.paneId;
    change(f);
    const result=await f.run('accept',check);
    assert.equal(result.state,'accepted');
    assert.match(result.reason,reason);
    assert.deepEqual(f.state.commands,['transfer']);
    assert.ok(f.links.read(pane).closes);
    assert.deepEqual(f.links.review(pane),f.offer);
    // 巡查这时去看，还是不关
    const waiting=await closeAccepted(f.links,pane,f.deps);
    assert.equal(waiting.state,'waiting',JSON.stringify(waiting));
    assert.match(waiting.reason,reason);
    // 条件满足了，巡查自己关掉，请求清掉
    Object.assign(f.deps,{editor,sample,processes,wait});
    Object.assign(f.state.old,{agent_status:'idle',focused:false});
    assert.equal((await closeAccepted(f.links,pane,f.deps)).state,'closed');
    assert.deepEqual(f.state.commands,['transfer','close']);
    assert.deepEqual(f.links.open(),[]);
    assert.equal((await f.run('accept',check)).alreadyClosed,true,'续窗再跑一次也认得出已经关了');
  });
}
test('旧窗还在动时，接手的提示写明先别动同一批文件；只是有草稿、后台进程、焦点让不过来的照旧直接开始',async t=>{
  for (const [name,[change]] of Object.entries(notYet)) {
    const f=fixture(t), check=await f.review();
    change(f);
    const result=await f.run('accept',check), quiet=['draft','occupied','background process'].includes(name);
    assert.equal(result.state,'accepted',name);
    if (name==='changed input in final check') continue; // 这时停没停都有可能
    assert.equal(result.oldWindowActive,quiet ? undefined : true,name);
    assert.match(result.note,quiet ? /直接开始干活/ : /先别动同一批文件.*别重复处理同一条消息/,name);
    assert.match(result.note,/记进告知让用户知道/);
    assert.doesNotMatch(result.note,/中控台|铃铛/);
  }
  // 有后台进程、同时还在干活的，按还在动算
  const f=fixture(t), check=await f.review();
  notYet['background process'][0](f);notYet['still working'][0](f);
  assert.equal((await f.run('accept',check)).oldWindowActive,true);
});
test('调度连不上：receive、accept 照样成功，欠账记下，旧窗照样关，恢复后补移交',async t=>{
  const f=fixture(t), pane=f.offer.from.paneId, {list,herdr}=f.deps;
  // 夹具默认要求任务先转完才许关窗，这里就是没转
  f.deps.herdr=(kind,action,id)=>{if (kind!=='pane'||action!=='close') return herdr(kind,action,id);f.state.commands.push('close');f.state.old=null;return {};};
  f.deps.list=()=>{throw Object.assign(Error('调度程序没响应'),{code:'scheduler_offline'});};
  const seen=await f.run('receive');
  assert.equal(seen.state,'review');assert.match(seen.tasksNote,/调度程序没响应/);
  const result=await f.run('accept',seen.accept.split(' ').at(-1));
  assert.equal(result.tasksOwed,true);
  assert.ok(f.links.read(pane).closes,'接手登记了');
  assert.deepEqual(f.links.owed().map(debt=>[debt.pane,debt.from,debt.to.sessionId]),[[pane,f.offer.from.sessionId,f.offer.to.sessionId]]);
  assert.equal(result.state,'closed');
  f.deps.list=list;
  assert.equal(settleOwed(f.links,f.links.owed()[0],{probe:()=>'live',deps:{list,transfer:f.deps.transfer}}).state,'moved');
  assert.deepEqual([f.links.owed(),f.state.tasks.length],[[],0]);
});
test('旧窗接手后又收到输入：还在答时标明续窗现在去核对会被拒，答完才标能核对',async t=>{
  const f=fixture(t), pane=f.offer.from.paneId, check=await f.review(), {editor,sample}=f.deps;
  notYet.draft[0](f);
  assert.equal((await f.run('accept',check)).state,'accepted');
  f.deps.editor=editor;f.deps.input=()=>[{text:'再加一条',attachments:[],reply:''}];
  f.deps.sample=()=>({id:'turn',ended:false});
  const answering=await closeAccepted(f.links,pane,f.deps);
  assert.deepEqual([answering.state,answering.ready],['input',false]);
  f.deps.sample=sample;
  const ready=await closeAccepted(f.links,pane,f.deps);
  assert.deepEqual([ready.state,ready.ready,ready.mark],['input',true,answering.mark]);
  assert.equal((await f.run('receive')).lateInputs.length,1);
});
// 接手登记了，旧窗没关
async function keptOpen(f,run,reason,name) {
  const result=await run;
  assert.equal(result.state,'accepted',name);
  if (reason) assert.match(result.reason,reason,name);
  assert.ok(f.state.old && !f.state.commands.includes('close'),name);
}
const failures={
  'wrong caller': f=>{f.deps.actor.sessionId='elsewhere';},
  'wrong terminal': f=>{f.state.old.terminal_id='changed';},
  'wrong tab': f=>{f.state.next.tab_id='changed';},
  'input after delivery': f=>{f.deps.input=()=>{throw Error('input');};},
  'wrong delivery': f=>{f.deps.delivery=()=>{throw Error('delivery');};},
  'handoff changed': f=>fs.appendFileSync(f.offer.handoff,' changed'),
  'ledger changed': f=>fs.appendFileSync(f.offer.ledgers[0],' changed'),
  'tasks changed': f=>f.state.tasks.push({id:'two'}),
  'title changed': f=>{f.deps.title=()=>({title:'other'});},
  'caller changes after transfer': f=>{
    const identify=f.deps.identify;
    let count=0;
    f.deps.identify=()=>++count<=2?identify():{pane:'w1:p9'};
  },
  'transfer unavailable': f=>{f.deps.transfer=()=>({state:'skipped'});},
  'unmoved background': f=>{f.deps.transfer=()=>({state:'moved'});},
  'title changes after transfer':f=>{
    const transfer=f.deps.transfer;
    f.deps.transfer=params=>{const result=transfer(params);f.deps.title=()=>({title:'changed'});return result;};
  },
  'registration changed': f=>{f.links.review=()=>({...f.offer,bodyHash:'invalid'});},
};
for (const [name,change] of Object.entries(failures)) {
  test('preserve both panes: '+name,async t=>{
    const f=fixture(t), check=await f.review();
    change(f);
    await assert.rejects(f.run('accept',check));
    assert.ok(!f.state.commands.includes('close'));
    if (!f.state.commands.includes('transfer')) assert.equal(f.links.read(f.offer.from.paneId),null);
  });
}
// 读一次失败就停下，保留两窗；不能当成「过一会儿会好」重试过去
test('读不到旧窗的输入框或后台进程就停',async t=>{
  for (const source of ['editor','processes']) {
    const f=fixture(t), check=await f.review(), real=f.deps[source];
    let reads=0;
    f.deps[source]=(...args)=>{if (!reads++) throw Error('读不到 '+source);return real(...args);};
    await assert.rejects(f.run('accept',check),new RegExp('读不到 '+source));
    assert.deepEqual(f.state.commands,[],source);
    assert.equal(reads,1,source);
  }
});
test('unconfirmed close is reported and the same successor can recheck',async t=>{
  const f=fixture(t);
  f.state.failClose=true;
  const result=await f.run('accept',await f.review());
  assert.equal(result.state,'accepted');
  assert.match(result.reason,/退出未确认/);
  assert.deepEqual(f.state.commands,['transfer','close']);
  f.state.failClose=false;
  assert.equal((await f.run('accept',await f.review())).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close','close']);
});

for (const client of ['codex','claude','kimi','agy']) {
  test(client+' forwards only the currently focused original tab, even if offer was unfocused',async t=>{
    const f=fixture(t,client);
    f.state.tabFocused=true;
    f.state.old.focused=true;
    assert.equal((await f.run('accept',await f.review())).state,'closed');
    assert.deepEqual(f.state.commands,['focus','transfer','close']);
  });
}
test('waits through working and inconsistent focus until idle without user help',async t=>{
  const f=fixture(t);
  const send=f.deps.herdr;
  let reads=0;
  f.state.old.agent_status='working';
  f.deps.herdr=(...args)=>{
    const result=send(...args);
    if (args[0]==='agent'&&args[1]==='get'&&args[2]===f.offer.from.paneId && ++reads<4)
      return {result:{agent:{...result.result.agent,focused:true}}};
    return result;
  };
  f.deps.wait=async()=>{f.state.old.agent_status='idle';};
  assert.equal((await f.run('accept',await f.review())).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
});
test('never focuses or closes a different active tab or unconfirmed focus transfer',async t=>{
  for(const failFocus of [false,true]) {
    const f=fixture(t);
    f.state.old.focused=true;
    f.state.tabFocused=failFocus;
    f.state.failFocus=failFocus;
    const result=await f.run('accept',await f.review());
    assert.equal(result.state,'accepted');
    assert.match(result.reason,/焦点|聚焦/);
    assert.deepEqual(f.state.commands,failFocus?['focus','transfer']:['transfer']);
  }
});
test('a sender lock which clears during acceptance is retried automatically',async t=>{
  const f=fixture(t),ticket=await f.review();
  const unlock=f.links.lock(f.offer.from.paneId);
  let released=false;
  f.deps.wait=async()=>{if(!released){released=true;unlock();}};
  assert.equal((await f.run('accept',ticket)).state,'closed');
});
test('lost scheduler response is recovered by checking original task IDs, without transferring twice',async t=>{
  const f=fixture(t),transfer=f.deps.transfer;
  f.deps.transfer=params=>{transfer(params);return {state:'skipped'};};
  await assert.rejects(f.run('accept',await f.review()),/未完成移交/);
  assert.deepEqual(f.state.commands,['transfer']);
  assert.equal((await f.run('accept',await f.review())).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
});
test('lost scheduler response with a missing original task never closes',async t=>{
  const f=fixture(t),transfer=f.deps.transfer;
  f.deps.transfer=params=>{transfer(params);return {state:'skipped'};};
  await assert.rejects(f.run('accept',await f.review()));
  f.state.received=[];
  await assert.rejects(f.run('accept',await f.review()),/离开两端归属/);
  assert.deepEqual(f.state.commands,['transfer']);
});
test('legacy completed relationship is read back only when the old pane is gone',async t=>{
  const f=fixture(t);
  const legacy=createHandoffLinks(path.join(path.dirname(f.offer.handoff),'legacy'));
  legacy.save(f.offer);
  f.state.old=null;
  assert.equal((await successorClose(legacy,'receive',f.offer.from.paneId,null,f.deps)).state,'closed');
});
test('正式登记后，首句中间夹入文字也拒绝接手',async t=>{
  const f=fixture(t,'agy',true,false,true);
  await f.review();
  const contents=fs.readFileSync(f.inputFile,'utf8');
  fs.writeFileSync(f.inputFile,contents.replace('核验双命名','用户核验双命名'));
  await assert.rejects(f.review(),/原生交接指令与待接记录不符/);
});

test('原生首句夹杂用户输入时拒绝接手',async t=>{
  for (const combined of [false,true]) {
    const f=fixture(t,'agy',true,true,combined);
    const contents=fs.readFileSync(f.inputFile,'utf8');
    fs.writeFileSync(f.inputFile,contents.replace('26;2$y','26;2$y用户'));
    await assert.rejects(f.review(),/待接记录与原生首句不符/);
    assert.deepEqual(f.state.commands,[]);
  }
});

test('AGY exact delivered pending request can be reviewed and published once by successor',async t=>{
  const f=fixture(t,'agy',true,true);
  const ticket=await f.review();
  assert.equal(f.links.review(f.offer.from.paneId),null);
  assert.equal((await f.run('accept',ticket)).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
  assert.equal(f.links.pending(f.offer.from.paneId),null);
  assert.equal(f.links.review(f.offer.from.paneId),null,'接完就收场');
});
test('AGY pending is promoted despite later input, but never after the old pane disappears',async t=>{
  const later=JSON.stringify({type:'USER_INPUT',status:'PENDING',content:'new input'})+'\n';
  const g=fixture(t,'agy',true,true);
  const check=await g.review();
  fs.appendFileSync(g.inputFile,later);
  assert.equal((await g.run('accept',check)).state,'closed');
  assert.equal(g.links.pending(g.offer.from.paneId),null);
  const f=fixture(t,'agy',true,true);
  await f.review();
  fs.appendFileSync(f.inputFile,later);
  f.state.old=null;
  await assert.rejects(f.run('receive'),/未核实接手登记/);
  assert.deepEqual(f.state.commands,[]);
});
test('AGY pending is refused when the handoff sentence appears twice',async t=>{
  const f=fixture(t,'agy',true,true);
  fs.appendFileSync(f.inputFile,JSON.stringify({type:'USER_INPUT',status:'DONE',content:f.links.pending(f.offer.from.paneId).text})+'\n');
  await assert.rejects(f.review(),/首句不符/);
  assert.deepEqual(f.state.commands,[]);
});
test('AGY pending is accepted but the old window stays while unknown background work persists',async t=>{
  const f=fixture(t,'agy',true,true);
  f.deps.processes=()=>null;
  const result=await f.run('accept',await f.review());
  assert.equal(result.state,'accepted');
  assert.match(result.reason,/后台工作/);
  assert.deepEqual(f.links.review(f.offer.from.paneId),f.offer,'接手已登记，待办转成正式请求');
  assert.equal(f.links.pending(f.offer.from.paneId),null);
  assert.deepEqual(f.state.commands,['transfer']);
  f.deps.processes=()=>[[1,2]];
  assert.equal((await f.run('accept',await f.review())).state,'closed');
});
test('reject missing acknowledgment, repeated offers and concurrent acceptance',async t=>{
  const f=fixture(t);
  await assert.rejects(f.run('accept'),/receive/);
  assert.throws(()=>f.links.offer(f.offer));
  const unlock=f.links.lock(f.offer.from.paneId);
  await assert.rejects(f.run('accept',await f.review()),/锁/);
  unlock();
  assert.deepEqual(f.state.commands,[]);
});
test('首句写明 closed 和 accepted 都算接手成功，不再要求核实旧窗退出',t=>{
  const text=reviewPrompt(fixture(t).offer);
  assert.match(text,/返回 closed 或 accepted 都算接手成功/);
  assert.match(text,/accepted 是旧窗暂时关不了，由程序接着关/);
  assert.doesNotMatch(text,/核实旧窗退出/);
  // 隔离实测里续窗拿这两个值互相比对，以为对不上就停下来问用户
  assert.match(text,/和 accept 命令里的校验值本来就不同/);
});
test('native prompt recognition never accepts quoted tool output',t=>{
  const f=fixture(t), text=reviewPrompt(f.offer);
  const samples={
    codex:{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}},
    claude:{type:'user',message:{role:'user',content:text}},
    kimi:{type:'turn.prompt',origin:{kind:'user'},input:[{type:'text',text}]},
    agy:{type:'USER_INPUT',content:'<USER_REQUEST>'+text+'</USER_REQUEST>'},
  };
  for (const [kind,input] of Object.entries(samples)) {
    assert.deepEqual(nativeInputs(kind,[{type:'tool_result',text},input]).map(x=>x.trim()),[text.trim()]);
  }
});

test('no second close on changed pane or ambiguous response',async t=>{
  const f=fixture(t), send=f.deps.herdr;
  f.deps.herdr=(...args)=>{
    const result=send(...args);
    if (args[1]==='close') f.state.old={...f.state.next,pane_id:f.offer.from.paneId};
    return result;
  };
  await assert.rejects(f.run('accept',await f.review()),/换会话/);
  await assert.rejects(f.review(),/换会话/);
  assert.deepEqual(f.state.commands,['transfer','close']);
});
test('only a typed missing-pane response confirms a timed-out close',async t=>{
  const f=fixture(t), send=f.deps.herdr;
  f.deps.herdr=(...args)=>{
    const result=send(...args);
    if (args[1]==='close') throw Error('timeout');
    return result;
  };
  assert.equal((await f.run('accept',await f.review())).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
});

test('bound Kimi transcripts, review contents and later native input',async t=>{
  const f=fixture(t,'kimi',true);
  const check=await f.review();
  fs.appendFileSync(f.offer.cursor.file,JSON.stringify({type:'turn.prompt',origin:{kind:'user'},input:[{type:'text',text:'wait'}]})+'\n');
  await assert.rejects(f.run('accept',check),/有新输入/);
  assert.deepEqual(f.state.commands,[]);
});
test('replacing a staged offer breaks the code embedded in the new native request',async t=>{
  const f=fixture(t,'kimi',true);
  f.links.review=()=>({...f.offer,focused:true});
  await assert.rejects(f.review(),/指令与待接记录不符/);
});

const claudeRow=content=>JSON.stringify({type:'user',message:{role:'user',content},origin:{kind:'human'},promptSource:'typed'})+'\n';
const pasted=(text,open='ed65',close=open)=>'\n\n<pasted_content id="'+open+'">\n'+text+'\n</pasted_content id="'+close+'">\n';
const firstSentence=offer=>openings(offer)[0]+reviewPrompt(offer);
function claudeWindow(t,rows) {
  const f=fixture(t,'claude',true);
  fs.appendFileSync(f.inputFile,rows(firstSentence(f.offer)).map(claudeRow).join(''));
  return f;
}
for (const [name,content] of Object.entries({'pasted shell':pasted,'plain text':text=>text})) {
  test('Claude first prompt as '+name+' passes the native delivery check',async t=>{
    const f=claudeWindow(t,text=>[content(text)]);
    assert.equal((await f.run('accept',await f.review())).state,'closed');
    assert.deepEqual(f.state.commands,['transfer','close']);
  });
}
for (const [name,rows] of Object.entries({
  'text before the shell': m=>['看这个'+pasted(m)],
  'text after the shell': m=>[pasted(m)+'顺手改一下'],
  'mismatched ids': m=>[pasted(m,'ed65','beef')],
  'missing closing tag': m=>[pasted(m).split('\n</pasted_content')[0]],
  'two shells': m=>[pasted(m)+pasted(m)],
  'nested shells': m=>[pasted(pasted(m))],
  'wrong name': m=>[pasted(m.replace('】next ','】other '))],
  'wrong check code': m=>[pasted(m.replace(/.$/,'x'))],
  'delivered twice': m=>[m,pasted(m)],
  'something said before the handoff': m=>['先看看别的',pasted(m)],
  'delivered twice around later input': m=>[m,'继续',m],
})) {
  test('Claude first prompt is refused: '+name,async t=>{
    const f=claudeWindow(t,rows);
    await assert.rejects(f.review(),/交接指令与待接记录不符/);
    assert.deepEqual(f.state.commands,[]);
  });
}
// ---- 正文只进一遍 ----
test('首句不叫续窗去读文件，正文从 receive 里给；路径还留在首句里',t=>{
  for (const client of ['claude','kimi','agy','codex']) {
    const f=fixture(t,client), text=firstSentence(f.offer);
    assert.doesNotMatch(text,/读交接/);
    assert.match(text,/正文接手时会直接给你，先不要打开存档，返回显示不全再打开/);
    assert.match(text,/就打开存档补齐/);
    assert.ok(text.includes(f.offer.handoff));
    assert.match(text,client==='codex' ? /正文握手时已经读过，它只回摘要/ : /交接正文在它返回的最后，看到「正文完」才算全/);
  }
});
// 各家对过长的工具返回：Claude 存成文件只给开头 2 KB，agy 截掉中间，Kimi 一行只留开头约两千字
test('receive 的返回被截断也接得下去：提示、存档、接手命令在开头 2 KB 里，途中输入在正文前面，超长正文指向存档',async t=>{
  const f=fixture(t,'claude',true);
  const line=n=>'- 第 '+n+' 条："引号"、\\反斜杠\\、\t制表符，'+'交接正文'.repeat(8);
  const body='# 交接\n\n'+Array.from({length:160},(_,n)=>line(n)).join('\n')+'\n';
  assert.ok(body.length>7600);
  fs.writeFileSync(f.offer.handoff,body);f.offer.bodyHash=digest(body);
  f.links.settle(f.offer.from.paneId);f.links.offer(f.offer);
  fs.appendFileSync(f.inputFile,claudeRow(firstSentence(f.offer)));
  for (const n of [1,2]) {typed(f,'途中第 '+n+' 句\n第二行');answered(f,'答复 '+n+'\n'+'办好了。'.repeat(300));}
  const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const odd={3:['running',0],7:['queued',0],11:['done',2],19:['crashed',0],23:['permission',1]};
  f.state.tasks=Array.from({length:47},(_,n)=>({id:id(n),name:'第 '+n+' 个任务',status:(odd[n] ?? [n%2 ? 'done' : 'merged'])[0],unread:(odd[n] ?? [0,0])[1]}));
  const got=await f.run('receive'), text=printed(got), head=Buffer.from(text).subarray(0,2048).toString();
  assert.match(head,/正文过长，直接打开存档分段读全/);
  assert.ok(head.includes('存档：'+f.offer.handoff+'\n'));
  assert.ok(head.includes('核对完再执行：'+got.accept+'\n'));
  assert.match(head,/途中输入（lateInputs）2 条，在下面，逐条核对/);
  assert.ok(!text.includes(line(0)) && text.includes(digest(body)));
  assert.ok(text.indexOf('途中第 1 句\n第二行')<text.indexOf('途中第 2 句\n第二行') && text.indexOf('答复 2\n')<text.indexOf('===== 核对材料 ====='));
  assert.ok(Math.max(...text.split('\n').map(row=>row.length))<1500);
  assert.deepEqual(got.tasks.map(item=>item.id),Object.keys(odd).map(id));
  assert.match(text,/后台任务：没做完或有未读的 5 条，名下一共 47 条\n- \S+3 第 3 个任务 running\n/);
  assert.match(text,/第 11 个任务 done，未读 2\n/);
  assert.equal(JSON.parse(printed(await f.run('accept',got.accept.split(' ').at(-1)))).state,'closed'); // 接手照查整份清单，返回还是 JSON
});
test('正文里有特别长的行：返回开头就叫它直接打开存档',async t=>{
  const f=codexWindow(t,{handshake:null}), text=printed(await f.run('receive'));
  assert.match(text.split('\n')[0],/正文有 1 行特别长，显示时可能被砍掉后半，直接打开存档读/);
});
test('调度没响应：返回里写明任务清单读不到',async t=>{
  const f=fixture(t,'claude');
  f.deps.list=()=>{throw Object.assign(Error('没响应'),{code:'scheduler_offline'});};
  const got=await f.run('receive');
  assert.equal(got.tasks,null);
  assert.match(printed(got),/后台任务（tasksNote）：调度程序没响应/);
});
test('旧版发起、还在路上的交接照样接得了：两种开头都认',async t=>{
  for (const [n,head] of openings(fixture(t).offer).entries()) assert.match(head,n ? /^【自动交接】next 读交接 / : /^【自动交接】next 接手面板 w1:p1 /);
  const f=claudeWindow(t,()=>[]);
  const old='【自动交接】next 读交接 '+f.offer.handoff+'：上一个窗口上下文到 40万。'+reviewPrompt(f.offer);
  fs.appendFileSync(f.inputFile,claudeRow(old));
  assert.equal((await f.run('accept',await f.review())).state,'closed');
});
// Codex 续窗：握手那一步的工具返回带着正文
const codexRow=(type,payload)=>JSON.stringify({type,payload})+'\n';
function codexWindow(t,{body='# 交接\n## 待办\n'+'一'.repeat(3000),handshake=body,session}={}) {
  const f=fixture(t,'codex',true);
  fs.writeFileSync(f.offer.handoff,body);
  f.offer.bodyHash=digest(body);
  f.links.settle(f.offer.from.paneId);f.links.offer(f.offer);
  const say=text=>codexRow('response_item',{type:'message',role:'user',content:[{type:'input_text',text}]});
  const answer=JSON.stringify({handoff:{from:f.offer.from.paneId,pane:f.offer.to.paneId,sessionId:session ?? f.offer.to.sessionId,body:handshake},tasks:[]});
  fs.appendFileSync(f.inputFile,say(codexNamingPrompt(f.offer.name))+codexRow('event_msg',{type:'task_complete'})+say(firstSentence(f.offer))+
    (handshake===null ? '' : codexRow('response_item',{type:'custom_tool_call',name:'exec',input:'text(await tools.mcp__agent_control__tasks({}))',call_id:'probe'})+
      codexRow('response_item',{type:'custom_tool_call_output',call_id:'probe',output:[{type:'input_text',text:answer}]})));
  return {...f,body};
}
test('Codex 握手时读过正文：receive 只回摘要和校验，接手照常',async t=>{
  const f=codexWindow(t), got=await f.run('receive');
  assert.equal(got.body,undefined);
  assert.deepEqual(got.bodyRead,{chars:f.body.length,hash:digest(f.body),headings:['# 交接','## 待办']});
  const text=printed(got);
  assert.ok(!text.includes('一一一'));
  assert.match(text,/^【接手核对】正文在身份握手时已经读过.*握手时没显示全，或上下文里找不到了，再打开存档。\n存档：/);
  assert.ok(text.includes('===== 正文摘要（bodyRead）=====\n共 '+f.body.length+' 字，校验 '+digest(f.body)+'\n# 交接\n## 待办'));
  assert.doesNotMatch(got.instruction,/读完交接/);
  assert.equal((await f.run('accept',got.accept.split(' ').at(-1))).state,'closed');
});
for (const [why,options] of Object.entries({'没握手':{handshake:null},'握手读到的不是这一份':{handshake:'别的'},'是别的会话握的手':{session:'ccc'}}))
  test('Codex '+why+'：receive 照回全文',async t=>{
    const f=codexWindow(t,options), got=await f.run('receive');
    assert.equal(got.body,f.body);
    assert.equal(got.bodyRead,undefined);
    assert.match(got.instruction,/读完交接/);
  });
test('a paste into the old Claude window still counts as new input',async t=>{
  const f=claudeWindow(t,m=>[pasted(m)]);
  const check=await f.review();
  fs.appendFileSync(f.offer.cursor.file,claudeRow(pasted('等一下')));
  await assert.rejects(f.run('accept',check),/有新输入/);
  assert.deepEqual(f.state.commands,[]);
});

// ---- 交接途中旧窗又收到输入 ----
const oldRow=(f,row)=>fs.appendFileSync(f.offer.cursor.file,JSON.stringify({sessionId:f.offer.from.sessionId,isSidechain:false,...row})+'\n');
const typed=(f,content,more={})=>oldRow(f,{type:'user',message:{role:'user',content},...more});
const answered=(f,text)=>oldRow(f,{type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text}]}});

test('input typed into the old window during the handoff is listed with its reply and no longer blocks',async t=>{
  const f=claudeWindow(t,m=>[m]);
  delete f.deps.sample; // 用真实的会话记录判断旧窗那一轮结束没有
  typed(f,'顺手把 B 也改了');
  answered(f,'B 改好了');
  const review=await f.run('receive');
  assert.deepEqual(review.lateInputs,[{text:'顺手把 B 也改了',attachments:[],reply:'B 改好了'}]);
  assert.equal(review.oldSessionLog,f.offer.cursor.file);
  assert.match(review.instruction,/又收到 1 条输入.*没办完的你接着办/);
  assert.equal((await f.run('accept',review.accept.split(' ').at(-1))).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
});
test('images typed into the old window come back as file paths, or the session record when unknown',async t=>{
  const f=claudeWindow(t,m=>[m]);
  const image={type:'image',source:{type:'base64',data:'x'}};
  oldRow(f,{type:'attachment',attachment:{type:'queued_command',origin:{kind:'human'},humanTurn:true,commandMode:'prompt',
    prompt:[{type:'text',text:'[Image #2]'},image],inlinedImagePaths:['C:\\shots\\queued.png']}});
  typed(f,[{type:'text',text:'[Image #3] 这个呢'},image]);
  typed(f,[{type:'text',text:'[Image: source: C:\\shots\\typed.png]'}],{isMeta:true});
  typed(f,[image]);
  answered(f,'看到了');
  const {lateInputs}=await f.run('receive');
  assert.deepEqual(lateInputs.map(x=>x.attachments),[['C:\\shots\\queued.png'],['C:\\shots\\typed.png'],[f.offer.cursor.file]]);
  assert.deepEqual(lateInputs.map(x=>x.text),['[Image #2]','[Image #3] 这个呢','']);
  assert.equal(lateInputs[2].reply,'看到了');
});
test('receive waits a bounded time for the old window to finish answering',async t=>{
  const f=claudeWindow(t,m=>[m]);
  typed(f,'还有一件事');
  let waits=0;
  f.deps.sample=()=>({ended:false});
  f.deps.wait=async()=>{waits++;};
  await assert.rejects(f.run('receive'),/旧窗还在回答，答完再运行一次/);
  assert.equal(waits,60);
  waits=0;
  f.deps.sample=()=>waits<3 ? {ended:false} : {ended:true,outcome:'complete'};
  f.deps.wait=async()=>{ if(++waits===3) answered(f,'好了'); };
  assert.equal((await f.run('receive')).lateInputs[0].reply,'好了');
  f.deps.sample=()=>({ended:true,outcome:'aborted'});
  const cut=await f.run('receive');
  assert.equal(cut.oldTurnEnd,'aborted');
  assert.equal(cut.lateInputs[0].note,undefined,'按停之前已经答完的不标');
  assert.deepEqual(f.state.commands,[]);
});
test('input arriving after receive requires a new receive which lists everything',async t=>{
  const f=claudeWindow(t,m=>[m]);
  typed(f,'第一条');answered(f,'一');
  const first=await f.review();
  typed(f,'第二条');answered(f,'二');
  await assert.rejects(f.run('accept',first),/有新输入.*重新 receive/);
  assert.deepEqual(f.state.commands,[]);
  const second=await f.run('receive');
  assert.deepEqual(second.lateInputs.map(x=>x.text),['第一条','第二条']);
  assert.equal((await f.run('accept',second.accept.split(' ').at(-1))).state,'closed');
});
test('local slash commands typed into the old window do not leave it looking unfinished',async t=>{
  const command=name=>'<command-name>/'+name+'</command-name>\n<command-message>'+name+'</command-message>';
  const userStyle=f=>{
    typed(f,'<local-command-caveat>ran locally</local-command-caveat>',{isMeta:true});
    typed(f,command('effort'));
    typed(f,'<local-command-stdout>Set effort level</local-command-stdout>');
    oldRow(f,{type:'file-history-snapshot'});
  };
  const systemStyle=f=>{
    oldRow(f,{type:'system',subtype:'local_command',content:command('model')});
    oldRow(f,{type:'system',subtype:'local_command',content:'<local-command-stdout>Kept</local-command-stdout>'});
  };
  for (const [name,write,listed] of [['user rows',userStyle,[command('effort')]],['system rows',systemStyle,[]]]) await t.test(name,async t=>{
    const f=claudeWindow(t,m=>[m]);
    delete f.deps.sample;
    answered(f,'上一轮答完');
    write(f);
    const review=await f.run('receive');
    assert.deepEqual((review.lateInputs || []).map(x=>x.text),listed);
    assert.equal((await f.run('accept',review.accept.split(' ').at(-1))).state,'closed');
  });
  await t.test('a command handed to the model is still unfinished',async t=>{
    const f=claudeWindow(t,m=>[m]);
    delete f.deps.sample;
    answered(f,'上一轮答完');
    typed(f,command('handoff'));
    await assert.rejects(f.run('receive'),/旧窗还在回答/);
  });
});
test('a replaced old session record still preserves the old window',async t=>{
  const f=claudeWindow(t,m=>[m]);
  fs.renameSync(f.offer.cursor.file,f.offer.cursor.file+'.old');
  fs.writeFileSync(f.offer.cursor.file,'{}\n');
  await assert.rejects(f.run('receive'),/身份变化/);
});
test('Codex late input keeps the image path and skips injected context',t=>{
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'late-codex-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const before=['USERPROFILE','AGENTS_REGISTRY_FILE','CODEX_HOME'].map(key=>[key,process.env[key]]);
  t.after(()=>{for(const [key,value] of before){if(value===undefined) delete process.env[key];else process.env[key]=value;}});
  const sandbox=sandboxRegistry(folder);
  process.env.USERPROFILE=folder;process.env.AGENTS_REGISTRY_FILE=sandbox.file;delete process.env.CODEX_HOME;
  const from={client:'codex',sessionId:'late-codex-session'};
  const file=putTranscript(sandbox.homes,'codex',primaryAccount('codex'),from.sessionId);
  const cursor=captureCursor(from);
  const message=(role,content)=>fs.appendFileSync(file,JSON.stringify({type:'response_item',payload:{type:'message',role,content}})+'\n');
  message('user',[{type:'input_text',text:'<environment_context>\n</environment_context>'}]);
  message('user',[{type:'input_text',text:'<image name=[Image #1] path="C:\\shots\\a.png">'},{type:'input_image',image_url:'data:'},
    {type:'input_text',text:'</image>'},{type:'input_text',text:'看图'}]);
  message('assistant',[{type:'output_text',text:'看了'}]);
  const found=lateInput({from,cursor});
  assert.equal(found.length,1);
  assert.match(found[0].text,/看图/);
  assert.deepEqual(found[0].attachments,['C:\\shots\\a.png']);
  assert.equal(found[0].reply,'看了');
});

// ---- 收掉之前交接失败留下的空窗 ----
function leftovers(t,ids) {
  const f=fixture(t,'claude');
  const {from}=f.offer;
  const panes=new Map(ids.map((id,i)=>{
    const paneId='w1:p'+(10+i);
    return [id,{pane_id:paneId,tab_id:from.tabId,workspace_id:from.workspaceId,terminal_id:'TL'+i,agent:'claude',
      agent_session:{agent:'claude',kind:'id',source:'herdr:claude',value:'left-'+id},agent_status:'idle',focused:false,
      interactive_ready:true,state_change_seq:1,completion_seq:1}];
  }));
  for (const pane of panes.values()) f.links.recordSplit(from,pane);
  const live=new Map([...panes.values()].map(p=>[p.pane_id,p]));
  const closed=[], send=f.deps.herdr, tasks=f.deps.list;
  f.deps.list=session=>session.startsWith('left-') ? [] : tasks(session);
  f.deps.herdr=(kind,action,...rest)=>{
    const id=action==='process-info' ? rest[1] : rest[0];
    if (![...panes.values()].some(p=>p.pane_id===id)) return send(kind,action,...rest);
    const pane=live.get(id);
    if (!pane) throw Object.assign(Error('gone'),{code:'pane_not_found'});
    if (action==='get') return {result:{[kind]:pane}};
    if (action==='process-info') return {result:{process_info:{pane_id:id,shell_pid:50,foreground_processes:[{pid:50,name:'pwsh.exe'}]}}};
    assert.equal(action,'close');
    closed.push(id);live.delete(id);return {};
  };
  f.deps.blank=()=>'blank';
  const shellTree=[{ProcessId:50,ParentProcessId:1,Name:'pwsh.exe',CreationDate:'20261223000000.000000+480'}];
  f.deps.tree=()=>shellTree;
  f.deps.screen=()=>'PS C:\\project> \n';
  f.deps.editor=()=>({composer:'empty'});
  const shell=name=>{const pane=panes.get(name);delete pane.agent;delete pane.agent_session;};
  return {...f,panes,live,closed,shell,id:name=>panes.get(name).pane_id};
}
const accept=async f=>f.run('accept',await f.review());

test('the successor closes blank windows and bare shells left by failed attempts without asking',async t=>{
  const f=leftovers(t,['empty','naming','shell','gone']);
  f.shell('shell');
  f.live.delete(f.id('gone'));
  f.deps.blank=w=>w.sessionId==='left-naming'?'bootstrap':'blank';
  const ticket=await f.review();
  const result=await f.run('accept',ticket);
  assert.equal(result.state,'closed');
  assert.deepEqual(result.leftovers,{closed:[f.id('empty'),f.id('naming'),f.id('shell')],kept:[]});
  assert.deepEqual(f.links.splits(f.offer.from),[]);
  assert.equal((await f.run('accept',ticket)).leftovers,undefined,'清完以后重放不再提');
});
test('touched, changed or unverifiable leftovers are kept and listed with the reason',async t=>{
  const cases={
    used:[f=>{f.deps.blank=()=>'used';},/已经对话过/],
    unknown:[f=>{f.deps.blank=()=>'unknown';},/无法核实从没对话过/],
    draft:[f=>{f.deps.editor=agent=>({composer:agent.pane_id===f.offer.from.paneId?'empty':'draft'});},/草稿/],
    focused:[(f,p)=>{p.focused=true;},/聚焦/],
    working:[(f,p)=>{p.agent_status='working';},/不是空闲/],
    session:[(f,p)=>{p.agent_session={...p.agent_session,value:'left-other'};},/会话、终端或标签/],
    tab:[(f,p)=>{p.tab_id='w1:t9';},/终端或标签/],
    process:[f=>{f.deps.processes=raw=>raw.pane_id===f.offer.from.paneId?[[1,2]]:null;},/后台进程/],
    tasks:[f=>{const list=f.deps.list;f.deps.list=id=>id==='left-tasks'?[{id:'x'}]:list(id);},/后台任务/],
  };
  for (const [name,[change,reason]] of Object.entries(cases)) await t.test(name,async t=>{
    const f=leftovers(t,[name]);
    change(f,f.panes.get(name));
    const result=await accept(f);
    assert.equal(result.state,'closed');
    assert.deepEqual(f.closed,[]);
    assert.equal(result.leftovers.kept[0].pane,f.id(name));
    assert.match(result.leftovers.kept[0].reason,reason);
  });
  for (const [name,change] of Object.entries({
    'typed command':f=>{f.deps.screen=()=>'PS C:\\project> npm test';},
    'child process':f=>{const tree=f.deps.tree;f.deps.tree=()=>[...tree(),{ProcessId:51,ParentProcessId:50,Name:'node.exe',CreationDate:'20261223000001.000000+480'}];},
  })) await t.test(name,async t=>{
    const f=leftovers(t,['shell']);
    f.shell('shell');change(f);
    assert.equal((await accept(f)).leftovers.kept.length,1);
    assert.deepEqual(f.closed,[]);
  });
});
test('a user who steps in while the slow checks run keeps the window',async t=>{
  for (const [name,touch,reason] of [
    ['focus',(f,p)=>{p.focused=true;},/聚焦/],
    ['draft',(f,p)=>{p.draft=true;},/草稿/],
    ['sent and finished',(f,p)=>{p.state_change_seq++;p.completion_seq++;},/状态在变化/],
  ]) await t.test(name,async t=>{
    const f=leftovers(t,['empty']), processes=f.deps.processes;
    let checks=0;
    f.deps.editor=agent=>({composer:agent.draft?'draft':'empty'});
    // 进程树是最后一项慢检查：第二次查它的这几秒里用户动了窗口。
    f.deps.processes=(raw,...rest)=>{
      if (raw.pane_id===f.id('empty') && ++checks===2) touch(f,f.panes.get('empty'));
      return processes(raw,...rest);
    };
    const result=await accept(f);
    assert.deepEqual(f.closed,[]);
    assert.match(result.leftovers.kept[0].reason,reason);
  });
  await t.test('typed into a bare shell',async t=>{
    const f=leftovers(t,['shell']), tree=f.deps.tree;
    f.shell('shell');
    let checks=0, line='PS C:\\project> ';
    f.deps.screen=()=>line;
    f.deps.tree=()=>{ if (++checks===2) line='PS C:\\project> git'; return tree(); };
    assert.match((await accept(f)).leftovers.kept[0].reason,/命令行里有输入/);
    assert.deepEqual(f.closed,[]);
  });
});
test('a Kimi interjection recorded only as turn.steer is listed, and counted once with its prompt',async t=>{
  const f=fixture(t,'kimi',true);
  const row=data=>fs.appendFileSync(f.offer.cursor.file,JSON.stringify({agentId:'main',origin:{kind:'user'},...data})+'\n');
  const text=value=>[{type:'text',text:value}];
  row({type:'turn.steer',input:text('插一句'),messageId:'m1',promptIds:['m1']});
  row({type:'turn.prompt',input:text('排队的'),promptId:'m2'});
  row({type:'turn.steer',input:text('排队的'),messageId:'m2',promptIds:['m2']});
  row({type:'turn.steer',input:text('后台通知'),origin:{kind:'task'}});
  const review=await f.run('receive');
  assert.deepEqual(review.lateInputs.map(x=>x.text),['插一句','排队的']);
  const ticket=review.accept.split(' ').at(-1);
  row({type:'turn.steer',input:text('插一句'),messageId:'m3',promptIds:['m3']});
  await assert.rejects(f.run('accept',ticket),/有新输入/);
  assert.equal((await f.run('receive')).lateInputs.length,3);
});
test('a manual /compact in the old window does not leave it looking unfinished',async t=>{
  const command='<command-name>/compact</command-name>\n<command-message>compact</command-message>';
  // 本机手动压缩记录里的实际行序。
  const compact=f=>{
    typed(f,'/compact');
    oldRow(f,{type:'last-prompt'});
    oldRow(f,{type:'queue-operation',operation:'enqueue'});
    oldRow(f,{type:'file-history-snapshot'});
    oldRow(f,{type:'atis-latch'});
    oldRow(f,{type:'system',subtype:'compact_boundary',compactMetadata:{trigger:'manual'}});
    typed(f,'This session is being continued from a previous conversation',{isCompactSummary:true,isVisibleInTranscriptOnly:true});
    typed(f,'<local-command-caveat>ran locally</local-command-caveat>',{isMeta:true});
    typed(f,command);
    typed(f,'<local-command-stdout>Compacted</local-command-stdout>');
    for (const type of ['file','compact_file_reference','deferred_tools_delta']) oldRow(f,{type:'attachment',attachment:{type}});
  };
  const f=claudeWindow(t,m=>[m]);
  delete f.deps.sample;
  answered(f,'上一轮答完');
  compact(f);
  const review=await f.run('receive');
  assert.deepEqual(review.lateInputs.map(x=>x.text),['/compact',command]);
  assert.equal((await f.run('accept',review.accept.split(' ').at(-1))).state,'closed');
  await t.test('a new question after compaction is still unfinished',async t=>{
    const g=claudeWindow(t,m=>[m]);
    delete g.deps.sample;
    answered(g,'上一轮答完');
    compact(g);
    typed(g,'压缩完接着问');
    await assert.rejects(g.run('receive'),/旧窗还在回答/);
  });
});
test('an idle auto compaction in the old window does not leave it looking unfinished',async t=>{
  // 本机空闲自动压缩记录里的实际行序。
  const compact=(f,{notice=true}={})=>{
    oldRow(f,{type:'attachment',attachment:{type:'hook_success'}});
    for (const subtype of ['stop_hook_summary','turn_duration','away_summary']) oldRow(f,{type:'system',subtype});
    oldRow(f,{type:'last-prompt'});
    oldRow(f,{type:'api-request-route'});
    oldRow(f,{type:'system',subtype:'compact_boundary',compactMetadata:{trigger:'auto'}});
    typed(f,'This session is being continued from a previous conversation',{isCompactSummary:true,isVisibleInTranscriptOnly:true});
    for (const type of ['compact_file_reference','deferred_tools_delta','environment']) oldRow(f,{type:'attachment',attachment:{type}});
    if (notice) oldRow(f,{type:'system',subtype:'informational',level:'notice',
      content:'Compacted while idle, before the prompt cache expired · turn off with "idleCompaction": false in settings.json'});
    oldRow(f,{type:'last-prompt'});
    oldRow(f,{type:'api-request-route'});
  };
  const old=t=>{
    const f=claudeWindow(t,m=>[m]);
    delete f.deps.sample;
    return f;
  };
  const f=old(t);
  answered(f,'上一轮答完');
  compact(f);
  const review=await f.run('receive');
  assert.equal(review.lateInputs,undefined,'压缩摘要不是用户的话');
  assert.equal((await f.run('accept',review.accept.split(' ').at(-1))).state,'closed');
  const working=g=>oldRow(g,{type:'assistant',message:{role:'assistant',stop_reason:'tool_use',content:[{type:'tool_use',id:'x'}]}});
  for (const [name,rows] of Object.entries({
    'compacted in the middle of work':g=>{
      working(g);
      typed(g,[{type:'tool_result',tool_use_id:'x',content:'ok'}]);
      compact(g);
    },
    'no idle notice':g=>{answered(g,'上一轮答完');compact(g,{notice:false});},
    'a new question still being answered':g=>{answered(g,'上一轮答完');compact(g);typed(g,'接着问');working(g);},
    'a queued line taken afterwards':g=>{
      answered(g,'上一轮答完');compact(g);
      oldRow(g,{type:'queue-operation',operation:'enqueue',content:'排着的',timestamp:new Date().toISOString()});
      oldRow(g,{type:'queue-operation',operation:'dequeue',timestamp:new Date().toISOString()});
    },
  })) await t.test(name,async t=>{
    const g=old(t);
    rows(g);
    const result=await accept(g).catch(error=>error);
    if (result instanceof Error) {assert.match(result.message,/旧窗还在回答/);assert.deepEqual(g.state.commands,[]);}
    else await keptOpen(g,result,/本轮还没结束/);
  });
});
test('a failing cleanup never turns a successful takeover into a failure',async t=>{
  const f=leftovers(t,['empty']);
  f.links.splits=()=>{throw Error('damaged');};
  const result=await accept(f);
  assert.equal(result.state,'closed');
  assert.match(result.leftovers.error,/damaged/);
  assert.deepEqual(f.state.commands,['transfer','close']);
});

// ---- 接手完成前续窗又收到别的话 ----
const later={
  'the user types':'对了，顺手看下另一件事',
  'another window sends a message':'【窗口消息】主窗：B 那份改好了吗',
  'a task notification arrives':'<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>',
};
const codexUser=text=>JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}})+'\n';
const successorRow={
  claude:claudeRow,codex:codexUser,
  kimi:text=>JSON.stringify({type:'turn.prompt',origin:{kind:'user'},input:[{type:'text',text}]})+'\n',
  agy:text=>JSON.stringify({type:'USER_INPUT',status:'DONE',content:'<USER_REQUEST>\n'+text+'\n</USER_REQUEST>'})+'\n',
};
function successorWindow(t,client) {
  if (client==='claude') return claudeWindow(t,m=>[m]);
  const f=fixture(t,client,true);
  if (client==='codex') fs.appendFileSync(f.inputFile,['<environment_context>\n</environment_context>',codexNamingPrompt('next'),
    firstSentence(f.offer)].map(codexUser).join(''));
  return f;
}
const successorLog=f=>f.inputFile ?? path.join(process.env.KIMI_CODE_HOME,'sessions','test',f.offer.to.sessionId,'agents','main','wire.jsonl');
for (const client of Object.keys(successorRow)) {
  for (const [name,text] of Object.entries(later)) {
    test(client+' successor still takes over after '+name,async t=>{
      for (const when of ['before receive','before accept']) {
        const f=successorWindow(t,client);
        const add=()=>fs.appendFileSync(successorLog(f),successorRow[client](text));
        if (when==='before receive') add();
        const ticket=await f.review();
        if (when==='before accept') add();
        assert.equal((await f.run('accept',ticket)).state,'closed',when);
        assert.deepEqual(f.state.commands,['transfer','close'],when);
      }
    });
  }
}
test('only the naming prompt may precede the handoff sentence',async t=>{
  const named=claudeWindow(t,m=>[codexNamingPrompt('next'),m]);
  assert.equal((await named.run('accept',await named.review())).state,'closed');
  const f=successorWindow(t,'kimi');
  const log=successorLog(f), rows=fs.readFileSync(log,'utf8').split('\n').filter(Boolean);
  fs.writeFileSync(log,[rows[0],successorRow.kimi('先做别的').trim(),...rows.slice(1)].join('\n')+'\n');
  await assert.rejects(f.review(),/指令与待接记录不符/);
});

// ---- 钩子的话不算用户说的 ----
// Kimi 真实记录脱敏后的样子（2026-12-25）：提交钩子的输出并进同一条输入，单独一段，排在原话前面
const kimiHooked=text=>{
  const input=[{type:'text',text:'<hook_result hook_event="UserPromptSubmit">\n【开工·模型与思考档位】……\n</hook_result>'},{type:'text',text}];
  return [{type:'turn.prompt',agentId:'main',trigger:'normal',origin:{kind:'user'},input},
    {type:'context.append_message',agentId:'main',message:{role:'user',content:input,origin:{kind:'user'}}}];
};
const kimiSaid=text=>[{type:'turn.prompt',agentId:'main',trigger:'normal',origin:{kind:'user'},input:[{type:'text',text}]}];
const READY='仅回复 READY，不要读取任务和调用工具。';
const lines=rows=>rows.map(row=>JSON.stringify(row)+'\n').join('');
function kimiSuccessor(t,rows) {
  const f=fixture(t,'kimi',true);
  fs.writeFileSync(f.inputFile,'{}\n'+lines(rows(firstSentence(f.offer))));
  return f;
}
for (const [name,rows] of Object.entries({
  '命名首句带钩子内容': first=>[...kimiHooked(READY),...kimiSaid(first)],
  '命名首句和交接首句都带钩子内容': first=>[...kimiHooked(READY),...kimiHooked(first)],
})) test('Kimi 续窗接手：'+name,async t=>{
  const f=kimiSuccessor(t,rows);
  assert.equal((await f.run('accept',await f.review())).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
});
test('Kimi 钩子内容之外，首句前面真有别的话仍然拒绝',async t=>{
  const f=kimiSuccessor(t,first=>[...kimiHooked(READY),...kimiHooked('先做别的'),...kimiSaid(first)]);
  await assert.rejects(f.review(),/指令与待接记录不符/);
  assert.deepEqual(f.state.commands,[]);
});
test('Kimi 旧窗交接后带着钩子内容的新话：核对清单只给原话，之后再来一句要重新核对',async t=>{
  const f=kimiSuccessor(t,first=>[...kimiHooked(READY),...kimiSaid(first)]);
  const say=text=>fs.appendFileSync(f.offer.cursor.file,lines(kimiHooked(text)));
  say('顺手把 B 也改了');
  const seen=await f.run('receive');
  assert.deepEqual(seen.lateInputs.map(item=>item.text),['顺手把 B 也改了']);
  say('还有一件事');
  await assert.rejects(f.run('accept',seen.accept.split(' ').at(-1)),/有新输入|依据变化/);
  assert.deepEqual(f.state.commands,[]);
});

// Codex 停止类钩子拦下时，它的话记成一条 user 消息，上下文到线提醒就是这么发的
const hookPrompt='<hook_prompt hook_run_id="stop:5:hooks.json">【上下文 51 万，到提醒线了】……</hook_prompt>';
test('Codex 停止钩子的话不算用户输入：续窗首句前、旧窗交接后出现都不挡接手',async t=>{
  const f=fixture(t,'codex',true);
  fs.appendFileSync(f.inputFile,[codexNamingPrompt('next'),hookPrompt,firstSentence(f.offer)].map(codexUser).join(''));
  const old=()=>fs.appendFileSync(f.offer.cursor.file,codexUser(hookPrompt));
  old();
  const seen=await f.run('receive');
  assert.equal(seen.lateInputs,undefined);
  old();
  assert.equal((await f.run('accept',seen.accept.split(' ').at(-1))).state,'closed');
});
test('Codex 用户的话里提到钩子标记，照样算输入',()=>{
  const row=JSON.parse(codexUser('看下 <hook_prompt> 是什么'));
  assert.deepEqual(nativeInputs('codex',[row]),['看下 <hook_prompt> 是什么']);
});

// ---- 旧窗那一轮停了就算结束 ----
const stamp=()=>new Date(Date.now()-1000).toISOString();
const apiError=(more,text='API Error')=>({type:'assistant',timestamp:stamp(),isApiErrorMessage:true,
  message:{role:'assistant',model:'<synthetic>',stop_reason:'stop_sequence',content:[{type:'text',text}]},...more});
const spent=()=>apiError({apiErrorStatus:429,error:'rate_limit',apiError:'usage_limit_reached',quotaLimits:{status:'rejected'}},
  "You've hit your 5-hour limit");
const info=content=>({type:'system',subtype:'informational',content});
const toolUse={type:'assistant',message:{role:'assistant',stop_reason:'tool_use',content:[{type:'tool_use',name:'Bash'}]}};
const interrupted={type:'user',message:{role:'user',content:[{type:'text',text:'[Request interrupted by user for tool use]'}]}};
const event=(type,more={})=>({type:'event_msg',timestamp:stamp(),payload:{type,...more}});
const failedTask=code=>event('task_complete',{turn_id:'T',root_turn_id:'T',last_agent_message:null,error:{codex_error_info:code}});
const main=(type,more={})=>({type,agentId:'main',time:Date.now()-1000,...more});
const loop=type=>main('context.append_loop_event',{event:{type}});
const kimiTurn=()=>[main('turn.prompt',{origin:{kind:'task'},input:[]}),loop('step.begin')];
const kimiEnd=(reason,name)=>[...kimiTurn(),
  ...(reason==='cancelled' ? [main('turn.cancel',{reason:'user_cancelled'})] : []),
  main('turn.ended',{turnId:1,reason,...(name && {error:{code:'provider.api_error',name}})}),
  main('token_counting.turn_recorded'),
  main(reason==='cancelled' ? 'prompt.aborted' : 'prompt.completed',{reason}),
  main('mcp.tools_discovered'),main('file_history.checkpoint',{phase:'end'}),
  main('context.append_message',{message:{role:'user',origin:{kind:'injection'},content:[]}})];
const stopped={
  claude:{
    aborted:[[toolUse,interrupted,{type:'file-history-snapshot'},{type:'last-prompt'}]],
    quota:[[spent(),info('Usage limit reached · set to continue automatically at 5pm'),
      {type:'system',subtype:'turn_duration'},{type:'cost-state'}],
      [spent(),info('Usage limit reached · set to continue automatically at 5pm'),info('Automatic continue cancelled · /rate-limit-options to wait again')]],
    error:[[apiError({apiErrorStatus:403,error:'invalid_request',apiError:'network_edge_blocked'})],
      [apiError({error:'server_error',apiError:'connection_failed'}),{type:'attachment',attachment:{type:'hook_success'}},{type:'tools-used'}]],
    refused:[[apiError({error:'invalid_request',message:{role:'assistant',model:'<synthetic>',stop_reason:'refusal',content:[]}})]],
    // 答完以后客户端还会补写状态行和提示
    complete:[[{type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'好了'}]}},
      {type:'system',subtype:'turn_duration'},info('子·某项 is idle — finished a turn at 10:00'),{type:'bridge-session'},
      {type:'system',subtype:'bridge_status'},{type:'api-request-shape'},{type:'file-history-delta'}]],
  },
  codex:{
    aborted:[[event('turn_aborted',{reason:'interrupted'}),event('item_completed'),event('thread_settings_applied')]],
    quota:[[failedTask('usage_limit_exceeded'),event('item_completed')]],
    error:[[failedTask({http_connection_failed:{http_status_code:404}}),event('thread_settings_applied')],
      [failedTask('cyber_policy')]],
    complete:[[event('task_complete',{turn_id:'T'}),event('item_completed')]],
  },
  kimi:{
    aborted:[kimiEnd('cancelled')],
    quota:[kimiEnd('failed','APIProviderQuotaExhaustedError')],
    error:[kimiEnd('failed','APIConnectionError'),kimiEnd('failed','APIStatusError')],
    complete:[kimiEnd('completed')],
  },
};
const running={
  claude:{
    'API retry under way':[apiError({error:'server_error'}),{type:'system',subtype:'api_error',retryInMs:600,retryAttempt:2,maxRetries:10}],
    'quota auto continue started':[spent(),{type:'queue-operation',operation:'enqueue'},{type:'queue-operation',operation:'dequeue'}],
    'quota auto continue running':[spent(),info('Usage limit reset · Continuing automatically'),
      {type:'user',isMeta:true,message:{role:'user',content:'Your claude.ai usage limit has reset. Continue'}},{type:'api-request'}],
    'refusal fallback running':[apiError({error:'invalid_request',message:{role:'assistant',model:'<synthetic>',stop_reason:'refusal',content:[]}}),
      info("Opus 5.5's safeguards stopped the response above · continuing with another model")],
    'new question after an interrupt':[toolUse,interrupted,{type:'user',message:{role:'user',content:'接着问'}}],
    'unrecognised row':[spent(),{type:'something-new'}],
  },
  codex:{'next turn started':[event('turn_aborted'),event('thread_settings_applied'),event('task_started')]},
  kimi:{
    'step retrying':[...kimiTurn(),loop('step.retrying')],
    'next turn after a cancel':[...kimiEnd('cancelled'),...kimiTurn()],
  },
};
const writeOld=(f,rows)=>fs.appendFileSync(f.offer.cursor.file,
  rows.map(row=>JSON.stringify({sessionId:f.offer.from.sessionId,isSidechain:false,...row})+'\n').join(''));
function oldWindow(t,client) {
  const f=successorWindow(t,client);
  delete f.deps.sample; // 用真实的会话记录判断旧窗那一轮结束没有
  return f;
}
for (const [client,ways] of Object.entries(stopped)) for (const [how,variants] of Object.entries(ways)) {
  test(client+' old window whose turn ended '+how+' is taken over',async t=>{
    for (const rows of variants) {
      const f=oldWindow(t,client);
      writeOld(f,rows);
      const review=await f.run('receive');
      assert.equal(review.oldTurnEnd,how);
      assert.equal(review.lateInputs,undefined,'客户端自己写的行不算旧窗的新输入');
      assert.equal(/不是正常答完/.test(review.instruction),how!=='complete');
      assert.equal((await f.run('accept',review.accept.split(' ').at(-1))).state,'closed');
      assert.deepEqual(f.state.commands,['transfer','close']);
    }
  });
}
for (const [client,cases] of Object.entries(running)) for (const [name,rows] of Object.entries(cases)) {
  test(client+' old window is kept while '+name,async t=>{
    const f=oldWindow(t,client);
    writeOld(f,rows);
    const review=await f.run('receive').catch(error=>error);
    if (!(review instanceof Error)) {
      assert.equal(review.oldTurnEnd,'unfinished');
      await keptOpen(f,f.run('accept',review.accept.split(' ').at(-1)),/还没结束/);
    } else {assert.match(review.message,/还在回答/);assert.deepEqual(f.state.commands,[]);}
  });
}

// agy 停下的原因记在会话库里，文本记录上看不全
const varint=v=>{const out=[];do{out.push((v%128)|(v>127?128:0));v=Math.floor(v/128);}while(v);return Buffer.from(out);};
const num=(f,v)=>Buffer.concat([varint(f*8),varint(v)]);
const msg=(f,...parts)=>{const b=Buffer.concat(parts.map(p=>Buffer.from(p)));return Buffer.concat([varint(f*8+2),varint(b.length),b]);};
const agyFailure=(status,message,json)=>msg(24,msg(3,num(7,status),msg(2,message),...(json ? [msg(5,JSON.stringify(json))] : [])));
const agyEnds={
  aborted:[[15,6],[132,6]],
  quota:[[17,3,agyFailure(429,'quota',{error:{status:'RESOURCE_EXHAUSTED',details:[{reason:'QUOTA_EXHAUSTED',metadata:{}}]}})]],
  error:[[17,3,agyFailure(503,'unavailable')],[17,3,agyFailure(400,'blocked by content safety filters')]],
  unfinished:[[15,2],[132,2],[101,3]],
};
for (const [how,steps] of Object.entries(agyEnds)) {
  test('agy old window with a '+how+' last step',async t=>{
    for (const [type,status,payload] of steps) {
      const f=fixture(t,'agy',true);
      delete f.deps.sample;
      const file=f.offer.cursor.file, root=path.resolve(file,'../../../../..');
      fs.mkdirSync(path.join(root,'conversations'),{recursive:true});
      const db=new DatabaseSync(path.join(root,'conversations',f.offer.from.sessionId+'.db'));
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
      db.prepare('INSERT INTO steps(step_type,status,metadata,step_payload) VALUES(?,?,?,?)')
        .run(type,status,msg(1,num(1,Math.floor(Date.now()/1000)-60)),payload ?? null);
      db.close();
      fs.appendFileSync(file,JSON.stringify({type:'GENERIC',status:status===6 ? 'CANCELED' : 'DONE'})+'\n');
      const review=await f.run('receive');
      assert.equal(review.oldTurnEnd,how);
      const accept=f.run('accept',review.accept.split(' ').at(-1));
      if (how==='unfinished') await keptOpen(f,accept,/还没结束/);
      else assert.equal((await accept).state,'closed');
    }
  });
}

test('input the old window never finished answering is marked for the successor',async t=>{
  const f=oldWindow(t,'claude');
  typed(f,'第一条');answered(f,'一办完了');
  typed(f,'第二条');writeOld(f,[toolUse,interrupted]);
  const review=await f.run('receive');
  assert.deepEqual(review.lateInputs.map(x=>[x.text,x.note]),[['第一条',undefined],['第二条','旧窗没答完']]);
  assert.match(review.instruction,/旧窗没答完.*你接着办/);
  assert.equal((await f.run('accept',review.accept.split(' ').at(-1))).state,'closed');
});
test('receive reads again when more arrives while it is reading',async t=>{
  const f=oldWindow(t,'claude');
  typed(f,'第一条');answered(f,'一');
  const list=f.deps.list;
  let once=false;
  f.deps.list=session=>{ if (!once) {once=true;typed(f,'第二条');} return list(session); };
  f.deps.wait=async()=>{answered(f,'二也办完了');};
  const {lateInputs}=await f.run('receive');
  assert.deepEqual(lateInputs.map(x=>x.reply),['一','二也办完了']);
});
test('the dim retry placeholder counts as an empty composer',async t=>{
  const f=oldWindow(t,'claude');
  writeOld(f,[spent()]);
  f.deps.editor=()=>({composer:'retry'});
  assert.equal((await f.run('accept',await f.review())).state,'closed');
});
test('a stale working state is cleared only on native evidence, and other holds still apply',async t=>{
  const cases={
    cleared:{},
    'no evidence':{nativeIdle:agent=>agent},
    draft:{editor:()=>({composer:'draft'})},
    'background work':{processes:()=>null},
  };
  for (const [name,override] of Object.entries(cases)) {
    const f=oldWindow(t,'kimi');
    writeOld(f,kimiEnd('failed','APIProviderQuotaExhaustedError'));
    f.state.old.agent_status='working';
    f.deps.nativeIdle=agent=>agent.agent_status==='working' ? {...agent,agent_status:'idle',native_idle:{}} : agent;
    Object.assign(f.deps,override);
    const run=f.run('accept',await f.review());
    if (name==='cleared') assert.equal((await run).state,'closed');
    else await keptOpen(f,run,null,name);
  }
});
test('a working state left behind by a stopped Claude turn is cleared by the same end-of-turn evidence',async t=>{
  for (const [name,rows] of [['stopped',[spent(),info('Usage limit reached · set to continue automatically at 5pm')]],
    ['retrying',[{type:'system',subtype:'api_error',retryInMs:600}]]]) {
    const f=oldWindow(t,'claude');
    writeOld(f,rows);
    Object.assign(f.state.old,{agent_status:'working'});
    // 只去掉静置时间和真实读屏，停没停仍由接手流程给的依据决定
    f.deps.nativeIdle=(agent,options)=>withNativeIdle(agent,{...options,quietMs:0,now:Date.now()+1000,read:()=>'❯ \n───────\n'});
    const run=f.run('accept',await f.review());
    if (name==='stopped') assert.equal((await run).state,'closed');
    else await keptOpen(f,run);
  }
});
test('a turn that resumes or gets cut between receive and accept needs a new receive',async t=>{
  const resumed=oldWindow(t,'claude');
  writeOld(resumed,[spent()]);
  const cut=await resumed.review();
  writeOld(resumed,[info('Usage limit reset · Continuing automatically'),
    {type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'续上做完了'}]}}]);
  await assert.rejects(resumed.run('accept',cut),/重新 receive/);
  assert.equal((await resumed.run('accept',await resumed.review())).state,'closed');
  const died=oldWindow(t,'claude');
  writeOld(died,[toolUse]);
  const early=await died.run('receive');
  assert.equal(early.oldTurnEnd,'unfinished');
  writeOld(died,[spent()]);
  await assert.rejects(died.run('accept',early.accept.split(' ').at(-1)),/重新 receive/);
  assert.equal((await died.run('receive')).oldTurnEnd,'quota');
  const finished=oldWindow(t,'claude');
  writeOld(finished,[toolUse]);
  const ticket=await finished.review();
  writeOld(finished,[{type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'好了'}]}}]);
  assert.equal((await finished.run('accept',ticket)).state,'closed','正常答完不用重来');
});
test('an AGY error step never overrides a working state, since it may be retrying',async t=>{
  const f=fixture(t,'agy',true);
  delete f.deps.sample;
  const root=path.resolve(f.offer.cursor.file,'../../../../..');
  fs.mkdirSync(path.join(root,'conversations'),{recursive:true});
  const db=new DatabaseSync(path.join(root,'conversations',f.offer.from.sessionId+'.db'));
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
  db.prepare('INSERT INTO steps(step_type,status,metadata,step_payload) VALUES(17,3,?,?)')
    .run(msg(1,num(1,Math.floor(Date.now()/1000)-60)),agyFailure(503,'unavailable'));
  db.close();
  fs.appendFileSync(f.offer.cursor.file,'{"type":"ERROR_MESSAGE","status":"DONE"}\n');
  f.state.old.agent_status='working';
  let evidence;
  f.deps.nativeIdle=(agent,{ended})=>{evidence=ended();return evidence ? {...agent,agent_status:'idle',native_idle:evidence} : agent;};
  await keptOpen(f,f.run('accept',await f.review()));
  assert.equal(evidence,null);
});

// ---- 旧窗里还排着队的话 ----
const ago=ms=>new Date(Date.now()-ms).toISOString();
const enqueue=(content,age=60_000)=>({type:'queue-operation',operation:'enqueue',timestamp:ago(age),...(content!==undefined && {content})});
const queueOp=(operation,more={})=>({type:'queue-operation',operation,timestamp:ago(1000),...more});
const endTurn={type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'好了'}]}};
function queueWindow(t,rows) {
  const f=oldWindow(t,'claude');
  writeOld(f,rows);
  return f;
}
const ticketOf=review=>review.accept.split(' ').at(-1);
// 输入历史和原文缓存放在账号目录里，和会话记录同一个根
const account=()=>process.env.CLAUDE_CONFIG_DIR;
const history=(f,entries)=>fs.appendFileSync(path.join(account(),'history.jsonl'),entries.map(entry=>
  JSON.stringify({pastedContents:{},sessionId:f.offer.from.sessionId,project:'p',...entry})+'\n').join(''));
async function refused(f,reason=/还在回答|还没结束/) {
  await assert.rejects(f.run('receive'),reason);
  assert.deepEqual(f.state.commands,[]);
}

// Codex、Kimi、agy 排着的话只画在屏幕上
const settled=f=>{const past=new Date(Date.now()-60_000);fs.utimesSync(f.offer.cursor.file,past,past);};
const codexHeld=(t,items,options)=>{
  const f=oldWindow(t,'codex');
  writeOld(f,stopped.codex.quota[0]);settled(f);
  f.deps.screen=()=>codexScreen(items,options);
  return f;
};
test('a message Codex still holds after its quota ran out goes to the successor in full',async t=>{
  const f=codexHeld(t,[['先跑测试'],['第一行','第二行']]);
  const review=await f.run('receive');
  assert.equal(review.oldTurnEnd,'quota');
  assert.deepEqual(review.lateInputs,['先跑测试','第一行\n第二行'].map(text=>({text,attachments:[],reply:'',note:'旧窗没答完'})));
  assert.match(review.instruction,/又收到 2 条输入.*排着队.*由你接着办/);
  assert.equal((await f.run('accept',ticketOf(review))).state,'closed');
});
test('a queue that cannot be read in full keeps the old window and says why',async t=>{
  const kimi=oldWindow(t,'kimi');
  writeOld(kimi,stopped.kimi.quota[0]);settled(kimi);
  kimi.deps.screen=()=>kimiScreen(['先跑测试']);
  for (const f of [codexHeld(t,[['一','二','三','…']]),kimi]) {
    await refused(f,/排队的话没发出去/);
    await assert.rejects(f.run('accept','0'.repeat(64)),/排队的话没发出去/);
    assert.deepEqual(f.state.commands,[]);
  }
});
test('a queued message the client sends by itself is waited for and handed over once',async t=>{
  for (const how of ['complete','quota','error']) {
    const f=oldWindow(t,'codex');
    writeOld(f,stopped.codex[how][0]);
    let waited=0;
    f.deps.screen=()=>codexScreen(waited<3 ? [['先跑测试']] : []);
    f.deps.wait=async()=>{ if (++waited===3) writeOld(f,[event('task_started'),
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'先跑测试'}]}},...stopped.codex.complete[0]]); };
    const review=await f.run('receive');
    assert.deepEqual(review.lateInputs.map(x=>[x.text,x.note]),[['先跑测试',undefined]],how);
  }
});
test('Kimi sends the next queued message however the turn stopped, and that is a new turn',async t=>{
  for (const [how,[rows]] of Object.entries(stopped.kimi)) {
    const f=oldWindow(t,'kimi');
    writeOld(f,rows);
    let waited=0;
    f.deps.screen=()=>kimiScreen(waited<2 ? ['先跑测试'] : []);
    f.deps.wait=async()=>{ if (++waited===2) writeOld(f,[main('turn.prompt',{origin:{kind:'user'},input:[{type:'text',text:'先跑测试'}]}),
      loop('step.begin'),main('turn.ended',{turnId:2,reason:'completed'})]); };
    assert.deepEqual((await f.run('receive')).lateInputs.map(x=>x.text),['先跑测试'],how);
  }
});
test('queued text put back in the input box is a draft and keeps the old window',async t=>{
  for (const [client,screen] of [['codex','• 停了\n\n› 先跑测试\n\n  GPT-5.6-Sol'],['agy','  停了\n────\n> 先跑测试\n────\nGemini 4 Neon']]) {
    const f=oldWindow(t,client);
    if (client==='codex') writeOld(f,stopped.codex.aborted[0]); else f.deps.sample=()=>({id:'turn',ended:true,outcome:'aborted'});
    settled(f);
    f.deps.screen=()=>screen;
    f.deps.editor=agent=>inspectEditor(agent,()=>screen);
    const review=await f.run('receive');
    assert.equal(review.lateInputs,undefined);
    await keptOpen(f,f.run('accept',ticketOf(review)),/没发出去的字/);
  }
});
test('a message queued or sent between receive and accept needs a new receive',async t=>{
  const f=codexHeld(t,[['先跑测试']]);
  const ticket=await f.review();
  f.deps.screen=()=>codexScreen([['先跑测试'],['再看 B']]);
  await assert.rejects(f.run('accept',ticket),/重新 receive/);
  const g=codexHeld(t,[['先跑测试']]);
  const old=await g.review();
  g.deps.screen=()=>codexScreen([]);
  await assert.rejects(g.run('accept',old),/重新 receive/);
  assert.deepEqual([...f.state.commands,...g.state.commands],[]);
});
test('an AGY message left waiting is handed over with the full text from its own log',async t=>{
  const f=oldWindow(t,'agy');
  f.deps.sample=()=>({id:'turn',ended:true,outcome:'error'});
  settled(f);
  const id=f.offer.from.sessionId, folder=path.resolve(f.offer.cursor.file,'../../../../../log');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'cli-20261223_100000.log'),[
    'I1223 10:00:00.0 1 x.go:1] HandleUserInput called with text: "开工"',
    'I1223 10:00:00.0 1 x.go:1] Forwarding user message to conversation '+id+' (items=1, media=0)',
    'I1223 10:00:09.0 1 x.go:1] HandleUserInput called with text: "第一行\\n第二行"',''].join('\n'));
  f.deps.screen=()=>agyScreen([agyRow('第一行\n第二行')]);
  const review=await f.run('receive');
  assert.deepEqual(review.lateInputs.map(x=>x.text),['第一行\n第二行']);
  assert.equal((await f.run('accept',ticketOf(review))).state,'closed');
});
test('an idle old window with nothing queued is taken over as before',async t=>{
  for (const [client,screen] of [['codex',codexScreen([])],['kimi',kimiScreen([])],['agy',agyScreen(['▸ Thought for 3s'])]]) {
    const f=oldWindow(t,client);
    if (client==='agy') f.deps.sample=()=>({id:'turn',ended:true,outcome:'complete'}); else writeOld(f,stopped[client].complete[0]);
    f.deps.screen=()=>screen;
    const review=await f.run('receive');
    assert.equal(review.lateInputs,undefined);
    assert.equal((await f.run('accept',ticketOf(review))).state,'closed');
  }
});

test('a message queued moments ago keeps the old window until the client takes it',async t=>{
  for (const rows of [[endTurn,enqueue('再加一条',2000)],[spent(),enqueue('再加一条',2000)],[enqueue('再加一条',2000),endTurn]])
    await refused(queueWindow(t,rows));
});
test('a message left in the queue goes to the successor as unanswered',async t=>{
  const f=queueWindow(t,[enqueue('先前排的'),endTurn]);
  const review=await f.run('receive');
  assert.equal(review.oldTurnEnd,'complete');
  assert.deepEqual(review.lateInputs,[{text:'先前排的',attachments:[],reply:'',note:'旧窗没答完'}]);
  assert.match(review.instruction,/又收到 1 条输入.*排着队.*由你接着办/);
  assert.equal((await f.run('accept',ticketOf(review))).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
});
test('a message queued before the handoff record position is still found',async t=>{
  const f=fixture(t,'claude',true);
  delete f.deps.sample;
  writeOld(f,[enqueue('交接前排的'),{type:'attachment',attachment:{type:'x',text:'x'.repeat(9*1024*1024)}},endTurn]);
  f.offer.cursor=captureCursor(f.offer.from);
  fs.rmSync(path.join(path.dirname(f.offer.handoff),encodeURIComponent(f.offer.from.paneId)+'.json.review'));
  f.links.offer(f.offer);
  fs.appendFileSync(f.inputFile,claudeRow(firstSentence(f.offer)));
  assert.deepEqual((await f.run('receive')).lateInputs.map(x=>x.text),['交接前排的']);
});
test('messages removed, dequeued or cleared from the queue are not repeated',async t=>{
  for (const rows of [
    [enqueue('甲'),queueOp('remove',{content:'甲'}),endTurn],
    [enqueue('甲'),queueOp('dequeue'),endTurn],
    [enqueue('甲'),enqueue('乙'),queueOp('popAll'),endTurn],
    [enqueue(undefined),queueOp('remove',{content:'带图的那条'}),endTurn],
  ]) {
    const f=queueWindow(t,rows);
    const review=await f.run('receive');
    assert.equal(review.lateInputs,undefined);
    assert.equal((await f.run('accept',ticketOf(review))).state,'closed');
  }
  const f=queueWindow(t,[enqueue('甲'),enqueue('乙'),enqueue('丙'),queueOp('remove',{content:'乙'}),queueOp('dequeue'),endTurn]);
  assert.deepEqual((await f.run('receive')).lateInputs.map(x=>x.text),['丙']);
});
test('a manual compaction consumes its own queue record but not a waiting message',async t=>{
  const boundary={type:'system',subtype:'compact_boundary',compactMetadata:{trigger:'manual'}};
  for (const [rows,listed] of [
    [[enqueue('/compact'),boundary,endTurn],undefined],
    [[enqueue('压缩完帮我看下'),enqueue(undefined),boundary,endTurn],['压缩完帮我看下']],
    [[enqueue('自动压缩不算'),{...boundary,compactMetadata:{trigger:'auto'}},endTurn],['自动压缩不算']],
  ]) assert.deepEqual((await queueWindow(t,rows).run('receive')).lateInputs?.map(x=>x.text),listed);
});
test('something queued or taken after receive needs a new receive',async t=>{
  const added=queueWindow(t,[enqueue('甲'),endTurn]);
  const first=await added.review();
  writeOld(added,[enqueue('乙',1000)]);
  await assert.rejects(added.run('accept',first),/有新输入.*重新 receive/);
  assert.deepEqual(added.state.commands,[]);
  const taken=queueWindow(t,[enqueue('甲'),endTurn]);
  const second=await taken.review();
  writeOld(taken,[queueOp('dequeue')]);
  await assert.rejects(taken.run('accept',second),/重新 receive/);
  assert.deepEqual(taken.state.commands,[]);
});
test('a queue row without text is read back from the input history',async t=>{
  const row=enqueue(undefined);
  const f=queueWindow(t,[row,endTurn]);
  const at=Date.parse(row.timestamp);
  fs.mkdirSync(path.join(account(),'paste-cache'),{recursive:true});
  fs.writeFileSync(path.join(account(),'paste-cache','0123abcd.txt'),'缓存里的长文');
  history(f,[{display:'很早以前的话',timestamp:at-60_000},
    {display:'看这段 [Pasted text #1 +3 lines] 和 [Pasted text #2]',timestamp:at+40,
      pastedContents:{1:{id:1,type:'text',content:'直接存的长文'},2:{id:2,type:'text',contentHash:'0123abcd'}}}]);
  const review=await f.run('receive');
  assert.deepEqual(review.lateInputs.map(x=>x.text),['看这段 直接存的长文 和 缓存里的长文']);
  assert.equal((await f.run('accept',ticketOf(review))).state,'closed');
});
test('a queued message whose text cannot be read keeps the old window and says why',async t=>{
  const cases={
    'no history entry':()=>[],
    'an image':at=>[{display:'[Image #1] 看图',timestamp:at}],
    // 前后脚记下几条不同的话时，按时间挑会挑错
    'two different entries at about the same time':at=>[{display:'甲',timestamp:at-80},{display:'乙',timestamp:at+200}],
    'missing paste cache':at=>[{display:'[Pasted text #1]',timestamp:at,pastedContents:{1:{id:1,type:'text',contentHash:'ffff'}}}],
  };
  for (const [name,entries] of Object.entries(cases)) {
    const row=enqueue(undefined);
    const f=queueWindow(t,[row,endTurn]);
    history(f,entries(Date.parse(row.timestamp)));
    await refused(f,/排队的话读不到原文/);
  }
  // 刚排进来的多半马上被客户端取走，先等着
  await refused(queueWindow(t,[enqueue(undefined,2000),endTurn]),/还在回答/);
});

test('an AGY dropped connection counts as stopped only after it has been quiet',async t=>{
  for (const [name,age,failure,closes] of [['just now',1,agyFailure(503,'unavailable'),false],
    ['quiet',60,agyFailure(503,'unavailable'),true],['refused',1,agyFailure(400,'blocked by content safety filters'),true],
    ['out of quota',1,agyEnds.quota[0][2],true]]) {
    const f=fixture(t,'agy',true);
    delete f.deps.sample;
    const root=path.resolve(f.offer.cursor.file,'../../../../..');
    fs.mkdirSync(path.join(root,'conversations'),{recursive:true});
    const db=new DatabaseSync(path.join(root,'conversations',f.offer.from.sessionId+'.db'));
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
    db.prepare('INSERT INTO steps(step_type,status,metadata,step_payload) VALUES(17,3,?,?)')
      .run(msg(1,num(1,Math.floor(Date.now()/1000)-age)),failure);
    db.close();
    fs.appendFileSync(f.offer.cursor.file,'{"type":"ERROR_MESSAGE","status":"DONE"}\n');
    const run=f.run('accept',await f.review());
    if (closes) assert.equal((await run).state,'closed',name);
    else await keptOpen(f,run,/还没结束/,name);
  }
});

// ---- 排队配对不能删错 ----
const notice=id=>'<task-notification>\n<task-id>'+id+'</task-id>\n</task-notification>';
const cross=(body,extra='')=>'<cross-session-message from="s1"'+extra+' from-name="主窗">\n'+body+'\n</cross-session-message>';
const said=(content,more={})=>({type:'user',message:{role:'user',content},...more});
const still=async(t,rows)=>((await queueWindow(t,rows).run('receive')).lateInputs ?? []).filter(x=>x.note).map(x=>x.text);
test('a removal that matches nothing exactly only removes its own kind',async t=>{
  const cases={
    'a notification never removes typed words':[[enqueue('我打的字'),queueOp('remove',{content:notice('a')})],['我打的字']],
    'a window message never removes typed words':[[enqueue('[事] 我打的字'),queueOp('remove',{content:cross('改好了')})],['[事] 我打的字']],
    'other typed words are left alone':[[enqueue('甲'),queueOp('remove',{content:'乙'})],['甲']],
    'a notification removes a notification':[[enqueue('甲'),enqueue(notice('a')),queueOp('remove',{content:notice('b')})],['甲']],
    'a window message is matched by its body':[[enqueue(cross('第一条',' hop-chain="x"')),enqueue(cross('第二条',' hop-chain="y"')),
      queueOp('remove',{content:cross('第二条')})],[cross('第一条',' hop-chain="x"')]],
    'another body is not removed':[[enqueue(cross('第一条')),queueOp('remove',{content:cross('别的')})],[cross('第一条')]],
  };
  for (const [name,[rows,left]] of Object.entries(cases)) assert.deepEqual(await still(t,[...rows,endTurn]),left,name);
});
test('a dequeue removes the entry the client actually took',async t=>{
  const ahead=[enqueue(notice('a')),enqueue('用户话'),queueOp('dequeue')];
  const queued={type:'attachment',attachment:{type:'queued_command',commandMode:'prompt',origin:{kind:'human'},humanTurn:true,prompt:'用户话'}};
  const cases={
    'a later message recorded as a user row':[[...ahead,said('用户话')],[notice('a')]],
    'a later message recorded as a queued command':[[...ahead,queued],[notice('a')]],
    'a reminder written first is skipped':[[...ahead,said('<system-reminder>x</system-reminder>',{isMeta:true}),said('用户话')],[notice('a')]],
    'a wrapped window message':[[enqueue('打的字'),enqueue(cross('改好了',' hop-chain="x"')),queueOp('dequeue'),
      said('Another Claude session sent a message:\n'+cross('改好了'),{isMeta:true,origin:{kind:'peer'}})],['打的字']],
    'a notification that was never queued here':[[enqueue('打的字'),queueOp('dequeue'),said(notice('z'),{origin:{kind:'task-notification'}})],['打的字']],
    // 上一轮的回复行写盘晚，排在取走之后
    'a reply row flushed late does not settle early':[[...ahead,endTurn,said('用户话')],[notice('a')]],
    'nothing recorded falls back to the head':[[enqueue('甲'),enqueue('乙'),queueOp('dequeue')],['乙']],
    'two taken at once':[[enqueue('甲'),enqueue('乙'),enqueue('丙'),queueOp('dequeue'),queueOp('dequeue'),said('丙'),said('甲')],['乙']],
  };
  for (const [name,[rows,left]] of Object.entries(cases)) assert.deepEqual(await still(t,[...rows,endTurn]),left,name);
});
test('entries the client recorded together in one row are all taken',async t=>{
  const idle=name=>'[Cross-session idle notice] "'+name+'" is idle';
  const early=()=>queueOp('dequeue',{timestamp:ago(60_000)});
  const cases={
    'two notices in one meta row':[enqueue(idle('甲')),enqueue(idle('乙')),queueOp('dequeue'),queueOp('dequeue'),
      said(idle('甲')+'\n'+idle('乙'),{isMeta:true})],
    // 中断后两次取走只记下一行，多出的那次不能留给很久以后的通知
    'two dequeues and one record':[enqueue(undefined),early(),enqueue(undefined),said('[Request interrupted by user]'),early(),
      said('合在一起的一句',{timestamp:ago(60_000)}),said(notice('z'),{origin:{kind:'task-notification'},timestamp:ago(1000)})],
  };
  for (const [name,rows] of Object.entries(cases)) assert.deepEqual(await still(t,[...rows,endTurn]),[],name);
});
test('a queued message taken and answered after receive needs a new receive',async t=>{
  const f=queueWindow(t,[enqueue('排着的'),endTurn]);
  const ticket=await f.review();
  writeOld(f,[queueOp('dequeue'),said('排着的'),endTurn]);
  await assert.rejects(f.run('accept',ticket),/重新 receive/);
  assert.deepEqual(f.state.commands,[]);
  assert.equal((await f.run('accept',await f.review())).state,'closed');
});
test('an unanswered message finished by the old window needs a new receive even if it is cut again',async t=>{
  const f=queueWindow(t,[]);
  typed(f,'打的字');writeOld(f,[spent()]);
  const ticket=await f.review();
  writeOld(f,[endTurn,spent()]);
  await assert.rejects(f.run('accept',ticket),/重新 receive/);
  assert.deepEqual(f.state.commands,[]);
});
test('answering status that the successor was never told about does not force a new receive',async t=>{
  const f=queueWindow(t,[endTurn]);
  typed(f,'<command-name>/effort</command-name>\n<command-message>effort</command-message>');
  typed(f,'<local-command-stdout>ok</local-command-stdout>');
  const ticket=await f.review();
  writeOld(f,[said('Another Claude session sent a message:\n'+cross('知道了'),{isMeta:true}),endTurn]);
  assert.equal((await f.run('accept',ticket)).state,'closed');
});

// ---- 任务已经转走、旧窗没关成，续窗照常干活以后再 accept ----
// 第一次接手：任务转完、登记写好，只差关窗
async function closeFailed(t) {
  const f=fixture(t);
  f.state.failClose=true;
  assert.match((await f.run('accept',await f.review())).reason,/退出未确认/);
  f.state.failClose=false;
  return f;
}
const taskIds=f=>f.links.read(f.offer.from.paneId).acceptance.taskIds;
test('tasks the successor dispatched itself do not block closing the old window',async t=>{
  const f=await closeFailed(t);
  f.state.received.push({id:'mine'});
  assert.equal((await accept(f)).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close','close']);
  assert.deepEqual(taskIds(f),['one']);
});
test('a task which appears under the old window after registration is moved and recorded too',async t=>{
  const f=await closeFailed(t);
  f.state.received.push({id:'mine'});
  f.state.tasks=[{id:'late',unread:2}];
  const result=await accept(f);
  assert.equal(result.state,'closed');
  assert.equal(result.moved,2);
  assert.deepEqual(f.state.commands,['transfer','close','transfer','close']);
  assert.deepEqual(taskIds(f),['one','late']);
  assert.equal(f.links.read(f.offer.from.paneId).acceptance.moved,2);
  assert.deepEqual(f.state.received.map(x=>x.id),['one','mine','late']);
});
test('a late task whose transfer reply is lost is still read back before closing',async t=>{
  const f=await closeFailed(t), transfer=f.deps.transfer;
  f.state.tasks=[{id:'late',unread:0}];
  f.deps.transfer=params=>{transfer(params);return {state:'skipped'};};
  await assert.rejects(accept(f),/未完成移交/);
  const kept=f.state.received;
  f.state.received=kept.filter(x=>x.id!=='late');
  await assert.rejects(accept(f),/离开两端归属/);
  f.state.received=kept;
  assert.equal((await accept(f)).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close','transfer','close']);
  assert.deepEqual(taskIds(f),['one','late']);
});
test('lost transfer reply before registration survives new successor tasks',async t=>{
  const f=fixture(t),transfer=f.deps.transfer;
  f.deps.transfer=params=>{transfer(params);return {state:'skipped'};};
  await assert.rejects(accept(f),/未完成移交/);
  f.state.received.push({id:'mine'});
  assert.equal((await accept(f)).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
  assert.deepEqual(taskIds(f),['one']);
});
test('a task the old window dispatched after a failed transfer goes along with the retry',async t=>{
  const f=fixture(t),transfer=f.deps.transfer;
  f.deps.transfer=()=>({state:'skipped'});
  await assert.rejects(accept(f),/未完成移交/);
  f.state.tasks.push({id:'late',unread:0});
  f.deps.transfer=transfer;
  assert.equal((await accept(f)).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close']);
  assert.deepEqual(taskIds(f),['one','late']);
});
// 调度的清单只给最新 100 条
test('moved tasks which dropped out of the capped list are confirmed one by one',async t=>{
  const f=await closeFailed(t);
  f.state.received=[{id:'mine'}];
  f.state.owners={one:'someone-else'};
  await assert.rejects(accept(f),/离开两端归属/);
  f.state.owners={one:f.offer.to.sessionId};
  assert.equal((await accept(f)).state,'closed');
  assert.deepEqual(f.state.commands,['transfer','close','close']);
});
test('moving more tasks than the capped list showed is not a mismatch, moving fewer is',async t=>{
  for (const [moved,ok] of [[3,true],[0,false]]) {
    const f=fixture(t),transfer=f.deps.transfer;
    f.deps.transfer=params=>({...transfer(params),moved});
    if (ok) assert.equal((await accept(f)).state,'closed');
    else await assert.rejects(accept(f),/数量/);
  }
});

// ---- 开失败、还没有会话编号的 agy、Kimi 空窗 ----
function unnamed(t,client) {
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'unnamed-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const links=createHandoffLinks(folder);
  const from={client,paneId:'w1:p1',tabId:'w1:t1',workspaceId:'w1',terminalId:'T1',sessionId:'aaa'};
  const pane={pane_id:'w1:p9',tab_id:from.tabId,workspace_id:from.workspaceId,terminal_id:'T9',agent:client,
    agent_status:'unknown',focused:false,state_change_seq:0,completion_seq:0};
  links.recordSplit(from,pane);
  const proc=(ProcessId,ParentProcessId,Name,CommandLine)=>({ProcessId,ParentProcessId,Name,CommandLine,
    CreationDate:'20261223000000.000000+480'});
  const agy=client==='agy';
  const tree=[proc(1000,1,'pwsh.exe','pwsh'),...agy
    ? [proc(1100,1000,'cmd.exe','cmd.exe /c "X:/tools/agy/agy.cmd"'),proc(1200,1100,'agy.exe',null),
      proc(1300,1200,'cua-driver.exe','X:/tools/cua-driver/1.0.0/cua-driver.exe mcp --direct')]
    : [proc(1100,1000,'kimi.exe','kimi')]];
  const state={pane,tree,screen:agy?'Antigravity CLI\n>\n':'│ >        │\n',closed:false,agent:{}};
  const herdr=(kind,action,...rest)=>{
    if (action==='get') {
      if (state.closed) throw Object.assign(Error('gone'),{code:'pane_not_found'});
      return {result:{[kind]:kind==='agent'?{...state.pane,...state.agent}:{...state.pane}}};
    }
    if (action==='process-info') return {result:{process_info:{pane_id:rest[1],shell_pid:1000,foreground_processes:[{pid:1100}]}}};
    assert.equal(action,'close');
    state.closed=true;return {};
  };
  const reap=()=>reapSplits({links,from,keep:[from.paneId],herdr,wait:async()=>{},list:()=>[],
    deps:{tree:()=>state.tree,screen:()=>state.screen,...state.deps}});
  return {links,from,state,reap,proc};
}
for (const client of ['agy','kimi']) {
  test('an idle '+client+' window which never got a session ID is closed',async t=>{
    const f=unnamed(t,client);
    assert.deepEqual(await f.reap(),{closed:['w1:p9'],kept:[]});
    assert.equal(f.state.closed,true);
    assert.deepEqual(f.links.splits(f.from),[]);
  });
  const touched={
    draft:[f=>{f.state.screen=client==='agy'?'> 帮我看看\n':'│ > 帮我看看 │\n';},/输入框/],
    'unreadable screen':[f=>{f.state.screen=null;},/输入框/],
    // 只有 agy 会这样：生成中输入框照样是空的
    ...client==='agy' && {'still generating':[f=>{f.state.screen='─── esc to cancel\n'+f.state.screen;},/正在生成/]},
    'startup prompt':[f=>{f.state.screen=' Do you trust the contents of this project?\n Yes, I trust this folder\n'+f.state.screen;},/启动提示/],
    focused:[f=>{f.state.pane.focused=true;},/聚焦/],
    working:[f=>{f.state.pane.agent_status='working';},/不是空闲/],
    'another terminal':[f=>{f.state.agent={terminal_id:'T0'};},/身份/],
    'background process':[f=>{f.state.tree.push(f.proc(1900,client==='agy'?1200:1100,'node.exe','node server.js'));},/后台进程/],
  };
  for (const [name,[change,reason]] of Object.entries(touched)) {
    test('an '.concat(client,' window without a session ID is kept: ',name),async t=>{
      const f=unnamed(t,client);
      change(f);
      const result=await f.reap();
      assert.deepEqual(result.closed,[]);
      assert.match(result.kept[0].reason,reason);
      assert.equal(f.state.closed,false);
    });
  }
}
test('an agy window which does have a session ID still needs its runtime snapshot',async t=>{
  const f=unnamed(t,'agy');
  Object.assign(f.state.pane,{agent_status:'idle',interactive_ready:true,
    agent_session:{agent:'agy',kind:'id',source:'herdr:antigravity_cli',value:'no-snapshot-'+process.pid}});
  f.state.deps={blank:()=>'blank',editor:()=>({composer:'empty'})};
  const result=await f.reap();
  assert.deepEqual(result.closed,[]);
  assert.match(result.kept[0].reason,/缺少 agy 状态栏数据，旧窗要手动关/);
});

test('旧窗是临时窗口的，接手登记时续窗接着算，往前交接过两次也一样；普通窗口不记', async (t) => {
  const owner={paneId:'w1:p9',tabId:'w1:t9',workspaceId:'w1',terminalId:'T9',client:'codex',sessionId:'opener'};
  for (const marked of ['旧窗','上上个窗口',null]) {
    const f=fixture(t), {from,to}=f.offer;
    const {temporary}=f.deps;
    const first={...from,paneId:'w1:p7',terminalId:'T7',sessionId:'first'};
    if (marked==='上上个窗口') f.links.save({from:first,to:from,role:'ordinary',handoff:f.offer.handoff});
    if (marked) temporary.write({window:marked==='旧窗' ? from : first,owner,task:'任务.md'});
    assert.equal((await f.run('accept',await f.review())).state,'closed');
    const record=temporary.read(to.paneId);
    if (!marked) {assert.equal(record,null);continue;}
    assert.deepEqual([record.window.sessionId,record.owner.sessionId,record.task],[to.sessionId,'opener','任务.md'],marked);
  }
});

test('合并首句：原生名和标签分别阻止移交，双名就绪才接手并返回续窗清单',async t=>{
  const f=fixture(t,'agy',true,true,true);
  f.state.received=[{id:'mine',status:'running',unread:0},{id:'done',status:'done',unread:0},{id:'read',status:'done',unread:3}];
  const ticket=await f.review();
  f.deps.title=()=>({title:null});
  await assert.rejects(f.run('accept',ticket),/先完成命名/);
  f.deps.title=()=>({title:'next'});
  f.state.label='old';
  await assert.rejects(f.run('accept',ticket),/先完成命名/);
  assert.deepEqual(f.state.commands,[]);
  f.state.label='next';
  const got=await f.run('accept',ticket);
  assert.deepEqual(got.tasks.map(t=>t.id),['mine','read','one']);
  assert.deepEqual([got.state,got.tasksTotal,got.tasksUnread,got.unread],['closed',4,4,1]);
});
