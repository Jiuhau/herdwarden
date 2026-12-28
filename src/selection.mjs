// 选号全仓只有这一份：这个号现在能不能派、为什么不能、同家几个号怎么排。
// 后台派活、独立窗口、交接换号和 options 名单都从这里取。名单上标了什么，派的时候就按什么办。
import fs from 'node:fs';
import { heldClients, heldNotice } from './multi-account.mjs';
import { modeAt } from './schedule.mjs';
import { DIFFICULTIES, fittingEfforts, gradeText, isDifficulty, misfit } from './difficulty.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** 这一次没读到时，多久以内的上一次读数还参与判断；更早的只给人看。 */
const RECENT_MS = 10 * MINUTE;
/** 读成功的读数多久算旧，默认值；管家配置的 quotaRefresh.staleMinutes 可改。 */
const STALE_MS = 30 * MINUTE;
const LOW = 10, SOON_MS = 2 * HOUR; // 剩不到这个百分比算低；离重置不到两小时的低额度照派
/** 干重活时周额度一小时大约用掉百分之几，默认值；管家配置的 quotaRefresh.weeklyPerHour 可改。 */
const WEEKLY_PER_HOUR = 2;
const WEEKLY_MIN = 3; // 周额度只剩这点以下，派过去做不了什么，不算用不完
const MODE = { auto: '自动', named: '点名才用', off: '停用' }; // 和中控台「派活」页的说法一致

export class Rejected extends Error {
  constructor(code, message, options) { super(message); this.code = code; this.options = options; }
}

const spanText = (ms) => ms < HOUR ? `${Math.max(1, Math.round(ms / MINUTE))} 分钟` : ms < 48 * HOUR ? `${Math.round(ms / HOUR)} 小时` : `${Math.round(ms / 24 / HOUR)} 天`;
const untilText = (ms) => `${spanText(ms)}后重置`;
const agoText = (at, now) => now - at < MINUTE ? '刚才' : `${spanText(now - at)}前`;

// ---- 读额度 ----

/**
 * 额度结果文件的读取器。这一下读不开（正在替换、内容写了一半）就用上一次读成功的，并把原因放在 problem 里。
 * 返回 { accounts, problem }；一次都没读成功过时 accounts 是 null。
 */
export function createQuotaBook(file, { read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  let good = null, goodAt = 0;
  return (now = Date.now()) => {
    let failed;
    for (let i = 0; i < 3; i++) {
      try {
        const accounts = JSON.parse(read(file)).accounts;
        if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) throw new Error('内容不对');
        good = accounts; goodAt = now;
        return { accounts, problem: null };
      } catch (e) {
        failed = e;
        if (e.code === 'ENOENT') break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // 多半是正在替换，等一下再读
      }
    }
    if (failed.code === 'ENOENT' && !good) return { accounts: null, problem: '还没有额度结果文件' };
    const why = `额度结果文件这一下读不开（${failed.code ?? '内容不完整'}）`;
    return good ? { accounts: good, problem: `${why}，用的是${agoText(goodAt, now)}读到的` } : { accounts: null, problem: why };
  };
}

// 没读到重置时间的，过了这个周期自己的长度就一定重置过了；认不出是哪个周期的按最短的算
const PERIOD = { five_hour: 5 * HOUR, week: 7 * 24 * HOUR, month: 31 * 24 * HOUR };
// 过了重置点的旧读数不作数，也不推成满额。at 是读到它的时间
const current = (windows, now, at) => windows.map((w) => w.state === 'known' && (w.resetsAt || at + (PERIOD[w.key] ?? PERIOD.five_hour)) <= now ? { ...w, state: 'unknown', remainingPercent: null } : w);
function judged(reading, now) {
  const windows = current(reading.windows, now, reading.observedAt), known = windows.filter((w) => w.state === 'known');
  const empty = known.find((w) => w.remainingPercent < 1);
  const state = empty ? 'empty' : known.length || windows.some((w) => w.state === 'unlimited') ? 'ok' : 'unknown';
  return { state, ...(empty ? { reason: `${empty.label}额度用完` } : state === 'unknown' ? { reason: '读数已过重置时间，还没有新读数' } : {}), observedAt: reading.observedAt, windows };
}

