// 派活看板由页面保存。主窗没排过的标签沿用全局，全局没排过用默认分工。
// steps 为 null 表示没排过，[] 表示明确谁也不用。
import fs from 'node:fs';
import path from 'node:path';
import { managerHome } from './channel.mjs';
import { agentOf } from './agents/index.mjs';
import { canAutoPick, rankAccounts, suggested } from './selection.mjs';
import { DIFFICULTIES, fittingEfforts, isDifficulty } from './difficulty.mjs';

export const BOARD_VERSION = 2;
export const LANE_LIMITS = { lanes: 12, name: 12, note: 60, was: 5 };
export const DEFAULT_LANES = [
  { id: 'ui', name: '前端', note: '页面、按钮、样式' },
  { id: 'reverse', name: '逆向', note: '查游戏、读协议' },
  { id: 'other', name: '其余的活', note: '写代码、修 bug、审查、查资料' },
];
export const lanesOf = (board) => board?.lanes ?? DEFAULT_LANES;

/** 难度先挑哪一档型号；那一档没有合适的就在合适的里面挑第一个。 */
const WANT_GRADE = { hard: 'hard', normal: 'daily', easy: 'fast' };
const ALL_LEVELS = Object.keys(DIFFICULTIES);
/**
 * 接力设置的默认值。默认开着（用户 2026-12-26 定：他要的就是额度用完自动接着干），
 * 没有看板文件时也按这份算；共同约定里「没有看板时行为完全一样」只管派活顺序和把关，不管接力。
 */
export const RELAY_DEFAULT = { on: true, startBelow: 5, backgroundBelow: 5, waitMinutes: 30 };

/** 周期谁更长，用来找「最长的那个周期」。没见过的周期算最短。 */
const SPAN = { five_hour: 1, week: 2, month: 3 };

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const brief = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || '空的';
const percent = (v) => (Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v) : null);

// ---- 看板文件 ----

/** 看板文件在哪：和 config.json 同级。 */
export const boardFile = (env = process.env) => path.join(managerHome(env), 'board.json');

/**
 * 读看板。返回 { board, problems, broken }：
 * board 是 null 表示没有看板（或整份读不出来），照没有看板时的做法走；problems 是要给人看的几句话。
 */
export function readBoard(file = boardFile(), { read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  let text;
  try { text = read(file); } catch (e) {
    if (e.code === 'ENOENT') return { board: null, problems: [], broken: false };
    return { board: null, broken: true, problems: [`看板这一下读不开（${e.code ?? '不知道为什么'}），先照原来的分工派`] };
  }
  let data;
  try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); }
  catch { return { board: null, broken: true, problems: ['看板内容读不懂（不是合法的 JSON），先照原来的分工派。请在页面上重新保存'] }; }
  return parseBoard(data);
}

/**
 * 会记住上次结果的读取器：文件没变就不重读。页面随时会改这份文件，调度每次要用都叫它一次。
 * 返回和 readBoard 一样。
 */
export function createBoardReader(file = boardFile(), { stat = (f) => fs.statSync(f, { throwIfNoEntry: false }), read } = {}) {
  let stamp = null, value = { board: null, problems: [], broken: false };
  return () => {
    let now;
    try { const s = stat(file); now = s ? `${s.mtimeMs}|${s.size}` : 'none'; } catch (e) { now = 'bad|' + e.code; }
    if (now === stamp) return value;
    value = readBoard(file, read ? { read } : {});
    stamp = now;
    return value;
  };
}

