#!/usr/bin/env node
// 后台任务的 MCP 服务 agent_tasks。标准输入输出，只转调本机接口；主窗是谁由这里自己认，不让 AI 填。
import { reviewSchema, reviewConfig } from './lib/cross-review.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import readline from 'node:readline';
import { agentOf } from '../src/agents/index.mjs';
import { loadConfig } from '../src/config.mjs';
import { loadSettings } from './lib/settings.mjs';
import { call as callApi } from './lib/client.mjs';
import { createIdentity } from './lib/whoami.mjs';
import { sharedScript } from './lib/shared-scripts.mjs';
import { TIERS, adapters } from './lib/adapters.mjs';
import { DIFFICULTIES, DIFFICULTY_HELP, MISFIT_HELP } from '../src/difficulty.mjs';
import { marksOf, modelText, suggested, tieBreak } from '../src/selection.mjs';
import { SHELL } from '../window/bin/dispatch-retired.mjs';
import { CAUSES, VERDICTS, WHYS, WHY_HELP } from './lib/outcomes.mjs';

const str = (description, x = {}) => ({ type: 'string', description, ...x }), list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const ID = str('任务编号，可只写前 8 位'), REQ = str('这次操作的唯一编号，重试沿用');
const why = (when) => str(`${when}：${WHY_HELP}。不填照常执行，记成未说明`, { enum: WHYS }), WHY_DETAIL = str('一句话：具体哪里不行');
const tool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });
const DIFFICULTY = str(DIFFICULTY_HELP, { enum: Object.keys(DIFFICULTIES) }), MISFIT = { type: 'boolean', description: MISFIT_HELP };
const SKIP_HELP = '用户当次点名要用标了 skip 的低额度号时填 true：写明 account 和 model，chosen_by:user，user_quote 摘他一句原话。只对这一次有效；用完、停用的照样不行';
const QUOTE_HELP = '用户点名（不派名单里的型号只有点名才派，会核原话）、用「点名才用」的号、allow_skip 或 allow_misfit 时填：逐字摘他在本窗（或本窗接手的前任窗口）亲口说过的一句，说法不限，不用让他重打。是不是这个意思由你判断';
export { quotaHint, quotaLine } from './lib/dispatch-policy.mjs';
import { quotaHint, quotaLine, recommendedClients } from './lib/dispatch-policy.mjs';

