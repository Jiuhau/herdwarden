// 独立窗口派出去以后：看状态、替用户说「开始」、窗口把结果回传给发起窗、发起窗取件。
// 窗口由用户接管，这里不停它、不关它。开窗在 dispatch-launch.mjs，关窗和接管在 dispatch-manual.mjs。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { cliWindow, createReportStore, inOnePass, probeWindow, runtimeHerdr } from '../hooks/dispatch-reports.mjs';
import { HANDOFF_ROOT, paneIdentity, sameWindow } from './window-identity.mjs';
import { createHandoffLinks } from '../skills/handoff/scripts/handoff-links.mjs';
import { readState, withControl } from './dispatch-control-state.mjs';
import { independentStartup } from './dispatch-native-evidence.mjs';
import { herdrAction, idleEditor, visibleScreen } from './dispatch-readiness.mjs';
import { isStart, retiredCall } from './dispatch-retired.mjs';
import { ledgerRow } from './task-ledger.mjs';
import { promptPane } from '../core/program-text.mjs';

const textField = { type: 'string', minLength: 1 };
const taskField = { ...textField, description: '开窗时返回的任务绝对路径' };
const idField = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$', description: '同一操作重试沿用此编号' };
const enumField = values => ({ type: 'string', enum: values });
const tool = (name, description, properties, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
export const controlTools = [
  tool('status', '看本窗开出去的独立窗口：约定了回传的列出结果到没到。填 task 看某一个', { task: taskField }),
  tool('send', '用户已经同意开工时，替他对刚开的独立窗口说一声「开始」：request_id 固定填 start-independent-once，text 固定填「开始」，只在它还没开始时说一次。给别的窗口说话用 tell，给后台任务补充说明用 agent_control 的 say', {
    task: taskField, request_id: idField, text: textField,
  }, ['task','request_id','text']),
  tool('report', '约定了回传的独立窗口，把本项结果交回发起窗。归属按当前会话核，不用填发给谁', {
    request_id: idField, disposition: enumField(['wait','done']), summary: textField, body: textField,
    refused: { type:'boolean', description:'以安全或政策为由不做时填 true 并填 refusal_reason。整项不做用 done，只拒绝其中一部分用 wait' },
    refusal_reason: { type:'string', minLength:1, maxLength:600, description:'refused=true 时的一句话拒绝理由' },
  }, ['request_id','disposition','summary','body']),
  tool('reports', '取独立窗口回传的结果，可以等一会儿，也能翻已经取过的；取到后转告用户', {
    task: taskField, wait_ms: { type: 'integer', minimum: 0, maximum: 45000 }, include_read: { type: 'boolean' },
  }),
];
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const json = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const journalOf = t => json(path.join(path.dirname(t), '启动状态.json'));
const digest = (...data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const validId = id => { if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(id || '')) throw Error('需要有效的稳定请求编号'); };
function validText(value, bytes) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > bytes || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw Error('文本为空、过长或包含控制字符');
}
function taskPath(task) {
  if (typeof task !== 'string' || !path.isAbsolute(task)) throw Error('需要完整任务路径');
  const relative = path.relative(HANDOFF_ROOT, path.resolve(task));
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) throw Error('任务不属于本机交接目录');
  const canonical = fs.realpathSync.native(path.resolve(task));
  const physical = path.relative(fs.realpathSync.native(HANDOFF_ROOT), canonical);
  if (!physical || physical.startsWith('..' + path.sep) || physical === '..' || path.isAbsolute(physical)) throw Error('任务位于交接目录之外');
  return path.resolve(task);
}
export function context() {
  const herdr = runtimeHerdr();
  const actor = cliWindow({ herdr });
  if (!actor?.verified) throw Error('当前 MCP 未能核验本窗 Herdr 会话身份');
  const probe = w => probeWindow(w, herdr, { strict: true });
  if (probe(actor) !== 'live') throw Error('当前会话已变化');
  return { herdr, action: acknowledgedAction, actor, probe, store: createReportStore(), links: createHandoffLinks() };
}
const acknowledgedAction = herdrAction();
function requireMain(c) { if (!c.actor.canDispatch) throw Error('此操作属于已核验的主窗'); }