/**
 * 结果文件里一个账号的那一行，判成能给人看、也能拿来挑号的样子。
 * state：ok、empty（用完）、unknown。recent：这次没读到，用的是十分钟内的上一次读数，why 是没读到的原因。
 * last：更早的读数，只给人看。failure：这次没读到的类别。
 * stale：读成功过，但已经超过 staleMs（多半是采集停了）。和这次没读到一样按未知算，排在最后、不推荐；
 *   只有「用完」和「低额度」还认到重置为止（没读到重置时间的，认满一个周期）：没重置之前额度只会更少，旧读数说不够就是不够。
 */
export function quotaOf(row, { now = Date.now(), staleMs = STALE_MS, problem = null, noQuotaText = null } = {}) {
  const note = problem ? { problem } : {};
  if (row?.status === 'login_only') return { state: 'unknown', loginOnly: true, reason: row.reason || noQuotaText || '官方不提供剩余额度', windows: [], ...note };
  if (!row) {
    if (noQuotaText) return { state: 'unknown', loginOnly: true, reason: noQuotaText, windows: [], ...note };
    return { state: 'unknown', reason: problem ?? '没有额度记录', windows: [] };
  }
  try {
    if (row.status === 'ok') {
      const quota = judged(row, now);
      if (quota.state === 'unknown' || !(now - row.observedAt > staleMs)) return { ...quota, ...note };
      if (quota.state === 'empty') return { ...quota, stale: true, reason: `${quota.reason}（${agoText(row.observedAt, now)}的读数）`, ...note };
      return { state: 'unknown', stale: true, reason: `读数太旧，是${agoText(row.observedAt, now)}的`, windows: [], ...note, last: { observedAt: row.observedAt, windows: quota.windows } };
    }
    const why = row.failure?.text ?? row.reason ?? '没说原因', failure = row.failure?.kind ? { failure: row.failure.kind } : {};
    const last = Array.isArray(row.last?.windows) && Number.isFinite(row.last.observedAt) ? row.last : null;
    if (last && now - last.observedAt <= RECENT_MS) {
      const quota = judged(last, now);
      if (quota.state !== 'unknown') return { ...quota, recent: true, why, ...failure, ...note };
    }
    return { state: 'unknown', reason: why, windows: [], ...failure, ...note, ...(last ? { last: { observedAt: last.observedAt, windows: current(last.windows, now, last.observedAt) } } : {}) };
  } catch { return { state: 'unknown', broken: true, reason: '额度记录读不懂', windows: [] }; }
}

const windowsText = (windows, now) => windows.map((w) => `${w.label}剩 ${w.remainingPercent ?? '?'}%` + (w.resetsAt > now ? `（${untilText(w.resetsAt - now)}）` : '')).join('，');
/** 名单上的额度那一栏，都带上是多久前读的。读不到、太旧的写明为什么、上一次读到多少。 */
export function quotaLine(q, now = Date.now()) {
  const line = windowsText(q.windows, now), tail = q.problem ? `（${q.problem}）` : '';
  if (q.loginOnly) return q.reason + tail;
  if (q.recent) return `${line}（${agoText(q.observedAt, now)}的读数，这次没读到：${q.why}）${tail}`;
  if (q.stale && q.state === 'unknown') return `${q.reason}，按未知算；当时${windowsText(q.last.windows, now)}，只供参考${tail}`;
  // 旧版调度给的行没有这几个字段，照原样显示
  if (q.state === 'unknown' && q.reason) return `读不到：${q.reason}` + (q.last ? `；${agoText(q.last.observedAt, now)}读到 ${windowsText(q.last.windows, now)}，只供参考` : line ? `（${line}）` : '') + (q.reason === q.problem ? '' : tail);
  return line + (line && Number.isFinite(q.observedAt) ? `（${agoText(q.observedAt, now)}的读数${q.stale ? '，旧了' : ''}）` : '') + tail;
}

const USE_FIRST = '，重置前用不完，先用它';
/** 标了先派的号没被选上时提醒的那句；没标的是 null。 */
export const wasteNote = (o) => o?.hint?.use_first ? `${o.account} ${o.hint.use_first.replace(USE_FIRST, '')}，不用就浪费了` : null;

