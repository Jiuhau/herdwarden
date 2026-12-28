import '../test/guarded.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import { scheduleText } from '../../src/schedule.mjs';
import { sandboxRegistry } from './agents-registry.fixture.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { byBoard, candidates, catalog, chooseRoute, launch, normalizeLaunch, previousSessions, assertFresh, windowCategory } from './dispatch-launch.mjs';
import { parseBoard } from '../../src/dispatch-board.mjs';
import { SHELL } from './dispatch-retired.mjs';

// Claude 两个号都停用，和本机此刻的派活开关无关
const registryDir=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-registry-test-'));
const registry=sandboxRegistry(registryDir);
for(const account of registry.data.accounts.filter(a=>a.client==='claude')) { account.dispatch='off'; delete account.schedule; }
fs.writeFileSync(registry.file,JSON.stringify(registry.data));
process.env.AGENTS_REGISTRY_FILE=registry.file;
test.after(()=>fs.rmSync(registryDir,{recursive:true,force:true}));

const owner={paneId:'w1:p1',terminalId:'parent-terminal',workspaceId:'w1',tabId:'w1:t1',client:'codex',sessionId:'parent-session'};
const base={project:'fixture',category:'general',task:'整理本地任务',completion:'提交简短结果',difficulty:'normal',model:'gpt-6.1-sol',effort:'medium',independent:true};
const NOW=Date.parse('2026-12-17T04:00:00Z'), HOUR=3600_000;
const MODELS={claude:[{model:'sonnet',efforts:['medium','high']}],codex:[{model:'gpt-6.1-sol',efforts:['low','medium','high']}],
  agy:[{model:'gemini-4-neon',efforts:['high']}],kimi:[{model:'kimi-code/k3',efforts:[],fixedEffort:'high'}]};
/** 一行额度：每个周期写 [剩百分之几, 几小时后重置]。 */
const quota=(short,long=[80,100])=>({status:'ok',observedAt:NOW,windows:[['5 小时',short],['周',long]].map(([label,[remainingPercent,hours=100]])=>
  ({label,state:'known',remainingPercent,resetsAt:NOW+hours*HOUR}))});
const full=()=>Object.fromEntries(['team-claude','extra-claude','main-codex','main-agy','team-agy','main-kimi'].map(id=>[id,quota([90])]));
/** 名单的假来源：不现刷、不读本机的额度文件和模型缓存。 */
// board 写死成没有：测试不碰本机真的派活看板
const source=(rows=full(),more={})=>({now:NOW,refresh:()=>{},grades:{},models:kind=>MODELS[kind],board:null,book:()=>({accounts:rows,problem:null}),...more});
const pick=(request,rows,more)=>chooseRoute('general',{difficulty:'normal',...request},catalog('general',source(rows,more)));

