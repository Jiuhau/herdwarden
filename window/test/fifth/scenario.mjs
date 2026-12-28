// 在仓库副本里跑：第五家的窗口认进程、读屏、关窗。结果打成一行 JSON。
import path from 'node:path';
import { WINDOW } from '../../lib/settings.mjs';
import { closePane, POLICY } from '../../core/close.mjs';
import { createInspector } from '../../core/inspect.mjs';
import { inspectProcessTree } from '../../core/processes.mjs';
import { inputBlocker, inspectEditor, offersInterrupt } from '../../bin/dispatch-readiness.mjs';
import { detectStartupPrompt } from '../../lib/startup-guard.mjs';
import { queuedOnScreen } from '../../skills/handoff/scripts/queued-screen.mjs';

const client = process.argv[2], entry = path.join(WINDOW, '..', 'launcher', 'entry.mjs');
const p = (ProcessId, ParentProcessId, Name, CommandLine = Name) => ({ ProcessId, ParentProcessId, Name, CommandLine, CreationDate: '/Date(1000)/' });
const cua = (parent) => p(30, parent, 'cua-driver.exe', 'X:/tools/cua-driver/0.82.1/cua-driver.exe mcp --direct');
const shell = p(10, 1, 'pwsh.exe', 'pwsh');
// 面板前台是 nova.cmd，本体在它下面，挂着自带的语言服务和桌面 MCP
const script = [shell, p(11, 10, 'cmd.exe', 'cmd /c "X:/nova/nova.cmd"'), p(12, 11, 'nova.exe', null), p(13, 12, 'nova-lsp.exe', null), p(14, 12, 'nova.exe', 'nova --index-server'), cua(12)];
// 经网关入口起的
const gateway = [shell, p(11, 10, 'nova.exe'), p(12, 11, 'node.exe', `"C:/n/node.exe" "${entry}" ${client}`), p(13, 12, 'cmd.exe', 'cmd /c "X:/nova/nova.cmd"'), p(14, 13, 'nova.exe', null)];
const work = p(40, 12, 'python.exe', 'python work.py');
const info = { pane_id: 'w1:p1', shell_pid: 10, foreground_processes: [{ pid: 11 }] };
const left = (list) => inspectProcessTree(info, list)?.workloads.map((x) => x.name) ?? null;
const out = { script: left(script), gateway: left(gateway), working: left([...script, work]) };

const pane = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 't1', agent: client, agent_session: { agent: client, source: 'herdr:' + client, kind: 'id', value: 'nova-session-1' },
  agent_status: 'idle', focused: false, interactive_ready: true, state_change_seq: 1, completion_seq: 1 };
const w = { paneId: 'w1:p1', workspaceId: 'w1', tabId: 'w1:t1', terminalId: 't1', client, sessionId: 'nova-session-1' };
async function close(list, text) {
  let open = true;
  const herdr = (what, verb) => {
    if (verb === 'process-info') return { result: { process_info: info } };
    if (verb === 'close') { open = false; return {}; }
    if (!open) throw Object.assign(Error('gone'), { code: 'pane_not_found' });
    return { result: { pane, agent: pane } };
  };
  const seen = await createInspector({ herdr, sleep: async () => {}, screen: () => text, sample: () => ({ id: 'x', ended: true, outcome: 'complete' }),
    tasks: () => ({ ok: true, value: [] }), list: () => list }).settle(w, POLICY.named);
  return seen.risks.length ? seen.reasons : (await closePane(w, { herdr, sleep: async () => {} })).state;
}
const text = (last) => `正文\n${last}`;
out.close = [await close(script, text('nova$')), await close(gateway, text('nova$')), await close([...script, work], text('nova$')), await close(script, text('nova$ 草稿'))];
const agent = (status) => ({ ...pane, agent_status: status });
out.editor = [inspectEditor(agent('idle'), () => text('nova$')).blocker, inspectEditor(agent('idle'), () => text('nova$ 草稿')).blocker,
  inspectEditor(agent('idle'), () => 'Nova is updating\nnova$').blocker, inputBlocker(agent('working'), () => text('nova$'))];
out.interrupt = [offersInterrupt(client, '[esc] halt'), offersInterrupt(client, '正文')];
out.queued = queuedOnScreen(client, '~ 第一句\n~ 第二句\nnova$');
out.startup = ['Is this place safe?\n> Yes, go on', 'Log in to Nova', 'nova$'].map((s) => detectStartupPrompt(s)?.kind ?? null);
console.log(JSON.stringify(out));