/**
 * 额度别浪费（用户 2026-12-18 定）：快重置还剩不少的先派（use_first），快用完又不会马上重置的先跳过（skip）。
 * 周额度还看重置前用不用得完：一天内重置、照 weeklyPerHour 一直用也用不完的，剩得少也先派，不当低额度跳过。
 * 快用完但两小时内就重置的照派，caution 写明可能中途用完。挑号和名单用的都是这一个判断。
 * 读数太旧的只认低额度那一头，见 quotaOf 的 stale。
 */
export function quotaHint(q, now = Date.now(), { weeklyPerHour = WEEKLY_PER_HOUR } = {}) {
  if (q.stale && q.last) {
    // 旧读数说不准现在还剩多少，不拿来说「用不完」
    const { skip } = quotaHint({ windows: q.last.windows }, now, { weeklyPerHour: Infinity });
    return skip ? { skip: skip.replace('，', `（${agoText(q.last.observedAt, now)}的读数），`) } : {};
  }
  const known = q.windows.filter((w) => w.state === 'known' && typeof w.remainingPercent === 'number');
  const left = (w) => (w.resetsAt ?? Infinity) - now, name = (w) => w.label.replace(/\s+$/, '') + '额度';
  const week = (w) => w.key === 'week' || /周/.test(w.label);
  const wasted = (w) => /5\s*小时/.test(w.label) ? left(w) <= HOUR && w.remainingPercent >= 40
    : left(w) <= 24 * HOUR && (w.remainingPercent >= 30 || (week(w) && w.remainingPercent >= Math.max(WEEKLY_MIN, weeklyPerHour * left(w) / HOUR)));
  const low = known.filter((w) => w.remainingPercent < LOW && !wasted(w));
  const skip = low.find((w) => left(w) > SOON_MS);
  if (skip) return { skip: `${name(skip)}只剩 ${skip.remainingPercent}%，同类里跳过` };
  const waste = known.find(wasted);
  return { ...(waste ? { use_first: `${name(waste)}剩 ${waste.remainingPercent}%，${untilText(left(waste))}${USE_FIRST}` } : {}),
    ...(low.length ? { caution: `${name(low[0])}余额低（剩 ${low[0].remainingPercent}%），快重置（${untilText(left(low[0]))}），可能中途用完` } : {}) };
}

// ---- 能不能派 ----

/**
 * 逐个账号判一遍。accounts 是总登记里的账号行，quota(id) 给 quotaOf 的结果。
 * paused 停派的账号和原因；problem(account) 接入有没有问题；unloaded(id) 没接进后台、现在派不了的原因。
 * weeklyPerHour 见 quotaHint。needLine：独立窗口和交接换号没有「排队等线路」，线路没通的号现在就开不了窗。line(account) 给刚查到的线路问题，没有就看读额度时的记录。
 */
export function judgeAccounts(accounts, { quota, now = Date.now(), data, paused = {}, problem = () => null, unloaded = () => null, needLine = false, line = () => null, weeklyPerHour } = {}) {
  const heldBy = heldClients(accounts, data);
  return accounts.map((a) => {
    const client = a.client ?? a.tool, set = modeAt(a, now), q = quota(a.id);
    // 没同意多账号自动挑号的那几个，按点名才用算
    const held = heldBy.get(client), notice = held?.rest.includes(a.id) ? heldNotice(client, held.first) : null;
    const permission = notice && set === 'auto' ? 'named' : set, off = a.dispatch === 'off' || !a.launcher;
    const wrong = off ? null : problem(a);
    const down = needLine && !off && (line(a) ?? (['line', 'line_unknown'].includes(q.failure) ? q.why ?? q.reason : null));
    const waiting = !off && !wrong && unloaded(a.id);
    const blocked = off ? '已停用' : permission === 'off' ? '按自定义时间，现在停用'
      : wrong ? '接入有问题：' + wrong
      : paused[a.id] ? '暂停派活：' + paused[a.id]
      : waiting ? waiting
      : q.state === 'empty' || q.broken ? q.reason
      : down ? '线路没通：' + down : null;
    return { client, account: a.id, label: a.label, permission, available: !blocked, blocked, scheduled: !!a.schedule, needsUserQuote: permission === 'named',
      // off 是登记里就停掉或没有入口的，和「这会儿额度用完」那种一时派不了分开：排默认分工时不放它进来
      off,
      // 用户自己定了时间的按时间算；登记的那一档是自动的哪天都直接用
      needsCompanyConfirm: Boolean(a.confirmRule) && !a.schedule && set !== 'auto',
      quota: q, hint: quotaHint(q, now, { weeklyPerHour }), ...(notice ? { notice } : {}) };
  });
}