test('直接跑开窗脚本开不了窗，告诉人用哪个工具',()=>{
  const env={...process.env,HERDR_ENV:'',HERDR_BIN_PATH:''};
  for(const key of ['DISPATCH_MCP_RECEIPT','DISPATCH_MCP_CHOICE']) delete env[key];
  const script=fileURLToPath(new URL('../skills/handoff/scripts/dispatch_window.mjs',import.meta.url));
  for(const args of [[],['--independent']]) {
    const result=spawnSync(process.execPath,[script,'--project','fixture','--name','old-entrypoint',...args],{env,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,2);
    assert.match(result.stderr,/agent_control MCP 的 dispatch/);
  }
});

test('名单标的和开窗时办的一样：低额度跳过、快重置的照开并写明、用完和停用的说出原因',()=>{
  const rows=full();
  const of=(id)=>candidates({},source(rows)).candidates.find(c=>c.account===id);
  // 5 小时剩 5%，还要四小时才重置：名单标跳过，开窗也不给
  rows['main-codex']=quota([5,4]);
  assert.match(of('main-codex').skip,/只剩 5%/);
  assert.throws(()=>pick({model:'gpt-6.1-sol',effort:'high'},rows),/低额度，默认不派.*只剩 5%/);
  // 一小时后就重置：照开，名单和结果都写明可能中途用完
  rows['main-codex']=quota([5,1]);
  assert.equal(of('main-codex').skip,undefined);assert.match(of('main-codex').caution,/可能中途用完/);
  assert.match(pick({model:'gpt-6.1-sol',effort:'high'},rows).caution,/main-codex .*快重置.*可能中途用完/);
  // 用完：不在能开的名单里，选它的型号时说的是额度用完，不是没有这个型号
  rows['main-codex']=quota([60],[0]);
  const list=candidates({},source(rows));
  assert.equal(list.candidates.some(c=>c.account==='main-codex'),false);
  assert.deepEqual(list.unavailable.find(o=>o.account==='main-codex'),{account:'main-codex',reason:'周额度用完'});
  assert.throws(()=>pick({model:'gpt-6.1-sol',effort:'high'},rows),/main-codex：周额度用完。现在能开的：.*main-kimi（kimi-code\/k3）/);
  assert.match(list.unavailable.find(o=>o.account==='team-claude').reason,/已停用/);
});

test('额度读不到时名单写明原因和上次读数；线路没通的现在开不了窗',()=>{
  const rows=full(), last={observedAt:NOW-3*HOUR,windows:[{label:'5 小时',state:'known',remainingPercent:41,resetsAt:NOW+HOUR}]};
  rows['main-codex']={status:'error',failure:{kind:'timeout',text:'查询超时'},last,windows:[]};
  const open=candidates({},source(rows));
  assert.match(open.account_quotas['main-codex'].quota,/读不到：查询超时；3 小时前读到 5 小时剩 41%.*只供参考/);
  assert.equal(pick({model:'gpt-6.1-sol',effort:'high'},rows).accountId,'main-codex','读不到不等于不能派');
  rows['main-codex'].failure={kind:'line_unknown',text:'线路检查没回音'};
  assert.match(candidates({},source(rows)).unavailable.find(o=>o.account==='main-codex').reason,/线路没通：线路检查没回音/);
  // 现刷没成也照常给名单，说明用的是上次的
  assert.match(candidates({},source(rows,{refresh:()=>{throw Error('额度没能现刷，用的是上次的结果');}})).note,/上次的结果/);
});

test('型号和档位必须写明，用不了就退回附名单，不替人换',()=>{
  assert.throws(()=>pick({}),/开窗必须写明模型。现在能开的：.*main-codex（gpt-6.1-sol\[low medium high\]）/);
  assert.throws(()=>pick({model:'gpt-9'}),/没有哪家现在能用模型 gpt-9/);
  assert.throws(()=>pick({model:'gpt-6.1-sol'}),/缺：档位/);
  assert.throws(()=>pick({model:'gpt-6.1-sol',effort:'max'}),/档位只有 low、medium、high/);
  assert.throws(()=>pick({model:'kimi-code/k3',effort:'low'}),/不分档位，档位写 none/);
  for(const effort of [undefined,'none','high']) {
    const route=pick({model:'kimi-code/k3',effort});
    assert.deepEqual([route.accountId,route.effort,route.fixedEffort],['main-kimi','high','high'],String(effort));
  }
  assert.equal(normalizeLaunch({...base,request_id:'none-1',model:'kimi-code/k3',effort:'none'}).effort,'none','提示里教人写 none，工具得收');
});

test('几家同等合适时挑最紧的周期剩得最多的；都读不到就说没有',()=>{
  const rows=full(), tie=()=>candidates({equally_suitable:['codex','kimi']},source(rows)).quota_tie_break;
  rows['main-codex']=quota([95],[20]);rows['main-kimi']=quota([40],[45]);
  assert.equal(tie().account,'main-kimi');
  rows['main-codex']=quota([60],[70]);
  assert.equal(tie().account,'main-codex');
  rows['main-codex']=rows['main-kimi']={status:'error',reason:'读不到',windows:[]};
  assert.equal(tie().account,null);
});

test('开独立窗口也参考看板：排到的号提到前面并提醒一句，不拦不退回（返工 5）',()=>{
  const rows=[{account:'main-codex',client:'codex'},{account:'main-agy',client:'agy'},{account:'team-claude',client:'claude'}];
  const lane=(order)=>({order:order.map(a=>({account:a})),parallel:0});
  const board=parseBoard({version:1,global:{lanes:{other:lane(['team-claude','main-codex'])}}}).board;
  const got=byBoard(rows,'general',{board,settings:{categoryClients:{default:['codex']}}});
  assert.deepEqual(got.options.map(o=>o.account),['team-claude','main-codex','main-agy'],'排到的提到前面，没排到的还在');
  assert.match(got.note,/「其余的活」先后是 team-claude → main-codex/);
  assert.match(got.note,/独立窗口不受看板限制/);
  // 这类活没排过：名单和提醒都照原来的
  const blank=byBoard(rows,'ui',{board,settings:{categoryClients:{ui:['agy'],default:['codex']}}});
  assert.deepEqual([blank.options.map(o=>o.account),blank.note],[['main-codex','main-agy','team-claude'],null]);
  // 清空的只提醒，照样开得了窗
  const emptied=parseBoard({version:1,global:{lanes:{other:lane([])}}}).board;
  const told=byBoard(rows,'general',{board:emptied,settings:{}});
  assert.deepEqual(told.options.map(o=>o.account),['main-codex','main-agy','team-claude']);
  assert.match(told.note,/后台不会自动派这类活；独立窗口是你自己接管的，照样能开/);
  // 没有看板：什么都不变
  assert.deepEqual(byBoard(rows,'general',{board:null}),{options:rows,note:null});
});

test('名单里带上看板那句提醒',()=>{
  const lane=(order)=>({order:order.map(a=>({account:a})),parallel:0});
  const board=parseBoard({version:1,global:{lanes:{other:lane(['main-codex'])}}}).board;
  const got=candidates({category:'general'},source(full(),{board}));
  assert.match(got.board_note,/先后是 main-codex/);
  assert.deepEqual(got.lanes.map(l=>l.name),['前端','逆向','其余的活']);
  assert.equal(candidates({category:'general'},source()).board_note,undefined);
});

test('按标签和步骤排：用得了的在前，同一步先派的在前；没写账号也照这个先后挑',()=>{
  const rows=full(); rows['main-agy']=quota([90],[12,4]); rows['main-codex']=quota([0]);
  const board=parseBoard({version:2,lanes:[{id:'c-doc',name:'写文档',note:'教程',was:['文档']},{id:'other',name:'其余的活'}],
    global:{lanes:{'c-doc':{steps:[{ais:[{account:'main-codex'}]},{ais:[{account:'team-agy'},{account:'main-agy'}]}]}}}}).board;
  const got=catalog('文档',source(rows,{board}));
  // 同意过同家两个号的才都是自动，这里只看排到的先后
  assert.deepEqual(got.options.slice(0,3).map(o=>o.account).sort(),['main-agy','main-codex','team-agy']);
  assert.match(got.boardNote,/「写文档」先后是 main-codex → team-agy 和 main-agy/);
  assert.equal(got.prefer[0],'main-agy');
  assert.equal(got.kind,'general','开窗和交接用的类别只有固定几个');
  assert.equal(chooseRoute('文档',{difficulty:'normal',model:'gemini-4-neon',effort:'high'},got).accountId,'main-agy');
  assert.equal(windowCategory('ui',{board}),'ui');
  assert.equal(windowCategory(' U I ',{board}),'ui');
  assert.equal(windowCategory(' 文 档 ',{board}),'general');
  assert.throws(()=>windowCategory('没这类',{board}),/未知任务类别「没这类」，能写的有 写文档、其余的活、dev/);
});

test('开窗时写标签名：转给开窗脚本的是固定类别，任务照原样记',async t=>{
  const deps=fixture(t); let cmd;
  deps.catalogOptions=source(full(),{board:parseBoard({version:2,lanes:[{id:'reverse',name:'查游戏'},{id:'other',name:'其余的活'}]}).board});
  deps.run=async args=>{cmd=args;return {code:1,diagnostic:'测试不开窗'};};
  await launch({...base,request_id:'lane-name',category:'查游戏'},deps);
  assert.equal(cmd[cmd.indexOf('--category')+1],'reverse');
  await assert.rejects(launch({...base,request_id:'lane-bad',category:'没这类'},deps),/未知任务类别/);
});

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-launch-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {root,owner:()=>owner,workspace:()=>root,catalogOptions:source()};
}
const taskOf=args=>args[args.indexOf('--task')+1];
/** 开窗脚本做完该留下的两样：启动记录和凭据。 */
function opened(task,{receipt,child=kid,stage='task-confirmed'}={}) {
  fs.writeFileSync(path.join(path.dirname(task),'启动状态.json'),JSON.stringify({stage,independent:true,task,name:'fixture',pane:child.paneId,parent:owner,child,dispatchedAt:100,account:'main-codex'}));
  if(receipt) fs.writeFileSync(receipt,JSON.stringify({status:'independent',owner,task,pane:child.paneId,session_id:child.sessionId}));
}
const kid={...owner,paneId:'w1:p17',terminalId:'fresh-terminal',sessionId:'fresh-session'};

