// compare.mjs 起的：载入一个版本的规则，把样本逐个判一遍，结果写成 JSON。node probe.mjs <版本目录> <样本文件> <结果文件>
// 只走各版本都有的入口（读屏、看进程的公共函数），规则挪到哪个文件都照样比得了。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters as plain } from 'node:util';

const [, , root, input, output] = process.argv;
const from = (file) => import(pathToFileURL(path.join(root, file)).href);
const [settings, state, ready, queue, startup, processes] = await Promise.all(['window/lib/settings.mjs', 'window/window-state.mjs', 'window/bin/dispatch-readiness.mjs',
  'window/skills/handoff/scripts/queued-screen.mjs', 'window/lib/startup-guard.mjs', 'window/core/processes.mjs'].map(from));
const { screens, trees, clients, logged } = JSON.parse(fs.readFileSync(input, 'utf8'));
const said = (act) => { try { return act() ?? null; } catch (error) { return '报错：' + error.message; } };

const readScreen = (client, text) => {
  const pane = (agent_status) => ({ agent: client, pane_id: 'w1:p1', agent_status, interactive_ready: true });
  return { composer: said(() => state.composerState(client, text)), editor: said(() => ready.editorState(client, text)), resting: said(() => ready.restingComposer(client, text)),
    interrupt: said(() => ready.offersInterrupt(client, plain(text))), terminals: said(() => ready.offersTerminalStop(plain(text), client)), // 这两样平时读的就是不带样式的
    idle: said(() => ready.inspectEditor(pane('idle'), () => text)), busy: said(() => ready.inputBlocker(pane('working'), () => text)), ended: said(() => ready.inputBlocker(pane('working'), () => text, () => true)),
    queued: said(() => queue.queuedOnScreen(client, text, () => [...logged])) };
};
const slash = (dir) => path.resolve(dir).replaceAll('\\', '/');
const here = (text) => text?.replaceAll('{ROOT}', slash(root)).replaceAll('{AGENTS}', slash(settings.AGENTS)) ?? null;
const readTree = ({ info, list }) => {
  const all = list.map((proc) => ({ ...proc, CommandLine: here(proc.CommandLine) })), byPid = new Map(all.map((proc) => [proc.ProcessId, proc])), front = info.foreground_processes.map((proc) => proc.pid);
  return { tree: said(() => processes.inspectProcessTree(info, all)), empty: said(() => processes.emptyShell(info, all)), shell: said(() => processes.shellProcesses(info, all)), bare: said(() => processes.bareShellTree(info, all)),
    own: said(() => all.filter((proc) => processes.isInfrastructure(proc, byPid, front)).map((proc) => proc.ProcessId)) };
};
fs.writeFileSync(output, JSON.stringify({
  screens: screens.map(([, text]) => ({ startup: said(() => startup.detectStartupPrompt(text)?.kind), ...Object.fromEntries(clients.map((client) => [client, readScreen(client, text)])) })),
  trees: trees.map(([, sample]) => readTree(sample)),
}));
