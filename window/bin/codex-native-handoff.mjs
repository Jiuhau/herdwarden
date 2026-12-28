// Native evidence for Codex handoff when Herdr misses a lifecycle transition.
// Never promote an unknown pane from a caption, a timeout, or a prompt echo.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { captureCursor, userTurnText } from './dispatch-native-evidence.mjs';
import { emptyCodexComposer, offersInterrupt, offersTerminalStop } from './dispatch-readiness.mjs';
import { getHerdrPane, paneIdentity, sameTerminal } from './window-identity.mjs';
import { pathToFileURL } from 'node:url';
import { foregroundClient, windowsProcessTree } from '../core/processes.mjs';
import { programInput } from '../core/program-text.mjs';
import { SETTINGS } from '../lib/settings.mjs';

const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
const normalize = text => String(text ?? '').replaceAll('\r\n', '\n');

function records(cursor, offset) {
  if (!cursor || offset < 0) return null;
  let fd;
  try {
    fd = fs.openSync(cursor.file, 'r');
    const before = fs.fstatSync(fd, { bigint: true });
    const size = Number(before.size);
    if (`${before.dev}/${before.ino}` !== cursor.identity || size < cursor.offset ||
        size <= offset || size - offset > MAX_EVIDENCE_BYTES) return null;
    const bytes = Buffer.alloc(size - offset);
    if (fs.readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) return null;
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || bytes[bytes.length - 1] !== 10) return null;
    return bytes.toString('utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function nativeCodexStartupEvidence(window, prompt, { env = process.env, cursor = captureCursor(window, env) } = {}) {
  if (window?.client !== 'codex' || !window.sessionId) return null;
  const rows = records(cursor, 0);
  if (!rows) return null;
  let root = null, startedAt = null, matched = false, complete = false;
  for (const row of rows) {
    const payload = row.payload || {};
    if (row.type === 'session_meta' && payload.id && payload.id !== window.sessionId) return null;
    if (row.type === 'event_msg' && payload.type === 'task_started') {
      if (!payload.turn_id || (payload.root_turn_id && payload.root_turn_id !== payload.turn_id)) continue;
      root = payload.turn_id;
      startedAt = Date.parse(row.timestamp);
      matched = complete = false;
    }
    const input = userTurnText('codex', row);
    if (input && root) {
      if (normalize(input) === normalize(prompt)) matched = true;
      else if (matched) matched = complete = false;
    }
    if (row.type === 'event_msg' && payload.turn_id === root) {
      if (payload.type === 'turn_aborted') complete = false;
      if (payload.type === 'task_complete') {
        complete = matched && !payload.error && (!payload.root_turn_id || payload.root_turn_id === root) &&
          typeof payload.last_agent_message === 'string' && Boolean(payload.last_agent_message.trim());
      }
    }
  }
  return matched && complete ? { turnId: root, startedAt } : null;
}

export const nativeCodexStartupComplete = (window, prompt, options) => Boolean(nativeCodexStartupEvidence(window, prompt, options));

export function hasExactCodexInput(cursor, prompt) {
  const rows = records(cursor, cursor?.offset ?? -1);
  return Boolean(rows?.some(row => normalize(userTurnText('codex', row)) === normalize(prompt)));
}

const normalizePath = value => String(value || '').replaceAll('\\', '/').toLowerCase();
// 共享 app-server 的桥接是可选的外部组件，位置在 window.json 的 codexShared；没配就认不出、也不走这条路
const SHARED_WRAPPER = SETTINGS.codexShared && normalizePath(SETTINGS.codexShared.wrapper);

// Old launchers have sibling app-server and TUI processes. New Windows
// launchers keep only the TUI under the wrapper; the registered server was
// started by a short-lived helper. Both need the actual live process pair.
export function sharedCodexProcessIdentity({ window, cwd, shellPid, record, processes, displayTcp }) {
  if (!Number.isSafeInteger(shellPid) || shellPid <= 0 || record?.paneId !== window.paneId ||
      !cwd || normalizePath(record.cwd) !== normalizePath(cwd) || !Number.isSafeInteger(record.serverPid) || record.serverPid <= 0 ||
      !/^ws:\/\/127\.0\.0\.1:\d{1,5}$/.test(record.endpoint || '')) return null;
  const children = processes.filter(p => p.ParentProcessId === shellPid && !/^conhost(?:\.exe)?$/i.test(p.Name));
  if (children.length !== 1) return null;
  const wrapper = children[0];
  if (!/^node(?:\.exe)?$/i.test(wrapper.Name) || (record.wrapperPid != null && record.wrapperPid !== wrapper.ProcessId)) return null;
  const siblings = processes.filter(p => p.ParentProcessId === wrapper.ProcessId && !/^conhost(?:\.exe)?$/i.test(p.Name));
  const server = processes.find(p => p.ProcessId === record.serverPid && /^codex(?:\.exe)?$/i.test(p.Name));
  const tui = siblings.find(p => p.ProcessId !== record.serverPid && /^codex(?:\.exe)?$/i.test(p.Name));
  if (!server || !tui) return null;
  const detached = server.ParentProcessId !== wrapper.ProcessId;
  if (detached ? siblings.length !== 1 || record.wrapperPid !== wrapper.ProcessId : siblings.length !== 2) return null;
  const registeredTime = Date.parse(record.serverStartTime), processTime = Date.parse(server.CreationDate);
  if (!Number.isFinite(registeredTime) || !Number.isFinite(processTime) || Math.abs(registeredTime - processTime) > 1000) return null;
  const wrapperTime = Date.parse(wrapper.CreationDate), tuiTime = Date.parse(tui.CreationDate);
  if (!Number.isFinite(wrapperTime) || !Number.isFinite(tuiTime) || wrapperTime > processTime || processTime > tuiTime) return null;
  // Compare the non-secret endpoint to both native commands; no token is used or logged.
  const args = p => String(p.CommandLine || '').replaceAll('"', '').split(/\s+/);
  const serverArgs = args(server), tuiArgs = args(tui);
  const commands = [[wrapper,Boolean(SHARED_WRAPPER) && normalizePath(wrapper.CommandLine).includes(SHARED_WRAPPER)],
    [server,serverArgs.includes('app-server') && serverArgs.includes('--listen') && serverArgs[serverArgs.indexOf('--listen') + 1] === record.endpoint],
    [tui,tuiArgs.includes('--remote') && tuiArgs[tuiArgs.indexOf('--remote') + 1] === record.endpoint && !tuiArgs.includes('app-server')]];
  if (commands.some(([process, matches]) => process.CommandLine && !matches)) return null;
  if (commands.some(([process]) => !process.CommandLine)) {
    // A medium-integrity display cannot read elevated command lines. Require
    // the actual reciprocal TUI/server TCP connection and listening PID in
    // addition to process ancestry, server creation time and endpoint token.
    // This path is never used for caller identity or interactive control.
    if (!sharedCodexTcpPair(displayTcp, record.endpoint, server.ProcessId, tui.ProcessId)) return null;
  }
  return { serverPid: server.ProcessId, tuiPid: tui.ProcessId, wrapperPid: wrapper.ProcessId, detached };
}

function sharedCodexTcpPair(output, endpoint, serverPid, tuiPid) {
  if (typeof output !== 'string') return false;
  const address = endpoint.slice('ws://'.length);
  const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(row => row.length === 5 && row[0] === 'TCP');
  const listening = rows.some(([,local,,state,pid]) => local === address && state === 'LISTENING' && Number(pid) === serverPid);
  const clients = rows.filter(([,local,remote,state,pid]) => /^127\.0\.0\.1:\d+$/.test(local) && remote === address && state === 'ESTABLISHED' && Number(pid) === tuiPid);
  return listening && clients.length === 1 && rows.some(([,local,remote,state,pid]) => local === address && remote === clients[0][1] && state === 'ESTABLISHED' && Number(pid) === serverPid);
}

export const sharedCodexTuiMatches = options => Boolean(sharedCodexProcessIdentity(options));

function sharedCodexTuiQuery(window, processes, env) {
  const shared = SETTINGS.codexShared;
  if (!shared || process.platform !== 'win32' || !Number.isSafeInteger(processes?.shell_pid)) return null;
  const dir = (shared.endpointsEnv && env[shared.endpointsEnv]) || shared.endpoints;
  const record = JSON.parse(fs.readFileSync(path.join(dir, window.paneId.replace(/[^A-Za-z0-9._-]/g, '_') + '.json'), 'utf8'));
  if (!Number.isSafeInteger(record.serverPid) || record.serverPid <= 0) return null;
  const ps = '$ErrorActionPreference="Stop"; $n=[int]$env:CODEX_HANDOFF_SHELL_PID; $server=[int]$env:CODEX_HANDOFF_SERVER_PID; '+
    '$children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$n"); '+
    '$all=@($children); foreach($p in $children){$all+=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.ProcessId)")}; '+
    'if(-not ($all | Where-Object ProcessId -eq $server)){$all+=@(Get-CimInstance Win32_Process -Filter "ProcessId=$server")}; '+
    'ConvertTo-Json -InputObject @($all | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n="CreationDate";e={$_.CreationDate.ToUniversalTime().ToString("o")}}) -Compress';
  return { record, args: ['-NoProfile','-Command',ps], options: { encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: { ...env, CODEX_HANDOFF_SHELL_PID: String(processes.shell_pid), CODEX_HANDOFF_SERVER_PID: String(record.serverPid) } } };
}

function sharedCodexTuiProof(window, pane, processes, record, stdout, displayTcp) {
  const rows = JSON.parse(stdout);
  const identity = Array.isArray(rows) && sharedCodexProcessIdentity({ window, cwd: pane.cwd, shellPid: processes.shell_pid, record, processes: rows, displayTcp });
  return identity ? { record, identity } : null;
}

function sharedCodexTuiReady(window, pane, processes, env) {
  try {
    if (!processes?.foreground_processes?.length) return null;
    const query = sharedCodexTuiQuery(window, processes, env);
    if (!query) return null;
    const result = spawnSync('powershell', query.args, query.options);
    const proof = result.status === 0 && sharedCodexTuiProof(window, pane, processes, query.record, result.stdout);
    return proof && processes.foreground_processes.every(p =>
      [processes.shell_pid, proof.identity.serverPid, proof.identity.tuiPid, proof.identity.wrapperPid].includes(p.pid)) ? proof : null;
  } catch { return false; }
}

export function verifiedSharedCodexProcess({ pane, processInfo, env = process.env }) {
  if (pane?.agent !== 'codex' || pane.agent_session?.agent !== 'codex' || pane.agent_session?.kind !== 'id' ||
      pane.agent_session?.source !== 'herdr:codex' || !pane.agent_session?.value ||
      pane.pane_id !== processInfo?.pane_id) return null;
  return sharedCodexTuiReady({ paneId: pane.pane_id }, pane, processInfo, env)?.identity || null;
}

async function connectClient(record) {
  if (!SETTINGS.codexShared) throw Error('没有配置 Codex 共享 app-server 的桥接（window.json 的 codexShared）');
  const { CodexAppServerClient } = await import(pathToFileURL(SETTINGS.codexShared.client).href);
  return new CodexAppServerClient(record.endpoint, record.token);
}

// thread/read can also open archived history. Only consider threads actually
// loaded on this endpoint, and never attribute concurrent turns to one caller.
export async function loadedCodexThread(rpc, id, status, { onFailure = () => {} } = {}) {
  const ids = await loadedCodexIds(rpc, id);
  if (!ids) { onFailure('loaded-list-unverified'); return null; }
  let current;
  for (const threadId of ids) {
    const { thread } = await rpc.request('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId) { onFailure('loaded-thread-unverified'); return null; }
    if (thread.status?.type !== (threadId === id ? status : 'idle')) {
      onFailure(threadId !== id && thread.status?.type === 'active' ? 'concurrent-active-threads' : 'loaded-thread-state-unverified');
      return null;
    }
    if (threadId === id) current = thread;
  }
  return current;
}

async function loadedCodexIds(rpc, id, timeout) {
  const list = await rpc.request('thread/loaded/list', {}, timeout);
  return !list.nextCursor && Array.isArray(list.data) && list.data.length <= 32 && list.data.includes(id) ? list.data : null;
}

// A read-only display can distinguish loaded sessions even when other threads
// on the same app-server are active. Caller and handoff checks above still
// require the other loaded threads to be idle.
function displayThreadStatus(thread, id) {
  if (thread?.id !== id) return 'unknown';
  const status = thread.status;
  if (status?.type === 'idle') return 'idle';
  if (status?.type !== 'active' || !Array.isArray(status.activeFlags)) return 'unknown';
  if (status.activeFlags.some(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')) return 'blocked';
  return status.activeFlags.length === 0 ? 'working' : 'unknown';
}

export async function loadedCodexDisplayStatus(rpc, id, { requestTimeout = 2000 } = {}) {
  const loaded = await rpc.request('thread/loaded/list', {}, requestTimeout);
  if (!Array.isArray(loaded?.data) || !loaded.data.includes(id)) return 'unknown';
  try {
    const { thread } = await rpc.request('thread/read', { threadId: id, includeTurns: false }, requestTimeout);
    if (thread?.id && thread.id !== id) return 'unknown';
    const status = displayThreadStatus(thread, id);
    if (status !== 'unknown') return status;
  } catch { /* The indexed read below avoids waiting on a busy rollout. */ }
  // This read is scoped to the already-proven loaded native ID. It uses the
  // app-server's status flags, including approval/user input, even while the
  // rollout is busy or a new turn has not finished writing its history.
  const listed = await rpc.request('thread/list', { includedThreadIds: [id], useStateDbOnly: true }, requestTimeout);
  return listed?.data?.length === 1 ? displayThreadStatus(listed.data[0], id) : 'unknown';
}

export async function sharedCodexCaller({ pane, processInfo, env = process.env, onFailure = () => {} }) {
  if (pane.agent_session?.source !== 'herdr:codex' || pane.pane_id !== processInfo.pane_id) { onFailure('pane-identity-unverified'); return null; }
  const proof = sharedCodexTuiReady({paneId: pane.pane_id}, pane, processInfo, env);
  if (!proof) { onFailure('shared-process-unverified'); return null; }
  const rpc = await connectClient(proof.record);
  try {
    await rpc.connect();
    await rpc.initialize();
    const thread = await loadedCodexThread(rpc, pane.agent_session.value, 'active',{onFailure});
    return thread ? { ...proof.identity, sessionId: thread.id } : null;
  } finally { rpc.close(); }
}

function sharedEndpointContext(window, herdr) {
  const before = getHerdrPane(window.paneId, { herdr });
  if (!sameTerminal(window, before) || before.tabId !== window.tabId) return null;
  const pane = herdr('pane', 'get', window.paneId)?.result?.pane;
  const processes = herdr('pane', 'process-info', '--pane', window.paneId)?.result?.process_info;
  if (processes?.pane_id !== window.paneId || pane?.pane_id !== window.paneId || pane.terminal_id !== window.terminalId) return null;
  return { pane, processes };
}

export function verifiedSharedCodexEndpoint(window, { herdr, env = process.env }) {
  const context = sharedEndpointContext(window, herdr);
  if (!context) return null;
  const { pane, processes } = context;
  const record = sharedCodexTuiReady(window, pane, processes, env);
  const after = getHerdrPane(window.paneId, { herdr });
  return record && sameTerminal(window, after) && after.tabId === window.tabId ? record.record : null;
}

// 仅给一次窗口清单使用。Promise.all 同步提交各窗的 PID，下一微任务
// 合并查外壳的直接子进程、登记的服务和启动器的子进程。失败重试也合批。
export function displayEndpointBatch(run = promisify(execFile)) {
  let batch, tcp;
  function runProcesses(program, _args, options) {
    if (!batch) {
      const filters = new Set();
      const result = Promise.resolve().then(() => {
        batch = undefined;
        const script = '$ErrorActionPreference="Stop"; ' +
          '$rows=@(Get-CimInstance Win32_Process -Filter "' + [...filters].join(' OR ') + '"); ' +
          '$parents=@($rows | Where-Object Name -Match "^node([.]exe)?$" | ForEach-Object {"ParentProcessId=$($_.ProcessId)"}); ' +
          'if($parents.Count){$rows+=@(Get-CimInstance Win32_Process -Filter ($parents -join " OR "))}; ' +
          'ConvertTo-Json -InputObject @($rows | Sort-Object ProcessId -Unique | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n="CreationDate";e={$_.CreationDate.ToUniversalTime().ToString("o")}}) -Compress';
        return run(program, ['-NoProfile','-Command',script], options);
      });
      batch = {filters, result};
    }
    // PID 均由 sharedCodexTuiQuery 校验并转为十进制。
    batch.filters.add('ParentProcessId=' + options.env.CODEX_HANDOFF_SHELL_PID);
    batch.filters.add('ProcessId=' + options.env.CODEX_HANDOFF_SERVER_PID);
    return batch.result;
  }
  const runTcp = (...args) => tcp ??= run(...args);
  return (window, options) => verifiedSharedCodexDisplayEndpoint(window, {...options, runProcesses, runTcp});
}

export async function verifiedSharedCodexDisplayEndpoint(window, { herdr, env = process.env, runProcesses = promisify(execFile), runTcp = promisify(execFile) }) {
  const context = sharedEndpointContext(window, herdr);
  if (!context || !sameTerminal(window, paneIdentity(context.pane))) return null;
  const { pane, processes } = context;
  const query = sharedCodexTuiQuery(window, processes, env);
  if (!query) return null;
  // Foreground classification is only required for interactive control. A
  // running tool may temporarily own the foreground (or Herdr may omit it).
  // The exact shell, launcher, sibling server and remote TUI must still match.
  let result;
  try {
    result = await runProcesses('powershell', query.args, { ...query.options, timeout: 5000 });
  } catch {
    // Windows process inventory can briefly stall under load. Retry the same
    // exact proof, with the terminal identity still checked afterwards.
    result = await runProcesses('powershell', query.args, { ...query.options, timeout: 3000 });
  }
  let proof = sharedCodexTuiProof(window, pane, processes, query.record, result.stdout);
  if (!proof && JSON.parse(result.stdout).some(p=>!p.CommandLine)) {
    const tcp = await runTcp('netstat.exe',['-ano','-p','tcp'],{encoding:'utf8',windowsHide:true,timeout:3000});
    proof = sharedCodexTuiProof(window, pane, processes, query.record, result.stdout, tcp.stdout);
  }
  const after = getHerdrPane(window.paneId, { herdr });
  return proof && sameTerminal(window, after) && after.tabId === window.tabId ? proof.record : null;
}

// Display only: never use this to authorize input, stopping or closing panes.
export async function codexDisplayStatus(agent, { herdr, env = process.env,
  endpointFor = verifiedSharedCodexDisplayEndpoint, createClient = connectClient, wait = delay } = {}) {
  if (agent?.agent_status !== 'unknown') return agent?.agent_status;
  const window = paneIdentity(agent);
  if (window?.client !== 'codex' || !window.sessionId) return 'unknown';
  try {
    const record = await endpointFor(window, { herdr, env });
    if (!record || typeof record.token !== 'string' || !record.token) return 'unknown';
    // Bound retries to display latency. A newly starting or busy thread can
    // briefly fail a read; establish a fresh RPC connection before retrying.
    const deadline = Date.now() + 7000;
    for (let attempt = 0; attempt < 2 && Date.now() < deadline; attempt++) {
      let rpc;
      try {
        rpc = await createClient(record);
        await rpc.connect(Math.max(1, Math.min(2000, deadline - Date.now())));
        const timeout = new AbortController();
        try {
          const ms = Math.max(1, Math.min(2000, deadline - Date.now()));
          await Promise.race([rpc.initialize(), delay(ms, undefined, { signal: timeout.signal }).then(() => { throw Error('native status initialization timed out'); })]);
        } finally { timeout.abort(); }
        const status = await loadedCodexDisplayStatus(rpc, window.sessionId, { requestTimeout: Math.max(1, Math.min(2000, Math.floor((deadline - Date.now()) / 3))) });
        const after = getHerdrPane(window.paneId, { herdr });
        if (!sameTerminal(window, after) || after.tabId !== window.tabId) return 'unknown';
        if (status !== 'unknown') return status;
      } catch { /* Retry a transient native read, never infer a state. */ }
      finally { rpc?.close(); }
      if (attempt === 0) {
        const after = getHerdrPane(window.paneId, { herdr });
        if (!sameTerminal(window, after) || after.tabId !== window.tabId) return 'unknown';
        await wait(150);
      }
    }
  } catch { return 'unknown'; }
  return 'unknown';
}

// allowFocused：刚等用户点过启动提示时焦点还在续窗上，仍要求输入框为空。
export function verifiedCodexComposer(window, { herdr, expectedPrompt, env = process.env, onFailure = () => {}, allowFocused = false }) {
  const refuse = reason => { onFailure(reason); return false; };
  // Startup must have ended its exact naming-only turn in the bound native log.
  if (!nativeCodexStartupComplete(window, expectedPrompt, { env })) return refuse('尚未核到原生命名轮完整结束');
  const before = getHerdrPane(window.paneId, { herdr });
  if (!sameTerminal(window, before) || before.tabId !== window.tabId) return refuse('续窗身份或终端已变化');
  const agent = herdr('agent', 'get', window.paneId)?.result?.agent;
  if (!agent || !['unknown', 'idle', 'done'].includes(agent.agent_status) || (!allowFocused && agent.focused !== false)) return refuse('续窗当前忙、被聚焦或状态不允许投递');
  // Verify the native interactive process rather than the shared app-server
  // that Herdr can mistakenly classify as a background Codex job.
  const processes = herdr('pane', 'process-info', '--pane', window.paneId)?.result?.process_info;
  const pane = herdr('pane', 'get', window.paneId)?.result?.pane;
  if (processes?.pane_id !== window.paneId || pane?.pane_id !== window.paneId || pane.terminal_id !== window.terminalId)
    return refuse('续窗面板或终端与前台进程信息不一致');
  let direct;
  try {
    direct = foregroundClient(processes, windowsProcessTree([processes.shell_pid]), window.client);
  } catch {
    return refuse('读取续窗进程树失败');
  }
  if (direct.ambiguous) return refuse(direct.reason);
  if (!direct.proc && !sharedCodexTuiReady(window, pane, processes, env))
    return refuse(`${direct.reason}，共享 TUI 归属也未核实`);
  const output = herdr('pane', 'read', window.paneId, '--source', 'visible', '--lines', '20');
  const text = typeof output === 'string' ? output : output?.result?.read?.text;
  if (!emptyCodexComposer(text) || offersInterrupt('codex', text) || offersTerminalStop(text)) return refuse('续窗未显示空闲输入框或仍有后台任务');
  const footer = String(text).trimEnd().split(/\r?\n/).slice(-8).join('\n');
  if (/(?:approval required|do you trust|would you like to run|press enter to confirm|需要审批|是否信任|请选择是否允许)/i.test(footer)) return refuse('续窗有待确认提示');
  const after = getHerdrPane(window.paneId, { herdr });
  return sameTerminal(window, after) && after.tabId === window.tabId && nativeCodexStartupComplete(window, expectedPrompt, { env })
    ? true : refuse('输入框核验后原生会话已变化');
}

// Shared Codex deliberately exposes a native per-pane app-server for its
// interactive TUI and phone client. Submit to the same loaded idle thread;
// do not use Herdr's misidentified background process, type raw keys, or
// change permissions, model, routing, or approval settings.
export async function submitSharedCodexHandoff(window, startupPrompt, prompt, {
  herdr, env = process.env, check = () => {},
  ready = verifiedCodexComposer, endpointFor = verifiedSharedCodexEndpoint,
  cursorFor = captureCursor, receipt = hasExactCodexInput,
  createClient = connectClient, message = false, settings = {},
  wait = delay, now = Date.now,
} = {}) {
  programInput(prompt); // 没登记的话在连接之前就拦下
  check();
  let reason;
  if (!ready(window, { herdr, env, expectedPrompt: startupPrompt, onFailure: why => { reason = why; } }))
    throw Error('共享 Codex 原生输入框未就绪' + (reason ? '：' + reason : ''));
  const record = endpointFor(window, { herdr, env });
  if (!record || typeof record.token !== 'string' || !record.token) throw Error('共享 Codex 本地会话连接无法核验');
  const rpc = await createClient(record);
  let blocked = false;
  rpc.onServerRequest = () => { blocked = true; };
  const readIdle = async () => {
    const loaded = await loadedCodexThread(rpc, window.sessionId, 'idle');
    if (!loaded || blocked) throw Error('共享 Codex 正在运行或原生会话未加载');
    if (message) return loaded.updatedAt;
    const result = await rpc.request('thread/read', { threadId: window.sessionId, includeTurns: true });
    const thread = result?.thread;
    if (blocked || thread?.id !== window.sessionId || thread.status?.type !== 'idle' ||
        thread.turns?.length !== 1 || thread.turns[0].status !== 'completed' || !thread.turns[0].id) {
      throw Error('共享 Codex 正在运行、待批准或不再是原命名会话');
    }
    return thread.turns[0].id;
  };
  try {
    await rpc.connect();
    await rpc.initialize();
    const turnId = await readIdle();
    const subscribed = await rpc.request('thread/resume', { threadId: window.sessionId, excludeTurns: true });
    if (subscribed?.thread?.id !== window.sessionId) throw Error('共享 Codex 原生订阅身份不一致');
    check();
    if (!ready(window, { herdr, env, expectedPrompt: startupPrompt }) || await readIdle() !== turnId || blocked)
      throw Error('共享 Codex 交接前状态已变化');
    const cursor = cursorFor(window, env);
    if (!cursor) throw Error('共享 Codex 原生会话记录无法读取');
    let failure = null;
    try {
      await rpc.request('turn/start', { threadId: window.sessionId, ...(settings.model && {model:settings.model}), ...(settings.effort && {effort:settings.effort}), input: [{ type: 'text', text: programInput(prompt), text_elements: [] }] });
    } catch { failure = Error('共享 Codex 原生投递未确认'); }
    const deadline = now() + (failure ? 5000 : 60_000);
    for (;;) {
      check();
      if (blocked) throw Error('共享 Codex 出现待审核请求，原面板保留');
      if (receipt(cursor, prompt)) return;
      if (now() >= deadline) throw failure || Error('共享 Codex 原生会话未收到完整交接首句');
      await wait(500);
    }
  } finally { rpc.close(); }
}

// Only the fresh tool result for this exact handoff counts. A screen echo,
// a user message, previous turn, assistant quote or failed tasks call cannot ack.
export function codexHandoffReceipt(cursor, prompt, expected) {
  let received = false;
  const calls = new Set();
  for (const row of records(cursor, cursor?.offset ?? -1) || []) {
    const input = userTurnText('codex', row);
    if (input) {
      if (received) throw Error('交接核验期间出现了其他输入');
      received = normalize(input) === normalize(prompt);
      continue;
    }
    if (!received) continue;
    const p = row.payload || {};
    if (row.type === 'event_msg' && ['turn_aborted','task_complete'].includes(p.type))
      throw Error('续窗结束了本轮，未核到 agent_control/agent_tasks 交接正文');
    if (row.type !== 'response_item' || !p.call_id) continue;
    if (['custom_tool_call','function_call'].includes(p.type) &&
        /(?:agent_tasks|agent_control)__tasks/.test([p.name,p.input,p.arguments].join(' '))) calls.add(p.call_id);
    if (!calls.has(p.call_id) || !['custom_tool_call_output','function_call_output'].includes(p.type)) continue;
    const texts = Array.isArray(p.output) ? p.output.map(x => x.text) : [p.output];
    for (const text of texts) {
      let result;
      try { result = JSON.parse(text); } catch { continue; }
      if (result?.content?.[0]?.text && !result.isError) {
        try { result = JSON.parse(result.content[0].text); } catch { continue; }
      }
      const data = result?.handoff;
      if (data && Array.isArray(result.tasks) && data.from === expected.from && data.pane === expected.pane &&
          data.sessionId === expected.sessionId && data.body === expected.body) return true;
    }
  }
  return false;
}