test('同时来两次只开一个窗；参数变了拒绝；不同编号各开各的',async t=>{
  const deps=fixture(t);
  let release, starts=0;
  const gate=new Promise(r=>{release=r;});
  deps.run=async(args,env)=>{
    const n=++starts, route=JSON.parse(env.DISPATCH_MCP_CHOICE).route;
    assert.deepEqual([args.includes('--independent'),args.includes('--temporary')],[true,false]);
    assert.deepEqual([route.kind,route.accountId,route.model,route.effort],['codex','main-codex','gpt-6.1-sol','medium']);
    await gate;
    opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT,child:{...kid,sessionId:'fresh-'+n}});
    return {code:0};
  };
  const request={...base,request_id:'one'};
  const first=launch(request,deps);
  assert.equal((await launch(request,deps)).status,'starting');
  assert.equal(starts,1);release();
  const live=await first;
  assert.equal((await launch(request,deps)).session_id,live.session_id);
  await assert.rejects(launch({...request,task:'不同内容'},deps),/已绑定/);
  const second=await launch({...base,request_id:'two'},deps);
  assert.equal(starts,2);
  assert.notEqual(live.session_id,second.session_id);assert.notEqual(live.task,second.task);
});

// 2026-12-24：Herdr 重启后终端号变了，同一编号重试认不回原来的窗口，会多开一个
test('Herdr 重启后同一编号重试，认回已经开出来的那个窗口；以前按终端号起的目录也认回',async t=>{
  const deps=fixture(t);let starts=0;
  deps.run=async(args,env)=>{starts++;opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT});return {code:0};};
  const request={...base,request_id:'after-restart'};
  const first=await launch(request,deps);
  const restarted={...owner,terminalId:'another-terminal'};
  const again=await launch(request,{...deps,owner:()=>restarted});
  assert.deepEqual([again.replayed,again.session_id,again.task,starts],[true,first.session_id,first.task,1]);
  // 旧版把终端号也算进目录名
  const requests=path.join(deps.root,'.dispatch-requests'), [name]=fs.readdirSync(requests);
  fs.renameSync(path.join(requests,name),path.join(requests,createHash('sha256').update('old-key').digest('hex')));
  assert.equal((await launch(request,{...deps,owner:()=>restarted})).session_id,first.session_id);
  assert.equal(starts,1);
  // 别的会话用同一个编号是另一回事
  assert.equal((await launch(request,{...deps,owner:()=>({...owner,sessionId:'someone-else'})}).catch(e=>e)).replayed??false,false);
  assert.equal(starts,2);
});