const { guide: GUIDE } = loadConfig().scheduler;
export const TOOLS = [
  tool('options', '列出现在能派的 AI、账号、模型、档位、额度和拒绝记录，型号后面标着档。派活前先看。', { category: str('任务类别，写 lanes 里的名字，会带上推荐顺序和同类的拒绝记录'), difficulty: str('难度，连 category 一起写就按看板推荐账号', { enum: Object.keys(DIFFICULTIES) }), client: str('只看某一家'),
    equally_suitable: { type: 'array', minItems: 2, uniqueItems: true, items: { type: 'string', enum: Object.keys(adapters) }, description: '几家同等合适、想按额度挑时填，回里面额度最多的那个号' } }),
  tool('dispatch', `派一个后台任务，不开窗口。难度、AI、模型、档位必须写明。先按中控台派活操作指南${GUIDE ? `（${GUIDE}）` : ''}选型表定档，攻坚档只给难活。做完会通知本窗。`, {
    cross_review: reviewSchema, request_id: REQ, name: str('任务名，一眼看出做什么'), category: str('任务类别，写 options 里 lanes 的名字'), difficulty: DIFFICULTY, prompt: str('任务正文，和 prompt_file 二选一'), prompt_file: str('任务正文所在文件的绝对路径'), cwd: str('工作目录绝对路径'),
    client: str('哪家 AI，照 options'), model: str('模型，照 options'), effort: str('档位，不分档位写 none'), chosen_by: str('user 用户点名，main 本窗指定', { enum: ['user', 'main'] }), reason: str('选它的理由'),
    user_quote: str(QUOTE_HELP), account: str('账号，不写就在同家自动号里挑额度多的'), allow_skip: { type:'boolean', description: SKIP_HELP }, allow_misfit: MISFIT, company_confirmed: { type: 'boolean', description: '用户本次确认过用公司号才填 true' },
    paths: list('会改的目录或文件，和别的任务撞了会排队'), devices: list('要用的模拟器，如 ld3，同一台会排队；只登记，不代为领用'), retry_of: str('换人重派时（拒绝、没做成、外部原因）填原任务编号。原任务有拒绝记录时，公司号可直接当后备，不用确认'), why: why('带 retry_of 时填，为什么换人重派'), why_detail: WHY_DETAIL }, ['request_id', 'name', 'category', 'difficulty', 'cwd', 'client', 'model', 'effort', 'chosen_by', 'reason']),
  tool('tasks', '列本窗任务，填 task 看详情和授权', { handoff_from: str('自动交接时读取指定旧面板给本窗的待接交接正文'), task: ID, status: str('如 running、done'), all: { type: 'boolean', description: '含其他主窗' } }),
  tool('result', '取结果并签收', { task: ID, offset: { type: 'integer', minimum: 0, description: '续读起点，最多6000字' },
    notice: { type: 'integer', minimum: 1, description: '填 inbox 的 background 编号，收下结果并停进程' } }, ['task']),
  tool('say', '插话，已结束则续跑', { task: ID, text: str('内容'), tier: str('now 立即，step 当前步骤后（默认），restart 停下再续', { enum: TIERS }), request_id: REQ, why: why('任务已结束、这句话会让它返工时填，为什么返工'), why_detail: WHY_DETAIL }, ['task', 'text', 'request_id']),
  tool('stop', '停任务并清进程', { task: ID, why: str('原因') }, ['task']),
  tool('reassign', '改派未开跑的任务，保留内容和排队位置。参数和把关同 dispatch。', { task: ID, category: str('改成哪类，同 dispatch'), difficulty: str('活的难度，同 dispatch', { enum: Object.keys(DIFFICULTIES) }), client: str('换成哪家 AI，照 options'), model: str('模型'), effort: str('档位，不分档位写 none'),
    account: { type: 'string' }, chosen_by: { type: 'string', enum: ['user', 'main'] }, reason: str('为什么换'), user_quote: { type: 'string' },
    allow_skip: { type: 'boolean' }, allow_misfit: { type: 'boolean' }, company_confirmed: { type: 'boolean' } }, ['task', 'difficulty', 'client', 'model', 'effort', 'chosen_by', 'reason']),
  tool('merge', '合并：把还在排队的任务并进另一个任务。目标在排队就并进正文，目标在跑就作为补充说明发给它。被并的任务撤掉，显示已合并。', { from: str('要并掉的排队任务编号'), into: str('并进哪个任务'), note: str('为什么合并，一句话') }, ['from', 'into']),
  tool('resume', '让已结束的任务在原会话里接着做。', { task: ID, text: str('要它做什么，不写就是接着做完'), request_id: REQ, why: why('为什么要接着做'), why_detail: WHY_DETAIL }, ['task', 'request_id']),
  tool('inbox', '本窗未读消息，ack 签收，for_user 转用户并弹通知。', { ack: { type: 'array', items: { type: 'integer' }, description: '签收编号' }, for_user: { type: 'integer', description: '转交编号' }, all: { type: 'boolean', description: '含已读' } }),
  tool('permit', '答复任务的授权请求或提问。', { id: str('授权编号，在 tasks 详情里'), decision: str('允许或拒绝', { enum: ['allow', 'deny'] }), answers: { type: 'object', description: '提问类：{ 问题原文: 选的答案 }' } }, ['id', 'decision']),
  tool('refusal', '拒绝记录：stats 统计，list 逐条，add 补记本窗任务的拒绝，update 写标签、谁做成了或作废。', { action: str('做什么', { enum: ['stats', 'list', 'add', 'update'] }), client: str('哪家 AI'), model: str('模型'), category: str('任务类别'), task: ID,
    id: { type: 'integer', description: 'update：记录编号' }, reason: str('add：拒绝理由原文'), scope: str('整项或部分', { enum: ['whole', 'partial'] }), part: str('哪部分被拒'), tags: list('内容标签'), done_by: str('后来谁做成了'), void_reason: str('误判作废的理由') }, ['action']),
  tool('outcome', '验收结论（模型能力统计）：set 给本窗任务补记或更正，void 作废，stats 统计，list 逐条。一次做成、取过结果、没返工的会自动记，不用管；验收发现没做成、做错，或要补返工原因时才用 set。', { action: str('做什么', { enum: ['stats', 'list', 'set', 'void'] }), task: ID,
    verdict: str('set：first_pass 一次做成，reworked 返工后做成，failed 没做成。只改最近一次返工的原因时不写', { enum: Object.keys(VERDICTS) }), cause: str(`set：没一次做成的原因。${WHY_HELP}`, { enum: WHYS }), detail: str('set：一句话，具体哪里不行'),
    done_by: { type: 'object', description: 'set：后来由谁做成 { client, model, effort }。用 retry_of 重派的自动接上，不用写' }, void_reason: str('void：作废理由'), client: str('stats、list 过滤：哪家 AI'), model: str('过滤：模型'), effort: str('过滤：档位'), category: str('过滤：任务类别'), difficulty: str('过滤：难度'), by_difficulty: { type: 'boolean', description: '按难度分开数' } }, ['action']),
];
export const INSTRUCTIONS = '后台任务：先 options 看能派谁，再 dispatch。任务有消息时会提醒本窗，用 inbox 看、result 取结果。重试同一操作沿用 request_id。后台任务里的会话不能再派活。';

