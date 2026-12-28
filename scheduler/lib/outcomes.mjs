// 验收结论和「任务未完成」统计。库里只存发生过的事：主窗明确记的或导入的结论在 outcomes 表，
// 返工、重派时填的原因在 events（rework / rework-why）；每个任务现在算什么结论，在这里现算。
export const VERDICTS = { first_pass: '一次做成', reworked: '返工后做成', failed: '没做成' };
export const CAUSES = { ability: '模型能力不够', unclear_task: '任务没写清', external: '外部原因', user_change: '用户改了要求', unspecified: '未说明' };
export const SOURCES = { confirmed: '主窗确认', auto: '系统自动', inferred: '旧记录推断' };
export const WHYS = [...Object.keys(CAUSES), 'none']; // none = 接着做，没有问题
export const WHY_HELP = 'ability 模型能力不够（漏做、做错、理解错、编造、反复修不好）、unclear_task 任务没写清、external 外部原因、user_change 用户改了要求、unspecified 未说明、none 接着做没有问题';
// 系统自己知道不怪模型的结局
export const EXTERNAL = new Set(['quota', 'crashed', 'stopped', 'permission']);
// 一个任务几次返工原因不一时，记哪一个
const WORST = ['ability', 'unclear_task', 'user_change', 'unspecified', 'external'];
export const RAISE = { times: 3, percent: 20 };

// 一轮返工记什么原因：主窗填的；没填时系统知道是外部原因的记外部，别的记未说明
const causeOf = (r) => r.why ?? (EXTERNAL.has(r.prior) ? 'external' : 'unspecified');

const group = (rows) => { const m = new Map(); for (const r of rows) { const list = m.get(r.task); if (list) list.push(r); else m.set(r.task, [r]); } return m; };

export function outcomeFacts(store) {
  const tasks = store.all('SELECT id,name,parent,parent_name,category,client,model,effort,difficulty,retry_of,created_at FROM tasks ORDER BY created_at,rowid');
  const children = new Map();
  for (const t of tasks) if (t.retry_of) children.set(t.retry_of, [...(children.get(t.retry_of) ?? []), t]);
  const refused = new Map();
  for (const r of store.all('SELECT task,scope FROM refusals WHERE task IS NOT NULL AND void_reason IS NULL'))
    refused.set(r.task, { whole: r.scope === 'whole' || !!refused.get(r.task)?.whole });
  return {
    relayed: new Set(store.all("SELECT DISTINCT task FROM events WHERE kind='continued' AND json_extract(data,'$.to') IS NOT NULL").map(r => r.task)),
    tasks, children, refused, byId: new Map(tasks.map((t) => [t.id, t])),
    runs: group(store.all("SELECT id,task,ended_at,end_reason FROM runs WHERE end_reason IS NOT 'line' ORDER BY task,n")),
    events: group(store.all("SELECT seq,task,kind,at,data FROM events WHERE kind IN ('rework','rework-why') ORDER BY seq").map((e) => ({ ...e, ...JSON.parse(e.data) }))),
    turns: group(store.all("SELECT task,run,request_id ref,at FROM messages WHERE wanted='turn' AND merging IS NULL AND state IS NOT 'failed' ORDER BY id")),
    sessions: new Set(store.all('SELECT task FROM sessions').map((r) => r.task)),
    cancelled: new Set(store.all("SELECT task FROM events WHERE kind='cancelled' AND task IS NOT NULL").map((r) => r.task)),
    fetched: new Set(store.all("SELECT run FROM inbox WHERE kind IN ('done','partial-refusal') AND read_at IS NOT NULL").map((r) => r.run)),
    records: new Map(store.all('SELECT * FROM outcomes').map((r) => [r.task, r])),
  };
}

