// 低额度的号单次放行：只核这句话是用户在这个会话里亲口说的，一句只够放行一次派活。
import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {claimQuotaConsent,verifyQuotaConsent} from './dispatch-quota-consent.mjs';
import {launch} from './dispatch-launch.mjs';
import {windowMessages} from '../core/consent.mjs';
import {sandboxRegistry} from './agents-registry.fixture.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'quota-consent-'));
process.env.AGENTS_REGISTRY_FILE=sandboxRegistry(dir).file;
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));

const actor={paneId:'w1:p1',workspaceId:'w1',terminalId:'t1',tabId:'w1:t1',sessionId:'native-user',client:'codex'};
const MODEL='kimi-code/kimi-for-coding-highspeed';
const said=(text,more={})=>({source:'user',id:'turn-'+text,at:1,text,typed:text,...more});
/** 读到的消息从新到旧。 */
const newestFirst=(...rows)=>()=>[...rows].reverse();
const request=quote=>({allow_skip:true,account:'main-kimi',model:MODEL,user_quote:quote});
const verify=(quote,...rows)=>verifyQuotaConsent(actor,request(quote),newestFirst(...rows));

test('「用某某号做」就算数，不用说授权、同意；整条消息里摘一段也行',async()=>{
  for(const [quote,message] of [['用 kimi 做','用 kimi 做'],['用 Kimi 那个号做','这个小活，用 Kimi 那个号做，快一点'],['让 kimi 来','额度少也没事，让 kimi 来吧'],['我授权了 去测','我授权了 去测']]) {
    const permit=await verify(quote,said(message));
    assert.deepEqual([permit.account,permit.model,permit.quote,permit.userTurn,permit.sessionId],['main-kimi',MODEL,quote,'turn-'+message,actor.sessionId],'留档：哪句话、哪一轮、放行了哪个号');
  }
  // 中间隔着别的话也行
  assert.ok(await verify('用 kimi 做',said('用 kimi 做'),said('去改中控台代码'),said('Kimi 的钩子是看 Agent 还是看号？')));
});

test('不是他亲口在这里说的都不算：引用块、工具投的、别的窗口转来的、别处的话',async()=>{
  await assert.rejects(verify('用 kimi 做',said('> 用 kimi 做\n这句是谁说的')),/在他引用的内容里/);
  await assert.rejects(verify('用 kimi 做',said('用 kimi 做',{source:'program'})),/没放行/);
  await assert.rejects(verify('用 kimi 做',said('看看进度')),/没放行.*说法不限，别让他重打/);
  await assert.rejects(verifyQuotaConsent(actor,{...request('用 kimi 做'),user_quote:undefined},newestFirst(said('用 kimi 做'))),/没放行/);
  // 真的会话记录：窗口消息和工具输出里有这句也不算
  const file=path.join(dir,'sessions','2026','12','24','rollout-'+actor.sessionId+'.jsonl');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const row=(role,text)=>JSON.stringify({type:'response_item',timestamp:'2026-12-24T09:00:00Z',payload:{type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]}});
  const tool=JSON.stringify({type:'response_item',timestamp:'2026-12-24T09:00:01Z',payload:{type:'function_call_output',output:'用 kimi 做'}});
  process.env.CODEX_HOME=dir;
  const from=(...rows)=>{fs.writeFileSync(file,rows.join('\n')+'\n');return verifyQuotaConsent(actor,request('用 kimi 做'),windowMessages);};
  await assert.rejects(from(row('user','【窗口消息·来自 主窗】用 kimi 做'),row('assistant','用 kimi 做'),tool),/没放行/);
  assert.equal((await from(row('user','用 kimi 做'))).quote,'用 kimi 做');
});

test('本窗接手的前任窗口里说的也算，两个入口认的一样；没正式接手的不算',async()=>{
  const seat=(n,sessionId)=>({paneId:'w1:p'+n,workspaceId:'w1',terminalId:'t'+n,tabId:'w1:t1',sessionId,client:'codex'});
  const first=seat(1,'first'), second=seat(2,'second'), now=seat(3,'now'), quote='用 kimi 做';
  const edges=[{from:first,to:second,closes:true},{from:second,to:now,closes:true}];
  const links=list=>({find:id=>list.filter(l=>[l.from,l.to].some(w=>w.sessionId===id))});
  const read=w=>({first:[said(quote)],second:[said('去改代码')],now:[said('进度怎么样')]})[w.sessionId]??null;
  // 独立窗口给得出面板，后台派活只有会话编号
  for(const actor of [now,{sessionId:'now',client:'codex'}]) {
    const permit=await verifyQuotaConsent(actor,request(quote),read,links(edges));
    assert.deepEqual([permit.sessionId,permit.userTurn],['first','turn-'+quote],'记在说话的那个会话上，换了窗也只能用一次');
    await assert.rejects(verifyQuotaConsent(actor,request(quote),read,links([edges[0],{...edges[1],closes:false}])),/没放行/);
    await assert.rejects(verifyQuotaConsent(actor,request(quote),read,links([])),/没放行/);
    await assert.rejects(verifyQuotaConsent(actor,request(quote),read,{find:()=>{throw Error('登记读不了');}}),/没放行/);
    // 接手以后又在新窗里撤回
    await assert.rejects(verifyQuotaConsent(actor,request(quote),w=>w.sessionId==='now'?[said('先不要用 Kimi')]:read(w),links(edges)),/他后来说过不用了/);
  }
});

