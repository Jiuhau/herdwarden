#!/usr/bin/env node
// 装了新版以后，给还挂着旧版派活工具的 Herdr 窗口重连 agent_control，不用用户逐个窗口去敲。
//   node scripts/reconnect.mjs                 都重连
//   node scripts/reconnect.mjs --pane w1:p2    只重连这个面板，可以写多次
//   node scripts/reconnect.mjs --wait 600      在干活、输入框有字的最多等多少秒（默认 60）
//   node scripts/reconnect.mjs --dry           只看会重连哪些，不敲
// 敲的是适配器里登记的那句重连命令（window.toolReconnect），客户端自己处理，不触发模型回答。
// 空闲、输入框空着才敲，每个窗口只敲一次；换没换看旧进程退没退，不按画面猜。
import path from 'node:path';
import { parseArgs } from 'node:util';
import { agentOf, labelOf } from '../src/agents/index.mjs';
import { activeSince, readRecord } from '../src/build.mjs';
import { POINTER } from '../src/pointer.mjs';
import { knownUpstreams } from '../src/supervisor.mjs';
import { herdrAction, inputBlocker, visibleScreen } from '../window/bin/dispatch-readiness.mjs';
import { promptPane } from '../window/core/program-text.mjs';
import { runtimeHerdr } from '../window/hooks/dispatch-reports.mjs';
import { locate, schedulerDb } from './install.mjs';
import { listProcesses, oldProcesses, ownProcesses, withOwners } from './lib/processes.mjs';

const RETRY_MS = 5000, VERIFY_MS = 45_000, CHECK_MS = 3000;
const WHY = { working: '在干活', draft: '输入框里有没发出去的字', approval: '停在等选择或审批的提示上',
  unsettled: 'Herdr 报的窗口状态还没稳定，输入框没问题', unreadable: '认不准输入框空不空' };
const UNANSWERED = 'Herdr 没答上来';

/**
 * d：stale() 旧版工具进程（带 pid、at、pane、owner）；agents() 开着的 AI 窗口；blocked(agent) 现在不能敲的原因，能敲返回 null；
 * type(pane, command) 敲进去；alive(list) 其中还在跑的；sleep、now。
 * 返回 { done, left }，left 每条带 why。
 */
export async function reconnect({ waitMs = 60_000, panes = [], dry = false } = {}, d) {
  const wanted = (await d.stale()).filter((p) => p.pane && (!panes.length || panes.includes(p.pane)));
  let queue = Object.entries(Object.groupBy(wanted, (p) => p.pane)).map(([pane, tools]) => ({ pane, tools, owner: tools[0].owner }));
  const sent = [], left = [], until = d.now() + waitMs;
  while (queue.length) {
    // 机器忙时 Herdr 偶尔答不上来（2026-12-25 等人空闲时就碰上过）：这一遍当没看，下一遍再问，别把后面的窗口都丢下
    let agents = null; const again = [];
    try { agents = d.agents(); } catch { again.push(...queue.map((item) => ({ ...item, why: UNANSWERED }))); }
    for (const item of agents ? queue : []) {
      const agent = agents.find((a) => a.pane_id === item.pane), command = agentOf(agent?.agent).window?.toolReconnect;
      if (!agent) { left.push({ ...item, why: '这个面板里认不出 AI，在窗口里自己重连' }); continue; }
      if (!command) { left.push({ ...item, why: `${labelOf(agent.agent)} 没有能替你敲的重连命令，关掉窗口重开` }); continue; }
      const why = await Promise.resolve(agent).then(d.blocked).catch(() => UNANSWERED);
      if (why) { again.push({ ...item, why: WHY[why] ?? why }); continue; }
      if (!dry) {
        // 报错也可能已经敲进去了：不重敲，照样去看旧进程退没退
        try { d.type(item.pane, command); } catch (e) { item.error = String(e.message).slice(0, 120); }
      }
      sent.push(item);
    }
    queue = again;
    if (!queue.length || dry || d.now() >= until) break;
    await d.sleep(RETRY_MS);
  }
  left.push(...queue);
  if (dry) return { done: sent, left };
  let waiting = sent;
  for (const end = d.now() + VERIFY_MS; waiting.length && d.now() < end;) {
    await d.sleep(CHECK_MS);
    let alive; try { alive = new Set((await d.alive(waiting.flatMap((x) => x.tools))).map((p) => p.pid)); } catch { continue; }
    waiting = waiting.filter((x) => x.tools.some((p) => alive.has(p.pid)));
  }
  left.push(...waiting.map((x) => ({ ...x, why: x.error ?? '敲了重连，旧的还没退，到窗口里看一眼' })));
  return { done: sent.filter((x) => !waiting.includes(x)), left };
}

/** 真机上的那几样。自己这个窗口必然在干活，敲进去会排到这一轮之后，所以只看输入框。 */
function real({ target, home }, env = process.env) {
  const herdr = runtimeHerdr(env), type = herdrAction(env), since = activeSince(readRecord(target));
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const look = (pane) => {
    const agent = herdr('agent', 'get', pane)?.result?.agent;
    if (!agent) return 'unreadable';
    return agent.agent_status === 'working' && pane !== env.HERDR_PANE_ID ? 'working' : inputBlocker(agent, visibleScreen);
  };
  return {
    now: Date.now, sleep,
    async stale() {
      const all = listProcesses(), own = await withOwners(ownProcesses(all, target), all, { upstreams: knownUpstreams(home), db: schedulerDb(home) });
      return oldProcesses(own, since, target).filter((p) => p.kind === 'tool' && !p.background);
    },
    agents: () => herdr('agent', 'list')?.result?.agents ?? [],
    // 隔一下再看一遍：用户可能刚敲下第一个字
    async blocked(agent) { const why = look(agent.pane_id); if (why) return why; await sleep(400); return look(agent.pane_id); },
    type: (pane, command) => promptPane(type, pane, command),
    alive(list) { const now = ownProcesses(listProcesses(), target); return list.filter((p) => now.some((x) => x.pid === p.pid && x.at === p.at)); },
  };
}

if (import.meta.main) {
  const text = { type: 'string' };
  const { values } = parseArgs({ options: { pane: { ...text, multiple: true }, wait: text, dry: { type: 'boolean' }, target: text, home: text, pointer: text } });
  const seconds = Number(values.wait ?? 60);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('--wait 写秒数');
  const at = locate({ target: values.target, home: values.home, pointer: values.pointer ?? POINTER });
  if (!readRecord(at.target)) throw new Error(`${path.resolve(at.target)} 里没有装着的管家`);
  process.env.HERDWARDEN_HOME = at.home;
  const { done, left } = await reconnect({ waitMs: seconds * 1000, panes: values.pane, dry: values.dry }, real(at));
  if (!done.length && !left.length) console.log('没有还在用旧版派活工具的窗口');
  for (const x of done) console.log(`${values.dry ? '会重连' : '重连好了'}：${x.owner}`);
  for (const x of left) console.log(`没重连：${x.owner}，${x.why}`);
  process.exitCode = left.length ? 1 : 0;
}