/** 已经读成 JSON 的一份看板，整理成能用的样子。坏的部分跳过并记一句原因。 */
export function parseBoard(data) {
  const problems = [];
  if (!isObject(data)) return { board: null, broken: true, problems: ['看板内容不是一份设置，先照原来的分工派'], version: null };
  const version = Number.isInteger(data.version) ? data.version : null;
  if (version === null) problems.push('看板没写版本，按这一版认');
  else if (version !== 1 && version !== BOARD_VERSION) problems.push(`看板是第 ${version} 版，这台管家认第 ${BOARD_VERSION} 版，认得出的照用`);
  // 第 1 版没有标签，就是默认那三个
  const lanes = version === 1 ? structuredClone(DEFAULT_LANES) : readLabels(data.lanes, problems);
  const global = readSide(data.global, '全局设置', problems, lanes);
  const windows = {};
  if (data.windows !== undefined && !isObject(data.windows)) problems.push('单个主窗的设置写坏了，全部先用全局的');
  else for (const [id, value] of Object.entries(data.windows ?? {})) {
    if (!isObject(value)) { problems.push(`「${brief(id)}」这个主窗的设置写坏了，它先用全局的`); continue; }
    const until = value.until === null || value.until === undefined ? null : Date.parse(value.until);
    if (Number.isNaN(until)) { problems.push(`「${brief(value.name ?? id)}」的有效期写坏了，它先用全局的`); continue; }
    const side = readSide(value, `「${brief(value.name ?? id)}」的设置`, problems, lanes);
    windows[id] = { id, name: typeof value.name === 'string' ? value.name : null, until: until === null ? null : new Date(until).toISOString(), ...side };
  }
  return { board: { version: BOARD_VERSION, lanes, global, windows }, problems, broken: false, version };
}

const clean = (v) => typeof v === 'string' ? v.trim() : '';
export const keyOf = (v) => clean(v).replace(/\s+/g, '').toLowerCase();

function readLabels(raw, problems) {
  if (!Array.isArray(raw)) {
    problems.push('标签列表读不懂，先用原来的三个标签');
    return structuredClone(DEFAULT_LANES);
  }
  const trim = (text, limit) => {
    const chars = [...clean(text)];
    if (chars.length > limit) problems.push(`标签的名字或说明过长，已截到 ${limit} 个字`);
    return chars.slice(0, limit).join('');
  };
  const fallback = DEFAULT_LANES.at(-1);
  const other = raw.find((l) => l?.id === 'other');
  if (!other) problems.push('缺了「其余的活」，已补上');
  else if (other.name !== fallback.name) problems.push('「其余的活」不能改名，已恢复');
  const names = new Set([keyOf(fallback.name)]);
  const result = [], ids = new Set();
  for (const l of raw) {
    const id = clean(l?.id);
    if (!/^(ui|reverse|other|c-[a-z0-9_-]+)$/.test(id) || ids.has(id)) {
      problems.push('有个标签编号无效或重复，已跳过'); continue;
    }
    ids.add(id);
    if (id === 'other') continue;
    if (result.length >= LANE_LIMITS.lanes - 1) { problems.push('标签超过 12 个，已跳过多出的标签'); break; }
    const base = trim(l.name, LANE_LIMITS.name);
    let name = base;
    for (let i = 2; !name || names.has(keyOf(name)); i++) {
      name = [...(base || '标签')].slice(0, LANE_LIMITS.name - String(i).length).join('') + i;
    }
    if (name !== base) problems.push(`标签名空了或重名，已改为「${name}」`);
    names.add(keyOf(name));
    result.push({ id, name, note: trim(l.note, LANE_LIMITS.note) });
  }
  // 先保留所有现名，再处理旧名，避免旧名挤掉别的标签。
  for (const lane of result) {
    const was = raw.find((l) => clean(l?.id) === lane.id)?.was;
    if (was == null) continue;
    const kept = [];
    let own = 0;
    for (const old of Array.isArray(was) ? was : []) {
      const name = trim(old, LANE_LIMITS.name);
      if (name && keyOf(name) === keyOf(lane.name)) { own++; continue; } // 改了又改回来，不算问题
      if (!name || names.has(keyOf(name)) || kept.length >= LANE_LIMITS.was) continue;
      names.add(keyOf(name)); kept.push(name);
    }
    if (!Array.isArray(was) || kept.length + own !== was.length) problems.push(`「${lane.name}」的旧名有重复、无效或太多，已整理`);
    if (kept.length) lane.was = kept;
  }
  return [...result, { ...fallback, note: trim(other?.note ?? fallback.note, LANE_LIMITS.note) }];
}

