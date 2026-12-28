// 新旧对比的脚本自己准不准：同一版零差异，动了规则查得出来，样本打得到每家的每种结果；现采的脚本用假 Herdr 跑。
import '../guarded.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agentList } from '../../../src/agents/index.mjs';
import { REPO } from '../sandbox.mjs';
import { collect, outside } from './collect.mjs';
import { compare } from './compare.mjs';
import { SCREENS, TREES } from './samples.mjs';

test('同一版比自己：没有不一样的；样本打得到每家的每种结果', async () => {
  const { different, judged, screens, trees, processes } = await compare(REPO, REPO);
  assert.deepEqual(different, []);
  assert.ok(screens > 1000 && trees > 1000 && processes > 10_000, `${screens} 屏 ${trees} 棵 ${processes} 次`);
  assert.ok(!JSON.stringify(judged).includes('报错：'));
  const on = (client) => Object.keys(SCREENS).filter((name) => name.includes(client)).map((name) => judged.screens[name]), all = (client, key) => new Set(on(client).map((item) => item[client][key]));
  for (const client of ['claude', 'codex', 'agy', 'kimi']) for (const want of ['empty', 'draft', 'busy']) assert.ok(all(client, 'resting').has(want), `${client} 缺一屏 ${want}`);
  assert.ok(all('claude', 'resting').has('retry') && all('claude', 'busy').has('approval') && all('codex', 'terminals').has(true));
  for (const client of ['claude', 'codex', 'agy']) assert.ok(all(client, 'interrupt').has(true), `${client} 缺一屏能按停的`);
  for (const client of ['codex', 'agy']) assert.ok(on(client).some((item) => item[client].queued?.texts) && on(client).some((item) => item[client].queued?.unread), client);
  assert.ok(on('kimi').some((item) => item.kimi.queued?.unread));
  // 适配器里写的每一类启动提示都有一屏
  for (const agent of agentList) for (const kind of Object.keys(agent.window?.startup ?? {})) assert.ok(on(agent.id).some((item) => item.startup === kind), `${agent.id} 的启动提示 ${kind} 没有样本`);
  // 每家窗口平常挂着的进程都认得，不算在跑的活
  for (const name of Object.keys(TREES).filter((item) => !item.includes('命令行'))) assert.deepEqual(judged.trees[name].tree?.workloads, [], name);
});

test('动了规则查得出来，说得出是哪一屏、哪棵树', async (t) => {
  const old = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'compare-changed-')));
  t.after(() => fs.rmSync(old, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  for (const part of ['src', 'launcher', 'window', 'scheduler', 'quota', 'package.json']) fs.cpSync(path.join(REPO, part), path.join(old, part), { recursive: true, filter: (file) => !/\.test\.mjs$|[\\/]node_modules(?:[\\/]|$)/.test(file.slice(REPO.length)) });
  const change = (name, from, to) => { const file = path.join(old, 'src', 'agents', name), text = fs.readFileSync(file, 'utf8'); assert.ok(text.includes(from), name); fs.writeFileSync(file, text.replace(from, to)); };
  change('kimi-window.mjs', 'exe: /^kimi\\.exe$/i', 'exe: /^kimi2\\.exe$/i');
  change('agy-screen.mjs', 'esc to cancel', 'esc to stop');
  const { different } = await compare(old, REPO), hit = (name, key) => different.some((item) => item.name === name && item.key === key);
  assert.ok(hit('kimi 经网关', 'tree'), '进程树');
  assert.ok(hit('agy 在干活', 'agy'), '屏幕');
  assert.ok(!hit('claude 在干活', 'claude') && !hit('claude 直接起', 'tree'));
});

test('现采：只留面板下面的进程，本机目录换成占位，采来的能直接拿去比；不许存进仓库', async () => {
  const list = [[1, 0, 'explorer.exe', 'explorer'], [10, 1, 'pwsh.exe', 'pwsh'], [11, 10, 'claude.exe', 'claude -n x'], [12, 11, 'node.exe', 'node C:\\apps\\warden\\scheduler\\agent-control.mjs'],
    [13, 11, 'node.exe', 'node C:/people/me/.agents/bin/rea.mjs mcp'], [99, 1, 'secret.exe', 'secret --token']].map(([ProcessId, ParentProcessId, Name, CommandLine]) => ({ ProcessId, ParentProcessId, Name, CommandLine, CreationDate: '/Date(1000)/' }));
  const calls = [], herdr = (...args) => {
    calls.push(args.slice(0, 2).join(' '));
    return { 'pane list': JSON.stringify({ result: { panes: [{ pane_id: 'w1:p1', agent: 'claude' }] } }), 'pane read': SCREENS['claude 空闲'],
      'pane process-info': JSON.stringify({ result: { process_info: { pane_id: 'w1:p1', shell_pid: 10, foreground_processes: [{ pid: 11, name: 'claude.exe' }] } } }) }[args.slice(0, 2).join(' ')];
  };
  const got = collect({ herdr, list: () => list, install: 'C:/apps/warden', agents: 'C:/people/me/.agents' }), name = '现采 w1:p1 claude';
  assert.deepEqual([...new Set(calls)], ['pane list', 'pane read', 'pane process-info'], '只读');
  assert.deepEqual(got.trees[name].list.map((proc) => proc.CommandLine), ['pwsh', 'claude -n x', 'node {ROOT}\\scheduler\\agent-control.mjs', 'node {AGENTS}/bin/rea.mjs mcp']);
  const { different, judged } = await compare(REPO, REPO, got);
  assert.deepEqual(different, []);
  assert.deepEqual([judged.screens[name].claude.resting, judged.trees[name].tree.workloads], ['empty', []]);
  assert.throws(() => outside(path.join(REPO, 'window', 'real.json')), /不能存在仓库里/);
  const elsewhere = path.join(path.parse(REPO).root, 'elsewhere', 'real.json'); // 只算路径，不写
  assert.equal(outside(elsewhere), elsewhere);
});