/**
 * 独立窗口回传了结果、发起窗正闲着时，叫发起窗来取一次。只叫登记的那个会话，叫过不重复；
 * 叫没叫到都不算取过，没读的回报一直在。
 */
export async function wakeReportOwner(event, c = context(), readScreen = visibleScreen) {
  if (event.type !== 'report' || !/^[a-f0-9]{64}$/.test(event.id) || !c.actor.canDispatch) return;
  const actor = c.actor, key = 'report-wake/' + actor.sessionId + '/' + event.id;
  function unread() {
    const b = c.store.binding(event.task);
    return Boolean(b?.returnReporter) && sameWindow(c.store.ownerOf(b),actor) && c.probe(actor) === 'live' &&
      c.store.list(event.task,actor,c.probe).some(r => r.id === event.id);
  }
  function ready() {
    const agent = c.herdr('agent','get',actor.paneId)?.result?.agent;
    return sameWindow(paneIdentity(agent),actor) && idleEditor(agent,readScreen,true);
  }
  if (readState(event.task,key) || !unread() || !ready()) return;
  return withControl(event.task, db => {
    if (db.get(key) || !unread() || !ready()) return;
    // 投出去以后回执丢了也不再投一遍，免得同一句话出现两次
    const at = Date.now();
    db.set(key,{state:'delivery-unknown',at});
    try {
      promptPane(c.action || c.herdr,actor.paneId,'【独立窗口】回报已到。请调用 agent_control 的 inbox（mode 填 window；旧连接用 herdr_dispatch 的 reports）取回报，在本窗向用户说明实际完成、未实施或待决定的事项。');
      db.set(key,{state:'submitted',at});
    } catch (err) {
      db.set(key,{state:'delivery-unknown',at,reason:String(err.message).slice(0,160)});
    }
    return true;
  });
}

function refusalOf({refused = false, refusal_reason}, disposition) {
  if (!refused) {
    if (refusal_reason !== undefined) throw Error('refusal_reason 只和 refused=true 一起填');
    return null;
  }
  const reason = typeof refusal_reason === 'string' ? refusal_reason.trim() : '';
  if (!reason || reason.length > 600 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(reason)) throw Error('refused=true 时须填 1 到 600 字的 refusal_reason');
  return { reason, ...(disposition === 'wait' ? { partial:true } : {}) };
}
const reportView = r => ({id:r.id, task:r.task, disposition:r.disposition, summary:r.summary, body:r.bodyUtf8, from:r.from, at:r.at,
  ...(r.refusal ? {refusal:r.refusal} : {}), ...(r.notice ? {notice:r.notice_kind || 'undelivered-messages'} : {})});