test('说过之后又撤回、别用这个号的不放行；撤的是别的事不影响',async()=>{
  const quote='用 kimi 做', first=said(quote);
  for(const later of ['先等','不测了','我撤回刚才的授权','Kimi 先别测了','先不要用 Kimi']) await assert.rejects(verify(quote,first,said(later)),/没放行：他后来说过不用了/,later);
  for(const later of ['先不要用 Codex','别改那个文件','安排子窗口去 别污染你上下文']) assert.ok(await verify(quote,first,said(later)),later);
  // 撤回以后又说了一次，按最近那次算
  assert.ok(await verify('那还是用 kimi',first,said('先等'),said('那还是用 kimi')));
});

test('只用于用户点名账号和型号的新任务，不用于重派',async()=>{
  for(const patch of [{account:undefined},{model:undefined},{retry_of:'old'}])
    await assert.rejects(verifyQuotaConsent(actor,{...request('用 kimi 做'),...patch},newestFirst(said('用 kimi 做'))),/新任务/);
  assert.equal(await verifyQuotaConsent(actor,{...request('用 kimi 做'),allow_skip:false},()=>assert.fail('不该去读')),null);
});

test('一句话只放行一次：重试认回原来的窗口，换个请求、后台已经用过的都不行',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'skip-launch-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const quote='用 kimi 做', now=Date.now(), low={status:'ok',observedAt:now,windows:[{label:'周',state:'known',remainingPercent:5,resetsAt:now+86400_000}]};
  let sent=0, reads=0, row=low;
  const deps={root,owner:()=>actor,workspace:()=>root,user:()=>{reads++;return [said(quote)];},
    catalogOptions:{now,refresh:()=>{},models:kind=>kind==='kimi'?[{model:MODEL,efforts:[],fixedEffort:'high'}]:[],book:()=>({accounts:{'main-kimi':row},problem:null})},
    run:async(args,env)=>{sent++;const {route}=JSON.parse(env.DISPATCH_MCP_CHOICE);assert.deepEqual([route.accountId,route.skip_authorization.quote],['main-kimi',quote]);
      fs.writeFileSync(env.DISPATCH_MCP_RECEIPT,JSON.stringify({status:'independent',owner:actor,task:args[args.indexOf('--task')+1]}));return {code:0};}};
  const args={...request(quote),request_id:'skip-once',project:'fixture',category:'general',task:'离线假任务',completion:'不调用 AI',independent:true};
  await assert.rejects(launch({...args,allow_skip:undefined,request_id:'no-permit'},deps),/低额度，默认不派/);
  assert.equal((await launch(args,deps)).status,'independent');
  const before=reads;
  assert.equal((await launch(args,deps)).replayed,true);
  assert.deepEqual([sent,reads],[1,before],'重试不再读他的话，也不再开');
  await assert.rejects(launch({...args,request_id:'another'},deps),/已经给另一次派活用过了/);
  const permit=await verify(quote,said(quote));
  assert.equal(claimQuotaConsent(permit,'scheduler:another','another',root),false,'后台派活也不能再用这一句');
  await assert.rejects(launch({...args,model:'other'},deps),/绑定其他/);
  // 后台先用掉的，独立窗口也不能再用；用完的号放行了也开不了
  const shared=fs.mkdtempSync(path.join(root,'shared-'));
  assert.equal(claimQuotaConsent(permit,'scheduler:fixed','same-id',shared),true);
  assert.equal(claimQuotaConsent(permit,'scheduler:fixed','same-id',shared),true);
  for(const [value,key,id] of [[permit,'scheduler:changed','same-id'],[permit,'scheduler:fixed','another-id'],[{...permit,model:'other'},'scheduler:fixed','same-id']])
    assert.equal(claimQuotaConsent(value,key,id,shared),false);
  await assert.rejects(launch({...args,request_id:'same-id'},{...deps,root:shared}),/已经给另一次派活用过了/);
  row={...low,windows:[{...low.windows[0],remainingPercent:0}]};
  await assert.rejects(launch({...args,request_id:'empty'},{...deps,root:fs.mkdtempSync(path.join(root,'empty-'))}),/周额度用完/);
  assert.equal(sent,1);
});