const NAMES = { string: '文字', integer: '整数', boolean: '真或假', array: '数组', object: '对象' };
const fits = (v, t) => t === 'array' ? Array.isArray(v) : t === 'integer' ? Number.isInteger(v) : t === 'object' ? !!v && typeof v === 'object' && !Array.isArray(v) : typeof v === t;
export function check(schema, args) {
  for (const k of schema.required) if (args[k] === undefined || args[k] === '') throw new Error('缺少参数 ' + k);
  for (const [k, v] of Object.entries(args)) {
    const p = Object.hasOwn(schema.properties, k) ? schema.properties[k] : null;
    if (!p) throw new Error(`没有参数 ${k}，能用的：${Object.keys(schema.properties).join('、')}`);
    if (k === 'cross_review' && Array.isArray(p.type)) { reviewConfig(v); continue; }
    if (!fits(v, p.type) || (p.items && !v.every((x) => fits(x, p.items.type))) || (p.minimum !== undefined && v < p.minimum) || (p.minItems && v.length < p.minItems)) throw new Error(`参数 ${k} 要${NAMES[p.type]}${p.minItems ? `，至少 ${p.minItems} 个` : ''}`);
    const allowed = p.items?.enum;
    if (allowed && !v.every((x) => allowed.includes(x))) throw new Error(`参数 ${k} 里只能填 ${allowed.join('、')}`);
    if (p.enum && !p.enum.includes(v)) throw new Error(`参数 ${k} 只能是 ${p.enum.join('、')}`);
  }
}

const brief = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const tidy = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== false && !(Array.isArray(v) && !v.length)));
const time = (t) => t ? new Date(t).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : null;
const row = (t) => tidy({ cross_review: t.cross_review, review_of: t.review_of, task: t.id.slice(0, 8), name: t.name, status: t.status.label + (t.status.quiet ? `（${t.status.note}）` : ''), waiting_for: t.status.waitingFor ?? t.status.held, ai: [t.account, t.model, t.effort].filter(Boolean).join('/'), continued: t.handoffs || null, unread: t.unread || null });
const models = (o, mark = () => '') => o.models.map((m) => modelText(m) + mark(m));
/** 派活被退回时给 AI 看的话：原因，加现在可用的名单，点名才用、要确认、低额度的都标着。 */
export const rejected = (e) => String(e?.message || e) + (e?.options?.length ? '\n现在可用：' + e.options.map((o) => {
  const marks = Object.values(marksOf(o));
  return `${o.client}/${o.account}：${models(o).join(' ')}${marks.length ? `（${marks.join('；')}）` : ''}`;
}).join('；') : '');
const HEAD = 1500, TAIL = 700, PAGE = 6000;
// 合并后、调度重启前，新的 MCP 连的还是旧调度：新参数它不认但照常执行，新工具它没有。只在回执里说一声
export const RESTART_NOTE = '统计要等调度重启后生效';
// 旧调度不认难度，照常派但没校验
const unchecked = (t) => t.difficulty === undefined ? { difficulty_note: '难度校验要等调度重启后生效，这次没校验' } : {};
const stale = (a, r) => (a.why !== undefined || a.why_detail !== undefined) && !r?.outcomeTracking ? { outcome_note: RESTART_NOTE } : {};

