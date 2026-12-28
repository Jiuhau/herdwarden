// 开窗、补投前的几项核对：账号、启动参数、重名。面板空不空的判断在 skills/handoff/scripts/leftover-panes.mjs。
import path from 'node:path';
import { foregroundClient, processArgs, windowsProcessTree } from '../core/processes.mjs';
import { agentList, agentOf } from '../../src/agents/index.mjs';
import { accountHome, accountsOf, sessionFiles } from '../bin/agents-registry.mjs';
import { claudeSessionRoots } from '../bin/claude-accounts.mjs';

// 会话记录落在哪几个账号下。首句之前有的只有进程登记、有的只有会话目录（window.holds），所以一并看。
function holds(kind, home, id) {
  if (sessionFiles(kind, home, id).length) return true;
  try { return Boolean(agentOf(kind).window?.holds?.(home, id)); } catch { return false; /* 还没有会话目录 */ }
}

/** 会话明明记在别的账号下。哪都没记到时返回 false，靠面板终端没换过来认。 */
export function foreignAccount(kind, sessionId, accountId) {
  if (!sessionId) return false;
  const found = accountsOf(kind).filter((item) => holds(kind, accountHome(item), sessionId)).map((item) => item.id);
  return found.length > 0 && !found.includes(accountId);
}

/** 客户端进程的命令行里原样带着本次的启动参数（模型、档位）。读不到命令行返回 false。 */
export function launchedWith(herdr, paneId, launchArgs, kind, list = windowsProcessTree) {
  if (!launchArgs.length) return true;
  const info = herdr('pane', 'process-info', '--pane', paneId)?.result?.process_info;
  if (info?.pane_id !== paneId) return false;
  const { proc } = foregroundClient(info, list([info.shell_pid]), kind);
  if (!proc) return false;
  const argv = info.foreground_processes.find(p => p.pid === proc.ProcessId)?.argv ?? processArgs(proc);
  return Array.isArray(argv) && argv.some((_, at) => launchArgs.every((arg, i) => argv[at + i] === arg));
}

/** 本机还活着的会话名。重名时有的客户端（window.sessionsOf）会把新会话改成带后缀的名字，开窗前要避开。 */
export function liveSessionNames({ except = null, env = process.env } = {}) {
  const names = new Set();
  for (const { window } of agentList) {
    if (!window?.sessionsOf) continue;
    for (const { file, row } of claudeSessionRoots(null, { env }).flatMap(window.sessionsOf)) {
      const pid = Number(row.pid ?? path.basename(file, '.json'));
      if (!row.name || row.sessionId === except || !Number.isSafeInteger(pid) || pid <= 0) continue;
      try { process.kill(pid, 0); names.add(row.name); } catch { /* 进程不在了 */ }
    }
  }
  return names;
}
