import fs from 'node:fs';
import { localSessionEvidence, paneIdentity, readWindowRegistration, sameWindow } from '../../bin/window-identity.mjs';
import { runtimeHerdr } from '../../hooks/dispatch-reports.mjs';
import { herdrProgram } from '../../lib/settings.mjs';
// Reuse native process/endpoint/loaded-thread proof; never infer from labels.
import { createIdentity } from '../../../scheduler/lib/whoami.mjs';
import { agentOf } from '../../../src/agents/index.mjs';
export function matchAncestry(candidates, ancestors) {
  const hits = candidates.filter(({info}) => ancestors.has(info?.shell_pid) && info?.foreground_processes?.some(p=>ancestors.has(p.pid)));
  return hits.length===1 ? hits[0].window : null;
}
export function createCaller(env=process.env, deps={}) {
  const effective={...env};
  effective.HERDR_BIN_PATH ||= herdrProgram(env);
  const call=deps.call || runtimeHerdr(effective);
  // Synthetic worker variables are not launch evidence for later requests.
  const native=localSessionEvidence(env);
  const identify=deps.identify || (() => createIdentity({env,ask:async(...args)=>call(...args).result})());
  let pinned;
  async function pin() {
    if(env.AGENT_TASK_ID) throw Error('无窗后台任务不能使用 Herdr 窗口协作工具；普通后台调度和收件用 agent_tasks。本任务结果直接在最后回复交给主窗，不再派活。');
    let actor;
    try { actor=await identify(); }
    catch(e) { throw Error(String(e.message || e)+'。普通后台调度和收件请用 agent_tasks；无窗后台任务直接在最后回复交给主窗。'); }
    const pane=actor.pane && call('pane','get',actor.pane)?.result?.pane;
    const own=agentOf(actor.client).window;
    const window=pane && paneIdentity(own?.resolveSession ? {...pane,cwd:null} : pane);
    if(!window?.sessionId || window.paneId!==actor.pane || actor.client!==window.client || actor.sessionId!==window.sessionId ||
      (env.HERDR_PANE_ID && env.HERDR_PANE_ID!==window.paneId) ||
      (env.HERDR_WORKSPACE_ID && env.HERDR_WORKSPACE_ID!==window.workspaceId) ||
      native.some(([client,id])=>window.client!==client || window.sessionId!==id))
      throw Error('无法把本次 MCP 连接核对到唯一的 Herdr 原生会话。独立交互窗口请重连 MCP；普通后台调度和收件请用 agent_tasks。');
    if(pinned && !sameWindow(pinned,window)) throw Error('MCP 所属会话已退出或更换，请使用当前会话的连接。');
    const reg=(deps.registration || readWindowRegistration)(window.paneId);
    if(reg?.role==='child' && sameWindow(reg.window,window)) {
      const route={DISPATCH_ROLE:'child',DISPATCH_MAIN_PANE:reg.parent.paneId,DISPATCH_TOKEN:reg.token,AI_POOL_TASK:reg.task};
      if(Object.entries(route).some(([k,v])=>effective[k] && effective[k]!==v)) throw Error('子窗身份与原登记不一致。');
      Object.assign(effective,route);
    }
    Object.assign(effective,{HERDR_ENV:'1',HERDR_PANE_ID:window.paneId,HERDR_TAB_ID:window.tabId,HERDR_WORKSPACE_ID:window.workspaceId});
    const [sessionKey]=agentOf(window.client).sessionEnv ?? []; // 没写会话变量的只认面板
    if(sessionKey) effective[sessionKey]=window.sessionId;
    if(own?.mcpSessionEnv) {
      const vars=own.mcpSessionEnv(pane.agent_session,window.sessionId,env);
      if(!vars) throw Error('无法核对 MCP 的原生会话路径。');
      Object.assign(effective,vars);
    }
    pinned=window;
    return pinned;
  }
  return {pin,env:effective};
}
