// The old window only publishes an offer. This entry runs in the new window,
// first for review and then for the AI's explicit acceptance of that review.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {agentOf, unsupported} from '../../../../src/agents/index.mjs';
import {blocksOf} from '../../../../src/agents/common.mjs';
import {captureCursor, userTurnText} from '../../../bin/dispatch-native-evidence.mjs';
import {codexHandoffReceipt} from '../../../bin/codex-native-handoff.mjs';
import {paneIdentity, sameTerminal, sameWindow} from '../../../bin/window-identity.mjs';
import {codexNamingPrompt,isNamingBootstrap,nativeReadback,verifyHerdrTab,windowNameCommand} from '../../../bin/window-naming.mjs';
import {transcriptInput} from './agy-handoff.mjs';
import {withNativeIdle} from '../../../bin/dispatch-native-idle.mjs';
import {withIdleCompaction} from '../../../bin/idle-compaction.mjs';
import {turnState} from '../../../window-state.mjs';
import {QUIET_MS, queuedInputs, TURN_END, turnEnd} from './turn-end.mjs';
import {queuedOnScreen} from './queued-screen.mjs';
import {inspectEditor, visibleScreen} from '../../../bin/dispatch-readiness.mjs';
import {closePane, POLICY} from '../../../core/close.mjs';
import {createInspector} from '../../../core/inspect.mjs';
import {closeLeftovers} from './leftover-panes.mjs';
import {createTemporaryWindows, inheritTemporary} from '../../../bin/temporary-windows.mjs';
import {schedulerCall, transferTasks} from '../../../bin/scheduler-transfer.mjs';
import {scriptArg} from '../../../lib/settings.mjs';
import {cliWindow, runtimeHerdr} from '../../../hooks/dispatch-reports.mjs';
import {createIdentity} from '../../../../scheduler/lib/whoami.mjs';

export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const exact = (expected, live) => sameTerminal(expected,live) && expected.tabId === live.tabId;
const prefix = '本次交接校验码 ';
const BODY_END = '正文完';
const tool = 'node ' + scriptArg('skills/handoff/scripts/auto_handoff.mjs');
const retryable = message => Object.assign(Error(message),{retryable:true});
// 短正文内联。长正文由 receive 明确指向存档。
const OPEN_LATER='先不要打开存档，返回显示不全再打开';
/**
 * 首句的开头，核投递时按它认。正文只从接手命令里进一遍，路径留着兜底，不让续窗先去读文件。
 * 第二种是旧版的写法：装新版那会儿还在路上的交接用的是它。
 */
export const openings=({name,handoff,from}) => [
  '【自动交接】'+name+' 接手面板 '+from.paneId+' 的交接。正文接手时会直接给你，'+OPEN_LATER+'（存档：'+handoff+'）。',
  '【自动交接】'+name+' 读交接 '+handoff+'：',
];
export function reviewPrompt(offer) {
  const receive=tool+' receive '+offer.from.paneId;
  // 用派活工具握手的，正文那一步已经拿到，receive 只回摘要
  return ' 接手前先暂停业务和最终回复。'+(agentOf(offer.to.client).window?.handoffByTool
    ? '身份握手成功后运行 '+receive+'，正文握手时已经读过，它只回摘要和校验；握手时没显示全，就打开存档补齐。核对台账、任务和回报，'
    : '第一轮并行读 handoff-receive 接手规则、'+(offer.combinedNaming ? '运行 '+windowNameCommand(offer.name)+'。核验双命名，并同步' : '')+'运行只读命令 '+receive+'，交接正文在它返回的最后，看到「'+BODY_END+'」才算全，缺了就打开存档补齐。读完正文并核对台账、任务和回报，')+
    '核对完整才执行返回的 accept 命令。返回 closed 或 accepted 都算接手成功，按回执 tasks、tasksTotal、tasksUnread 直接继续，不重复查清单；有欠账或要读消息原文才查 inbox/result。accepted 是旧窗暂时关不了，由程序接着关，照返回里的 note 做，不用等。报错时保留两窗并报告。下面的校验码只用来认这次交接，和 accept 命令里的校验值本来就不同，不用比对。' +
    reviewCode(offer);
}
/** 首句末尾的校验码。文案会随版本变，认是不是同一次交接只看它。 */
export function reviewCode(offer) {
  // 首句摘要在投递后才写入，首句内的校验码只覆盖投递前的记录。
  const {receiptHash, ...review}=offer;
  return prefix + digest(review);
}

function nativeRows(w, anchor) {
  const cur = captureCursor(w);
  if (!cur || anchor && (anchor.identity !== cur.identity || anchor.file !== cur.file)) throw Error('原生会话日志身份变化');
  const start = anchor?.offset ?? 0;
  const length = cur.offset - start;
  if (!Number.isSafeInteger(start) || start < 0 || length < 0 || length > 32*1024*1024) throw Error('会话增量无法安全核验');
  const fd = fs.openSync(cur.file,'r');
  try {
    const st = fs.fstatSync(fd,{bigint:true});
    const buf = Buffer.alloc(length);
    if (cur.identity !== st.dev+'/'+st.ino) throw Error('原生会话日志身份变化');
    if (fs.readSync(fd,buf,0,length,start)!==length || Number(fs.fstatSync(fd).size)!==cur.offset ||
        length && buf[length-1]!==10) throw retryable('会话记录仍有变化');
    return buf.toString('utf8').split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
  } finally {fs.closeSync(fd);}
}

/** 记录里的用户输入，按顺序。没有文字的（发图、发文件）是空串。哪一行算、怎么取写在各家适配器里（window.input）。 */
export const nativeInputs = (client, rows) => rows.map(row => agentOf(client).window?.input?.(row)).filter(text => text !== undefined);