function readSide(value, where, problems, labels) {
  const given = value?.lanes;
  if (given != null && !isObject(given)) problems.push(`${where}的流程写坏了，先用上一层的分工`);
  const lanes = {};
  for (const { id, name } of labels) lanes[id] = { steps: readSteps(given?.[id], `${where}的「${name}」`, problems) };
  if (isObject(given) && Object.keys(given).some((k) => !Object.hasOwn(lanes, k))) problems.push(`${where}里有不认识的标签，已跳过`);
  return { lanes, relay: readRelay(value?.relay, where, problems) };
}

// 第 1 版写的是 order，每个号单独一步
function readSteps(value, where, problems) {
  if (value == null) return null;
  const old = !Object.hasOwn(value, 'steps');
  const input = old ? value.order : value.steps;
  if (!isObject(value) || (input != null && !Array.isArray(input))) {
    problems.push(`${where}的流程写坏了，先用上一层的分工`); return null;
  }
  if (input == null) return null;
  const steps = [], seen = new Set();
  for (const item of input) {
    const group = old ? [item] : item?.ais;
    if (!Array.isArray(group)) { problems.push(`${where}里有一步写坏了，已跳过`); continue; }
    const ais = [];
    for (const raw of group) {
      const entry = readEntry(raw, where, problems);
      if (!entry) continue;
      if (seen.has(entry.account)) { problems.push(`${where}里 ${entry.account} 排了不止一次，只认第一次`); continue; }
      seen.add(entry.account); ais.push(entry);
    }
    if (ais.length) steps.push({ ais });
  }
  return steps;
}

function readEntry(item, where, problems) {
  if (!isObject(item) || typeof item.account !== 'string' || !item.account.trim()) {
    problems.push(`${where}里有一项没写清是哪个号，已跳过`); return null;
  }
  const account = item.account.trim();
  let minWeekly = 0;
  if (item.minWeekly !== undefined) {
    const n = percent(item.minWeekly);
    if (n === null) problems.push(`${where}里 ${account} 的额度下限写坏了，先当成随时能用`); else minWeekly = n;
  }
  let levels = ALL_LEVELS;
  if (item.levels !== undefined) {
    const got = Array.isArray(item.levels) ? item.levels.filter((l) => ALL_LEVELS.includes(l)) : [];
    if (!got.length) problems.push(`${where}里 ${account} 接什么难度写坏了，先当成三种都接`);
    else levels = [...new Set(got)];
  }
  const max = item.max ?? 0;
  if (Number.isSafeInteger(max) && max >= 0) return { account, minWeekly, levels, max };
  problems.push(`${where}里 ${account} 的同时接活上限写坏了，先按不限算`);
  return { account, minWeekly, levels, max: 0 };
}

function readRelay(value, where, problems) {
  if (value === undefined || value === null) return null; // 没写就用上一层的
  if (!isObject(value)) { problems.push(`${where}的接力写坏了，先用默认的`); return null; }
  const out = {};
  if (value.on !== undefined) {
    if (typeof value.on === 'boolean') out.on = value.on; else problems.push(`${where}的接力开关写坏了，先当成没设`);
  }
  for (const [key, name] of [['startBelow', '剩百分之几开始交接'], ['backgroundBelow', '后台任务剩百分之几开始交接'], ['waitMinutes', '多久内重置就等']]) {
    if (value[key] === undefined) continue;
    const n = key !== 'waitMinutes' ? percent(value[key]) : (Number.isInteger(value[key]) && value[key] >= 0 ? value[key] : null);
    if (n === null) problems.push(`${where}的「${name}」写坏了，先用默认的`); else out[key] = n;
  }
  return Object.keys(out).length ? out : null;
}

