// 状态栏拿到的官方额度，顺手记到本机：每个账号一个文件，额度模块先读这份。
// 只记账号编号、窗口、剩余百分比、重置时间、观察时间和来源，不记会话内容、令牌、邮箱。
// 各家怎么从输入里取数、怎么认账号和观察时间，在各自的适配器里（src/agents 的 statusline）。
//
// 写（状态栏调用，任何情况都不抛错、不输出）：
//   Node：  (await import 或 require)('<安装目录>/src/statusline-quota.mjs').record('claude' | 'agy', 状态栏输入)
//   Python：node <安装目录>/src/statusline-quota.mjs codex '<JSON>'
// 读（额度模块调用）：readStatusline(账号, { maxAgeMs })
//
// 新旧怎么判断：
// 1. 观察时间是这个会话最后一次拿到模型回复的时间（看会话记录），不是画状态栏的时间。
//    闲置窗口怎么重画都还是老时间；查不到这个时间就不记。
// 2. 同一个重置周期里额度只会越用越少，剩得更多的那份是旧的；重置时间更早的也是旧的。
// 3. 数值有变化就写；数值没变时，只有会话有了新回复才更新观察时间，每个账号最多一分钟一次。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentOf } from './agents/index.mjs';
import { percent, samePeriod } from './agents/common.mjs';
import { loadConfig } from './config.mjs';

const STALE_LOCK_MS = 10_000;
/** 数值没变时，观察时间最快多久更新一次。 */
const CONFIRM_MS = 60_000;

const json = (text) => { try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; } };
const readJson = (file) => { try { return json(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const folded = (dir) => path.resolve(dir).toLowerCase();
function places(env) {
  const config = loadConfig(env);
  return {
    directory: path.join(path.resolve(env.AI_POOL_DIR || config.paths.quota), 'statusline'),
    accounts: () => readJson(env.AGENTS_REGISTRY_FILE || config.registry.file)?.accounts ?? [],
  };
}

const fileOf = (directory, id) => path.join(directory, `${encodeURIComponent(id)}.json`);

// ---- 是哪个账号 -------------------------------------------------------------

const only = (list) => (list.length === 1 ? list[0].id : null);

/** 分不清就返回 null，不猜。 */
function accountFor(client, input, env, accounts) {
  const mine = accounts.filter((a) => a?.client === client && typeof a.id === 'string' && typeof a.home === 'string');
  const homeIs = (dir) => only(mine.filter((a) => folded(a.home) === folded(dir)));
  return agentOf(client).statusline.account({ input, env, accounts: mine, only, homeIs, folded });
}

// ---- 观察时间 ---------------------------------------------------------------

// 回复时间不会晚于会话记录的修改时间。闲置窗口靠这一步挡在读记录之前。
function latestPossible(client, input, now) {
  if (agentOf(client).statusline.anyTime) return now;
  try { return Math.min(now, Math.ceil(fs.statSync(input.transcript_path).mtimeMs)); } catch { return now; }
}

// ---- 新旧合并 ---------------------------------------------------------------

/** 新读数能不能盖掉旧的：'take' 盖、'same' 一样、'keep' 保留旧的。 */
function compare(old, next) {
  if (!old) return 'take';
  if (old.disabled || next.disabled || old.resetsAt === null || next.resetsAt === null) {
    if (Boolean(old.disabled) === Boolean(next.disabled) && old.remainingPercent === next.remainingPercent
      && samePeriod(old.resetsAt, next.resetsAt)) return 'same';
    return next.observedAt > old.observedAt ? 'take' : 'keep';
  }
  if (!samePeriod(old.resetsAt, next.resetsAt)) return next.resetsAt > old.resetsAt ? 'take' : 'keep';
  if (next.remainingPercent === old.remainingPercent) return 'same';
  return next.remainingPercent < old.remainingPercent ? 'take' : 'keep';
}

const slot = (w) => `${w.group ?? ''}|${w.key}`;

/** 返回合并后的窗口；不用写时返回 null。 */
function merge(client, before, incoming) {
  const out = new Map(before.map((w) => [slot(w), w]));
  const confirmed = [];
  let changed = false;
  for (const next of incoming) {
    const old = out.get(slot(next));
    const verdict = compare(old, next);
    if (verdict === 'keep') continue;
    if (verdict === 'same') { confirmed.push([old, next]); continue; }
    changed = true;
    out.set(slot(next), { ...next, observedAt: Math.max(next.observedAt, old && samePeriod(old.resetsAt, next.resetsAt) ? old.observedAt : 0) });
  }
  // 一次给全账号的所有窗口的：新的一份里没有的就是这个套餐不限
  if (agentOf(client).statusline.whole && incoming.some((w) => w.key === 'week')) {
    const week = incoming.find((w) => w.key === 'week');
    for (const [name, old] of out) {
      if (!incoming.some((w) => slot(w) === name) && week.observedAt > old.observedAt) { out.delete(name); changed = true; }
    }
  }
  if (!changed && !confirmed.some(([old, next]) => next.observedAt - old.observedAt >= CONFIRM_MS)) return null;
  // 反正要写，同一次读数里没变的窗口也算这时确认过
  for (const [old, next] of confirmed) out.set(slot(old), { ...old, observedAt: Math.max(old.observedAt, next.observedAt) });
  return [...out.values()];
}

// ---- 写和读 -----------------------------------------------------------------

/** 别的窗口正在写就放弃，下次重画还会再来；不等待。 */
function locked(file, action) {
  const lock = `${file}.lock`;
  let fd;
  try { fd = fs.openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST' && Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) fs.rmSync(lock, { force: true });
    return false;
  }
  try { return action(); }
  finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }); }
}