// 主窗让它返过的工：续跑、带原因的插话、换人重派。why 是主窗填的，没填是 null
export function reworksOf(f, t) {
  const runs = f.runs.get(t.id) ?? [], events = f.events.get(t.id) ?? [];
  const find = (ref, kind) => events.findLast((e) => e.kind === kind && e.ref === ref);
  const make = (via, ref, prior, at) => {
    const e = find(ref, 'rework'), fix = find(ref, 'rework-why');
    return { via, ref, prior, at: e?.at ?? at, seq: Math.max(e?.seq ?? 0, fix?.seq ?? 0), why: fix?.why ?? e?.why ?? null, detail: fix?.detail ?? e?.detail ?? null };
  };
  const list = [];
  for (const m of f.turns.get(t.id) ?? []) list.push(make('resume', m.ref, runs.findLast((r) => r.id < m.run)?.end_reason ?? null, m.at));
  for (const e of events) if (e.kind === 'rework' && e.via === 'say') list.push(make('say', e.ref, null));
  for (const c of f.children.get(t.id) ?? []) {
    const r = make('retry', c.id, runs.at(-1)?.end_reason ?? null, c.created_at);
    // 重派的活没开跑就撤了、主窗又没说原因的，当没发生过
    if (r.why || (f.runs.has(c.id) || !f.cancelled.has(c.id))) list.push(r);
  }
  // 拒绝只进拒绝统计：没填原因时，拒绝后的续跑、有拒绝记录的换人重派都不算返工
  return list.filter((r) => r.why !== 'none' && (r.why || (r.prior !== 'refused' && !(r.via === 'retry' && f.refused.has(t.id)))));
}

// 一个任务现在的结论。null = 不计（没开跑、整项拒绝）；state: judged 有结论 / pending 还没有 / void 已作废
export function judgeOutcome(f, t) {
  const runs = f.runs.get(t.id);
  if (!runs || f.refused.get(t.id)?.whole) return null;
  const rec = f.records.get(t.id), last = runs.at(-1);
  if (rec?.void_reason) return { state: 'void', source: rec.source, detail: rec.void_reason, at: rec.at };
  const reworks = reworksOf(f, t);
  // 记过的结论之后又返工了，旧结论不作数；导入推断的让位给主窗填过的原因
  const held = rec && !reworks.some((r) => r.seq > rec.seq || (rec.source !== 'confirmed' && r.why));
  if (held) return { state: 'judged', verdict: rec.verdict, cause: rec.cause, source: rec.source, detail: rec.detail, at: rec.at };
  if (!last.ended_at) return { state: 'pending' };
  const judged = (verdict, cause, source, detail = null) => ({ state: 'judged', verdict, cause, source, detail, at: last.ended_at });
  if (reworks.length) {
    const causes = reworks.map(causeOf);
    if (rec?.cause) causes.push(rec.cause);
    const verdict = last.end_reason !== 'done' || reworks.some((r) => r.via === 'retry') ? 'failed' : 'reworked';
    const cause = WORST.find((c) => causes.includes(c));
    // 原因是主窗说的才算确认；以前记过「一次做成」、后来又返工的不算
    const said = reworks.some((r) => r.why) || (rec?.source === 'confirmed' && rec.cause === cause);
    return judged(verdict, cause, said ? 'confirmed' : 'auto', reworks.findLast((r) => r.detail)?.detail ?? rec?.detail ?? null);
  }
  if (last.end_reason === 'done') return f.fetched.has(last.id) ? judged('first_pass', null, 'auto') : { state: 'pending' };
  if (EXTERNAL.has(last.end_reason)) return judged('failed', 'external', 'auto');
  if (last.end_reason === 'failed') return judged('failed', f.sessions.has(t.id) ? 'unspecified' : 'external', 'auto');
  return { state: 'pending' }; // 结果不明：等主窗看
}

// 没做成的活后来是谁做成的：沿 retry_of 往下找
function successor(f, t, seen = new Set()) {
  for (const c of f.children.get(t.id) ?? []) {
    if (seen.has(c.id)) continue; seen.add(c.id);
    const o = judgeOutcome(f, c);
    if (o && f.runs.get(c.id).at(-1).end_reason === 'done' && o.verdict !== 'failed' && o.state !== 'void') return { client: c.client, model: c.model, effort: c.effort ?? 'none', task: c.id };
    const next = successor(f, c, seen); if (next) return next;
  }
  return null;
}

const wanted = (q, matches) => (t) => (matches ? matches(t.category) : !q.category || t.category === q.category) && ['client', 'model', 'difficulty'].every((k) => !q[k] || t[k] === q[k]) && (!q.effort || (t.effort ?? 'none') === q.effort);