test('主窗交接换了会话，用同一个编号重试认回前任开的那个窗口，不多开；没接手的、别的会话照旧各算各的',async t=>{
  const deps=fixture(t);let starts=0;const returns=[];
  deps.links=createHandoffLinks(path.join(deps.root,'links'));
  deps.store={prepareReturn(task,source,target){returns.push([source.sessionId,target.sessionId]);}};
  deps.run=async(args,env)=>{starts++;opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT});return {code:0};};
  const request={...base,request_id:'across-handoff',return_to_launcher:true};
  const first=await launch(request,deps);
  const second={...owner,paneId:'w1:p2',terminalId:'second-terminal',sessionId:'second-session'}, third={...second,paneId:'w1:p3',terminalId:'third-terminal',sessionId:'third-session'};
  deps.links.save({from:owner,to:second,role:'ordinary',handoff:'C:/x.md'});
  deps.links.save({from:second,to:third,role:'ordinary',handoff:'C:/y.md'});
  for(const heir of [second,third]) {
    const again=await launch(request,{...deps,owner:()=>heir});
    assert.deepEqual([again.replayed,again.session_id,again.task,again.status],[true,first.session_id,first.task,'independent']);
  }
  assert.equal(starts,1);
  assert.deepEqual(returns,Array(3).fill([owner.sessionId,kid.sessionId]),'回传登记还是当初那一份');
  await assert.rejects(launch({...request,task:'另一件事'},{...deps,owner:()=>third}),/已绑定/);
  // 前任的凭据没写成，续窗重试时照启动记录补
  const [folder]=fs.readdirSync(path.join(deps.root,'.dispatch-requests'));
  fs.rmSync(path.join(deps.root,'.dispatch-requests',folder,'receipt.json'));
  assert.equal((await launch(request,{...deps,owner:()=>third,now:()=>Date.now()+700_000})).session_id,first.session_id);
  // 续窗自己没用过的编号照常开；不在继任关系里的会话不共用
  await launch({...request,request_id:'its-own'},{...deps,owner:()=>third});
  assert.equal(starts,2);
  await launch(request,{...deps,owner:()=>({...third,paneId:'w1:p9',sessionId:'stranger'})}).catch(()=>{});
  assert.equal(starts,3);
});