/** 记一次状态栏读数，写了返回 true。任何问题都只返回 false，状态栏不受影响。 */
export function record(client, input, { env = process.env, now = Date.now() } = {}) {
  try {
    // 状态栏自检喂的是假数据
    if (env.AGENT_CHECK_SELFTEST || env.AI_HOOK_SEEN_OFF) return false;
    const windows = agentOf(client).statusline?.windows(input ?? {}) ?? [];
    if (!windows.some((w) => !w.disabled)) return false;
    const { directory, accounts } = places(env);
    const id = accountFor(client, input, env, accounts());
    if (!id) return false;
    const file = fileOf(directory, id);
    const stored = () => readJson(file)?.windows ?? [];
    const stamped = (observedAt) => windows.map((w) => ({ ...w, observedAt }));
    // 先按观察时间最晚能是多少比一次：这样都没有可写的，就不用去翻会话记录了
    if (!merge(client, stored(), stamped(latestPossible(client, input, now)))) return false;
    const observedAt = agentOf(client).statusline.observed({ input, env, windows, now });
    if (observedAt === null) return false;
    fs.mkdirSync(directory, { recursive: true });
    return locked(file, () => {
      const merged = merge(client, stored(), stamped(observedAt));
      if (!merged) return false;
      const staging = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(staging, JSON.stringify({ schema: 1, account: id, source: `${client}-statusline`, windows: merged }));
        fs.renameSync(staging, file);
      } finally {
        fs.rmSync(staging, { force: true });
      }
      return true;
    });
  } catch {
    return false;
  }
}

const complete = (client, windows) => agentOf(client).statusline.complete((group, key) => windows.some((w) => w.group === group && w.key === key));

/**
 * 够新又完整的状态栏读数；太旧、过了重置点、缺窗口、读不懂都返回 null，调用方走官方查询。
 * account：{ id, tool }；directory 不写就用管家配置的额度目录。返回 { source, observedAt, windows, groups }，窗口是
 * { key: 'five_hour'|'week', remainingPercent, resetsAt（毫秒或 null） }。
 * 额度分组的（agy）windows 留空，由调用方按账号计费的组从 groups 里取。
 */
export function readStatusline(account, { maxAgeMs, directory, env = process.env, now = Date.now() }) {
  try {
    const client = account.tool;
    const data = readJson(fileOf(directory ? path.join(directory, 'statusline') : places(env).directory, account.id));
    if (data?.schema !== 1 || data.account !== account.id || data.source !== `${client}-statusline`) return null;
    const windows = data.windows;
    const sound = (w) => ['five_hour', 'week'].includes(w?.key)
      && Number.isFinite(w.observedAt) && w.observedAt <= now && now - w.observedAt <= maxAgeMs
      && (w.resetsAt === null || (Number.isFinite(w.resetsAt) && w.resetsAt > now))
      && (w.disabled === true || percent(w.remainingPercent) !== null);
    if (!Array.isArray(windows) || !windows.every(sound) || !complete(client, windows)) return null;
    const grouped = agentOf(client).statusline.groups;
    const plain = ({ key, remainingPercent, resetsAt }) => ({ key, remainingPercent, resetsAt });
    return {
      source: data.source,
      observedAt: Math.min(...windows.map((w) => w.observedAt)),
      windows: grouped ? [] : windows.map(plain).sort((a, b) => a.key.localeCompare(b.key)),
      groups: grouped?.(windows) ?? null,
    };
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const [client, payload] = process.argv.slice(2);
  record(client, json(payload ?? '') ?? {});
}
