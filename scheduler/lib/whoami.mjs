// MCP 服务认出自己是哪个主窗开的。只信进程关系和 Herdr 登记的当前会话，认不准就说清原因，不猜。
// 2026-12-16 实测：Claude 会把自己的会话编号传给 MCP；Codex、Kimi、agy 不传，只有 Herdr 面板编号，要向 Herdr 查会话。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { agentOf, agentsWith, AI_PROCESS, labelOf, sessionsInEnv } from '../../src/agents/index.mjs';
import { loadConfig } from '../../src/config.mjs';
import { sharedScript } from './shared-scripts.mjs';

const { herdr: HERDR } = loadConfig().scheduler;
const run = (file, args, timeout) => new Promise((ok, no) => execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 8e6 }, (e, out) => e ? no(e) : ok(out)));

// 查进程链的那条脚本。关窗检查按原文认它，是派活服务自己起的才放行（window/core/processes.mjs）
export const ancestorsScript = (pid) => `$m=@{};Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine|%{$m[[int]$_.ProcessId]=$_};$n=${pid};for($i=0;$i -lt 64;$i++){$r=$m[$n];if(!$r){break};$q=$m[[int]$r.ParentProcessId];if(!$q -or $q.CreationDate -gt $r.CreationDate){break};$server=[int]($q.Name -eq 'codex.exe' -and $q.CommandLine -match '(?:^|\\s)"?app-server"?(?:\\s|$)');$cmd='';if($q.Name -eq 'node.exe' -and $q.CommandLine){$cmd=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($q.CommandLine))};"$($q.ProcessId) $server $cmd $($q.Name)" ;$n=[int]$q.ProcessId}`;