test('窗口开好了、凭据没写成：按启动记录补上，不重开；身份对不上的不补',async t=>{
  const deps=fixture(t);let starts=0,journal={};
  deps.run=async(args)=>{starts++;opened(taskOf(args),journal);return {code:1,diagnostic:'写凭据时断了'};};
  const request={...base,request_id:'no-receipt'};
  assert.equal((await launch(request,deps)).session_id,kid.sessionId);
  assert.equal((await launch(request,deps)).session_id,kid.sessionId);assert.equal(starts,1);
  journal={stage:'submitting-task'};
  const partial={...base,request_id:'partial'}, result=await launch(partial,deps);
  assert.deepEqual([result.stage,result.status],['submitting-task','needs_review']);assert.match(result.error,/写凭据时断了/);
  await launch(partial,deps);assert.equal(starts,2);
});

test('选的号用不了时没占掉请求编号，改好再用同一个编号就开',async t=>{
  const deps=fixture(t);let starts=0;
  deps.run=async(args,env)=>{starts++;opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT});return {code:0};};
  await assert.rejects(launch({...base,request_id:'fix-me',effort:'max'},deps),/档位只有/);
  assert.equal(fs.existsSync(path.join(deps.root,'.dispatch-requests')),false);
  assert.equal((await launch({...base,request_id:'fix-me'},deps)).status,'independent');
  assert.equal(starts,1);
  await assert.rejects(launch({...base,request_id:'old-child',independent:undefined},deps),/旧子窗派活已停用，改用后台任务/);
  await assert.rejects(launch({...base,request_id:'old-retry',retry_of:'x'},deps),/旧子窗派活已停用/);
});

test('约定了回传才建回传登记，重试再核一遍',async t=>{
  const deps=fixture(t), observed=[];
  deps.store={prepareReturn(task,source,target){observed.push([task,source.sessionId,target.sessionId]);}};
  deps.run=async(args,env)=>{
    assert.match(fs.readFileSync(taskOf(args),'utf8'),/调用 agent_control 的 report/);
    opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT});return {code:0};
  };
  const args={...base,request_id:'return-1',return_to_launcher:true};
  const first=await launch(args,deps);
  assert.equal(first.return_to_launcher,true);
  assert.equal((await launch(args,deps)).replayed,true);
  assert.deepEqual(observed,Array(2).fill([first.task,owner.sessionId,kid.sessionId]));
});

test('按时间规则换成自动的号，北京时间零点起就能直接用；点名才用的要附原话',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dispatch-policy-test-'));
  const previous=process.env.AGENTS_REGISTRY_FILE, {file,data}=sandboxRegistry(dir);
  process.env.AGENTS_REGISTRY_FILE=file;
  t.after(()=>{if(previous===undefined) delete process.env.AGENTS_REGISTRY_FILE; else process.env.AGENTS_REGISTRY_FILE=previous; fs.rmSync(dir,{recursive:true,force:true});});
  for(const a of data.accounts.filter(a=>a.client==='claude')) {
    a.dispatch='named';
    if(a.id==='extra-claude') continue;
    a.schedule={rules:[{days:[6],mode:'auto'}],otherwise:'named'};
    a.schedule.text=scheduleText(a.schedule);
  }
  fs.writeFileSync(file,JSON.stringify(data));
  const at=time=>source(undefined,{now:Date.parse(time)});
  const named=time=>candidates({},at(time)).candidates.find(c=>c.account==='team-claude').manual_only;
  assert.match(named('2026-12-18T15:59:59Z'),/点名才用/);assert.equal(named('2026-12-18T16:00:00Z'),undefined);
  const go=(request,time='2026-12-17T04:00:00Z')=>chooseRoute('general',{model:'sonnet',effort:'high',difficulty:'hard',shell:SHELL,...request},catalog('general',at(time)));
  assert.equal(go({},'2026-12-18T16:00:00Z').accountId,'team-claude');
  assert.throws(()=>go({account:'team-claude'}),/原话/);
  assert.throws(()=>go({}),/没有可自动挑的账号/);
  assert.equal(go({account:'extra-claude',user_quote:'use this account'}).accountId,'extra-claude');
  // 公司号没设时间规则时要用户确认过；旧写法照收
  delete data.accounts.find(a=>a.id==='team-claude').schedule;fs.writeFileSync(file,JSON.stringify(data));
  const company={account:'team-claude',user_quote:'use this account'};
  assert.throws(()=>go(company),/company_confirmed:true/);
  assert.match(candidates({},at('2026-12-17T04:00:00Z')).candidates.find(c=>c.account==='team-claude').needs_confirm,/company_confirmed/);
  for(const key of ['company_confirmed','company_claude_confirmed']) assert.equal(go({...company,[key]:true}).accountId,'team-claude',key);
  assert.equal(normalizeLaunch({...base,request_id:'named-1',...company,model:'sonnet',company_claude_confirmed:true}).company_confirmed,true);
});

