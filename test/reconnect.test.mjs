// 装了新版以后替用户重连旧窗口的派活工具：只敲登记过的那句，只在能敲的时候敲，每个窗口只敲一次。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oldProcesses } from '../scripts/lib/processes.mjs';
import { reconnect } from '../scripts/reconnect.mjs';
import { isProgramText, programInput } from '../window/core/program-text.mjs';

const COMMAND = '/mcp reconnect agent_control';
const tool = (pid, pane) => ({ pid, at: 1, pane, owner: `窗口（${pane}）` });
/** 假的一套：busy 是每个面板前几次看时的原因；敲过的面板，旧进程过一会儿退（stuck 的不退）。 */
function fake({ tools, agents, busy = {}, stuck = [], broken = [] }) {
  let clock = 0; const typed = [], gone = new Set();
  return { typed, at: () => clock, d: {
    now: () => clock, sleep: async (ms) => { clock += ms; },
    stale: async () => tools, agents: () => agents.map(([pane_id, agent]) => ({ pane_id, agent })),
    blocked: async (agent) => busy[agent.pane_id]?.shift() ?? null,
    type(pane, command) { typed.push([pane, command]); if (!stuck.includes(pane)) for (const p of tools) if (p.pane === pane) gone.add(p.pid); if (broken.includes(pane)) throw Error('没有回执'); },
    alive: (list) => list.filter((p) => !gone.has(p.pid)),
  } };
}

test('空闲的敲一次就好；在干活、有草稿的等空了再敲；同一窗口几个旧进程只敲一次', async () => {
  const f = fake({ tools: [tool(1, 'a'), tool(2, 'a'), tool(3, 'b')], agents: [['a', 'claude'], ['b', 'claude']], busy: { b: ['working', 'draft'] } });
  const { done, left } = await reconnect({}, f.d);
  assert.deepEqual(f.typed, [['a', COMMAND], ['b', COMMAND]]);
  assert.deepEqual([done.map((x) => x.pane), left], [['a', 'b'], []]);
});

test('等到时间还不能敲就放着，说清原因，不硬敲；没退的、别家的、认不出的也说清', async () => {
  const f = fake({ tools: ['a', 'b', 'c', 'd'].map((x, i) => tool(i, x)), agents: [['a', 'claude'], ['b', 'claude'], ['c', 'codex']],
    busy: { a: Array(99).fill('draft') }, stuck: ['b'] });
  const { done, left } = await reconnect({ waitMs: 20_000 }, f.d), why = (pane) => left.find((x) => x.pane === pane).why;
  assert.deepEqual(f.typed, [['b', COMMAND]]);
  assert.deepEqual(done, []);
  assert.match(why('a'), /没发出去的字/); assert.match(why('b'), /旧的还没退/); assert.match(why('c'), /关掉窗口重开/); assert.match(why('d'), /认不出/);
});

test('Herdr 一时没答上来，下一遍再问，不丢下后面的窗口；一直不答就放着，不敲', async () => {
  const f = fake({ tools: [tool(1, 'a'), tool(2, 'b')], agents: [['a', 'claude'], ['b', 'claude']] });
  const once = (run) => { let first = true; return (...args) => { if (first) { first = false; throw Error('ETIMEDOUT'); } return run(...args); }; };
  const d = { ...f.d, agents: once(f.d.agents), blocked: once(f.d.blocked), alive: once(f.d.alive) };
  assert.deepEqual((await reconnect({}, d)).done.map((x) => x.pane).sort(), ['a', 'b']);
  assert.equal(f.typed.length, 2);
  const g = fake({ tools: [tool(1, 'a')], agents: [] });
  const { left } = await reconnect({ waitMs: 10_000 }, { ...g.d, agents() { throw Error('ETIMEDOUT'); } });
  assert.match(left[0].why, /没答上来/); assert.deepEqual(g.typed, []);
});

test('敲的时候报错不重敲，旧进程退了就算成；--pane 只动点名的；--dry 不敲；不在窗口里的不管', async () => {
  const tools = [tool(1, 'a'), tool(2, 'b'), { pid: 3, at: 1, owner: '别处' }], agents = [['a', 'claude'], ['b', 'claude']];
  const f = fake({ tools, agents, broken: ['a'] });
  assert.deepEqual((await reconnect({ panes: ['a'] }, f.d)).done.map((x) => x.pane), ['a']);
  assert.equal(f.typed.length, 1);
  const g = fake({ tools, agents });
  assert.deepEqual((await reconnect({ dry: true }, g.d)).done.map((x) => x.pane), ['a', 'b']);
  assert.deepEqual(g.typed, []);
});

test('重连命令登记过才投得出去，会话记录里不算用户说的话；别的 /mcp 不放行', () => {
  assert.equal(programInput(COMMAND), COMMAND);
  assert.ok(isProgramText('<command-name>/mcp</command-name>\n<command-message>mcp</command-message>'));
  for (const text of ['/mcp', '/mcp disable agent_control', COMMAND + ' 顺便']) assert.throws(() => programInput(text));
});

test('在 Herdr 窗口里的旧工具，提示里给的是这条命令；不在窗口里的还是让用户自己重连', () => {
  const [inside, outside] = oldProcesses([{ ...tool(1, 'a'), kind: 'tool' }, { pid: 2, at: 1, kind: 'tool' }], 5, 'C:\\app');
  assert.match(inside.how, /reconnect\.mjs"，/); assert.match(outside.how, /用 \/mcp/);
});