// byDifficulty：同一个型号和档位再按活的难度分开数，旧任务没有难度的归在 null。
// rounds 是返工轮数，一个任务返三轮算三；还没结论的任务已经返过的也数
export function outcomeStats(store, q = {}, matches = null) {
  const f = outcomeFacts(store), rows = new Map();
  for (const t of f.tasks.filter(wanted(q, matches))) {
    // 多账号接力没有可归给单一模型的独立成绩，逐条记录仍保留。
    if (f.relayed.has(t.id)) continue;
    const o = judgeOutcome(f, t);
    if (!o || o.state === 'void') continue;
    const id = { client: t.client, model: t.model, effort: t.effort ?? 'none', category: matches ? q.category : t.category, ...(q.byDifficulty ? { difficulty: t.difficulty ?? null } : {}) }, key = JSON.stringify(Object.values(id));
    let r = rows.get(key);
    if (!r) rows.set(key, r = { ...id, dispatched: 0, judged: 0, pending: 0, firstPass: 0, noObjection: 0, reworked: 0, failed: 0, rounds: 0, ability: 0, abilityInferred: 0, unclearTask: 0, external: 0, userChange: 0, unspecified: 0, confirmed: 0, auto: 0, inferred: 0 });
    r.dispatched++;
    r.rounds += reworksOf(f, t).length;
    if (o.state === 'pending') { r.pending++; continue; }
    r.judged++; r[o.source]++;
    r[{ first_pass: 'firstPass', reworked: 'reworked', failed: 'failed' }[o.verdict]]++;
    if (o.verdict === 'first_pass' && o.source === 'auto') r.noObjection++;
    if (o.cause) r[{ unclear_task: 'unclearTask', user_change: 'userChange' }[o.cause] ?? o.cause]++;
    if (o.cause === 'ability' && o.source === 'inferred') r.abilityInferred++;
  }
  return [...rows.values()].map((r) => {
    const rate = r.judged ? Math.round(r.ability / r.judged * 1000) / 10 : null;
    return { ...r, rate, smallSample: r.judged < 5, raiseEffort: r.effort !== 'none' && r.ability >= RAISE.times && rate >= RAISE.percent }; // 不分档位的没档可加
  }).sort((a, b) => b.ability - a.ability || b.dispatched - a.dispatched);
}

// 逐条，新的在前。pending 为真时连还没有结论的一起列
export function outcomeList(store, { verdict, cause, source, pending = false, task, ...q } = {}, matches = null) {
  const f = outcomeFacts(store), out = [];
  for (const t of f.tasks.filter(wanted(q, matches))) {
    if (task && t.id !== task) continue;
    const o = judgeOutcome(f, t);
    if (!o || (o.state === 'pending' && !pending)) continue;
    if ((verdict && o.verdict !== verdict) || (cause && o.cause !== cause) || (source && o.source !== source)) continue;
    const rec = f.records.get(t.id);
    const named = rec?.done_model && !rec.void_reason ? { client: rec.done_client, model: rec.done_model, effort: rec.done_effort, task: null } : null;
    out.push({ task: t.id, name: t.name, parent: t.parent, parentName: t.parent_name, category: t.category, client: t.client, model: t.model, effort: t.effort ?? 'none', difficulty: t.difficulty ?? null, createdAt: t.created_at,
      state: o.state, verdict: o.verdict ?? null, verdictLabel: o.state === 'void' ? '已作废' : o.state === 'pending' ? '还没结论' : o.verdict === 'first_pass' && o.source === 'auto' ? '一次做成（没有异议）' : VERDICTS[o.verdict],
      cause: o.cause ?? null, causeLabel: CAUSES[o.cause] ?? null, source: o.source ?? null, sourceLabel: SOURCES[o.source] ?? null, detail: o.detail ?? null, evidence: rec?.evidence ?? null,
      reworks: reworksOf(f, t).sort((a, b) => a.at - b.at).map((r) => ({ at: r.at, via: r.via, cause: causeOf(r), causeLabel: CAUSES[causeOf(r)], detail: r.detail })),
      doneBy: o.verdict === 'failed' ? named ?? successor(f, t) : named, at: o.at ?? null });
  }
  return out.sort((a, b) => (b.at ?? b.createdAt) - (a.at ?? a.createdAt));
}
