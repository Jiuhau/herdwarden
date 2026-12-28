// 巡查记的「本来会提醒」和公共钩子实际提醒逐条对上，列出多报和漏报。只读。
// 钩子的实际提醒取自钩子运行回执（hook-seen），没有回执的会话再看钩子自己的提醒记录；后台任务和不在 Herdr 里的不算。
// 中断续跑没有钩子可比，agy 的和计划任务「agy额度恢复续跑」的日志比。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { agentOf } from '../../src/agents/index.mjs';
import * as agentsRegistry from '../bin/agents-registry.mjs';
import { agentsFile } from './settings.mjs';
import { hookStateFile, WINDOW_POLICY } from '../../scheduler/lib/context.mjs';

const NEAR_MS = 30 * 60_000, AGY_NEAR_MS = 15 * 60_000;
const jsonl = (file) => {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return text.split('\n').flatMap((line) => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });
};
const keyOf = (r) => `${r.client}/${r.session}`;

function hookReceipts(dir, since) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((n) => /^events-[a-z]+-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && Date.parse(n.slice(-16, -6)) >= since - 2 * 86_400_000)
    .flatMap((n) => jsonl(path.join(dir, n)))
    .filter((r) => r.id === 'context-watch' && r.outcome === 'emitted' && r.at >= since)
    .map((r) => ({ client: r.client, session: r.sessionId, at: r.at }));
}

// 钩子记录里「按窗口提醒的」那一份；不是窗口、读不到返回 null
function windowRecord({ client, session }, { registry, data }) {
  try {
    const owner = registry.sessionOwner(client, session, { registry: data });
    if (!owner) return null;
    const file = hookStateFile({ client, home: owner.home, sessionId: session, data, registry });
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    return st.policy === WINDOW_POLICY && st.by !== 'patrol' ? { at: fs.statSync(file).mtimeMs } : null;
  } catch { return null; }
}

// 巡查越线后本来打算怎么办：会发，还是因为什么不发
function actOf(p, all) {
  const same = all.filter((r) => keyOf(r) === keyOf(p) && r.what === 'context' && r.level === p.level && r.t >= p.t);
  if (same.some((r) => r.kind === 'would' || r.kind === 'sent')) return '会发';
  const why = same.find((r) => r.kind === 'skip')?.why;
  return why ? (why === 'hook-already' ? '钩子说过了，不发' : `不发（${why}）`) : '还没到能发的时候';
}

function contextRows({ detections, receipts, seen, sessions, look, all }) {
  const hooks = new Map();
  for (const h of receipts) {
    if (!seen.has(keyOf(h)) && !windowRecord(h, look)) continue; // 后台任务、不在 Herdr 里的
    (hooks.get(keyOf(h)) ?? hooks.set(keyOf(h), []).get(keyOf(h))).push({ at: h.at });
  }
  for (const key of seen) {
    if (hooks.has(key)) continue;
    const [client, session] = key.split('/'), record = windowRecord({ client, session }, look);
    if (record && record.at >= look.since) hooks.set(key, [{ at: record.at }]);
  }
  const rows = [];
  for (const p of [...detections].sort((a, b) => a.t - b.t)) {
    const list = hooks.get(keyOf(p)) ?? [];
    const free = list.filter((h) => !h.used);
    let hit = free.filter((h) => Math.abs(h.at - p.t) <= NEAR_MS).sort((a, b) => Math.abs(a.at - p.t) - Math.abs(b.at - p.t))[0];
    let result = hit ? '一致' : null, note = '';
    if (!result && p.hook >= p.bucket) { result = '一致'; note = '巡查看到时钩子记录里已经提醒过'; hit = free.filter((h) => h.at <= p.t).at(-1); }
    if (!result && !p.hooked) { result = '不比'; note = '这个账号没装提醒钩子'; }
    // Codex、Kimi 的钩子在一轮结束时才说，还没结束过就先不判
    if (!result && !(sessions[keyOf(p)]?.lastIdle >= p.t)) { result = '待定'; note = '越线后这个窗口还没空下来过'; }
    if (!result && agentOf(p.client).window?.hookSkipsLastWords && p.hook >= 0) note = '钩子只提醒到上一档：它只在调用工具后看用量，最后一句话越线时不说';
    result ??= '多报';
    if (hit) hit.used = true;
    rows.push({ client: p.client, session: p.session, result, note, act: actOf(p, all), patrolAt: p.t, hookAt: hit?.at ?? null, used: p.used });
  }
  for (const [key, list] of hooks) {
    const [client, session] = key.split('/');
    for (const h of list) if (!h.used) rows.push({ client, session, result: '漏报', note: seen.has(key) ? '钩子提醒了，巡查这一档没记到' : '巡查没见过这个窗口', patrolAt: null, hookAt: h.at, used: null });
  }
  return rows;
}