test('公司号：没重连的旧窗口传不了确认，附了原话就开并提醒重连；没原话、或新外壳不带确认都不开',async t=>{
  const file=path.join(registryDir,'old-shell.json'), saved=process.env.AGENTS_REGISTRY_FILE, data=JSON.parse(fs.readFileSync(registry.file,'utf8'));
  process.env.AGENTS_REGISTRY_FILE=file;t.after(()=>{process.env.AGENTS_REGISTRY_FILE=saved;});
  data.accounts.find(a=>a.id==='team-claude').dispatch='named';fs.writeFileSync(file,JSON.stringify(data));
  const deps=fixture(t);let sent=0;
  deps.run=async(args,env)=>{sent++;const {route}=JSON.parse(env.DISPATCH_MCP_CHOICE);assert.deepEqual([route.accountId,route.note],['team-claude',undefined]);
    opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT,child:{...kid,sessionId:'fresh-'+sent}});return {code:0};};
  const order={...base,account:'team-claude',model:'sonnet',effort:'high'}, quote={user_quote:'用公司号开一个'};
  await assert.rejects(launch({...order,request_id:'no-quote'},deps),/要附上用户原话/);
  await assert.rejects(launch({...order,...quote,request_id:'new-shell'},{...deps,shell:SHELL}),/company_confirmed:true/);
  assert.equal(sent,0);
  const old=await launch({...order,...quote,request_id:'old-shell'},deps);
  assert.equal(old.status,'independent');assert.match(old.note,/工具是旧版.*按用户原话算确认过.*重连 MCP/);
  // 重连以后拿同一个编号重试，参数没变，认回原来的窗口
  assert.deepEqual([(await launch({...order,...quote,request_id:'old-shell'},{...deps,shell:SHELL})).replayed,sent],[true,1]);
  // 用不着确认的号、带了确认的都不提醒
  assert.equal((await launch({...order,...quote,company_confirmed:true,request_id:'confirmed'},{...deps,shell:SHELL})).note,undefined);
});

test('退回时附的名单和看名单标得一样：点名才用、公司号、低额度都写明，照着填一次就能对',t=>{
  const file=path.join(registryDir,'marks.json'), saved=process.env.AGENTS_REGISTRY_FILE, data=JSON.parse(fs.readFileSync(registry.file,'utf8'));
  process.env.AGENTS_REGISTRY_FILE=file;t.after(()=>{process.env.AGENTS_REGISTRY_FILE=saved;});
  data.accounts.find(a=>a.id==='team-claude').dispatch='named';fs.writeFileSync(file,JSON.stringify(data));
  const rows=full();rows['main-kimi']=quota([5,4]);
  const listed=candidates({},source(rows)).candidates, marks=id=>{const {client,account,model,efforts,fixedEffort,grade,...rest}=listed.find(c=>c.account===id);return rest;};
  assert.deepEqual([Object.keys(marks('team-claude')),Object.keys(marks('main-kimi')),Object.keys(marks('main-codex'))],[['manual_only','needs_confirm'],['skip'],[]]);
  const told=request=>{try{pick(request,rows);}catch(e){return e.message;}assert.fail('该退回');};
  for(const request of [{},{model:'nope'},{model:'gpt-6.1-sol',effort:'max'},{model:'sonnet',effort:'high'}]) {
    const items=told(request).split('现在能开的：')[1].split(/；(?=[a-z]+-[a-z]+（)/);
    for(const id of ['team-claude','main-kimi','main-codex']) {
      const item=items.find(x=>x.startsWith(id+'（'));
      for(const text of Object.values(marks(id))) assert.ok(item.includes(text),id+' 没标 '+text);
      if(id==='main-codex') assert.equal(item,'main-codex（gpt-6.1-sol[low medium high]）');
    }
  }
});