const isFirst=offer=>text=>openings(offer).some(head=>text?.startsWith(head)) && text.includes(reviewCode(offer));
// 交接首句完整、只出现一次，前面只有命名首句。后来的话就在续窗自己的对话里，不管。
function verifyDelivery(offer) {
  const rows=nativeRows(offer.to);
  const transcript=agentOf(offer.to.client).window?.handoff?.transcript;
  const received=transcript ? deliveryInputs(rows) : nativeInputs(offer.to.client,rows);
  const matches=isFirst(offer);
  const first=received.findIndex(matches);
  const naming=transcript ? text=>text===codexNamingPrompt(offer.name)
    : text=>isNamingBootstrap(text.trim()) || agentOf(offer.to.client).window?.injected?.(text);
  if (first<0 || received.filter(matches).length!==1 || !received.slice(0,first).every(naming) ||
      transcript && (!received[first].endsWith(reviewCode(offer)) ||
        offer.receiptHash && digest(received[first])!==offer.receiptHash) ||
      offer.combinedNaming && (first!==0 || !received[0].includes(windowNameCommand(offer.name)+'。')))
    throw Error('原生交接指令与待接记录不符：首句缺失、校验码不对、重复，或它前面不只有命名首句');
}

/** 续窗握手时已经拿到过这一份正文：凭它自己会话记录里那次工具返回认，核不到一律当没拿过，照回全文。 */
function bodyInHand(offer,to,body) {
  if (!agentOf(to.client).window?.handoffByTool) return false;
  try {
    const prompt=nativeRows(to).map(row=>userTurnText(to.client,row)).find(isFirst(offer));
    return Boolean(prompt) && codexHandoffReceipt({...captureCursor(to),offset:0},prompt,
      {from:offer.from.paneId,pane:to.paneId,sessionId:to.sessionId,body});
  } catch {return false;}
}
const outline=(offer,body)=>({
  chars:body.length, hash:offer.bodyHash,
  headings:body.split(/\r?\n/).filter(line=>/^#{1,3}\s/.test(line)).slice(0,40)});

// 后台任务只列还要管的：没做完的，和做完了但有消息没看的。accept 会自己重查整份清单，不靠这一份
const SETTLED=new Set(['done','stopped','merged','taken-over']);
const needsCare=task=>!SETTLED.has(task.status) || task.unread!==0;
const LIST_MAX=100, LONG_LINE=1500; // 调度的清单最多给 100 条；有的客户端一行只留开头两千字上下
/**
 * receive 的返回，给续窗看的样子。各家显示不下时有的只给开头、有的截中间、有的砍长行，
 * 所以要紧的放最前，正文按原文分行放最后，末尾有「正文完」，少没少一眼看得出来。
 */
function reviewText({accept,handoff,from,to,body,bodyRead,lateInputs=[],oldSessionLog,oldTurnEnd,ledgers,task,tasks,tasksTotal,tasksNote,instruction}) {
  const seat=w=>'面板 '+w.paneId+'，'+w.client+'，会话 '+w.sessionId+'，终端 '+w.terminalId;
  const long=body?.split(/\r?\n/).filter(line=>line.length>LONG_LINE).length;
  const archive = long || body?.length > 6000;
  return [
    archive ? '【接手核对】'+(long ? '正文有 '+long+' 行特别长，显示时可能被砍掉后半，直接打开存档读。' : '正文过长，直接打开存档分段读全。')+'此处不附正文，共 '+body.length+' 字，校验 '+digest(body)
      : bodyRead ? '【接手核对】正文在身份握手时已经读过，和存档一字不差，这里只回摘要。握手时没显示全，或上下文里找不到了，再打开存档。'
      : '【接手核对】正文在这份返回的最后，'+OPEN_LATER+'：只给了开头、中间省略、存成了文件、看不到最后一行「'+BODY_END+'」，都算不全。',
    '存档：'+handoff,
    '核对完再执行：'+accept,
    ...(lateInputs.length ? ['途中输入（lateInputs）'+lateInputs.length+' 条，在下面，逐条核对。'] : []),
    '正文以外的显示不全：看客户端存下来的完整输出，没有就重跑这条 receive，把输出存到临时文件里再读。',
    '要做的：'+instruction,
    ...(lateInputs.length ? ['','===== 途中输入（'+lateInputs.length+' 条，旧窗会话记录：'+oldSessionLog+'）====='] : []),
    ...lateInputs.flatMap((item,n)=>[(n+1)+'. 旧窗又收到'+(item.note ? '（'+item.note+'）' : '')+'：',item.text || '（没有文字）',
      ...item.attachments.map(file=>'图片或文件：'+file), item.reply ? '旧窗的答复：\n'+item.reply : '旧窗的答复：没有','']),
    '','===== 核对材料 =====',
    '旧窗：'+seat(from), '续窗（你）：'+seat(to), ...(task ? ['子窗任务：'+task] : []),
    '旧窗最后一轮（oldTurnEnd）：'+oldTurnEnd,
    ...(ledgers.length ? ledgers.map(({file})=>'台账：'+file) : ['台账：没有']),
    tasks ? '后台任务：没做完或有未读的 '+tasks.length+' 条，名下一共 '+tasksTotal+(tasksTotal>=LIST_MAX ? ' 条以上' : ' 条') : '后台任务（tasksNote）：'+tasksNote,
    ...(tasks || []).map(item=>'- '+item.id+' '+(item.name ?? '')+' '+(item.status ?? '状态不明')+(item.unread ? '，未读 '+item.unread : '')),
    ...(archive ? [] : bodyRead ? ['','===== 正文摘要（bodyRead）=====','共 '+bodyRead.chars+' 字，校验 '+bodyRead.hash,...bodyRead.headings]
      : ['','===== 交接正文（'+body.length+' 字）=====',body,'===== '+BODY_END+' =====']),
  ].join('\n');
}
/** receive、accept 打印的内容。 */
export const printed=result=>result.state==='review' ? reviewText(result) : JSON.stringify(result,null,2);

// 认不出哪一行是用户输入的客户端，不能当成「没有新输入」，那样会把用户刚说的话连窗口一起关掉
const readsInput = client => { if (!agentOf(client).window?.input) throw Error(unsupported(client,'核对窗口里有没有新输入')+'，保留原窗'); };
export function verifyOldInput({from, cursor}) {
  readsInput(from.client);
  if (!cursor || nativeInputs(from.client,nativeRows(from,cursor)).length) throw Error('旧窗有新输入或原生记录不可核验，保留原窗');
}

const REPLY_LIMIT = 4000;

// 排队不写进会话记录的，只在屏幕上看得到排队的话。刚停下时多半会自己发出去，等一会还在才算；读不全就不交。
const readScreen = pane => visibleScreen(pane, process.env, true);
function screenQueue(from, cursor, read) {
  const own = agentOf(from.client).window;
  if (own.queueLogged || !from.paneId) return [];
  if (!own.queued) throw Error(unsupported(from.client, '从屏幕上读排队的话') + '，保留原窗');
  const queue = queuedOnScreen(from.client, read(from.paneId), () => own.queuedInLog?.(cursor.file, from.sessionId) ?? null);
  if (!queue) return [];
  const hold = message => Object.assign(retryable(message), {queued: true});
  if (queue.unread) throw hold('旧窗还有排队的话没发出去，屏幕上读不到全文，保留旧窗。等它发出去，或在旧窗把它退回输入框处理完，再运行一次');
  if (Date.now() - fs.statSync(cursor.file).mtimeMs < QUIET_MS) throw hold('旧窗排队的话可能马上会自己发出去，过一会再运行一次');
  return queue.texts;
}

// 交接记录的位置之后旧窗又收到的输入，连同旧窗的答复；还排着队没处理的也算，含交接前就排上的。
// 读不了、对不上身份就抛错，旧窗保留。
export function lateInput({from, cursor}, read = readScreen) {
  readsInput(from.client);
  if (!cursor) throw Error('旧窗原生记录不可核验，保留原窗');
  // 先读屏再读记录：这中间发出去的，记录里一定有
  const waiting = screenQueue(from, cursor, read);
  const found = [];
  // 这一行是不是一轮正常答完：它之前收到的输入都算答过了
  const own = agentOf(from.client).window;
  const completes = own.completes ?? (row => row.type !== 'system' && turnState(from, row).outcome === 'complete');
  const rows = nativeRows(from, cursor);
  const steers = own.steers?.(rows); // 途中插话可能只记成一条单独的行
  for (const row of rows) {
    let [text] = nativeInputs(from.client, [row]);
    if (steers?.has(row)) text = own.typedInput(row);
    if (text !== undefined) {
      if (own.notInput?.(row, text)) continue;
      text = own.typedInput?.(row) ?? text;
      const media = blocksOf(row).some(b => !['text','input_text'].includes(b.type)) || Boolean(row.media || row.attachments);
      found.push({text, media, paths: own.filePaths?.(row) ?? [], replies: [], answered: false});
      continue;
    }
    const last = found.at(-1);
    if (!last) continue;
    if (last.media) last.paths.push(...own.filePaths?.(row) ?? []);
    const reply = own.reply?.(row);
    if (reply) last.replies.push(reply);
    if (completes(row)) for (const item of found) item.answered = true;
  }
  return found.map(({text, media, paths, replies, answered}) => {
    const reply = replies.join('\n');
    return {text, attachments: paths.length ? [...new Set(paths)] : media ? [cursor.file] : [],
      reply: reply.length > REPLY_LIMIT ? '（前面略，全文见旧窗会话记录）' + reply.slice(-REPLY_LIMIT) : reply,
      ...(!answered && {unanswered: true})};
  }).concat((own.queueLogged ? queuedInputs(from, cursor.file) : waiting)
    .map(text => ({text, attachments: [], reply: '', queued: true})));
}
// 「排着队」和「这条要续窗接着办」也算进去：receive 之后旧窗取走或办完了，续窗得重读，不然会再做一次。
const inputMark = (items, cut) => digest(items.map(item =>
  [item.text, item.attachments, Boolean(item.queued), Boolean(cut && item.unanswered)]));

// Only an existing sender journal can recover a missed publication. The
// complete original native message must be the first input after naming, once.
function deliveryInputs(rows) {
  return rows.filter(row=>row.type==='USER_INPUT').map(row=>transcriptInput(row.content ?? ''));
}

function verifyPendingDelivery(pending, offer) {
  const rows=nativeRows(offer.to).filter(row=>row.type==='USER_INPUT');
  const received = deliveryInputs(rows);
  if (offer.combinedNaming) {
    if (received[0]!==pending.text || rows[0]?.status!=='DONE' || !pending.text.includes(windowNameCommand(offer.name)+'。') ||
        received.filter(text=>text?.includes(reviewCode(offer))).length!==1) throw Error('待接记录与原生首句不符，保留现场');
    return;
  }
  if (received[1]!==pending.text || received.filter(text=>text?.includes(prefix+digest(offer))).length!==1 ||
      rows.slice(0,2).some(row=>row.status!=='DONE') || received[0]!==codexNamingPrompt(offer.name))
    throw Error('待接记录与原生首句不符，保留现场');
}

// 调度没在跑、没装、没响应：交接照常走，后台任务先欠着
const OFFLINE = 'scheduler_offline';
function taskList(session) {
  const result = schedulerCall(['list','--parent',session]);
  if (!result.ok || !Array.isArray(result.value))
    throw Object.assign(Error('后台任务归属无法核实：'+(result.reason || '清单不可用')),{code:OFFLINE});
  if (result.value.some(t=>!t.id || t.parent!==session)) throw Error('后台任务与会话不匹配');
  return result.value.map(t=>({id:t.id,name:t.name,status:t.status?.code,unread:t.unread}));
}

// 公共检查，换上本流程的取数办法。
const inspectorWith=({herdr,wait,deps,...own})=>createInspector({herdr,sleep:wait,screen:deps.screen || visibleScreen,
  editor:deps.editor || inspectEditor, ...(deps.blank && {blank:deps.blank}), ...(deps.tree && {list:deps.tree}),
  ...(deps.processes && {processes:raw=>{if (!raw.agent) return undefined;const roots=deps.processes(raw,herdr);return roots?.length ? {roots,workloads:[]} : null;}}), ...own});

// 校验值前半管交接内容、两端终端和旧窗后来的输入，后半管后台任务清单。
// 清单那一半只要有一头是调度连不上读不到的，就不比：接手不等调度。
const NO_LIST = digest(null).slice(32);
const sameTicket = (now,seen) => now.slice(0,32)===String(seen).slice(0,32) &&
  (now===seen || [now,seen].some(ticket=>ticket.slice(32)===NO_LIST));
function reviewedData(offer,terminals,listed,input,turn) {
  const body=fs.readFileSync(offer.handoff,'utf8');
  if (digest(body)!==offer.bodyHash) throw Error('交接正文已变，保留旧窗');
  const ledgers=offer.ledgers.map(file=>({file,hash:digest(fs.readFileSync(file,'utf8'))}));
  const tasks=listed(offer.from.sessionId);
  const late=input();
  const end=turn();
  // 非正常停下算进校验值：之后旧窗自己续上了，或刚停下，续窗要重读。正常答完和还在答不算，免得白重来。
  const cut=end?.ended && end.outcome!=='complete' ? [end.outcome] : [];
  const ticket=digest([offer,terminals,ledgers,inputMark(late,cut.length>0),...cut]).slice(0,32)+digest(tasks).slice(32);
  return {body,ledgers,tasks,late,end,cut:cut.length>0,ticket};
}

// 收空窗：接手成功后收之前失败留下的；交接失败时只收本次那个。keep 里的不碰。
export function reapSplits({links, from, keep, herdr, wait = sleep, list = taskList, deps = {}}) {
  return closeLeftovers({links, from, keep, herdr, wait,
    inspector:inspectorWith({herdr,wait,deps,tasks:session=>({ok:true,value:list(session)})})});
}

const sameSeat = (a, b) => sameWindow(a, b) && a.tabId === b.tabId;
const readerOf = herdr => id => {
  try {
    const raw=herdr('pane','get',id)?.result?.pane;
    if (!raw || raw.pane_id!==id) throw Error('面板回执不完整');
    return raw;
  } catch(e) {if (e.code==='pane_not_found') return null; throw e;}
};
// hold：旧窗现在关不了，过会儿可能就行。不影响接手，关窗交给巡查接着核。
const hold = message => Object.assign(Error(message),{hold:true});
const passing = e => e.hold || e.retryable;

// 调度连不上就记住，这一次不再等它。listed 连不上时返回 null，别的错照抛。
function scheduler(deps) {
  let down=null;
  const list=session=>{
    if (down) throw down;
    try {return (deps.list || taskList)(session);} catch(e) {if (e.code===OFFLINE) down=e;throw e;}
  };
  const listed=session=>{try {return list(session);} catch(e) {if (e.code===OFFLINE) return null;throw e;}};
  const owner=deps.owner || (id=>{
    const result=schedulerCall(['show',id]);
    return result.ok ? result.value?.parent : null;
  });
  return {list,listed,owner,transfer:deps.transfer || transferTasks};
}

function taskSummary(now) {
  return {
    tasks:now.filter(needsCare),tasksTotal:now.length,tasksLimited:now.length>=LIST_MAX,
    tasksUnread:now.every(t=>Number.isSafeInteger(t.unread)) ? now.reduce((n,t)=>n+t.unread,0) : null
  };
}

/**
 * 把旧窗名下的后台任务转给续窗，返回 {ids, moved, unread, summary}；调度连不上就记一笔欠着，返回带 owed，恢复后由巡查补。
 * 要保住的是：原来要转的任务最后都在续窗名下、旧窗名下一个不剩、不重复转。续窗自己派的任务不管；
 * 旧窗后来又出现的一并转走。调度只转旧窗名下还有的，转过的不会再转。
 */
function moveTasks({links,pane,offer,from,to,link,tasks,sched}) {
  const mine=digest(offer), record=links.transfer(pane);
  if (record && (record.offer!==mine || !Array.isArray(record.ids) || record.ids.some(id=>typeof id!=='string')))
    throw Error('任务移交记录与本次核对不符，保留现场');
  const known=[...new Set([...record?.ids || [],...link?.acceptance?.taskIds || [],...tasks?.map(t=>t.id) || []])];
  const owe=()=>{
    links.saveTransfer(pane,{offer:mine,ids:known,owed:true,from:from.sessionId,to,name:offer.name,at:record?.at ?? Date.now()});
    return {ids:known,moved:null,unread:null,owed:true};
  };
  const received=tasks && sched.listed(to.sessionId);
  if (!received) return owe();
  // 调用调度之前先记下要转的编号：回执丢了，重试时照这份回读。
  if (known.some(id=>!record?.ids.includes(id))) links.saveTransfer(pane,{offer:mine,ids:known});
  // 调度的清单只给最新 100 条，清单里找不到的逐个查归属。
  const adrift=(listed,holders)=>{
    const seen=new Set(listed.map(t=>t.id));
    return known.some(id=>!seen.has(id) && !holders.includes(sched.owner(id)));
  };
  if (adrift([...tasks,...received],[from.sessionId,to.sessionId])) throw Error('原任务已离开两端归属，保留现场');
  const moved=tasks.length ? sched.transfer({from:from.sessionId,to:to.sessionId,toName:offer.name,toClient:to.client}) :
    {state:'moved',unread:link ? link.acceptance?.unread ?? null :
      received.every(t=>Number.isSafeInteger(t.unread)) ? received.reduce((n,t)=>n+t.unread,0) : null};
  const left=sched.listed(from.sessionId);
  if (!left) return owe();
  if (moved?.state!=='moved' || left.length) throw Error('后台任务未完成移交，请检查归属后重试');
  // 旧窗清单最多 100 条，实际移交的可以比列出的多，不能少。
  if (tasks.length && !(moved.moved>=tasks.length)) throw Error('实际移交数量与核对不符，保留现场');
  const now=sched.listed(to.sessionId);
  if (!now) return owe();
  if (adrift(now,[to.sessionId])) throw Error('续窗未读回转交的任务，保留旧窗');
  if (record?.owed) links.saveTransfer(pane,{offer:mine,ids:known});
  return {ids:known,moved:known.length,unread:moved.unread,summary:taskSummary(now)};
}

/** 旧窗这一头：认人、看它能不能关、把焦点让给续窗、关掉。接手和巡查接着关用的是同一份。 */
function oldWindow({offer,from,to,herdr,wait,deps}) {
  const get=readerOf(herdr), pane=from.paneId;
  const turn=()=> deps.sample ? deps.sample(from) : turnEnd(from);
  const input=()=> (deps.input || lateInput)(offer,deps.screen) || [];
  function pair() {
    const next=get(to.paneId);
    if (!exact(to,paneIdentity(next))) throw Error('续窗身份、终端或标签发生变化');
    const old=get(pane);
    if (old && !exact(from,paneIdentity(old))) throw Error('旧面板已换会话、终端或标签');
    return old;
  }
  // 出错停下以后 Herdr 可能一直报 working：会话记录写明非正常停下、又静置了一会、屏幕是空输入框，才按空闲算。
  // 出错后可能还在自动重试的（window.retriesErrors），不拿它推翻 working。
  const stopEvidence=()=> {
    const end=turn();
    if (!end?.ended || end.outcome==='complete' || agentOf(from.client).window?.retriesErrors && end.outcome==='error') return null;
    return {id:end.id,at:new Date(end.at).toISOString(),reason:end.outcome};
  };
  // 旧窗闲着时也要过一遍：空闲压缩过的窗口 Herdr 不给完成编号，下面的稳定判断会一直说「状态不可确认」
  const agent=(seen=herdr('agent','get',pane)?.result?.agent)=> seen?.agent_status==='working'
    ? (deps.nativeIdle || withNativeIdle)(seen,{read:deps.screen,ended:stopEvidence}) : withIdleCompaction(seen);
  const inspector=inspectorWith({herdr,wait,deps,nativeIdle:seen=>agent(seen),
    sample:turn, blank:()=>'unknown', tasks:()=>({ok:true,value:[]})});
  function idle(checkInput) {
    // look 自己会实时读取旧窗并核对终端、会话和标签，此处只读另一端。
    if (!exact(to,paneIdentity(get(to.paneId)))) throw Error('续窗身份、终端或标签发生变化');
    checkInput();
    const seen=inspector.look(from,POLICY.successor);
    if (seen.gone) throw Error('旧窗提前退出');
    if (seen.failure) throw seen.failure; // 读不到就停下，不当成过一会儿会好
    const risk=kind=>seen.risks.find(r=>r.kind===kind)?.text;
    if (risk('identity')) throw Error('旧窗客户端身份变化');
    if (risk('draft')) throw hold('旧窗口输入框里有没发出去的字');
    if (seen.ended===false) throw retryable('旧窗口本轮还没结束或无法确认');
    if (seen.risks.length) throw retryable('旧窗口：'+seen.reasons.join('，'));
    if (!Number.isSafeInteger(seen.agent.completion_seq)) throw retryable('旧窗口输入框或状态不可确认');
    if (typeof seen.focused!=='boolean') throw retryable('旧窗口焦点读数不一致');
    return {stamp:digest([seen.turnId,seen.agent.state_change_seq,seen.agent.completion_seq]),focused:seen.focused};
  }
  function procs() {
    const raw=pair();
    if (!raw) throw Error('旧窗提前退出');
    const found=inspector.work(from,raw,{...POLICY.successor,agySince:offer.startedAt});
    if (found.failure?.code === 'MISSING_IDLE_EVIDENCE')
      throw Object.assign(retryable(found.failure.message), { manualClose: true });
    if (found.failure) throw found.failure;
    if (found.risks.length) throw retryable('旧窗后台工作未结束或无法定位进程：'+found.risks.map(r=>r.text).join('，'));
    return found.mark;
  }
  function nextFocused() {
    const next=get(to.paneId);
    const seen=herdr('agent','get',to.paneId)?.result?.agent;
    const tab=herdr('tab','get',to.tabId)?.result?.tab;
    if (!exact(to,paneIdentity(seen)) || !exact(to,paneIdentity(next)) ||
        tab?.tab_id!==to.tabId || tab.workspace_id!==to.workspaceId) throw Error('续窗或原标签身份变化');
    if (tab.focused!==true || typeof next.focused!=='boolean' || next.focused!==seen.focused)
      throw retryable('原标签未聚焦或续窗焦点不可确认');
    return next.focused;
  }
  /**
   * 等旧窗停稳，要的话把焦点转给续窗，返回关之前最后再对一遍用的 check。现在关不了就抛 hold 或 retryable。
   * 两次完整的空闲读数一致之前不转焦点。
   */
  async function settle({tries,ms,checkInput,recheck=async()=>{},confirm=()=>{}}) {
    const stable=()=>{const roots=procs();return {roots,idle:idle(checkInput)};};
    let sample, failure;
    const deadline=Date.now()+ms;
    for(let n=0;n<tries && Date.now()<deadline;n++) {
      if (n) await wait(500);
      pair();
      try {
        confirm();
        const first=stable();
        if (first.idle.focused && nextFocused()) throw retryable('焦点读数不一致');
        await wait(700);
        const second=stable();
        if (second.idle.focused && nextFocused()) throw retryable('焦点读数不一致');
        if (digest(first)!==digest(second)) throw retryable('旧窗口占用变化');
        sample=second;
        break;
      } catch(e) {if (!e.retryable) throw e;failure=e;}
    }
    if (!sample) throw failure || hold('旧窗状态核验超时');
    if (sample.idle.focused) {
      // The launch-time focus flag is historical. Check the currently active
      // tab and both pane identities immediately before forwarding its focus.
      if (nextFocused() || digest(stable())!==digest(sample)) throw hold('旧窗口占用或焦点变化');
      await recheck();
      if (digest(stable())!==digest(sample) || nextFocused()) throw hold('旧窗口焦点变化');
      try {herdr('agent','focus',to.paneId);} catch(e) {if (!nextFocused()) throw e;}
      let forwarded=false;
      for(let n=0;n<10;n++) {
        try {
          checkInput();
          if (nextFocused() && !idle(checkInput).focused) {forwarded=true;break;}
        } catch(e) {if (!e.retryable) throw e;}
        await wait(250);
      }
      if (!forwarded) throw hold('未核到原标签焦点已转给续窗');
      sample=stable();
      await wait(700);
      if (sample.idle.focused || digest(stable())!==digest(sample)) throw hold('转焦点后旧窗占用变化');
    }
    return ()=>{if (digest(stable())!==digest(sample)) throw hold('旧窗口占用变化');};
  }
  // 旧窗这会儿是不是还在动。看不准的按在动算
  const moving=()=>{
    try {const seen=inspector.look(from,POLICY.successor);return Boolean(seen.failure) || seen.ended!==true || seen.risks.some(r=>r.kind!=='draft');}
    catch {return true;}
  };
  return {get,pair,turn,input,agent,settle,moving};
}

/** 旧窗关掉以后：请求清掉，顺手收之前失败留下的空窗。收不掉只列出来，不让已经成功的接手变成失败。 */
async function finished(result,{links,from,to,herdr,wait,list,deps,reap=true}) {
  links.settle(from.paneId);
  if (!reap) return result;
  try {
    const leftovers=await reapSplits({links,from,keep:[from.paneId,to.paneId],herdr,wait,list,deps});
    return leftovers ? {...result,leftovers} : result;
  } catch(e) {return {...result,leftovers:{error:'之前留下的空窗没有收成：'+e.message}};}
}

export async function successorClose(links,command,pane,check,deps={}) {
  if (!/^w[a-z0-9]+:p[a-z0-9]+$/i.test(pane) || !['receive','accept'].includes(command)) throw Error('需要旧面板编号');
  const herdr=deps.herdr || runtimeHerdr();
  const actor=deps.actor || cliWindow({herdr});
  const identify=deps.identify || createIdentity();
  async function verifyCaller() {
    const who=await identify();
    if (!actor?.verified || who.pane!==actor.paneId || who.sessionId!==actor.sessionId ||
        who.client!==actor.client || pane===actor.paneId) throw Error('当前工具进程不属于已核验的续窗');
  }
  await verifyCaller();
  const wait=deps.wait || sleep, get=readerOf(herdr), sched=scheduler(deps);
  async function retryEvidence(check) {
    for(let n=0;n<10;n++) {
      try {return check();}
      catch(e) {if(!e.retryable || n===9) throw e;await wait(500);}
    }
  }
  const done=(result,from,to)=>{
    if (command==='accept' && result.alreadyClosed && !result.tasksOwed) {
      const now=sched.listed(to.sessionId);
      if (now) Object.assign(result,taskSummary(now));
      else result.tasksNote='调度暂不可用，恢复后再核对任务清单';
    }
    return finished(result,{links,from,to,herdr,wait,list:sched.list,deps,reap:command==='accept'});
  };
  // The recipient may run before the sender's Codex receipt check returns.
  for(let n=0;n<60 && !links.review(pane) && !links.read(pane);n++) await wait(500);
  const published=links.review(pane);
  const pending=!published && links.pending(pane);
  const offer=published || pending?.review;
  const link=links.read(pane);
  // 已经关掉、请求也清掉了（巡查接着关成的、本命令重跑、或旧版登记）：凭登记和旧面板已不在回报结果
  if (!offer && link?.closes && sameSeat(link.to,actor) && link.role===actor.role &&
      (link.role!=='child' || actor.task===link.task) && exact(actor,paneIdentity(get(actor.paneId))) && !get(pane))
    return done({state:'closed',pane,alreadyClosed:true,...(links.transfer(pane)?.owed && {tasksOwed:true})},link.from,link.to);
  if (!offer || !sameSeat(offer.to,actor) || offer.from.paneId!==pane ||
      offer.from.tabId!==actor.tabId || offer.from.workspaceId!==actor.workspaceId ||
      offer.from.sessionId===actor.sessionId || offer.from.terminalId===offer.to.terminalId ||
      offer.role!==actor.role || (offer.role==='child' && actor.task!==offer.task))
    throw Error('当前会话没有对应的接手请求（旧窗可能已经撤回），保留旧窗');
  // 登记只认会话。Herdr 重启后终端号会变，从这里起用现在的，执行途中再变就停。
  const to={...offer.to,terminalId:actor.terminalId};
  const before=get(pane), seat=before && paneIdentity(before);
  const from=sameSeat(offer.from,seat) ? {...offer.from,terminalId:seat.terminalId} : offer.from;
  const old=oldWindow({offer,from,to,herdr,wait,deps});
  if (link && (link.acceptance?.offer!==digest(offer) || !sameSeat(link.to,to) || !sameSeat(link.from,from)))
    throw Error('与既有继任登记不符');
  if (!old.pair()) {
    if (!link) throw Error('旧窗已离开，未核实接手登记');
    return done({state:'closed',pane,alreadyClosed:true,...(links.transfer(pane)?.owed && {tasksOwed:true})},from,to);
  }
  if (pending && (!agentOf(to.client).window?.handoff?.transcript || !sameSeat(pending.from,from) || !sameSeat(pending.to,to) ||
      pending.handoff!==offer.handoff || pending.name!==offer.name ||
      typeof pending.text!=='string' || !pending.text.includes(prefix+digest(offer))))
    throw Error('待接记录缺少本次已核验的发送依据，保留现场');
  const checkPending=()=> {
    if (pending) (deps.pendingDelivery || verifyPendingDelivery)(pending,offer);
  };
  const delivery=()=> (deps.delivery || verifyDelivery)(offer);
  // accept 核对过校验值以后记下当时的输入，之后再多一条就要重新 receive。
  let reviewed;
  const checkInput=()=> {
    const now=old.input();
    if (reviewed && inputMark(now,reviewed.cut)!==reviewed.mark) throw Error('旧窗有新输入，保留原窗；请重新 receive 并逐条核对');
  };
  await retryEvidence(()=>{
    if (!old.pair()) throw Error('旧窗提前退出，未核实接手登记');
    checkPending();delivery();
    // receive 接下来会等排队的话发出去
    try {checkInput();} catch(e) {if (command!=='receive' || !e.queued) throw e;}
  });
  const review=()=>reviewedData(offer,[from.terminalId,to.terminalId],sched.listed,old.input,old.turn);
  // 交接途中用户又往旧窗说了话：等旧窗把那一轮答完（约一分钟），输入和答复才完整。
  async function settleInput() {
    for(let n=0;;n++) {
      if (!old.pair()) throw Error('旧窗提前退出，未核实接手登记');
      let held;
      try {
        if (!old.input().length) return;
        if (old.turn()?.ended && old.agent()?.agent_status!=='working') return;
      } catch(e) {if (!e.retryable) throw e;if (e.queued) held=e;}
      if (n>=60) throw held || Error('旧窗还在回答，答完再运行一次');
      await wait(1000);
    }
  }
  if (command==='receive') {
    let data;
    for(let n=0;;n++) {
      await settleInput();
      data=await retryEvidence(review);
      // 读的这会儿旧窗又开了新一轮：等它停了重读，答复才完整
      if (!data.late.length || data.end?.ended) break;
      if (n>=3) throw Error('旧窗还在回答，答完再运行一次');
    }
    const {body,ledgers,tasks,end,cut,ticket}=data;
    const late=data.late.map(({unanswered,queued,...item})=>queued || cut && unanswered ? {...item,note:'旧窗没答完'} : item);
    let inHand=false; // 会话记录正在写时读不全，多看几次
    for(let n=0;n<4 && !inHand && agentOf(to.client).window?.handoffByTool;n++) {
      if (n) await wait(500);
      inHand=bodyInHand(offer,to,body);
    }
    return {state:'review',accept:tool+' accept '+pane+' '+ticket,handoff:offer.handoff,from,to,
      ...(inHand ? {bodyRead:outline(offer,body)} : {body}),ledgers,tasks:tasks && tasks.filter(needsCare),tasksTotal:tasks?.length,task:offer.task,
      ...(!tasks && {tasksNote:'调度程序没响应，后台任务清单这次读不到。照常接手，任务归属先记下，调度恢复后自动补移交。'}),
      oldTurnEnd:end?.ended ? end.outcome : 'unfinished',
      ...(late.length ? {lateInputs:late,oldSessionLog:offer.cursor?.file} : {}),
      instruction:(inHand ? '读完所列台账、回报后确认。' : '读完交接和所列台账、回报后确认。')+'按 accept 回执核对后台任务，按原入口查回报。'+
        (cut ? '旧窗最后一轮不是正常答完（'+(TURN_END[end.outcome] || end.outcome)+'），它没做完的由你接着办，做过的操作先查证别重做。' : '')+
        (late.length ? '交接之后旧窗又收到 '+late.length+' 条输入（见「途中输入」：原文、图片或文件路径、旧窗之后的答复；还排着队没处理的也在内）。逐条核对，没办完的你接着办'+
          (late.some(item=>item.note) ? '，标「旧窗没答完」的也由你接着办。' : '。') : '')};
  }
  let unlock;
  for(let n=0;n<30;n++) {
    try {unlock=links.lock(pane);break;}
    catch(e) {if (e.code!=='handoff_locked' || n===29) throw e;await wait(500);}
  }
  try {
    const checkTitle=()=>{
      const title=(deps.title || nativeReadback)(to).title;
      if (title!==offer.name || !verifyHerdrTab(herdr,to.tabId,to.workspaceId,offer.name))
        throw Error('续窗双命名回读不一致，请先完成命名并核对原生名和标签，再确认接手');
    };
    const confirm=()=>{
      const data=review();
      const current=links.review(pane);
      if ((current ? digest(current)!==digest(offer) : !pending || digest(links.pending(pane))!==digest(pending)) || !sameTicket(data.ticket,check))
        throw Error('接手依据变化（旧窗有新输入或停下的情况变了，或台账、任务、登记有改动），请重新 receive 并核对');
      checkPending();
      delivery();
      checkTitle();
      return data;
    };
    const latest=links.read(pane);
    if (latest?.acceptance?.offer!==link?.acceptance?.offer) {
      if (latest?.acceptance?.offer===digest(offer) && sameSeat(latest.to,to) &&
          sameSeat(latest.from,from) && !old.pair()) return await done({state:'closed',pane,alreadyClosed:true},from,to);
      throw Error('交接登记变化，请重查');
    }
    const agreed=await retryEvidence(confirm);
    reviewed={cut:agreed.cut,mark:inputMark(agreed.late,agreed.cut)};
    // 旧窗现在关不了（有草稿、还在忙、有后台进程、焦点让不过来）不耽误接手：登记照做，关窗由巡查接着核。
    let steady=null, blocked=null;
    try {
      steady=await old.settle({tries:30,ms:30_000,checkInput,confirm,recheck:async()=>{await retryEvidence(confirm);await verifyCaller();}});
    } catch(e) {if (!passing(e)) throw e;blocked=e;}
    const {tasks,ledgers}=await retryEvidence(confirm);
    await verifyCaller();
    if (steady) try {steady();} catch(e) {if (!passing(e)) throw e;blocked=e;}
    if (pending && !links.review(pane)) {
      links.offer(offer);
      links.clearPending(pane);
    }
    const handed=moveTasks({links,pane,offer,from,to,link,tasks,sched});
    const accepted={offer:digest(offer),check,taskIds:handed.ids,moved:handed.moved,unread:handed.unread,input:reviewed,at:Date.now(),
      ...(handed.owed && {owed:true})};
    if (!link) links.save({...offer,acceptance:accepted});
    else links.amend(pane,accepted);
    // 旧窗是主窗开的临时窗口的，续窗接着算，主窗能直接关、忘了关巡查也会收
    inheritTemporary(deps.temporary || createTemporaryWindows(),links,to);
    await verifyCaller();
    if (digest(links.review(pane))!==digest(offer) || links.read(pane)?.acceptance?.offer!==digest(offer) ||
        digest(fs.readFileSync(offer.handoff,'utf8'))!==offer.bodyHash ||
        ledgers.some(({file,hash})=>digest(fs.readFileSync(file,'utf8'))!==hash))
      throw Error('交接资料变化，任务已转交，请重新 receive 核对');
    await retryEvidence(()=>{
      checkPending();
      delivery();
      checkTitle();
      if (!handed.owed && sched.listed(from.sessionId)?.length) throw Error('任务归属变化，任务已转交，保留两窗');
    });
    if (!blocked) try {steady();} catch(e) {if (!passing(e)) throw e;blocked=e;}
    const facts={pane,successor:to.paneId,moved:handed.moved,unread:handed.unread,...handed.summary,
      ...(handed.owed && {tasksOwed:true,tasksNote:'调度程序没响应，后台任务还没移交，已经记下，调度恢复后自动补。查欠账：'+tool+' owed'})};
    if (!blocked) {
      if (offer.combinedNaming) checkTitle();
      const closed=await closePane(from,{herdr,sleep:wait});
      old.pair();
      if (closed.state==='closed') return await done({state:'closed',...facts},from,to);
      blocked=hold('关闭命令发了，旧窗退出未确认：'+(closed.reason || '仍可见'));
    }
    const moving=old.moving();
    return {state:'accepted',...facts,closing:'waiting',reason:blocked.message,...(moving && {oldWindowActive:true}),
      note:blocked.manualClose && !moving ? '接手已经登记。'+blocked.message+'。请先确认旧窗没有后台任务或子代理。' : (moving
        ? '接手已经登记，不用重跑。但旧窗这会儿可能还在动（见 reason），它之后做了什么你看不到：先别动同一批文件，别重复处理同一条消息，等巡查关掉它、或让你重新核对以后再动这些；别的活可以先做。'
        : '接手已经登记，直接开始干活，不用重跑。旧窗已经停下，只是现在还不能关（见 reason）。')+
        '巡查每分钟接着核，条件满足就自动关掉；一直关不掉会记进告知让用户知道。'};
  } finally {unlock();}
}

/**
 * 巡查用：接手已经登记、旧窗还没关掉的，再试一次。和 accept 走同一套检查，只试一遍不干等。
 *   closed 关掉了；waiting 现在还不行，reason 是原因；input 旧窗接手后又收到输入，要续窗重新 receive（ready 旧窗答完了，receive 能过）；
 *   busy 别的进程正在办
 */
export async function closeAccepted(links,pane,deps={}) {
  const herdr=deps.herdr || runtimeHerdr(), wait=deps.wait || sleep, get=readerOf(herdr), sched=scheduler(deps);
  const link=links.read(pane), offer=links.review(pane);
  if (!link?.closes || !offer || link.acceptance?.offer!==digest(offer)) return {state:'waiting',reason:'接手登记和请求对不上'};
  const live=w=>{const raw=get(w.paneId), seat=raw && paneIdentity(raw);return sameSeat(w,seat) ? {...w,terminalId:seat.terminalId} : null;};
  const from=live(link.from), to=live(link.to);
  if (!from || !to) return {state:'waiting',reason:'两个窗口的身份或标签变了'};
  let unlock;
  try {unlock=links.lock(pane);} catch(e) {if (e.code==='handoff_locked') return {state:'busy'};throw e;}
  try {
    const old=oldWindow({offer,from,to,herdr,wait,deps});
    const seen=link.acceptance.input; // 旧版登记没记这一项，按「接手时没有后来的输入」算
    const mark=()=>{const now=old.input();return seen ? inputMark(now,seen.cut) : now.length ? inputMark(now,false) : null;};
    const fresh=seen ? seen.mark : null;
    const checkInput=()=>{const now=mark();if (now!==fresh) throw Object.assign(Error('旧窗接手后又收到输入'),{input:now});};
    // 旧窗答完了没有：没答完时续窗 receive 会被拒
    const answered=()=>{try {return Boolean(old.turn()?.ended) && old.agent()?.agent_status!=='working';} catch {return false;}};
    try {
      checkInput();
      const steady=await old.settle({tries:1,ms:30_000,checkInput});
      const tasks=sched.listed(from.sessionId);
      if (!tasks || tasks.length) {
        const handed=moveTasks({links,pane,offer,from,to,link,tasks,sched});
        links.amend(pane,{...link.acceptance,taskIds:handed.ids,moved:handed.moved,unread:handed.unread,...(handed.owed && {owed:true})});
      }
      steady();
      if (offer.combinedNaming && ((deps.title || nativeReadback)(to).title!==offer.name ||
          !verifyHerdrTab(herdr,to.tabId,to.workspaceId,offer.name)))
        return {state:'waiting',reason:'续窗双命名回读不一致，请先完成命名'};
    } catch(e) {
      if (e.input) return {state:'input',mark:e.input,ready:answered()};
      if (e.queued || passing(e)) return {state:'waiting',reason:e.message, ...(e.manualClose && {manualClose:true})};
      throw e;
    }
    const closed=await closePane(from,{herdr,sleep:wait});
    if (closed.state!=='closed') return {state:'waiting',reason:'关闭命令发了，旧窗退出未确认'+(closed.reason ? '：'+closed.reason : '')};
    return await finished({state:'closed'},{links,from,to,herdr,wait,list:sched.list,deps});
  } finally {unlock();}
}

/** 补移交一笔欠着的后台任务。调度还连不上就接着欠，返回 {state:'moved'|'offline'|'gone'}。 */
export function settleOwed(links,debt,{probe,deps={}}) {
  const sched=scheduler(deps), tasks=sched.listed(debt.from);
  if (!tasks) return {state:'offline'};
  // 续窗自己又交接过的，转给现在活着的那个
  const to=links.follow(debt.to,probe), same=sameWindow(to,debt.to);
  if (tasks.length) {
    const moved=sched.transfer({from:debt.from,to:to.sessionId,...(same && {toName:debt.name}),toClient:to.client});
    if (moved?.state!=='moved' || sched.listed(debt.from)?.length!==0) return {state:'offline'};
  }
  links.clearTransfer(debt.pane,debt.from);
  return {state:'moved',moved:tasks.length};
}