// 从自己往上的每一层进程。父进程比子进程晚启动，说明进程号被别人用了，到此为止
export async function ancestors(pid = process.pid) {
  const rows = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ancestorsScript(pid)], 20_000);
  // 只留下适配器认出的入口，不缓存或打印命令行。
  return rows.split(/\r?\n/).filter(Boolean).map(line => {
    const [, p, server, cmd, name] = /^(\d+) ([01]) (\S*) (.*)$/.exec(line);
    return { pid: +p, name, appServer: server === '1', ...nodeEntry(name, Buffer.from(cmd, 'base64').toString()) };
  });
}
const scripts = agentsWith('background').filter(id => agentOf(id).window?.process?.nodeScript);
const launcher = path.resolve(import.meta.dirname, '../../launcher/entry.mjs').replaceAll('\\', '/').toLowerCase();
function nodeEntry(name, command = '') {
  if (!/^node\.exe$/i.test(name)) return {};
  const line = command.replaceAll('\\', '/');
  const script = scripts.find(id => agentOf(id).window.process.nodeScript.test(line));
  if (script) return { script };
  const match = /^(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s+"?([\w-]+)"?(?:\s|$)/.exec(line);
  return match && (match[1] || match[2]).toLowerCase() === launcher ? { launcher: match[3] } : {};
}
export const herdrQuery = (env) => async (...args) => JSON.parse(await run(env.HERDR_BIN_PATH || (HERDR && fs.existsSync(HERDR) ? HERDR : 'herdr'), args, 5000)).result;

// 一层层往上数经过几个 AI。同一家父子相连的算一个（客户端自己的外壳）
export function layers(chain) {
  const out = [];
  chain.forEach((p, i) => {
    const script = p.script || nodeEntry(p.name, p.commandLine).script;
    const client = script || AI_PROCESS.exec(p.name)?.[1].toLowerCase(), last = out.at(-1);
    const own = agentOf(client).window;
    if (own?.resolveSession) {
      if (!script && !own.process.exe.test(p.name)) return;
      // 只合并本安装的网关外壳，直接再起同一家也算嵌套。
      const entry = chain[i - 1];
      if (!script && (entry?.launcher || nodeEntry(entry?.name, entry?.commandLine).launcher) === client) {
        if (last?.client === client && (last.at === i - 2 ||
            last.at === i - 3 && own.process.startedBy?.test(chain[i - 2].name))) last.end = i;
        return;
      }
      out.push({ client, pid: p.pid, at: i, end: i });
      return;
    }
    if (!client) return;
    if (last?.client === client && last.end === i - 1) last.end = i;
    else out.push({ client, pid: p.pid, at: i, end: i });
  });
  return out;
}

async function sharedCodexProof(pane, processInfo, env) {
  try {
    const file = sharedScript('bin/codex-native-handoff.mjs');
    const { sharedCodexCaller } = await import(pathToFileURL(file).href);
    let diagnostic;
    return await sharedCodexCaller({ pane, processInfo, env, onFailure: reason=>{diagnostic=reason;} }) || { diagnostic };
  } catch { return null; }
}

// 进程查询期间切换了会话或终端，等下次调用重新认。命名允许首句前的空窗，MCP 必须读到原生记录。
async function verifiedSession(pane, live, env) {
  const client = pane.agent, s = pane.agent_session, now = live?.agent_session;
  if (!s || !now || live.pane_id !== pane.pane_id || live.agent !== client || live.workspace_id !== pane.workspace_id ||
      live.terminal_id !== pane.terminal_id || now.agent !== client || now.kind !== s.kind ||
      now.value !== s.value || now.source !== s.source) return null;
  const { paneIdentity } = await import('../../window/bin/window-identity.mjs');
  const id = paneIdentity({ ...live, cwd: null })?.sessionId;
  if (!id || sessionsInEnv(env).some(([kind, value]) => kind !== client || value !== id)) return null;
  const own = agentOf(client).window;
  // 恢复时也可能只报编号。适配器已按编号核过唯一文件和记录头，仍要核对调用方的账号目录。
  if (s.kind === 'id') {
    const { sessionOwner } = await import('../../window/bin/agents-registry.mjs');
    const owner = sessionOwner(client, id);
    if (!owner) return null;
    return own.mcpSessionEnv?.({ kind: 'path', value: owner.file }, id, env) ? id : null;
  }
  return own.mcpSessionEnv?.(s, id, env) ? id : null;
}

export function createIdentity({ env = process.env, chain = () => ancestors(), ask = herdrQuery(env), verifyShared = sharedCodexProof } = {}) {
  let known = null; // 父进程一辈子不变，只查一次；会话可能被 /clear 换掉，每次现查
  return async function identify() {
    const up = await (known ??= chain().catch((e) => { known = null; throw new Error('查不到自己属于哪个窗口：' + e.message); }));
    const ai = layers(up), client = ai[0]?.client, native = agentOf(client).sessionEnvInMcp ? env[agentOf(client).sessionEnv[0]] || null : null;
    if (!client) throw new Error(`不是从 ${agentsWith('background').map(labelOf).join('、')} 的会话里启动的，认不出主窗`);
    const own = agentOf(client).window;
    // 面板里只有一层 AI，才是窗口本人；AI 里再开的 AI 会继承面板编号，不能冒充外面那个
    const check = async (id) => {
      const { pane } = await ask('pane', 'get', id), { process_info: info } = await ask('pane', 'process-info', '--pane', id);
      const at = up.findIndex((p) => p.pid === info.shell_pid);
      const nested = (at >= 0 ? ai.filter((x) => x.at < at) : ai).length > 1;
      const foreground = info.foreground_processes || [];
      let inside = at >= 0 && foreground.some((p) => up.slice(0, at).some((u) => u.pid === p.pid));
      // Shared Codex MCP belongs to the verified app-server. The old server
      // shares the TUI's wrapper; the new Windows server is detached from it.
      // Bind the actual caller PID to the proven process pair and live pane.
      const appServerCaller = agentOf(client).sharedServer && up[ai[0].at].appServer === true;
      const shared = appServerCaller || foreground.some(p => p.argv?.includes('app-server') || p.argv?.includes('--remote') ||
        p.argv?.some(arg => /[\\/]codex-shared\.mjs$/i.test(arg)));
      if (agentOf(client).sharedServer && shared) inside = false;
      let sharedReason;
      if (!inside && (at >= 0 || appServerCaller) && !nested && agentOf(client).sharedServer && pane.agent === client &&
          pane.pane_id === id && info.pane_id === id && pane.agent_session?.kind === 'id' && pane.agent_session.agent === client) {
        const proof = await verifyShared(pane, info, env);
        sharedReason=proof?.diagnostic;
        const live = proof?.sessionId && (await ask('pane', 'get', id)).pane;
        const chainMatches = proof?.detached === true ? appServerCaller && at < 0 :
          at >= 0 && up[ai[0].at + 1]?.pid === proof?.wrapperPid && ai[0].at + 2 === at;
        inside = Boolean(proof && proof.sessionId === pane.agent_session.value &&
          ai[0].pid === proof.serverPid && chainMatches && live?.agent === client && live.pane_id === id && live.tab_id === pane.tab_id && live.terminal_id === pane.terminal_id &&
          live.agent_session?.kind === 'id' && live.agent_session.value === proof.sessionId && live.agent_session.source === pane.agent_session.source);
      }
      // 标签页名才是窗口名，终端标题有的客户端会写成别的
      const tab = pane.tab_id ? await ask('tab', 'get', pane.tab_id).catch(() => null) : null, s = pane.agent_session;
      let session = s?.kind === 'id' ? s.value : null;
      if (own?.resolveSession) {
        session = null;
        const first = ai[0];
        // 前台必须是客户端或它的启动外壳，不能只对上 MCP 自己的某个祖先进程。
        const end = first.end + (own.process.startedBy?.test(up[first.end + 1]?.name) ? 1 : 0);
        inside &&= first.at < at && foreground.some(p => up.slice(first.at, Math.min(at, end + 1)).some(u => u.pid === p.pid));
        if (inside && !nested && pane.agent === client && pane.pane_id === id && info.pane_id === id &&
            (!env.HERDR_WORKSPACE_ID || pane.workspace_id === env.HERDR_WORKSPACE_ID)) {
          const live = (await ask('pane', 'get', id)).pane;
          session = await verifiedSession(pane, live, env);
        }
      }
      return { inside, nested, sharedReason, mine: pane.agent === client && s?.agent === client, session, name: tab?.tab?.label || pane.terminal_title_stripped || null };
    };
    let why = 'Herdr 里没有对得上的窗口', outer = null, asked = false;
    try {
      const ids = env.HERDR_PANE_ID ? [env.HERDR_PANE_ID] : (await ask('agent', 'list')).agents.filter((a) => a.agent === client).map((a) => a.pane_id);
      for (const id of ids) {
        const p = await check(id).catch((e) => { if (env.HERDR_PANE_ID) throw e; return {}; });
        if (p.inside && !p.nested && p.mine && p.session) return { client, sessionId: p.session, name: p.name, pane: id };
        if (env.HERDR_PANE_ID) { outer = p.session; why = p.nested ? '这是在别的 AI 里面再开的会话' : !p.inside ?
          (p.sharedReason==='concurrent-active-threads' ? '共享 Codex 服务中同时有多个活跃会话，无法唯一核验这次调用归属' : '进程不在它说的那个 Herdr 面板里，或共享服务调用归属证据不足') : 'Herdr 还没登记这个窗口的会话编号'; }
      }
      asked = true;
    } catch (e) { why = 'Herdr 没回应：' + String(e.message).slice(0, 120); }
    // 不在 Herdr 里的 Claude（比如无界面运行）会话编号由它自己给，可以用；和外面窗口同号说明是继承来的，不算
    if (native && (asked || !env.HERDR_PANE_ID) && native !== outer) return { client, sessionId: native, name: null, pane: null };
    throw new Error(`认不出是哪个主窗（${client}）：${why}。派活和操作任务要在 Herdr 窗口里的会话做，或由用户在中控台操作`);
  };
}