test('难度：新外壳漏填、和型号明显不配都退回并附合适的型号；旧外壳传不了的放行并提醒',async t=>{
  const deps=fixture(t);let sent=0;
  deps.catalogOptions=source(undefined,{grades:{modelTiers:{codex:{hard:'^gpt-6[.]1-sol$'},kimi:{daily:'k3$'},agy:{fast:'.'}}}});
  deps.run=async(args,env)=>{sent++;opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT,child:{...kid,sessionId:'fresh-'+sent}});return {code:0};};
  const {difficulty,...bare}=base, now={...deps,shell:SHELL};
  await assert.rejects(launch({...bare,request_id:'missing'},now),/必须写明难度 difficulty.*easy 简单.*normal 普通.*hard 难/);
  await assert.rejects(launch({...base,request_id:'misfit'},now),/gpt-6.1-sol\/medium 和难度不配：.*攻坚档.*现在能开的：main-kimi（kimi-code\/k3·日常）$/);
  await assert.rejects(launch({...base,difficulty:'soso',request_id:'typo'},now),/难度只能是/);
  assert.equal(sent,0);
  assert.equal((await launch({...base,difficulty:'hard',effort:'high',request_id:'fits'},now)).note,undefined);
  assert.match((await launch({...bare,request_id:'old-shell-2'},{...deps,shell:1})).note,/派活工具是旧版，没做难度校验。重连 MCP/);
  // 旧外壳刷新过清单、写了难度的照样校验
  await assert.rejects(launch({...base,request_id:'old-shell-3'},{...deps,shell:1}),/难度不配/);
  // 用户当次指定：只核是他说的，回执提醒，凭据留档
  deps.user=()=>[{source:'user',id:'turn-1',at:1,text:'就用 sol 中档',typed:'就用 sol 中档'}];
  const order={...base,allow_misfit:true,user_quote:'就用 sol 中档'};
  await assert.rejects(launch({...order,user_quote:'他没说过',request_id:'made-up'},{...now,user:deps.user}),/难度校验没放行/);
  // 本来就配的不核、不占用那句原话
  const fit=await launch({...order,difficulty:'hard',effort:'high',request_id:'fits-anyway'},{...now,user:()=>assert.fail('不该去核原话')});
  assert.match(fit.note,/allow_misfit 没用上，没占用那句原话/);assert.equal(fit.skip_authorization??null,null);
  const named=await launch({...order,request_id:'named'},{...now,user:deps.user});
  assert.match(named.note,/按用户当次指定用 gpt-6.1-sol\/medium，越过了难度校验/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(deps.root,'.dispatch-requests',fs.readdirSync(path.join(deps.root,'.dispatch-requests')).find(n=>
    JSON.parse(fs.readFileSync(path.join(deps.root,'.dispatch-requests',n,'request.json'),'utf8')).request_id==='named'),'request.json'),'utf8')).skipAuthorization.userTurn,'turn-1');
  await assert.rejects(launch({...order,request_id:'again'},{...now,user:deps.user}),/已经给另一次派活用过了/);
});

test('allow_skip 没用上：号本来就能派时不核、不占用那句原话，之后真是低额度时还能用',async t=>{
  const deps={...fixture(t),shell:SHELL},rows=full(),said='用 main-codex 做';let sent=0;
  deps.catalogOptions=source(rows);
  deps.run=async(args,env)=>{sent++;opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT,child:{...kid,sessionId:'skip-'+sent}});return {code:0};};
  const order={...base,account:'main-codex',allow_skip:true,user_quote:said};
  const fit=await launch({...order,request_id:'enough'},{...deps,user:()=>assert.fail('不该去核原话')});
  assert.match(fit.note,/allow_skip 没用上，没占用那句原话/);assert.equal(fit.skip_authorization??null,null);
  rows['main-codex']=quota([5,4]);
  const low=await launch({...order,request_id:'low'},{...deps,user:()=>[{source:'user',id:'skip-turn',at:1,text:said,typed:said}]});
  assert.ok(!/没用上/.test(low.note??''));assert.equal(sent,2);
});

test('用户定了不派的型号：名单和退回附的名单都不列并说明原因，主窗自己写的退回',()=>{
  const config={quotaRefresh:{staleMinutes:30},avoidModels:{codex:'^gpt-6[.]1-sol$'},scheduler:{}};
  assert.equal(candidates({},source()).candidates.some(c=>c.model==='gpt-6.1-sol'),true);
  const {candidates:listed,account_quotas}=candidates({},source(full(),{config}));
  assert.equal(listed.some(c=>c.model==='gpt-6.1-sol'),false);assert.equal(listed.some(c=>c.account==='main-kimi'),true);assert.equal('main-codex' in account_quotas,false);
  assert.throws(()=>pick({},full(),{config}),e=>/必须写明模型.*main-kimi/.test(e.message)&&!/gpt-6.1-sol/.test(e.message));
  assert.match(candidates({},source(full(),{config})).unavailable.find(o=>o.account==='main-codex').reason,/型号都在不派名单里/);
  assert.equal(candidates({equally_suitable:['codex','kimi']},source({...full(),'main-kimi':quota([30])},{config})).quota_tie_break.account,'main-kimi');
  assert.throws(()=>pick({model:'gpt-6.1-sol',effort:'medium'},full(),{config}),/gpt-6.1-sol 在不派的型号名单里.*user_quote.*现在能开的：.*main-kimi/);
});

