// 扮演主窗里的 AI：接上装好的 agent_control，按顺序调用工具。smoke/blank.mjs 把 node.exe 复制成
// claude.exe 来跑它，管家按进程名认出这是一个 Claude 会话。
//   claude.exe session.mjs background|window <参数 JSON>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { lockState } from './herdr-fake.mjs';

const [stage, json] = process.argv.slice(2), want = JSON.parse(json);
// 告诉假 Herdr：主窗面板里跑着的就是本进程
const state = () => JSON.parse(fs.readFileSync(process.env.FAKE_HERDR_STATE, 'utf8'));
function change(edit) {
  const unlock = lockState(process.env.FAKE_HERDR_STATE);
  try { const now = state(); edit(now); fs.writeFileSync(process.env.FAKE_HERDR_STATE, JSON.stringify(now)); } finally { unlock(); }
}
change((now) => Object.assign(now.panes['w4:p10'], { shell_pid: process.ppid, pid: process.pid }));
const waiting = new Map();
const server = spawn(want.node, [path.join(want.install, 'scheduler', 'agent-control.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
readline.createInterface({ input: server.stdout }).on('line', (line) => {
  let message; try { message = JSON.parse(line); } catch { return; }
  waiting.get(message.id)?.(message);
  waiting.delete(message.id);
});
let next = 0;
const rpc = (method, params, ms = 240_000) => new Promise((ok, no) => {
  const id = ++next, timer = setTimeout(() => no(new Error(`${method} ${JSON.stringify(params).slice(0, 200)} 没有回应`)), ms);
  waiting.set(id, (message) => { clearTimeout(timer); message.error ? no(new Error(message.error.message)) : ok(message.result); });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const tool = async (name, args) => {
  const result = await rpc('tools/call', { name, arguments: args });
  const text = result.content.map((c) => c.text).join('');
  if (result.isError) throw new Error(`${name}：${text}`);
  return JSON.parse(text);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function background() {
  const options = await tool('options', { category: 'general' });
  const rows = [];
  for (const client of ['claude', 'codex', 'agy', 'kimi']) {
    const account = options.accounts.find((a) => a.client === client);
    assert.ok(account && !account.unavailable, `${client} 不可用：${JSON.stringify(account)}`);
    const names = Array.isArray(account.models) ? account.models.map(String) : String(account.models).split(/[,，]\s*/);
    const model = want.models[client];
    assert.ok(JSON.stringify(account.models).includes(model), `${client} 的型号清单里没有 ${model}：${names.join('、')}`);
    const sent = await tool('dispatch', { request_id: randomUUID(), name: `走查 ${client}`, category: 'general', difficulty: 'easy', prompt: `ECHO smoke-${client}`,
      cwd: want.work, client, account: account.account, model, effort: want.efforts[client], chosen_by: 'main', reason: '空白环境走查' });
    assert.ok(sent.task, JSON.stringify(sent));
    rows.push({ client, task: sent.task });
  }
  for (const row of rows) {
    const end = Date.now() + 180_000;
    for (;;) {
      const result = await tool('result', { task: row.task });
      if (result.text?.includes('smoke-' + row.client)) { row.result = result.text.slice(0, 60); row.status = result.status; break; }
      assert.ok(Date.now() < end, `${row.client} 三分钟没拿到结果：${JSON.stringify(result)}`);
      await pause(1000);
    }
    console.log(`  ${row.client}：派出 ${row.task}，取到结果「${row.result}」`);
  }
  const listed = await tool('tasks', {});
  assert.equal(listed.tasks.length, 4, JSON.stringify(listed));
}

async function window() {
  const candidates = await tool('options', { mode: 'window', category: 'general' });
  assert.ok(JSON.stringify(candidates).includes('haiku'), JSON.stringify(candidates).slice(0, 800));
  const opened = await tool('dispatch', { mode: 'window', independent: true, request_id: randomUUID(), project: 'fixture', category: 'general', difficulty: 'easy',
    task: '走查用的独立窗口。', completion: '窗口开出来并收到任务', name: '走查窗口', cwd: want.work, model: 'haiku' });
  const now = state();
  const pane = Object.keys(now.panes).find((id) => id !== 'w4:p10');
  assert.ok(pane, '没开出面板：' + JSON.stringify(opened));
  assert.equal(now.prompts.length, 1);
  console.log(`  开窗：面板 ${pane}，标签「${now.tabs[now.panes[pane].tab_id].label}」，任务已送到`);

  // 关窗要有用户本人说过的话：往主窗的会话记录里写一句
  const say = `把 ${pane} 这个窗口关掉`;
  fs.appendFileSync(want.transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(),
    cwd: want.work, sessionId: want.main, message: { role: 'user', content: say } }) + '\n');
  change((s) => { s.panes[pane].agent_status = 'idle'; });
  const preview = await tool('close_window', { mode: 'window', panes: [pane] });
  let closed = await tool('close_window', { mode: 'window', panes: [pane], instruction: say, check: preview.check });
  if (closed.results?.[0]?.state === 'preserved') {
    // 有理由保留时，按工具的要求：用户看过后再说一次
    console.log('  关窗第一次保留：' + JSON.stringify(closed.results[0].reasons));
    const again = `确认关掉 ${pane}`;
    fs.appendFileSync(want.transcript, JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date(Date.now() + 1000).toISOString(),
      cwd: want.work, sessionId: want.main, message: { role: 'user', content: again } }) + '\n');
    closed = await tool('close_window', { mode: 'window', panes: [pane], instruction: again, check: preview.check, force: true });
  }
  assert.equal(closed.results?.[0]?.state, 'closed', JSON.stringify(closed));
  assert.equal(state().panes[pane], undefined);
  console.log('  关窗：面板已关');
}

try {
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  await { background, window }[stage]();
} catch (e) {
  console.error(e.stack);
  process.exitCode = 1;
} finally {
  server.kill();
}
