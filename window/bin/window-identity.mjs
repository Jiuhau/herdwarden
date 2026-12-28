// Herdr identity shared by dispatch, the title command, and (after rollout) reminder hooks.
// Labels and names are display data. Only the live pane/session + dispatch registration can grant a role.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { accountsOf, accountHome, canonicalClient, clients, sessionFiles } from './agents-registry.mjs';
import { agentOf, sessionsInEnv } from '../../src/agents/index.mjs';
import { realHerdr } from './herdr-real.mjs';
import { HANDOFFS } from '../lib/settings.mjs';

export const HANDOFF_ROOT = HANDOFFS;
const ID_ROOT = path.join(HANDOFF_ROOT, '.dispatch-identity');
const panePattern = /^w[0-9a-z]+:p[0-9a-z]+$/i;
const sessionPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const sources = new Map(clients().filter((c) => c.capabilities.herdrSource).map((c) => [c.id, c.capabilities.herdrSource]));
const samePath = (a, b) => Boolean(a && b) &&
  path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

export function herdrCall(env, ...args) {
  const real = realHerdr(env, 'herdr');
  const r = spawnSync(real.bin, args, {
    env: real.env, encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  if (r.status !== 0) {
    // 原因单独挂在 herdr 上：e.code 和提示文字别处在认，不动它们。
    let code;
    try { code = JSON.parse(r.stderr?.trim() || r.stdout?.trim())?.error?.code; } catch { /* 不是结构化的回复 */ }
    throw Object.assign(new Error('Herdr ' + args.slice(0, 2).join(' ') + ' failed'),
      { herdr: { timeout: r.error?.code === 'ETIMEDOUT', exit: r.status, ...(typeof code === 'string' && { code }) } });
  }
  // pane read 默认输出纯文本，agent prompt 也可能只有空回执。改名是否完成另看原生记录。
  try { return JSON.parse(r.stdout); } catch (error) {
    if (args[0] === 'pane' && args[1] === 'read' || args[0] === 'agent' && args[1] === 'prompt') return r.stdout;
    throw error;
  }
}

// 其他客户端的路径不能当编号。能核验路径的适配器还要检查账号、同号文件和原生记录头。
export function reportedSessionId(pane) {
  const session = pane?.agent_session;
  if (!session) return null;
  const client = canonicalClient(pane.agent);
  if (canonicalClient(session.agent) !== client || !sources.has(client) || session.source !== sources.get(client)) return null;
  try {
    const resolve = agentOf(client).window?.resolveSession;
    const id = resolve ? resolve(session, accountsOf(client).map(a => accountHome(a)), (home, id) => sessionFiles(client, home, id), pane.cwd)
      : session.kind === 'id' && session.value;
    return typeof id === 'string' && sessionPattern.test(id) ? id : null;
  } catch { return null; }
}

export function paneIdentity(pane) {
  if (!panePattern.test(pane?.pane_id) || !pane.tab_id || !pane.workspace_id || !pane.terminal_id) return null;
  const client = canonicalClient(pane.agent);
  const sessionId = reportedSessionId(pane);
  return { paneId: pane.pane_id, tabId: pane.tab_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id,
    client: client || null, sessionId };
}

export function getHerdrPane(paneId, { env = process.env, herdr = (...args) => herdrCall(env, ...args) } = {}) {
  if (!panePattern.test(paneId || '')) return null;
  try {
    const identity = paneIdentity(herdr('pane', 'get', paneId)?.result?.pane);
    return identity?.paneId === paneId ? identity : null;
  } catch { return null; }
}

// A pane can move tabs; neither tab labels nor agent titles are part of session identity.
// Herdr assigns new terminal IDs when its server restarts and resumes each agent session in the
// same pane, so pane + workspace + native session ID is the identity; the terminal ID is not.
export function sameWindow(a, b) {
  return Boolean(panePattern.test(a?.paneId || '') && a?.terminalId && a.workspaceId &&
    sources.has(a.client) && sessionPattern.test(a.sessionId || '') && b &&
    a.paneId === b.paneId && a.workspaceId === b.workspaceId &&
    a.client === b.client && a.sessionId === b.sessionId);
}

// Use only for checks made moments apart before typing into a pane: a new terminal there means
// the agent process just restarted, so wait instead of sending input.
export function sameTerminal(a, b) {
  return sameWindow(a, b) && a.terminalId === b.terminalId;
}

export const localSessionEvidence = sessionsInEnv;

function recordPath(paneId, root) {
  if (!panePattern.test(paneId || '')) throw new Error('无效 Herdr 面板 ID');
  return path.join(root, encodeURIComponent(paneId) + '.json');
}
export function readWindowRegistration(paneId, { root = ID_ROOT } = {}) {
  try {
    const value = JSON.parse(fs.readFileSync(recordPath(paneId, root), 'utf8'));
    return value?.version === 1 && ['main', 'child'].includes(value.role) ? value : null;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
/** 所有登记和登记时间，定期清理用。读不懂的跳过。 */
export function listWindowRegistrations({ root = ID_ROOT } = {}) {
  let names;
  try { names = fs.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter((name) => name.endsWith('.json')).flatMap((name) => {
    try {
      const paneId = decodeURIComponent(name.slice(0, -5)), record = readWindowRegistration(paneId, { root });
      return record?.window?.paneId === paneId ? [{ ...record, at: fs.statSync(path.join(root, name)).mtimeMs }] : [];
    } catch { return []; }
  });
}
/** 清掉一份登记。删前重读：这个面板号已经登记给别的会话了就不动，返回 false。 */
export function removeWindowRegistration(record, { root = ID_ROOT } = {}) {
  const { paneId, sessionId } = record.window, current = readWindowRegistration(paneId, { root });
  if (!current || current.window?.sessionId !== sessionId) return false;
  fs.rmSync(recordPath(paneId, root), { force: true });
  return true;
}
export function writeWindowRegistration({ role, window, parent, task, token, root = ID_ROOT, exclusive = false }) {
  if (!['main', 'child'].includes(role) || !sameWindow(window, window) ||
      (role === 'child' && (!sameWindow(parent, parent) || sameWindow(parent, window) || !task || !token))) {
    throw new Error('拒绝登记未绑定会话的派活身份');
  }
  const file = recordPath(window.paneId, root);
  const tmp = file + '.' + randomUUID() + '.tmp';
  const result = { version: 1, role, window, ...(role === 'child' ? { parent, task, token } : {}) };
  fs.mkdirSync(root, { recursive: true });
  try {
    fs.writeFileSync(tmp, JSON.stringify(result) + '\n', { encoding: 'utf8', flag: 'wx' });
    if (!exclusive) fs.renameSync(tmp, file);
    else {
      try { fs.linkSync(tmp, file); }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const current = readWindowRegistration(window.paneId, { root });
        if (role !== 'child' || current?.role !== role || !sameWindow(current.window, window) ||
            !sameWindow(current.parent, parent) || !samePath(current.task, task) || current.token !== token) {
          throw Error('新子窗面板已有其他登记，未覆盖');
        }
      }
    }
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
  return result;
}

export function identifyWindow({
  env = process.env, client, sessionId, herdr = (...args) => herdrCall(env, ...args),
  readRegistration = readWindowRegistration,
} = {}) {
  const marker = env.DISPATCH_ROLE || '';
  const base = { herdr: env.HERDR_ENV === '1', role: 'unknown', verified: false, canDispatch: false,
    paneId: null, tabId: null, workspaceId: null, terminalId: null, client: null, sessionId: null,
    parent: null, task: null, registration: null };
  // 后台任务没有窗口，也不能再派活。放在最前面，继承到窗口变量也不冒充那个窗口。
  if (env.AGENT_TASK_ID) return { ...base, herdr: false, role: 'background', reason: 'background-task' };
  const evidence = localSessionEvidence(env);
  if (client && sessionId) evidence.push([canonicalClient(client), sessionId]);
  const unique = [...new Map(evidence.map((v) => [JSON.stringify(v), v])).values()];
  if (unique.length > 1) return { ...base, reason: 'conflicting-session-environment' };
  if (!base.herdr) {
    if (env.HERDR_PANE_ID || env.HERDR_WORKSPACE_ID || env.HERDR_TAB_ID) return { ...base, reason: 'incomplete-herdr-environment' };
    const [nativeClient, nativeId] = unique[0] || [];
    return { ...base, role: 'ordinary', client: nativeClient || canonicalClient(client) || null,
      sessionId: sessionPattern.test(nativeId || '') ? nativeId : null, reason: 'outside-herdr' };
  }
  if (!panePattern.test(env.HERDR_PANE_ID || '') || !env.HERDR_WORKSPACE_ID) return { ...base, reason: 'incomplete-herdr-environment' };
  let identity, raw;
  try { raw = herdr('pane', 'current')?.result?.pane; identity = paneIdentity(raw); }
  catch { return { ...base, reason: 'herdr-unreachable' }; }
  if (!identity || identity.paneId !== env.HERDR_PANE_ID || identity.workspaceId !== env.HERDR_WORKSPACE_ID) {
    return { ...base, reason: 'herdr-pane-mismatch' };
  }
  // HERDR_TAB_ID is fixed at launch and can become stale after a pane move. Use the live tab.
  const pane = { ...base, ...identity };
  if (!identity.sessionId) return { ...pane, reason: 'herdr-session-missing' };
  const [expectedClient, expectedId] = unique[0] || [];
  if (agentOf(identity.client).window?.callerMatches?.(raw.agent_session, env) === false ||
      !expectedId || expectedId !== identity.sessionId || expectedClient !== identity.client ||
      (client && canonicalClient(client) !== identity.client)) {
    return { ...pane, reason: expectedId ? 'herdr-session-mismatch' : 'caller-session-missing' };
  }
  const verified = { ...pane, verified: true };
  let registration;
  try { registration = readRegistration(identity.paneId); }
  catch { return { ...verified, reason: 'dispatch-registration-unreadable' }; }
  if (registration && sameWindow(identity, registration.window)) {
    if (registration.role === 'child') {
      // Even scrubbed or dirty env must not allow a registered child to dispatch more work.
      const linked = marker === 'child' && env.DISPATCH_TOKEN && env.DISPATCH_TOKEN === registration.token &&
        env.DISPATCH_MAIN_PANE === registration.parent?.paneId && samePath(env.AI_POOL_TASK, registration.task);
      // A Herdr server restart relaunches the agent with a plain resume command, dropping every dispatch
      // variable. With none present, the registration (same pane and native session) alone binds the route.
      const resumed = !marker && !env.DISPATCH_TOKEN && !env.DISPATCH_MAIN_PANE && !env.AI_POOL_TASK;
      if (!linked && !resumed) return { ...verified, role: 'child', reason: 'dispatch-child-route-mismatch' };
      const liveParent = getHerdrPane(registration.parent.paneId, { env, herdr });
      const parent = sameWindow(liveParent, registration.parent) ? { ...registration.parent, tabId: liveParent.tabId } : null;
      return { ...verified, role: 'child', parent, task: registration.task, registration,
        reason: parent ? 'registered-child' : 'registered-child-parent-unverified' };
    }
    if (registration.role === 'main' && marker !== 'child') {
      return { ...verified, role: 'main', canDispatch: true, registration, reason: 'registered-main' };
    }
  }
  // 带着子窗标记却没有对得上的登记：开窗还没走完，或标记是从别的会话继承来的
  if (marker === 'child') return { ...verified, role: 'ordinary', reason: 'unverified-child-marker' };
  if (env.DISPATCH_TOKEN || env.DISPATCH_MAIN_PANE || (marker && marker !== 'main')) {
    return { ...verified, role: 'ordinary', reason: 'inherited-dispatch-environment' };
  }
  return { ...verified, role: 'ordinary', canDispatch: true, reason: 'no-dispatch-registration' };
}