function agyRows(file, rows, since) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { error: `读不了计划任务日志（${e.code}）` }; }
  const task = [...text.matchAll(/^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\] 已叫醒 .*（([^（）]+)）\s*$/gm)]
    .map((m) => ({ at: Date.parse(`${m[1]}T${m[2]}`), pane: m[3] })).filter((r) => r.at >= since);
  const mine = rows.filter((r) => r.client === 'agy' && r.what === 'resume' && (r.kind === 'would' || r.kind === 'sent') && r.type === 'quota').map((r) => ({ at: r.t, pane: r.pane }));
  const out = [];
  for (const t of task) {
    const hit = mine.find((m) => !m.used && m.pane === t.pane && Math.abs(m.at - t.at) <= AGY_NEAR_MS);
    if (hit) hit.used = true;
    out.push({ pane: t.pane, result: hit ? '一致' : '漏报', taskAt: t.at, patrolAt: hit?.at ?? null });
  }
  for (const m of mine) if (!m.used) out.push({ pane: m.pane, result: '多报', taskAt: null, patrolAt: m.at });
  return { rows: out };
}

export async function compare({ data: dataDir, dir, since, agyLog, hookDir, registry = agentsRegistry, registryData }) {
  const folder = dir ? path.resolve(dir) : path.join(dataDir, 'patrol');
  const all = [...jsonl(path.join(folder, 'events.old.jsonl')), ...jsonl(path.join(folder, 'events.jsonl'))];
  const from = since ? Date.parse(since) : all.find((r) => r.kind === 'start')?.t;
  if (!Number.isFinite(from)) throw new Error(since ? `看不懂的时间：${since}` : `${folder} 里还没有巡查记录`);
  const rows = all.filter((r) => r.t >= from);
  let sessions = {}, lastRun = null;
  try { ({ sessions, lastRun = null } = JSON.parse(fs.readFileSync(path.join(folder, 'state.json'), 'utf8'))); } catch { /* 没有状态就都按没空过 */ }
  const receiptsAt = hookDir ?? createRequire(import.meta.url)(agentsFile('hooks/hook-seen.cjs')).seenDir();
  const look = { registry, data: registryData ?? registry.loadRegistry().data, since: from };
  // 「见过哪些窗口」看全部记录：开窗记一次，可能早于起点
  const seen = new Set(all.filter((r) => r.session && (r.kind === 'seen' || r.kind === 'context')).map(keyOf));
  const context = contextRows({ detections: rows.filter((r) => r.kind === 'context'), receipts: hookReceipts(receiptsAt, from), seen, sessions, look, all: rows });
  const tally = (list, key) => list.reduce((out, r) => ({ ...out, [key(r)]: (out[key(r)] ?? 0) + 1 }), {});
  return {
    since: from, until: rows.at(-1)?.t ?? from, sessions: seen.size, lastRun,
    context, summary: tally(context, (r) => r.result),
    agy: agyLog ? agyRows(agyLog, rows, from) : null,
    actions: tally(rows.filter((r) => r.kind === 'would' || r.kind === 'sent'), (r) => `${r.kind === 'would' ? '本来会' : '做了'} ${r.what} ${r.client}`),
    skipped: tally(rows.filter((r) => r.kind === 'skip'), (r) => `${r.what ?? '窗口'} ${r.why}`),
    unreadable: tally(rows.filter((r) => r.kind === 'unreadable'), (r) => `${r.client} ${r.what}`),
    errors: tally(rows.filter((r) => r.kind === 'error'), (r) => `${r.client} ${r.error}`),
  };
}

const time = (t) => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '—');
const counts = (title, o) => (Object.keys(o).length ? `${title}：${Object.entries(o).map(([k, v]) => `${k} ${v}`).join('；')}` : `${title}：无`);
export function format(r) {
  const s = r.summary, line = (x) => `  ${x.result}  ${x.client.padEnd(6)} ${String(x.session).slice(0, 24)}  巡查 ${time(x.patrolAt)}  钩子 ${time(x.hookAt)}${x.used ? `  用量 ${x.used}` : ''}${x.act ? `  ${x.act}` : ''}${x.note ? `  ${x.note}` : ''}`;
  return [
    `${time(r.since)} 到 ${time(r.until)}，见过 ${r.sessions} 个窗口会话，最后一次巡查 ${time(r.lastRun)}`,
    `快满提醒：一致 ${s['一致'] ?? 0}，多报 ${s['多报'] ?? 0}，漏报 ${s['漏报'] ?? 0}，待定 ${s['待定'] ?? 0}，不比 ${s['不比'] ?? 0}`,
    ...r.context.map(line),
    ...(r.agy ? [r.agy.error ?? 'agy 续跑对计划任务日志：' + (r.agy.rows.length ? '' : '两边都没有'),
      ...(r.agy.rows ?? []).map((x) => `  ${x.result}  面板 ${x.pane}  巡查 ${time(x.patrolAt)}  计划任务 ${time(x.taskAt)}`)] : []),
    counts('动作', r.actions), counts('没做的原因', r.skipped), counts('读不懂', r.unreadable), counts('出错', r.errors),
  ].join('\n');
}