export function createControlHandlers(runtime = {}) {
const getContext = runtime.context || context;
const resolveTask = runtime.taskPath || taskPath;
/** 本窗开出去、约定了回传的任务。旧子窗的任务也在这份登记里，readOld 时一并认，只能看。 */
function ownBinding(c, task, { readOld = false } = {}) {
  requireMain(c);
  const b = c.store.binding(task);
  if (!b || !b.returnReporter && !readOld) return null;
  if (!sameWindow(c.store.ownerOf(b), c.actor) || c.probe(c.actor) !== 'live') throw Error('这项任务属于其他主窗');
  return b;
}
/** 没约定回传的独立窗口只有启动记录：核过是本窗（或本窗接手的前任）开的才认。 */
function ownJournal(c, task) {
  let j;
  try { j = journalOf(task); } catch { return null; }
  return j.independent && samePath(j.task,task) && (sameWindow(j.parent,c.actor) || sameWindow(c.links.follow(j.parent,c.probe),c.actor)) ? j : null;
}
async function send(args) {
  const retired = retiredCall('send', args);
  if (retired) throw Error(retired);
  const task = resolveTask(args.task), c = getContext(), b = ownBinding(c, task);
  if (!b || !isStart(args)) throw Error('这个窗口没约定回传，核不了它开始没有。请用户自己在那个窗口里说「开始」');
  const dest = b.returnReporter;
  return withControl(task,db => {
    const previous = db.get('independent-start');
    if (previous) return previous;
    if (c.probe(dest) !== 'live' || db.get('final-report')) throw Error('原独立窗已变化或任务结束');
    const startup = (runtime.independentStartup || independentStartup)(dest,task);
    if (startup !== 'awaiting-start') return {state:startup};
    const agent = c.herdr('agent','get',dest.paneId)?.result?.agent;
    if (!sameWindow(paneIdentity(agent),dest) || !idleEditor(agent,runtime.readScreen || visibleScreen,true) ||
        c.probe(dest) !== 'live') return {state:'busy-or-draft'};
    db.set('independent-start',{state:'delivery-unknown',at:Date.now()});
    promptPane(c.action || c.herdr,dest.paneId,'【独立窗口】开始');
    const result = {state:'submitted',at:Date.now()};
    db.set('independent-start',result); return result;
  });
}
async function report({request_id, summary, body, disposition, refused, refusal_reason}) {
  validId(request_id); validText(summary,1400); validText(body,48000);
  if (!['wait','done'].includes(disposition)) throw Error('回报状态只能为 wait 或 done');
  const refusal = refusalOf({refused,refusal_reason},disposition), c = getContext(), actor = c.actor;
  const mine = actor.verified && actor.canDispatch ? c.store.tasks().filter(t => sameWindow(c.store.reporterOf(c.store.binding(t)),actor)) : [];
  if (mine.length !== 1) throw Error('本窗没有约定要回传的独立窗任务，结果直接回复用户就行');
  const task = resolveTask(mine[0]);
  return withControl(task,db => {
    const b = c.store.binding(task);
    if (c.probe(actor) !== 'live' || !sameWindow(actor,c.store.reporterOf(b))) throw Error('报告窗口身份已变化');
    const key = 'report/'+request_id, fingerprint = refusal ? digest(summary,body,disposition,'refused',refusal.reason) : digest(summary,body,disposition), old = db.get(key);
    if (old?.fingerprint !== undefined && old.fingerprint !== fingerprint) throw Error('回报编号重复且内容不同');
    if (old?.id) return {state:'saved',id:old.id,duplicate:true};
    const other = db.list('report/').find(([k,r]) => k !== key && !r.id);
    if (other) throw Error('先用原编号完成尚未提交的回报：'+other[0].slice(7));
    const terminal = db.get('final-report');
    if (terminal && terminal.request_id !== request_id) throw Error('本任务已提交完成回报');
    const file = path.join(path.dirname(task),'回报.md');
    db.set(key,{fingerprint});
    // 上次写到一半断了：内容一样就不重写，文件版本不变才对得上原来的登记
    let current; try { current = fs.readFileSync(file,'utf8'); } catch(e) { if (e.code !== 'ENOENT') throw e; }
    if (current !== body || !old) {
      const tmp = file+'.'+randomUUID()+'.tmp';
      try { fs.writeFileSync(tmp,body,{flag:'wx'}); fs.renameSync(tmp,file); }
      finally { fs.rmSync(tmp,{force:true}); }
    }
    const {record,fresh} = c.store.publish(task,{caller:actor,toPane:b.owner.paneId,from:journalOf(task).name || actor.paneId,file,summary,disposition,probe:c.probe,refusal});
    // 先记下已经交完，再记回执：进程在中间断了，同一编号重试还认得回来
    if (disposition === 'done') db.set('final-report',{request_id,id:record.id});
    db.set(key,{fingerprint,id:record.id});
    return {state:'saved',id:record.id,duplicate:!fresh,notification:c.store.notify(record,{probe:c.probe,show:c.herdr})};
  });
}
async function reports({task,wait_ms=0,include_read=false}={}) {
  const c = getContext(); requireMain(c);
  if (!Number.isInteger(wait_ms) || wait_ms < 0 || wait_ms > 45000) throw Error('wait_ms 要在 0 到 45000 之间');
  if (task) {
    task = resolveTask(task);
    if (!include_read && !c.store.binding(task)) bindReturn(c, task);
    if (!ownBinding(c, task, { readOld: true })) throw Error('没有这个任务的回报登记');
  }
  const end = Date.now()+wait_ms;
  for (;;) {
    if (c.probe(c.actor) !== 'live') throw Error('主窗身份已变化');
    const own = () => inOnePass(c.store,() => c.store.tasks().filter(t => sameWindow(c.store.ownerOf(c.store.binding(t)),c.actor)));
    const rows = include_read
      ? (task ? [task] : own()).flatMap(t => c.store.list(t,c.actor,c.probe,{includeConsumed:true,withNotices:true})).sort((a,b) => b.at-a.at).slice(0,20)
      : c.store.take({actor:c.actor,probe:c.probe,task,channel:'mcp',limit:10});
    if (rows.length || Date.now() >= end) return {reports:rows.map(reportView)};
    await delay(Math.min(900,end-Date.now()));
  }
}
// 开窗时没约定回传、后来想收它的结果：启动记录、原请求、凭据三处都对得上，才让那个窗口能回传。只收它主动交的，不读它和用户的对话。
function bindReturn(c, task) {
  let j;
  try { j = journalOf(task); } catch { return; }
  if (!j.independent || j.stage !== 'task-confirmed' || !samePath(j.task,task) || !sameWindow(j.parent,c.actor)) return;
  const root = runtime.requestsRoot || path.join(HANDOFF_ROOT,'.dispatch-requests');
  const suffix = path.basename(path.dirname(task)).split('-').at(-1);
  const match = /^[0-9a-f]{12}$/.test(suffix) && fs.readdirSync(root).filter(k => /^[0-9a-f]{64}$/.test(k) && k.startsWith(suffix));
  if (!match || match.length !== 1) throw Error('无法核验独立窗的原派发请求');
  const folder = path.join(root,match[0]), launch = json(path.join(folder,'request.json')), receipt = json(path.join(folder,'receipt.json'));
  if (!launch.input?.independent || !samePath(launch.task,task) || !sameWindow(launch.owner,c.actor) ||
      receipt.status !== 'independent' || !sameWindow(receipt.owner,c.actor) || !samePath(receipt.task,task) ||
      receipt.pane !== j.child?.paneId || receipt.session_id !== j.child?.sessionId) throw Error('独立窗的请求、会话与回执不匹配');
  c.store.prepareReturn(task,j.parent,j.child);
}
function summaryOf(c, task) {
  const b = ownBinding(c, task, { readOld: true });
  if (!b) {
    const j = ownJournal(c, task);
    if (!j) throw Error('没有本窗开出去的这个任务');
    return {task,independent:true,return_to_launcher:false,name:j.name,stage:j.stage,pane:j.pane,
      ...(j.error ? {error:j.error} : {}), detail:'这个窗口由用户接管，没约定回传，结果看它自己的回复'};
  }
  const last = c.store.list(task,c.actor,c.probe,{includeConsumed:true}).at(-1), taken = last ? c.store.wasTaken(task,last.id) : false;
  if (b.returnReporter) return {task,independent:true,return_to_launcher:true,report:last ? reportView(last) : null,taken};
  let name; try { name = journalOf(task).name; } catch { /* 目录已经归档 */ }
  return {task,name,ledger_state:ledgerRow(b)?.[4],report:last ? reportView(last) : null,taken,detail:'旧子窗的任务，只能看记录。旧子窗派活已停用'};
}
async function status({task}={}) {
  const c = getContext(); requireMain(c);
  if (task) return {tasks:[summaryOf(c,resolveTask(task))]};
  const own = inOnePass(c.store,() => c.store.tasks().filter(t => { const b = c.store.binding(t); return b.returnReporter && sameWindow(c.store.ownerOf(b),c.actor); }));
  return {tasks:own.map(t => { try { return summaryOf(c,t); } catch(e) { return {task:t,detail:e.message}; } })};
}
return {handlers:{status,send,report,reports}};
}
export const controlHandlers = createControlHandlers().handlers;