// 没有排过的流程省略，明确排空的保留空数组。
export function toJson(board) {
  const labels = lanesOf(board);
  const side = (value) => {
    const lanes = {};
    for (const { id } of labels) {
      const steps = value?.lanes?.[id]?.steps;
      if (steps != null) lanes[id] = { steps };
    }
    return { lanes, ...(value?.relay ? { relay: value.relay } : {}) };
  };
  const windows = {};
  for (const [id, own] of Object.entries(board?.windows ?? {})) {
    windows[id] = { ...(own.name ? { name: own.name } : {}), until: own.until ?? null, ...side(own) };
  }
  return { version: BOARD_VERSION, lanes: labels, global: side(board?.global), windows };
}

// ---- 哪个主窗、哪个标签 ----

/** 主窗会话编号：可以写一个，也可以写续接链（新的在前），第一个在看板里、又没过期的那个算数。 */
const chainOf = (parent) => (Array.isArray(parent) ? parent : [parent]).filter((id) => typeof id === 'string' && id);

/** 这个主窗现在有没有自己的设置（没过期）。没有就返回 null，照全局走。 */
export function windowSetting({ parent, board = null, now = Date.now() } = {}) {
  if (!board) return null;
  for (const id of chainOf(parent)) {
    const own = board.windows?.[id];
    if (!own) continue;
    if (own.until !== null && Date.parse(own.until) <= now) continue; // 到期自动回全局
    return own;
  }
  return null;
}

// 未匹配时返回 null，方便派活回执区分主动选「其余的活」和兜底。
export function matchedLane(category, settings, board) {
  const key = keyOf(category), labels = lanesOf(board);
  if (!key) return null;
  const match = labels.find((l) => l.id === key) ?? labels.find((l) => keyOf(l.name) === key)
    ?? labels.find((l) => l.was?.some((old) => keyOf(old) === key));
  if (match) return match.id;
  const rules = settings?.categoryClients;
  if (!isObject(rules) || !Object.hasOwn(rules, key)) return null;
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
  const twin = DEFAULT_LANES.find(({ id }) => id !== 'other' && same(rules[id], rules[key]));
  return labels.some(({ id }) => id === twin?.id) ? twin.id : null;
}

export const laneOf = (category, settings, board) => matchedLane(category, settings, board) ?? 'other';

/**
 * 这个标签现在照谁的图：某个主窗自己排过的、全局排过的，还是都没排（scope 是 default，steps 是 null，用 defaultSteps 补）。
 * emptied 是用户写明了这类活谁都不用。
 */
export function laneSetting({ lane, parent, board = null, now = Date.now() } = {}) {
  const own = windowSetting({ parent, board, now });
  for (const [side, scope] of [[own, 'window'], [board?.global, 'global'], [null, 'default']]) {
    const steps = side?.lanes?.[lane]?.steps ?? null;
    if (steps === null && scope !== 'default') continue;
    return { steps, scope, emptied: steps?.length === 0, window: own };
  }
}

export function defaultSteps(category, options = [], settings = null, board = null) {
  const rows = suggested(options).filter((o) => o.permission === 'auto' && !o.off);
  return [...new Set(recommendedClients(settings, category, rows, board))]
    .map((client) => ({ ais: rankAccounts(rows.filter((o) => o.client === client))
      .map((o) => ({ account: o.account, minWeekly: 0, levels: ALL_LEVELS, max: 0 })) }))
    .filter(({ ais }) => ais.length);
}

// ---- 接力设置 ----

/** 接力设置：某个主窗设了自己的就用它的，其余用全局的，都没写用默认的。 */
export function relaySettings({ parent, background = false, board = null, now = Date.now() } = {}) {
  const own = windowSetting({ parent, board, now });
  const { on, startBelow, backgroundBelow, waitMinutes } = { ...RELAY_DEFAULT, ...board?.global?.relay, ...own?.relay };
  return { on, startBelow: background ? backgroundBelow : startBelow, waitMinutes };
}

// ---- 挑人 ----