// ---- 给派活的 AI 看的写法 ----

/** 用这个号还要带什么、额度该不该先用。看名单和退回时附的名单都用它，照着一次就能填对。 */
export const marksOf = (o) => ({
  ...(o.needsUserQuote ? { manual_only: '用户点名才用，须填 account 和 user_quote' + (o.notice ? `。${o.notice}` : '') } : {}),
  ...(o.needsCompanyConfirm ? { needs_confirm: '公司号，要用户本次确认，确认过带 company_confirmed:true' } : {}),
  ...o.hint,
});
/** 低额度单次放行（allow_skip）给人看的说法，中控台派活页直接显示。 */
export const SKIP_PLAIN = '先跳过的号，你当次点名要用哪个号、哪个模型，AI 摘你说过的一句话就能放行这一次，不用照固定说法说';
/** 型号、能选的档位、属于哪一档：opus[low high]·攻坚。none 是不分档位的型号怎么写。 */
export const modelText = (m, none = '[none]') => m.model + (m.efforts.length ? `[${m.efforts.join(' ')}]` : none) + (m.grade ? `·${gradeText(m.grade)}` : '');

// ---- 同家怎么排 ----

// 最紧的那个周期决定还能用多少；额度读不到的排最后
const score = (o) => o.quota.state !== 'ok' ? -1 : Math.min(...o.quota.windows.map((w) => w.state === 'known' ? w.remainingPercent : 100));
/** 同家几个号：最紧的周期剩得多的在前。 */
export const rankAccounts = (options) => [...options].sort((a, b) => score(b) - score(a));

/** 几家同等合适时用哪个号：能自动挑、额度读得到的里面剩得最多的。后台和窗口的名单都用它。 */
export function tieBreak(options, clients) {
  const best = rankAccounts(suggested(options).filter((o) => clients.includes(o.client) && canAutoPick(o) && o.quota.state === 'ok'))[0];
  return best ? { account: best.account, reason: '最紧的那个周期剩得最多' } : { account: null, reason: '这几家现在都没有读得到额度、能直接用的号' };
}

/**
 * 给派活的人挑的名单：配置里写了不派的型号（avoid，见 avoided）不列。
 * 型号全被去掉的号留着那一行，标成现在不能派并说明原因，比额度、排推荐都不会选到它。
 */
export const suggested = (options) => options.map((o) => {
  const models = o.models?.filter((m) => !m.avoid);
  if (!models || models.length === o.models.length) return o;
  return models.length ? { ...o, models } : { ...o, models, allAvoided: true, available: false, blocked: o.blocked ?? '它的型号都在不派名单里，用户点名才用' };
});
/** 配置的 avoidModels（客户端 → 正则）里写了不派的型号。 */
export const avoided = (client, model, rules = {}) => Boolean(rules?.[client]) && new RegExp(rules[client], 'i').test(model);

/** 自动挑（没点名）能用的：权限是自动、现在能派、不在跳过之列。 */
export const canAutoPick = (o) => o.available && o.permission === 'auto' && !o.needsCompanyConfirm && !o.hint.skip;

/**
 * 定下用哪个号。缺项、停用、没额度、没点名依据的一律退回并附现在可用的名单，不替人换 AI、换型号。
 * options：judgeAccounts 的结果，每行再带 models（[{ model, efforts, fixedEffort?, grade?, avoid? }]，grade 见 difficulty.mjs，avoid 见 suggested）。
 * want：client、model、effort（不分档位写 none）、difficulty、account、userQuote、chosenBy、allowSkip、allowMisfit、companyConfirmed。
 *   难度和型号明显不配的拒绝。没写 difficulty 就不判：自动换号、续接都不重新判，派活漏没漏填由入口查。
 *   不派的型号也一样，只判写了 chosenBy 的新派活和改派。
 * named：用户点名要用这个型号，原话核过了（verifyNamedModel），不派的型号也给。
 * permit：核过的单次授权（低额度、越过难度校验）。companyFallback(account)：拒绝后换人，公司号可直接当后备。
 * boardNamed：用户在派活看板里把这个「点名才用」的号放进了这个主窗自己的图里，等于对这个窗口点过名，
 *   只对写明了 account 的那一次放行，不影响自动挑号（见 src/dispatch-board.mjs）。
 * prefer：没写账号时同家几个号的先后（candidates 排出来的），不在里面的按额度。
 */