// Only a freshly identified successor can read its pending handoff. The caller
// supplies no file path, target session or account.
async function readPending(from, who) {
  const file = sharedScript('skills/handoff/scripts/handoff-links.mjs');
  const { createHandoffLinks } = await import(pathToFileURL(file).href);
  const links = createHandoffLinks();
  const pending = links.pending(from);
  if (!pending || links.read(from) || pending.from?.paneId !== from || !agentOf(pending.to?.client).window?.handoffByTool ||
      pending.to.paneId !== who.pane || pending.to.sessionId !== who.sessionId ||
      !path.isAbsolute(pending.handoff) || !/\.md$/i.test(pending.handoff)) throw Error('交接待办与本窗不匹配');
  return fs.readFileSync(pending.handoff, 'utf8');
}

export function createTools({ readHandoff = readPending, settings = loadSettings(), env = process.env, identify = createIdentity({ env }), call = (op, args) => callApi(settings, op, args) } = {}) {
  let task = null;
  // 后台任务：先看环境变量；有的客户端不往下传，再问调度程序这个进程在不在任务里
  const insideTask = async () => task ??= env.AGENT_TASK_ID || (await call('whose', { pid: process.pid })).task;
  const me = async () => {
    if (await insideTask()) throw new Error('这是后台任务里的会话，不能派活或操作任务。要派的写进结果，由主窗派');
    return identify();
  };
  // 只是想知道「本窗是谁」时用它：认不出来就算了，不报错（看板按主窗给设置，认不出就用全局的）
  const mySession = async () => { try { return (await insideTask()) ? null : (await identify()).sessionId; } catch { return null; } };

  const tools = {
    async options({ category, difficulty, client, equally_suitable: peers }) {
      const refused = (m) => {
        const r = m.refusals?.[0], o = category ? m.outcomes : null, notes = [];
        if (r && r.refused + r.partial) notes.push(`同类派 ${r.dispatched} 拒 ${r.refused + r.partial}${r.smallSample ? '，样本少' : ''}`);
        if (o?.ability) notes.push(`能力不够 ${o.ability}${o.raiseEffort.length ? `，${o.raiseEffort.join('、')} 档建议加档` : ''}`);
        return notes.length ? `（${notes.join('；')}）` : '';
      };
      const options = await call('options', { category });
      const accounts = suggested(options).filter((o) => !client || o.client === client).map((o) => o.available
        ? tidy({ client: o.client, account: o.account, quota: quotaLine(o.quota) || '未知', ...(o.hint ?? quotaHint(o.quota)), // 旧版调度的名单没有 hint
          models: models(o, refused), needs_user_quote: o.needsUserQuote, needs_user_confirm: o.needsCompanyConfirm, notice: o.notice })
        : { client: o.client, account: o.account, unavailable: brief(o.blocked, 120), ...(o.notice ? { notice: o.notice } : {}) });
      const known = options.flatMap((o) => o.models), old = known.length && !known.some((m) => 'outcomes' in m);
      const tie = peers ? { quota_tie_break: tieBreak(options, peers) } : {};
      // 用户在中控台排的看板说了算；旧调度没有这个操作，照原来的分工答
      const board = await call('board-advice', { category, difficulty, parent: (category && await mySession()) || undefined }).catch((e) => { if (e.code === 'OP') return null; throw e; });
      const lanes = board?.lanes ? { lanes: board.lanes.map(tidy) } : {}; // 有哪些类，派活时 category 照着写
      if (!category) return peers || board?.lanes ? { ...tie, ...lanes, accounts } : accounts;
      const advice = board
        ? { lane: board.laneLabel, dispatch_order: board.order.map((x) => tidy({ step: Number.isInteger(x.step) ? x.step + 1 : null, account: x.account, client: x.client, model: x.model, effort: x.effort, named_by_board: x.namedByBoard })),
            not_used_now: board.skipped.slice(0, 8).map((s) => `${s.account}：${s.why}`), board_problem: board.problems?.length ? board.problems.join('；') : undefined }
        : {};
      return { ...tie, ...lanes, recommended: board?.recommended ?? recommendedClients(settings, category, options), note: (board?.note ?? settings.categoryClientNote) || undefined, ...advice, accounts, ...(old ? { outcome_note: RESTART_NOTE } : {}) };
    },
    async dispatch(a) {
      const who = await me();
      if (!a.prompt === !a.prompt_file) throw new Error('prompt 和 prompt_file 写一个');
      for (const k of ['cwd', 'prompt_file']) if (a[k] && !path.isAbsolute(a[k])) throw new Error(`${k} 要写绝对路径`);
      const t = await call('dispatch', { cross_review: a.cross_review, requestId: a.request_id, shell: SHELL, difficulty: a.difficulty, allowMisfit: a.allow_misfit, parent: who.sessionId, parentName: who.name, parentClient: who.client, name: a.name, category: a.category, prompt: a.prompt ?? fs.readFileSync(a.prompt_file, 'utf8'), cwd: a.cwd,
        client: a.client, model: a.model, effort: a.effort, account: a.account, chosenBy: a.chosen_by, reason: a.reason, userQuote: a.user_quote, allowSkip: a.allow_skip, companyConfirmed: a.company_confirmed, paths: a.paths, devices: a.devices,
        why: a.why, whyDetail: a.why_detail, retryOf: a.retry_of && (await call('show', { task: a.retry_of })).id });
      return { ...row(t), ...(t.warning ? { warning: t.warning } : {}), ...(t.reminder ? { reminder: t.reminder } : {}), ...unchecked(t), ...stale(a, t), ...(t.duplicate ? { note: '这个请求已经派过，没有重派' } : {}) };
    },
    async tasks({ task: id, status, all, handoff_from: from }) {
      if (from !== undefined) {
        if (all || id || status || !/^w[a-z0-9]+:p[a-z0-9]+$/i.test(from)) throw Error('交接只查本窗任务，需指定旧面板');
        const who = await me();
        if (!agentOf(who.client).window?.handoffByTool || !who.pane || !who.sessionId || who.pane === from) throw Error('无法核验 Codex 续窗');
        const rows = await call('list', { parent: who.sessionId });
        const body = await readHandoff(from, who);
        return { handoff: { from, pane: who.pane, sessionId: who.sessionId, body }, tasks: rows.slice(0, 20).map(row) };
      }
      if (!id) {
        const parent = all ? undefined : (await me()).sessionId, rows = await call('list', { parent, status });
        return { tasks: rows.slice(0, 20).map((t) => all ? { ...row(t), parent: t.parentName ?? t.parent } : row(t)), ...(rows.length > 20 ? { more: rows.length - 20 } : {}) };
      }
      const t = await call('show', { task: id });
      return tidy({ ...row(t), parent: t.parentName ?? t.parent, cwd: t.cwd, devices: t.devices, difficulty: DIFFICULTIES[t.difficulty], reason: t.reason, prompt: brief(t.prompt, 300),
        runs: t.runList.slice(-6).map((r) => tidy({ n: r.n, from: time(r.startedAt), to: time(r.endedAt), result: r.reasonLabel, detail: brief(r.detail, 200) })), messages: t.messages.slice(-5).map((m) => ({ failed: '（没送到）', lost: '（没核到送达）', pending: '（在核对送没送到）' }[m.state] ?? '') + brief(m.text, 120)),
        permissions: t.permissions.map((p) => tidy({ id: p.id, title: p.title, detail: brief(JSON.stringify(p.detail.input ?? p.detail), 1200) })), refusals: t.refusals.map((r) => brief(r.reason, 200)) });
    },
    async result({ task: id, offset, notice }) {
      const who = notice !== undefined ? await me() : await insideTask() ? null : await identify().catch(() => null);
      if (notice !== undefined) await call('collect', { task: id, notice, by: who.sessionId });
      const r = await call('result', { task: id, ack: who?.sessionId });
      const text = r.text ?? '', size = text.length, head = { ...tidy({ cross_review: r.cross_review, review_of: r.review_of, task: r.task.slice(0, 8), name: r.name, status: r.status.label, detail: brief(r.detail, 400), renewals: r.renewals }), chars: size };
      if (offset !== undefined) return { ...head, offset, text: text.slice(offset, offset + PAGE), ...(offset + PAGE < size ? { next_offset: offset + PAGE } : {}) };
      return size <= HEAD + TAIL + 300 ? { ...head, text } : { ...head, text: `${text.slice(0, HEAD)}\n…（中间省略 ${size - HEAD - TAIL} 字，用 result 的 offset=${HEAD} 取）…\n${text.slice(-TAIL)}` };
    },
    async say(a) {
      const who = await me(), r = await call('say', { task: a.task, text: a.text, tier: a.tier, requestId: a.request_id, why: a.why, whyDetail: a.why_detail, by: who.sessionId });
      return { delivered: r.label, ...(r.note ? { how: r.note } : {}), ...(r.reminder ? { reminder: r.reminder } : {}), ...stale(a, r), ...(r.duplicate ? { note: '这条已经送过' } : {}) };
    },
    async stop({ task: id, why }) { const who = await me(); return row(await call('stop', { task: id, why, by: who.sessionId })); },
    async reassign(a) {
      const who = await me();
      const t = await call('reassign', { task: a.task, category: a.category, shell: SHELL, difficulty: a.difficulty, allowMisfit: a.allow_misfit, client: a.client, model: a.model, effort: a.effort, account: a.account, chosenBy: a.chosen_by, reason: a.reason, userQuote: a.user_quote, allowSkip: a.allow_skip, companyConfirmed: a.company_confirmed, by: who.sessionId });
      return { ...row(t), ...(t.warning ? { warning: t.warning } : {}), ...unchecked(t) };
    },
    async merge({ from, into, note }) {
      const who = await me(), r = await call('merge', { from, into, note, by: who.sessionId });
      return { merged: row(r.from), into: row(r.into), how: r.how };
    },
    async resume(a) {
      const who = await me(), r = await call('resume', { task: a.task, text: a.text, requestId: a.request_id, why: a.why, whyDetail: a.why_detail, by: who.sessionId });
      return { resumed: true, ...(r?.reminder ? { reminder: r.reminder } : {}), ...stale(a, r) };
    },
    async inbox({ ack, for_user: user, all }) {
      const who = await me(), out = {};
      if (user !== undefined) { await call('escalate', { id: user, by: who.sessionId }); out.sent_to_user = user; }
      if (ack?.length) out.acked = (await call('ack', { ids: ack, parent: who.sessionId })).acked;
      const rows = await call('inbox', { parent: who.sessionId, all });
      return { ...out, messages: rows.slice(-20).map((i) => tidy({ id: i.id, task: i.task.slice(0, 8), name: i.name, kind: i.kind, at: time(i.at), summary: i.summary, for_user: !!i.forUser })), ...(rows.length > 20 ? { older: rows.length - 20 } : {}) };
    },
    async permit({ id, decision, answers }) { const who = await me(); return call('permit', { id, decision, by: who.sessionId, ...(answers ? { response: { updatedInput: { answers } } } : {}) }); },
    async refusal({ action, client, model, category, task: id, ...a }) {
      if (action === 'stats') return call('refusal-stats', { client, model, category });
      if (action === 'list') {
        const rows = await call('refusals', { client, model, category });
        return { total: rows.length, refusals: rows.slice(0, 20).map((r) => tidy({ id: r.id, at: time(r.at), ai: `${r.client}/${r.model}`, category: r.category, scope: r.scope, part: brief(r.part, 120), reason: brief(r.reason, 200), tags: r.tags, done_by: r.done_by, void: r.void_reason })) };
      }
      const who = await me();
      if (action === 'add') {
        if (!id || !a.reason) throw new Error('add 要写 task 和 reason');
        return call('refusal-add', { task: id, reason: a.reason, scope: a.scope, part: a.part, tags: a.tags, by: who.sessionId });
      }
      if (a.id === undefined) throw new Error('update 要写 id');
      await call('refusal-update', { id: a.id, tags: a.tags, doneBy: a.done_by, part: a.part, voidReason: a.void_reason, by: who.sessionId });
      return { updated: a.id };
    },
    async outcome({ action, task: id, verdict, cause, detail, done_by: doneBy, void_reason: voidReason, client, model, effort, category, difficulty, by_difficulty: byDifficulty }) {
      const q = { client, model, effort, category, difficulty, byDifficulty };
      if (action === 'stats') {
        const rows = await call('outcome-stats', q);
        return { total: rows.length, rows: rows.slice(0, 30).map((r) => tidy({ ai: [r.client, r.model, r.effort].join('/'), category: r.category, difficulty: byDifficulty ? DIFFICULTIES[r.difficulty] ?? '没填' : null, dispatched: r.dispatched, pending: r.pending, first_pass: r.firstPass, no_objection: r.noObjection, reworked: r.reworked, failed: r.failed,
          ability: r.ability, ability_inferred: r.abilityInferred, unspecified: r.unspecified, confirmed: r.confirmed, inferred: r.inferred, ability_rate: r.ability ? `${r.rate}%` : null, small_sample: r.smallSample, advice: r.raiseEffort ? '建议加档' : null })) };
      }
      const one = (r) => tidy({ task: r.task.slice(0, 8), name: r.name, ai: [r.client, r.model, r.effort].join('/'), category: r.category, verdict: r.verdictLabel, cause: r.causeLabel, source: r.sourceLabel, detail: brief(r.detail, 160), done_by: r.doneBy && [r.doneBy.client, r.doneBy.model, r.doneBy.effort].filter(Boolean).join('/') });
      if (action === 'list') {
        const rows = await call('outcomes', { ...q, task: id });
        return { total: rows.length, outcomes: rows.slice(0, 20).map(one) };
      }
      const who = await me();
      if (!id) throw new Error(action + ' 要写 task');
      if (action === 'void') {
        if (!voidReason) throw new Error('void 要写 void_reason');
        return one(await call('outcome-set', { task: id, voidReason, by: who.sessionId }));
      }
      const saved = await call('outcome-set', { task: id, verdict, cause, detail, doneBy, by: who.sessionId });
      return { ...one(saved), ...(saved.state === 'pending' ? { note: '原因记下了，这轮做完才算结论' } : {}) };
    },
  };
  const outcome = tools.outcome;
  // 旧调度回「没有这个操作」
  tools.outcome = (a) => outcome(a).catch((e) => { if (e.code === 'OP') return { outcome_note: RESTART_NOTE }; throw e; });
  return tools;
}