/** 这个号最长那个周期还剩多少（有周额度就看周额度）。读不到返回 null，不限量算 100。 */
export function weeklyLeft(quota) {
  const windows = quota?.windows ?? [];
  if (windows.some((w) => w.state === 'unlimited')) return 100;
  const known = windows.filter((w) => w.state === 'known' && Number.isFinite(w.remainingPercent));
  if (!known.length) return null;
  const week = known.find((w) => w.key === 'week');
  if (week) return week.remainingPercent;
  return known.reduce((a, b) => ((SPAN[b.key] ?? 0) > (SPAN[a.key] ?? 0) ? b : a)).remainingPercent;
}

/** 难度要什么型号、什么档位。挑够用的最低档，不多烧。全不合适返回 null。 */
export function pickModel(option, difficulty) {
  const models = (option.models ?? []).filter((m) => !m.avoid);
  if (!models.length) return null;
  const effortOf = (m, fits) => (fits?.length ? fits[0] : m.efforts?.length ? m.efforts[0] : 'none');
  if (!isDifficulty(difficulty)) return { model: models[0].model, effort: effortOf(models[0]) };
  const fits = models.map((m) => ({ m, efforts: fittingEfforts(difficulty, m) })).filter((x) => x.efforts);
  if (!fits.length) return null;
  const want = WANT_GRADE[difficulty];
  const best = fits.find((x) => x.m.grade?.listed && x.m.grade.grade === want) ?? fits[0];
  return { model: best.m.model, effort: effortOf(best.m, best.efforts) };
}

/**
 * 没有看板时的客户端顺序：现有 categoryClients，加上「权限是自动的那家排最前」。
 * 配置里没写到的、现在是自动的账号（以后新接的 AI）排在后面，不漏掉。
 */
export function recommendedClients(settings, category, options = [], board = null) {
  const rules = settings?.categoryClients;
  const rows = suggested(options);
  const clients = [...new Set(rows.map((o) => o.client))];
  // 型号全在不派名单里的那几家不推荐
  const none = (client) => { const own = rows.filter((o) => o.client === client); return own.some((o) => o.allAvoided) && !own.some((o) => o.models.length); };
  const key = keyOf(category), lane = laneOf(category, settings, board);
  const rule = (id) => isObject(rules) && Object.hasOwn(rules, id) ? rules[id] : undefined;
  const listed = rule(key) ?? rule(lane) ?? rule('default');
  const namedOnly = (client) => {
    const own = rows.filter((o) => o.client === client);
    return own.some((o) => o.needsUserQuote) && !own.some((o) => o.permission === 'auto');
  };
  const order = (Array.isArray(listed) ? listed : clients).filter((client) => !none(client) && !namedOnly(client));
  // 配置里没写到的那几家，只要现在有自动的号就排在后面
  const rest = clients.filter((client) => !order.includes(client) && !none(client) && rows.some((o) => o.client === client && o.permission === 'auto' && !o.off));
  const full = [...order, ...rest];
  // 哪家在权限是自动时所有活先给它，看适配器。固定自动和排班到今天自动一样算；
  // 这会儿额度低也照样排在顺序里，由选人那一步跳过，不在这里漏掉它。
  const first = rows.find((o) => agentOf(o.client).background?.firstWhenAuto && o.permission === 'auto' && !o.off)?.client;
  return first && full.includes(first) ? [first, ...full.filter((client) => client !== first)] : full;
}

/** 这一行现在能不能被推荐：能自动挑、有型号、额度读得到。 */
export function eligibleForRecommendation(option) {
  const [o] = suggested([option]);
  return canAutoPick(o) && o.models.length > 0 && o.quota.state === 'ok';
}

/**
 * 照看板，这个主窗的这类活现在依次能派给谁。只返回现在真能派的，前面的优先。
 * 权限（自动、点名才用、停用）、暂停、额度、型号可用都在里面判过，判断沿用 src/selection.mjs。
 * skipped 写每个被跳过的号和一句人话原因。exclude 是这一轮已经拒绝过、不要再找的号。
 * 没有看板、或这个标签没人排过（scope 是 default）时，顺序来自默认分工，和以前一样，不另设条件。
 * emptied 是用户写明了这类活谁都不用，这时 list 一定是空的，调用方要照这个说法答。
 */