export function chooseAccount(options, want, { permit = null, named = false, boardNamed = false, prefer = [], companyFallback } = {}) {
  const reject = (code, message) => { throw new Rejected(code, message, suggested(options).filter((o) => o.available)); };
  const missing = [['client', 'AI'], ['model', '模型']].filter(([k]) => !want[k]).map(([, n]) => n);
  const same = options.filter((o) => o.client === want.client), of = (o) => o.models.find((m) => m.model === want.model);
  const model = same.map(of).find(Boolean);
  // 这个模型没有档位可选时不强求，写 none
  if (!want.effort && (missing.length || !model || model.efforts.length)) missing.push('档位');
  if (missing.length) reject('MISSING', `派活必须写明难度、AI、模型、档位，缺：${missing.join('、')}`);
  if (!same.length) reject('CLIENT', `没有登记或还不支持的 AI：${want.client}`);
  if (model?.avoid && want.chosenBy && !named) reject('AVOID', `${want.model} 在不派的型号名单里（管家配置的 avoidModels），没派，换一个。用户当次点名要用它的，附他的一句原话 user_quote（后台派活再写 chosen_by:user）`);
  let pool = same;
  if (want.account) {
    pool = same.filter((o) => o.account === want.account);
    if (!pool.length) reject('ACCOUNT', `${want.client} 下没有账号 ${want.account}`);
    if (pool[0].needsUserQuote && !want.userQuote && !boardNamed) reject('NAMED', `${want.account} 是用户点名才用的账号，要附上用户原话${pool[0].notice ? `。${pool[0].notice}` : ''}`);
  } else {
    pool = same.filter((o) => o.permission === 'auto');
    if (!pool.length) reject('NAMED', `${want.client} 没有可自动挑的账号，点名的账号要写明账号并附用户原话`);
  }
  const open = pool.filter((o) => o.available);
  if (!open.length) reject('UNAVAILABLE', pool.map((o) => `${o.account}：${o.blocked}`).join('；'));
  const matching = open.filter(of);
  if (!matching.length) reject('MODEL', `${want.client} 没有模型 ${want.model}`);
  const effort = want.effort === 'none' ? null : want.effort || null;
  const fits = matching.filter((o) => { const { efforts, fixedEffort } = of(o); return efforts.length ? efforts.includes(effort) : !effort || effort === fixedEffort; });
  if (!fits.length) {
    const efforts = [...new Set(matching.flatMap((o) => of(o).efforts))];
    reject('EFFORT', efforts.length ? `${want.model} 的档位只有 ${efforts.join('、')}` : `${want.model} 不分档位，档位写 none`);
  }
  const { misfit: unfit, permitted } = checkDifficulty(options, want, { model: of(fits[0]), effort, permit });
  const authorized = want.allowSkip === true && want.chosenBy === 'user' && permit?.account === want.account && permit?.model === want.model;
  const usable = fits.filter((o) => !o.hint.skip || authorized);
  if (!usable.length) reject('QUOTA', '低额度，默认不派（' + fits.map((o) => `${o.account}：${o.hint.skip}`).join('；') + '）。用户当次点名要用的，写明 account 和 model，带 allow_skip:true 和他的一句原话 user_quote（后台派活再写 chosen_by:user），只对这一次有效');
  const ahead = want.account ? null : prefer.map((id) => usable.find((o) => o.account === id)).find(Boolean);
  const choice = want.account ? usable[0] : ahead ?? rankAccounts(usable)[0];
  const unused = want.allowSkip === true && !authorized ? '这个号本来就能派，allow_skip 没用上' + (permit ? '' : '，没占用那句原话') : null;
  // 拒绝后换人可以直接用公司号当后备（用户 2026-12-08 定），够不够条件由调用方查记录
  const fallback = choice.needsCompanyConfirm && want.companyConfirmed !== true && !!companyFallback?.(choice.account);
  if (choice.needsCompanyConfirm && want.companyConfirmed !== true && !fallback)
    reject('CONFIRM', `${choice.label} 在总登记里现在是「${MODE[choice.permission] ?? choice.permission}」，用它要先得到用户本次确认，确认过就带 company_confirmed:true`);
  return { skipAuthorization: authorized || permitted ? permit : null, account: choice.account, client: want.client, model: want.model, effort, quota: choice.quota, fallback,
    ...(boardNamed && choice.needsUserQuote && !want.userQuote ? { boardNamed: `${choice.account} 点名才用，这次按派活看板里这个主窗自己的设置放行` } : {}),
    ...(choice.hint.caution ? { caution: `${choice.account} ${choice.hint.caution}` } : {}),
    ...(unfit ? { misfit: unfit } : {}), ...(unused ? { unused } : {}),
    ...(model.avoid && want.chosenBy ? { avoided: `${want.model} 在不派的型号名单里，这次按用户点名派` } : {}),
    how: (fallback ? '拒绝后换人，公司号免确认；' : '') + (want.account ? '指定' : pool.length > 1 ? (ahead ? '同家几个号里排在最前' : '同家几个号里额度最多') : '同家只有这一个自动号') };
}