test('开窗写了不派的型号：没点名、原话没核过的退回，点名的照开并提醒，一句话能用几次',async t=>{
  const deps={...fixture(t),shell:SHELL},said='用 gpt-6.1-sol 做';let sent=0;
  deps.catalogOptions=source(full(),{config:{quotaRefresh:{staleMinutes:30},avoidModels:{codex:'^gpt-6[.]1-sol$'},scheduler:{}}});
  deps.user=()=>[{source:'user',id:'avoid-turn',at:1,text:said,typed:said}];
  deps.run=async(args,env)=>{sent++;opened(taskOf(args),{receipt:env.DISPATCH_MCP_RECEIPT,child:{...kid,sessionId:'avoid-'+sent}});return {code:0};};
  await assert.rejects(launch({...base,request_id:'mine'},deps),/在不派的型号名单里/);
  await assert.rejects(launch({...base,user_quote:'他没说过',request_id:'made-up'},deps),/不派的型号没放行/);
  assert.equal(sent,0);
  for(const request_id of ['one','two']) assert.match((await launch({...base,user_quote:said,request_id},deps)).note,/这次按用户点名派/);
  assert.equal(sent,2);
});

test('读数太旧：名单写明多久前读的、按未知算，同等合适时不拿它比；多久算旧看配置',()=>{
  const rows=full();rows['main-codex'].observedAt=NOW-45*60_000;rows['main-kimi']=quota([30]);
  const list=staleMinutes=>candidates({equally_suitable:['codex','kimi']},source(rows,{config:{quotaRefresh:{staleMinutes},avoidModels:{},scheduler:{}}}));
  const old=list(30);assert.match(old.account_quotas['main-codex'].quota,/^读数太旧，是45 分钟前的，按未知算/);
  assert.equal(old.quota_tie_break.account,'main-kimi');assert.ok(old.candidates.some(c=>c.account==='main-codex'),'照样能派');
  const fresh=list(60);assert.match(fresh.account_quotas['main-codex'].quota,/45 分钟前的读数/);assert.equal(fresh.quota_tie_break.account,'main-codex');
});

test('后台任务不能开窗',async()=>{
  const saved=process.env.AGENT_TASK_ID;process.env.AGENT_TASK_ID='fixture';
  try{await assert.rejects(launch({...base,request_id:'from-background'}),/后台任务不能再派活/);}
  finally{if(saved===undefined)delete process.env.AGENT_TASK_ID;else process.env.AGENT_TASK_ID=saved;}
});

test('old panes, terminals and previously saved native sessions are rejected separately',t=>{
  const deps=fixture(t), id='11111111-1111-1111-1111-111111111111';
  const archive=path.join(deps.root,'.codex','archived_sessions');
  fs.mkdirSync(archive,{recursive:true}); fs.writeFileSync(path.join(archive,'rollout-'+id+'.jsonl'),'');
  const before=previousSessions('codex','main-codex',[{pane_id:'w1:p1',terminal_id:'t1'}],{home:deps.root,env:{}});
  const fresh={paneId:'w1:p2',terminalId:'t2',sessionId:'new-native'};
  assertFresh(before,fresh,true);
  for(const old of [{paneId:'w1:p1'},{terminalId:'t1'},{sessionId:id},{sessionId:null}])
    assert.throws(()=>assertFresh(before,{...fresh,...old},true));
});

test('temporary 只能和 independent 一起用；不填时请求内容和以前一样', () => {
  const temporary = normalizeLaunch({ ...base, request_id: 'temp-1', independent: true, temporary: true });
  assert.equal(temporary.temporary, true);
  assert.equal('temporary' in normalizeLaunch({ ...base, request_id: 'temp-2', independent: true }), false);
  assert.equal('temporary' in normalizeLaunch({ ...base, request_id: 'temp-3', independent: true, temporary: false }), false);
  assert.throws(() => normalizeLaunch({ ...base, request_id: 'temp-4', independent: true, temporary: 'yes' }), /temporary/);
});