// 最小的 MCP 应答：一行一条 JSON
export function serveLines(handle, { input = process.stdin, output = process.stdout } = {}) {
  const send = (m) => output.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const lines = readline.createInterface({ input });
  lines.on('line', async (l) => {
    if (!l.trim()) return;
    let m; try { m = JSON.parse(l); } catch { return send({ id: null, error: { code: -32700, message: '不是合法的 JSON' } }); }
    if (m.id === undefined || !m.method) return; // 通知不用回
    try { send({ id: m.id, result: await handle(m.method, m.params) }); } catch (e) { send({ id: m.id, error: { code: e.rpc ?? -32603, message: e.message } }); }
  });
  return { lines, send };
}

export function serve(tools, io) {
  const text = (s, isError) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError } : {}) });
  const handle = async (method, p) => {
    if (method === 'initialize') return { protocolVersion: p?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'agent_tasks', version: '1.0.0' }, instructions: INSTRUCTIONS };
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools: TOOLS };
    if (method !== 'tools/call') throw Object.assign(new Error('不支持：' + method), { rpc: -32601 });
    const t = TOOLS.find((x) => x.name === p?.name), args = p?.arguments ?? {};
    if (!t) return text('没有这个工具：' + p?.name, true);
    try { check(t.inputSchema, args); return text(JSON.stringify(await tools[t.name](args))); }
    catch (e) { return text(rejected(e), true); }
  };
  return serveLines(handle, io).lines;
}
if (import.meta.main) serve(createTools()).on('close', () => process.exit(0));