/**
 * 这次真要用到哪几样单次授权：{ skip, misfit }。不带授权先定一次号，看是不是真卡在低额度、难度上；
 * 本来就能派、本来就配的，不核、不占用用户那句原话。choose(permit) 是拿这份授权去定号。
 */
export function permitsNeeded(choose, { model, effort, allowSkip, allowMisfit }) {
  if (allowSkip !== true && allowMisfit !== true) return { misfit: false, skip: false };
  const blockedBy = (permit) => { try { choose(permit); return null; } catch (e) { return e.code; } };
  let code = blockedBy(null);
  const misfit = code === 'MISFIT';
  // 难度先判，过了这一关才看得到额度够不够
  if (misfit) code = blockedBy({ misfit: true, model, effort });
  return { misfit: misfit && allowMisfit === true, skip: code === 'QUOTA' && allowSkip === true };
}

// 难度和型号配不配。返回要写进回执的提醒，不配又没有单次授权的直接拒绝，附上现在能用的合适型号。
function checkDifficulty(options, want, { model, effort, permit }) {
  if (!want.difficulty) return {};
  if (!isDifficulty(want.difficulty)) throw new Rejected('DIFFICULTY', `难度只能是 ${Object.entries(DIFFICULTIES).map(([k, v]) => `${k}（${v}）`).join('、')}`);
  const why = misfit(want.difficulty, { ...model, effort: effort ?? model.fixedEffort }), name = [want.model, effort].filter(Boolean).join('/');
  if (!why) {
    const notes = [...(model.grade?.listed === false ? [`${want.model} 没定档，先按日常档算（在管家配置的 scheduler.modelTiers 里补）`] : []),
      ...(want.allowMisfit === true ? ['型号和难度本来就配，allow_misfit 没用上' + (permit ? '' : '，没占用那句原话')] : [])];
    return notes.length ? { misfit: notes.join('；') } : {};
  }
  if (want.allowMisfit === true && want.chosenBy === 'user' && permit?.misfit && permit.model === want.model && permit.effort === want.effort)
    return { permitted: true, misfit: `按用户当次指定用 ${name}，越过了难度校验：${why}` };
  // 同家的排前面。能不能派、要不要点名照原样留着，让主窗照着重选
  const rest = suggested(options).filter((o) => o.available).map((o) => ({ ...o, models: o.models.flatMap((m) => {
    const efforts = fittingEfforts(want.difficulty, m);
    return efforts ? [{ ...m, efforts }] : [];
  }) })).filter((o) => o.models.length).sort((a, b) => (b.client === want.client) - (a.client === want.client));
  throw new Rejected('MISFIT', `${name} 和难度不配：${why}。${rest.length ? '从下面合适的里面重选' : '现在没有合适又能派的型号'}。用户当次明确指定了这个型号和档位的，带 allow_misfit:true 和他的一句原话 user_quote（后台派活再写 chosen_by:user），只对这一次有效`, rest);
}
