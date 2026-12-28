import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {lineage,verifyInstruction,windowMessages} from '../core/consent.mjs';
import {createHandoffLinks} from '../skills/handoff/scripts/handoff-links.mjs';
import {account,accountsOf,client} from './agents-registry.mjs';
import {HANDOFF_ROOT} from './window-identity.mjs';

// Herdr publishes the same native-turn filename with an exclusive hard link.
// Keep the first reservation intact across both launchers and process restarts.
export function claimQuotaConsent(permit, key, requestId, root=HANDOFF_ROOT) {
  const turn = createHash('sha256').update(JSON.stringify([permit.sessionId,permit.userTurn])).digest('hex');
  const file = path.join(root,'.dispatch-authorizations',turn+'.json');
  const value = {key,request_id:requestId,...permit};
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp = file+'.'+randomUUID()+'.tmp';
  try {
    const fd=fs.openSync(temp,'wx');
    try { fs.writeFileSync(fd,JSON.stringify(value)+'\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(temp,file); return true; }
    catch (error) {
      if (error.code!=='EEXIST') throw error;
      const existing=JSON.parse(fs.readFileSync(file,'utf8'));
      return Object.entries(value).every(([name,expected])=>existing?.[name]===expected);
    }
  } finally { fs.rmSync(temp,{force:true}); }
}

function targetNames(request) {
  const selected = account(request.account);
  const names = [request.account, request.model, selected?.command];
  if (selected) {
    const peers = accountsOf(selected.client), kind = client(selected.client);
    if (!peers.some(a => a.id !== selected.id && a.label === selected.label)) {
      if (peers.length === 1 || selected.label !== kind?.label) names.push(selected.label);
    }
    if (peers.length === 1) names.push(selected.client, kind?.label, ...(kind?.capabilities?.aliases || []));
  }
  return names.filter(Boolean);
}
const escape = name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (text, names) => names.some(name => new RegExp(`(?<![A-Za-z0-9_-])${escape(name)}(?![A-Za-z0-9_-])`, 'i').test(text));
function revokes(text, request) {
  const clean = text.replace(/^\s*>.*$/gm, '').trim();
  if (/^(?:现在)?(?:先)?(?:不测|不再测|不测了|别测|不要测|停止|暂停|先等(?:一下)?|停下|取消(?:测试|补测|授权)?|撤[回销]授权)[。！!\s]*$/.test(clean)) return true;
  if (/(?:撤[回销]|取消|收回)(?:本次|这次|之前的|刚才的)授权/.test(clean)) return true;
  const clauses = clean.split(/[。！？!?；;\n]/);
  const names = targetNames(request);
  const action = /(?:不要|别|先不|不再|停止|暂停|取消|撤回|撤销)(?:继续|再)?(?:补测|测试|测|启动|授权|开窗|消耗额度|用这个号|用它|用该账号)/;
  const useTarget = names.map(name => new RegExp(`(?:不要|别|先不|不再)(?:继续|再)?(?:用|使用)\\s*${escape(name)}(?![A-Za-z0-9_-])`, 'i'));
  return clauses.some(clause => mentions(clause,names) && (action.test(clause) || useTarget.some(pattern => pattern.test(clause))));
}
const spaced = text => String(text ?? '').replace(/\s+/g, ' ').trim();
/** 本会话，加上本窗正式接手的前任。后台派活只知道会话编号，先从交接登记里找出它是哪个窗口。 */
function windowsOf(actor, links) {
  try {
    const self = actor.paneId ? actor : links.find(actor.sessionId).find(l => l.to.sessionId === actor.sessionId && l.to.client === actor.client)?.to;
    return lineage(self ?? actor, links);
  } catch { return [actor]; } // 登记读不了就只认本会话
}
// 这句话是不是用户亲口说的、后来有没有撤回。不是就用 label 开头报错
async function spoken(actor, request, label, read, links) {
  const refuse = why => { throw Error(label + why + '。user_quote 逐字摘用户在本窗亲口说过的一句就行，说法不限，别让他重打'); };
  const windows = windowsOf(actor, links);
  let said;
  // 在哪个进程里核不影响结论：看的是发起窗口的会话记录
  try { said = verifyInstruction(request.user_quote, windows, { read, env: {} }); }
  catch (e) { return refuse(e.message.replace(/^instruction 没通过：/, '').replace(/。摘用户真说过的一句就行.*$/, '')); }
  if (!spaced(said.typed.replace(/^\s*>.*$/gm, '')).includes(spaced(request.user_quote))) refuse('这句话在他引用的内容里，不是他自己说的');
  scan: for (const w of windows) for (const m of read(w) ?? []) {
    if (m.source === 'user' && revokes(m.typed, request)) refuse('他后来说过不用了（「' + m.typed.slice(0, 60) + '」）');
    if (m.id === said.id && m.at === said.at) break scan;
  }
  return said;
}
/**
 * 用户点名要用不派名单里的型号：同一份核对。不占用那句话，他一句话可以点名好几份活；重派也认。
 * 通过返回 true，没通过报错。
 */
export async function verifyNamedModel(actor, request, read = windowMessages, links = createHandoffLinks()) {
  await spoken(actor, request, '不派的型号没放行：', read, links);
  return true;
}
/**
 * 低额度的号单次放行：只核这句话是用户在本会话或本窗正式接手的前任会话里亲口说的（和关窗、接管用同一份核对），是不是授权由调用的 AI 判断。
 * 另外两条照旧：引用块里的不算他说的；说过那句之后又撤回、别用的不放行。
 * 越过难度校验（allow_misfit）用的是同一份核对，两样可以共用一句话。
 * actor 是发起派活的窗口；read 和 links 只给测试替换。返回留档用的凭据，只对这一次派活有效。
 */
export async function verifyQuotaConsent(actor, request, read = windowMessages, links = createHandoffLinks()) {
  const misfit = request.allow_misfit === true;
  if (request.allow_skip !== true && !misfit) return null;
  if (request.allow_skip === true && (!request.account || !request.model || request.retry_of)) throw Error('allow_skip 只用于用户当次点名账号和模型的新任务，不用于重派');
  if (misfit && (!request.model || !request.effort || request.retry_of)) throw Error('allow_misfit 只用于用户当次指定型号和档位的新任务（不分档位的写 none），不用于重派');
  const said = await spoken(actor, request, request.allow_skip === true ? '低额度的号没放行：' : '难度校验没放行：', read, links);
  return { account: request.account, model: request.model, quote: request.user_quote, userTurn: said.id, sessionId: said.session ?? actor.sessionId,
    ...(misfit ? { misfit: true, effort: request.effort } : {}) };
}
