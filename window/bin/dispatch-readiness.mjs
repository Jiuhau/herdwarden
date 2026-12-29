import {composerState, editorBlocker} from '../window-state.mjs';
import {stripVTControlCharacters} from 'node:util';
import { agentOf } from '../../src/agents/index.mjs';
import { withIdleCompaction } from './idle-compaction.mjs';
import { canonicalClient } from './agents-registry.mjs';
import { realHerdr } from './herdr-real.mjs';
import {spawnSync} from 'node:child_process';

// 读缓冲区最底下的 40 行，不能用 --source visible：用户往上翻着看历史时，它给的是翻到的那一段，看不到输入框，
// 会一直报「输入框无法核实为空」（2026-12-29 两次交接旧窗因此没及时关）。停在底部时两者一字不差。
export function visibleScreen(pane, env = process.env, ansi = false) {
  const real=realHerdr(env,'herdr');
  const r=spawnSync(real.bin, ['pane','read',pane,'--source','recent','--lines','40',...(ansi?['--ansi']:[])],
    {...(real.managed && {env:real.env}),encoding:'utf8',windowsHide:true,timeout:5000});
  return r.status === 0 ? r.stdout : null;
}
// Typing into a pane exits without a structured reply on success. Any reported
// error still means the result is unconfirmed.
export const herdrAction = (env = process.env) => (...args) => {
  const operation=args[0]+'/'+args[1];
  if (!['pane/send-keys','agent/prompt'].includes(operation)) throw Error('此 Herdr 操作必须返回结构化结果');
  const real=realHerdr(env);
  const r=spawnSync(real.bin,args,{...(real.managed && {env:real.env}),encoding:'utf8',windowsHide:true,timeout:8000});
  let diagnostic;
  try { diagnostic=JSON.parse(r.stderr?.trim() || r.stdout?.trim() || '{}'); } catch {}
  if (r.error || r.status !== 0 || diagnostic?.error || diagnostic?.ok === false)
    throw Error('Herdr 输入请求结果未确认：'+String(diagnostic?.error?.code || r.error?.code || r.status));
  // These two action endpoints can exit successfully with an empty or text
  // acknowledgement. A native user turn / idle sample still verifies effect.
  return {submitted:true};
};
export function offersInterrupt(client, screen) {
  const lines=String(screen || '').trimEnd().split(/\r?\n/).map(l=>l.trim()).filter(Boolean).slice(-12);
  const own=agentOf(client).window, hint=own?.interruptHint;
  if (!hint) return false;
  const index=lines.findLastIndex(line=>hint.test(line));
  if(index<0) return false;
  return own.interruptBelow?.(lines.slice(index+1)) ?? true;
}
// 这两个的写法不能变：没重连的旧窗口会拿它们配新的 codex-native-handoff.mjs 用
/** 底栏写着还有后台终端在跑。 */
export const offersTerminalStop = (screen, client='codex') => Boolean(agentOf(client).window?.terminalStop?.(screen));
export const emptyCodexComposer = (screen, client='codex') => composerState(client,screen)==='empty';

export function readComposer(client,pane,read=visibleScreen) {
  return read===visibleScreen && agentOf(client).window?.composer?.ansi ? visibleScreen(pane,process.env,true) : read(pane);
}

export function editorState(client,screen) {
  if (!screen) return 'unknown';
  const kind=canonicalClient(client);
  if (agentOf(kind).window?.composer?.covered?.(stripVTControlCharacters(screen))) return 'busy'; // 盖着它自己的弹窗
  return composerState(kind,screen);
}
export function emptyPrompt(client,screen) {
  return ['empty','retry'].includes(editorState(client,screen));
}

export function restingComposer(client,screen) {
  const text=stripVTControlCharacters(screen||'');
  if (offersInterrupt(client,text) || offersTerminalStop(text,client)) return 'busy';
  return editorState(client,screen);
}
export function restingPrompt(client,screen) {
  return ['empty','retry'].includes(restingComposer(client,screen));
}
/** 窗口状态本身说不行的那几条（不是输入框认不准）。 */
export const UNSETTLED=new Set(['窗口状态无法核实','客户端尚未就绪','窗口状态尚未稳定']);
export function inspectEditor(agent,read=visibleScreen,requireEmpty=true) {
  let blocker=editorBlocker(agent,'empty');
  // 空闲压缩过的窗口编号对不上，会一直卡在「状态尚未稳定」：有会话记录为证才补上编号，再判一次
  if (blocker==='窗口状态尚未稳定') { agent=withIdleCompaction(agent); blocker=editorBlocker(agent,'empty'); }
  if (blocker || (!requireEmpty && agent.interactive_ready===true)) return {blocker};
  const composer=restingComposer(agent.agent,readComposer(agent.agent,agent.pane_id,read));
  return {composer,blocker:editorBlocker(agent,composer)};
}
/**
 * 这句话现在投进去收不收得到，看的是输入框，不是窗口闲不闲。收得到返回 null，否则返回原因：
 *   draft 用户在打字；approval 在等选择或审批；working 在干活、投了收不到；unsettled 窗口状态没稳定；unreadable 输入框认不准
 * 没声明忙时能力的客户端，只有主线已结束、还在等子代理时才按空闲输入框判断。
 */
export function inputBlocker(agent,read=visibleScreen,ended=()=>false) {
  const own=agentOf(agent?.agent).window, queues=own?.queueLogged || own?.pushKeys?.length || own?.busySteers;
  if (agent?.agent_status==='blocked') return 'approval';
  if (agent?.agent_status!=='working') {
    const {blocker}=inspectEditor(agent,read,true);
    if (!blocker) return null;
    if (blocker==='输入框有草稿') return 'draft';
    // 输入框没问题、是窗口状态本身说不行：分开报，别让人往输入框上查
    if (UNSETTLED.has(blocker)) return 'unsettled';
    // 状态刚翻过来、屏幕还在生成：能排队的照样能排队，往下看输入框
    if (!queues || blocker!=='客户端正在执行或等待交互') return 'unreadable';
  }
  if (!queues && !ended()) return 'working';
  const screen=readComposer(agent.agent,agent.pane_id,read);
  let composer=queues ? own.composer.whileBusy(screen) : restingComposer(agent.agent,screen);
  if (composer==='working') {
    if (!ended()) return 'working';
    composer=restingComposer(agent.agent,screen);
  }
  if (['empty','retry'].includes(composer)) return null;
  return composer==='draft' ? 'draft' : composer!=='busy' ? 'unreadable' : queues ? 'approval' : 'working';
}
export function idleEditor(agent,read=visibleScreen,requireEmpty=false) {
  return !inspectEditor(agent,read,requireEmpty).blocker;
}

