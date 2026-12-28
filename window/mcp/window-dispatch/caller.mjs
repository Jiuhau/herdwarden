import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { localSessionEvidence, paneIdentity, readWindowRegistration, sameWindow } from '../../bin/window-identity.mjs';
import { runtimeHerdr } from '../../hooks/dispatch-reports.mjs';
import { herdrProgram } from '../../lib/settings.mjs';
import { agentOf } from '../../../src/agents/index.mjs';

// Some stdio hosts deliberately pass only a small environment to their servers.
// Bind such a server to its own foreground process tree, never to the focused tab.
function processAncestors() {
  const script = [
    '$ErrorActionPreference="Stop"',
    '$rows=@{}',
    'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { $rows[[int]$_.ProcessId]=$_ }',
    '$n=' + process.pid,
    'for($i=0; $i -lt 64 -and $rows.ContainsKey($n); $i++){ $r=$rows[$n]; $n=[int]$r.ParentProcessId; if($rows.ContainsKey($n) -and $rows[$n].CreationDate -le $r.CreationDate){ $n } else {break} }',
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 8000 });
  if (r.status !== 0) throw Error('未能核对 MCP 所属进程。');
  return new Set(r.stdout.trim().split(/\s+/).map(Number).filter(n => n > 0));
}

export function matchAncestry(candidates, ancestors) {
  const hits = candidates.filter(({ info }) => ancestors.has(info?.shell_pid) &&
    info?.foreground_processes?.some(p => ancestors.has(p.pid)));
  return hits.length === 1 ? hits[0].window : null;
}

export function createCaller(env = process.env, deps = {}) {
  const effective = { ...env };
  effective.HERDR_BIN_PATH ||= herdrProgram(env);
  const call = deps.call || runtimeHerdr(effective);
  let pinned;
  let processVerified = false;
  function pin() {
    if (pinned) {
      const current = paneIdentity(call('pane', 'get', pinned.paneId)?.result?.pane);
      if (!sameWindow(pinned, current)) throw Error('MCP 所属会话已退出或更换，请使用当前会话的连接。');
      hydrateChild();
      return pinned;
    }
    const native = localSessionEvidence(effective);
    const inherited = effective.HERDR_PANE_ID;
    let window;
    if (inherited && native.length) {
      window = paneIdentity(call('pane', 'get', inherited)?.result?.pane);
    } else {
      const ancestors = (deps.ancestors || processAncestors)();
      const live = inherited ? [call('pane', 'get', inherited)?.result?.pane] : call('agent', 'list').result.agents;
      const options = [];
      for (const row of live) {
        const w = paneIdentity(row);
        if (!w?.sessionId) continue;
        const info = call('pane', 'process-info', '--pane', w.paneId)?.result?.process_info;
        options.push({ window: w, info });
      }
      window = matchAncestry(options, ancestors);
      processVerified = Boolean(window);
    }
    if (!window?.sessionId || (inherited && inherited !== window.paneId) ||
        (effective.HERDR_WORKSPACE_ID && effective.HERDR_WORKSPACE_ID !== window.workspaceId) ||
        native.some(([client, id]) => window.client !== client || window.sessionId !== id)) {
      throw Error('无法把本次 MCP 连接核对到唯一的 Herdr 原生会话。请在该 Herdr 窗口调用。');
    }
    Object.assign(effective, { HERDR_ENV: '1', HERDR_PANE_ID: window.paneId, HERDR_TAB_ID: window.tabId,
      HERDR_WORKSPACE_ID: window.workspaceId });
    const [sessionKey] = agentOf(window.client).sessionEnv ?? []; // 没写会话变量的只认面板
    if (sessionKey) effective[sessionKey] = window.sessionId;
    pinned = window;
    // Hosts can omit all per-tab launch markers. Reconstitute only for the
    // exact registered child, after independent native process ancestry proof.
    hydrateChild();
    return pinned;
  }
  function hydrateChild() {
    const reg = (deps.registration || readWindowRegistration)(pinned.paneId);
    if (reg?.role !== 'child' || !sameWindow(reg.window, pinned)) return;
    const route = { DISPATCH_ROLE: 'child', DISPATCH_MAIN_PANE: reg.parent.paneId, DISPATCH_TOKEN: reg.token, AI_POOL_TASK: reg.task };
    if (Object.entries(route).some(([k,v]) => effective[k] && effective[k] !== v)) throw Error('子窗身份与原登记不一致。');
    if (Object.keys(route).every(key => effective[key])) return;
    if (!processVerified) {
      const info = call('pane','process-info','--pane',pinned.paneId)?.result?.process_info;
      processVerified = Boolean(matchAncestry([{window:pinned,info}], (deps.ancestors || processAncestors)()));
      if (!processVerified) throw Error('无法核实当前 MCP 进程属于已登记的子窗。');
    }
    Object.assign(effective, route);
  }
  return { pin, env: effective };
}