export function candidates({ category, difficulty, parent, exclude = [], running = {}, options = [], board = null, settings = null, now = Date.now() } = {}) {
  const lane = laneOf(category, settings, board);
  const laneName = lanesOf(board).find((l) => l.id === lane).name;
  const setting = laneSetting({ lane, parent, board, now });
  const rows = suggested(options);
  const of = (account) => rows.find((o) => o.account === account);
  const dropped = new Set((exclude ?? []).filter(Boolean));
  const list = [], skipped = [];
  const namedHere = setting.scope === 'window';
  const steps = setting.steps ?? defaultSteps(category, rows, settings, board);
  const rank = new Map();
  for (const [step, { ais }] of steps.entries()) for (const entry of ais) {
    const skip = (why, full = false) => skipped.push({ account: entry.account, step, why, ...(full ? { full } : {}) });
    const o = of(entry.account);
    if (!o) { skip('名单里没有这个号了，在看板上把它去掉'); continue; }
    if (dropped.has(entry.account)) { skip('这一轮已经拒绝过'); continue; }
    if (!o.available) { skip(o.blocked ?? '现在不能派'); continue; }
    if (o.permission === 'off') { skip('已停用'); continue; }
    if (o.needsUserQuote && !namedHere) { skip('点名才用的号，放在全局里也不会自动派；要它接这类活，在这个主窗自己的设置里拖进来'); continue; }
    if (o.needsCompanyConfirm) { skip('公司号，要用户本次确认才用'); continue; }
    if (o.hint?.skip) { skip(o.hint.skip); continue; }
    if (difficulty && !entry.levels.includes(difficulty)) { skip(`你设了它只接${entry.levels.map((l) => DIFFICULTIES[l]).join('、')}的活`); continue; }
    if (entry.minWeekly > 0) {
      const left = weeklyLeft(o.quota);
      if (left === null) { skip(`读不到它的额度，你设了剩 ${entry.minWeekly}% 以上才用，先跳过`); continue; }
      if (left < entry.minWeekly) { skip(`只剩 ${left}%，不到你设的 ${entry.minWeekly}%`); continue; }
    }
    const picked = pickModel(o, difficulty);
    if (!picked) { skip(difficulty ? `它现在没有配「${DIFFICULTIES[difficulty] ?? difficulty}」这类活的型号` : '它现在没有能用的型号'); continue; }
    const count = Object.hasOwn(running, o.account) ? running[o.account] : 0;
    if (entry.max && count >= entry.max) { skip(`这类活已接满 ${entry.max} 个`, true); continue; }
    const left = weeklyLeft(o.quota);
    rank.set(o.account, { first: o.hint?.use_first ? 1 : 0, score: left === null ? -1 : left / (count + 1) });
    list.push({ account: o.account, step, client: o.client, model: picked.model, effort: picked.effort, ...(namedHere && o.needsUserQuote ? { namedByBoard: true } : {}) });
  }
  // 同一步里：标了先派的（快重置、用不完）在前，其余按剩余额度除以手上的活数
  const rankOf = (x) => rank.get(x.account);
  list.sort((a, b) => a.step - b.step || rankOf(b).first - rankOf(a).first || rankOf(b).score - rankOf(a).score);
  return { lane, laneName, list, skipped, scope: setting.scope, emptied: setting.emptied, hasBoard: Boolean(board) };
}

// ---- 有效期 ----

/** 北京时间今天结束是什么时候（ISO）。页面上的「今天」「三天」「一直」都按它算。 */
export function untilFor(choice, now = Date.now()) {
  if (choice === 'forever') return null;
  const days = choice === 'days3' ? 3 : 1;
  const shift = 8 * 3600_000; // 东八区
  const endOfDay = Math.floor((now + shift) / 86_400_000) * 86_400_000 + 86_400_000 - shift;
  return new Date(endOfDay + (days - 1) * 86_400_000).toISOString();
}
