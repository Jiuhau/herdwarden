// 额度页的数据：向管家的额度采集要结果，整理成页面要的样子。订阅核对的结果不经过这里，由页面向核对插件要。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { accountNamer, brandRank, field, isObject, killTree, loadRegistry, readJson, writeJson, UserError } from './util.mjs';
import { agentOf } from '../../src/agents/index.mjs';

const AGY_GROUP = 'Gemini';
const AGY_SHARED = 'Claude / GPT';
const FIVE_HOUR = '5 小时'; // 额度采集写的标签
const GOOGLE_VERIFY_PREFIX = 'https://accounts.google.com/v3/signin/continue?';
const PLAN_RE = /^[\p{L}\p{N}_ .+()-]{1,42}$/u;
export const REFRESH_MS = 5 * 60 * 1000;
export const SLOW_MS = 5000;

const known = (map, key) => (typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : undefined);
const pad = (n) => String(n).padStart(2, '0');
/** 和原来一样的四舍五入：正好一半时取偶数。 */
const round = (x) => (Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x));
const isoDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number), at = new Date(Date.UTC(y, m - 1, d));
  return y > 0 && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
};

// ---------- 账号 ----------
export function shortLabel(account, vendor) {
  const label = field(account.label), command = field(account.command);
  return command && (!label || label.startsWith(vendor)) ? command : label || account.id;
}

/** 能读额度的账号，按显示顺序。「停用」只是派活权限，号照常显示额度。 */
export function readAccounts(registry) {
  const vendors = new Map(registry.clients.filter(isObject).map((c) => [c.id, c.label]));
  const vendor = (a) => field(vendors.get(a.client)) || a.client;
  return registry.accounts
    .filter((a) => isObject(a) && ['id', 'client', 'quotaSource'].every((k) => typeof a[k] === 'string' && a[k]))
    .map((a) => ({ id: a.id, tool: a.client, vendor: vendor(a), label: shortLabel(a, vendor(a)), source: a.quotaSource, command: field(a.command) }))
    .sort((a, b) => brandRank(a.tool) - brandRank(b.tool));
}

export function cardsFor(accounts) {
  const counts = {};
  for (const a of accounts) counts[a.tool] = (counts[a.tool] || 0) + 1;
  return accounts.map((a) => ({ key: a.id, name: a.vendor, tool: a.tool, account: a.id, source: a.source,
    label: a.command || (counts[a.tool] > 1 ? a.label : '') }));
}

// ---------- 一行结果怎么显示 ----------
const asDate = (value) => {
  if (typeof value !== 'number' || !(value > 0)) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) || at.getFullYear() > 9999 ? null : at;
};

export function formatResetRemaining(reset, now) {
  const secs = Math.max(1, Math.trunc((reset - now) / 1000));
  if (secs >= 86400) return `剩 ${Math.max(1, round(secs / 86400))} 天`;
  if (secs >= 3600) {
    const hours = Math.floor(secs / 3600), mins = Math.floor((secs % 3600) / 60);
    return mins ? `剩 ${hours} 小时 ${mins} 分` : `剩 ${hours} 小时`;
  }
  return `剩 ${Math.max(1, round(secs / 60))} 分钟`;
}

/** [显示文字, 百分比, 重置倒计时]。过了重置时间只说明读数作废，证明不了下一档是满的。 */
export function windowInfo(value, now = new Date()) {
  const unknown = ['暂不可获取', null, ''];
  if (!isObject(value)) return unknown;
  const reset = asDate(value.resetsAt);
  if (reset && reset <= now) return unknown;
  if (value.state === 'unlimited') return ['不限', null, ''];
  if (value.state !== 'known') return unknown;
  const percent = value.remainingPercent;
  if (typeof percent !== 'number' || !(percent >= 0 && percent <= 100)) return unknown;
  const resetText = reset ? formatResetRemaining(reset, now) : '';
  // 不到 1% 已经做不完一个任务，当用完
  if (percent < 1) return ['剩余 0%', 0, resetText];
  return [`剩余 ${Math.trunc(percent + 0.5)}%`, percent, resetText];
}

const loginOf = (row) => (isObject(row.login) ? row.login : {});
const loginOnlyMeta = (agent, row) => {
  const meta = agentOf(agent?.tool).quotaMeta;
  if (meta?.kind === 'login-only') return meta;
  return isObject(row?.quota) && row.quota.status === 'login_only' ? row.quota : null;
};
const primarySubscription = (meta, row) => {
  const list = Array.isArray(row?.quota?.subscriptions) && row.quota.subscriptions.length
    ? row.quota.subscriptions
    : Array.isArray(meta?.subscriptions) ? meta.subscriptions : [];
  return list.find(isObject) ?? null;
};

export function authInfo(row) {
  const login = loginOf(row);
  const title = known({ in: '已登录', out: '未登录', expired: '授权过期' }, login.auth) ?? '暂无法确认';
  return [title, typeof login.note === 'string' ? login.note : ''];
}

/** 登录信息里看得出来的 [套餐, 到期时间]，看不出来是 —。核对到的结果由页面补上（ui/quota.js）。 */
export function subscriptionInfo(agent, row) {
  const login = loginOf(row);
  const only = loginOnlyMeta(agent, row);
  if (only) {
    const sub = primarySubscription(only, row);
    return [field(sub?.name || login.subscriptionName) || '—', field(sub?.billing) || '—'];
  }
  let plan = '—', billing = '—';
  if (agent.tool === 'codex') {
    const code = login.planType;
    if (typeof code === 'string' && /^[\p{L}\p{N}_-]{1,40}$/u.test(code) && code !== 'unknown') {
      plan = known({ free: 'Free', plus: 'Plus', go: 'Go', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise',
        edu: 'Edu', prolite: 'Pro Lite', self_serve_business_prolite: 'Business Pro Lite' }, code) ?? code.replaceAll('_', ' ');
    }
  } else if (agent.tool === 'claude' && login.authSource === 'claude-auth-status') {
    plan = known({ team: 'Team', enterprise: 'Enterprise', max: 'Max', pro: 'Pro', free: 'Free' }, login.planType) ?? '—';
    if (plan === 'Team' || plan === 'Enterprise') { // 席位由组织付钱
      plan = `${plan} 公司席位`;
      billing = '组织管理';
    }
  }
  if ((agent.tool === 'agy' || agent.tool === 'kimi') && typeof login.subscriptionName === 'string' && PLAN_RE.test(login.subscriptionName)) {
    plan = login.subscriptionName;
  }
  // 只认服务商明说的当前订阅到期日；额度重置、登录过期、历史账单都是另一回事
  if (isoDate(login.subscriptionPeriodEnd)) billing = login.subscriptionPeriodEnd;
  return [plan, billing];
}

/** 账号或某个 agy 额度组的 [标签, 窗口]。 */
function quotaDetails(agent, row, group, now) {
  const quota = row.quota;
  if (!agent.source || !isObject(quota)) return [];
  // 读不到时照画上次的真实读数
  const stale = quota.status !== 'ok';
  const reading = stale ? quota.last : quota;
  if (!isObject(reading)) return [];
  let windows = reading.windows;
  if (agent.tool === 'agy') {
    windows = (Array.isArray(reading.groups) ? reading.groups : []).find((g) => isObject(g) && g.label === (group || AGY_GROUP))?.windows;
  }
  const details = Array.isArray(windows) ? windows.filter(isObject).map((w) => [field(w.label), w]) : [];
  // 旧读数里一个还有效的周期都没有，就当没有旧读数
  return stale && details.every(([, w]) => windowInfo(w, now)[0] === '暂不可获取') ? [] : details;
}

const clockText = (at, now) => {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return at.toDateString() === now.toDateString() ? time : `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
};

export function quotaNote(agent, row, now = new Date()) {
  if (loginOnlyMeta(agent, row)) return '';
  const quota = isObject(row.quota) ? row.quota : {};
  if (quota.status !== 'ok') {
    const why = field(quota.failure?.text);
    const at = asDate(quota.last?.observedAt);
    const groups = agent.tool === 'agy' ? [AGY_GROUP, AGY_SHARED] : [null];
    if (why && at && groups.some((g) => quotaDetails(agent, row, g, now).length)) return `上次 ${clockText(at, now)} · ${why}`;
    // 上面已经写着原因时不重复
    return why && why !== quota.reason ? why : '';
  }
  return '';
}

/** 周或月额度用完时只给一个重置倒计时；只是 5 小时用完则照常列出，周余量还看得到。 */
export function exhaustedResetText(details, now = new Date()) {
  const exhausted = [];
  let longGone = false;
  details.forEach(([label, window], index) => {
    const [, length, resetText] = windowInfo(window, now);
    if (length !== 0) return;
    exhausted.push({ at: asDate(window.resetsAt), index, resetText });
    longGone ||= label !== FIVE_HOUR;
  });
  if (!longGone) return null;
  const timed = exhausted.filter((x) => x.at);
  const last = timed.length ? timed.reduce((a, b) => (b.at - a.at || b.index - a.index) > 0 ? b : a) : exhausted.at(-1);
  return last.resetText ? `${last.resetText}重置` : '已用完';
}

export const isVerificationUrl = (url) => typeof url === 'string' && url.startsWith(GOOGLE_VERIFY_PREFIX);

/** 大约什么时候：今天、明天直接写，再远写日期。 */
function roughWhen(at, now) {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  if (at.toDateString() === now.toDateString()) return `今天 ${time}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return at.toDateString() === tomorrow.toDateString() ? `明天 ${time}` : clockText(at, now);
}

/** 还有多久，取整和重置那一列一样，两边的天数能直接比。不到一天只到小时。 */
function roughLeft(at, now) {
  const text = formatResetRemaining(at, now).replace(/^剩 /, '');
  return `${text.replace(/( 小时) \d+ 分$/, '$1')}后`;
}

/** key 是哪种额度：5 小时的速度按小时写，周和月的按天写。 */
export function formatForecast(forecast, now = new Date(), key = 'five_hour') {
  if (!isObject(forecast)) return null;
  const perHour = forecast.ratePerHour, daily = key !== 'five_hour';
  const rate = typeof perHour === 'number' && Number.isFinite(perHour)
    ? `平均${daily ? '每天' : '每小时'} ${Math.round(perHour * (daily ? 24 : 1) * 10) / 10}%` : '';
  if (forecast.state === 'lasts_until_reset') {
    return {
      text: '预计够用',
      tone: 'ok',
      title: rate ? `预计可撑到重置（${rate}）` : '预计可撑到重置',
    };
  }
  if (forecast.state === 'will_exhaust') {
    const exhaustAt = asDate(forecast.exhaustAt);
    const tone = forecast.tone === 'danger' ? 'danger' : 'warn';
    if (!exhaustAt || exhaustAt <= now) {
      return {
        text: '即将用完',
        short: '即将用完',
        tone: 'danger',
        title: rate ? `即将耗尽（${rate}）` : '即将耗尽',
      };
    }
    const when = clockText(exhaustAt, now);
    return {
      text: `${roughWhen(exhaustAt, now)} 用完（${roughLeft(exhaustAt, now)}）`,
      short: roughWhen(exhaustAt, now),
      tone,
      title: `约 ${when} 耗尽${rate ? `（${rate}）` : ''}`,
    };
  }
  return null;
}

export function quotaView(agent, row, group, now = new Date()) {
  const quota = isObject(row.quota) ? row.quota : {};
  const only = loginOnlyMeta(agent, row);
  if (only) {
    const sub = primarySubscription(only, row);
    const exhausted = isObject(quota.exhausted) ? quota.exhausted : null;
    if (exhausted) {
      const reset = asDate(exhausted.resetsAt);
      if (!reset) return { kind: 'exhausted', text: sub?.exhaustedUnknownResetText || '本月已用尽，未提供重置时间' };
      if (reset > now) {
        const wait = formatResetRemaining(reset, now).replace(/^剩 /, '');
        return { kind: 'exhausted', text: `${sub?.exhaustedText || '本月已用完'}，${wait}后重置` };
      }
    }
    return { kind: 'message', text: sub?.quotaText || only.noQuotaText || '官方不提供剩余额度' };
  }
  if (isVerificationUrl(row.verificationUrl) && quota.status !== 'ok') return { kind: 'verify', label: '验证 Google 账号', account: agent.account };
  const details = quotaDetails(agent, row, group, now);
  if (!details.length) {
    const reason = agent.source ? field(quota.reason) : '';
    return { kind: 'message', text: reason && reason !== '额度获取失败' ? `暂不可获取 · ${reason}` : '暂不可获取' };
  }
  const exhausted = exhaustedResetText(details, now);
  if (exhausted !== null) return { kind: 'exhausted', text: exhausted };
  return { kind: 'cycles', cycles: details.map(([label, window]) => {
    const [percentText, percentValue, resetText] = windowInfo(window, now);
    const severity = percentValue === null ? 'normal' : percentValue <= 10 ? 'danger' : percentValue <= 20 ? 'warn' : 'normal';
    const forecast = quota.status === 'ok' && percentValue !== null ? formatForecast(window.forecast, now, window.key) : null;
    return {
      label, percentText, percentValue, resetText, severity,
      ...(forecast ? { forecastText: forecast.text, forecastShort: forecast.short, forecastTone: forecast.tone, forecastTitle: forecast.title } : {}),
    };
  }) };
}

export function statusCards(agents, rows, { order = [], now = new Date(), providerStatus = [] } = {}) {
  const statusByTool = new Map((Array.isArray(providerStatus) ? providerStatus : []).filter(isObject).map((item) => [item.tool, item]));
  const cards = agents.map((agent) => {
    const row = rows[agent.account] || {};
    const only = loginOnlyMeta(agent, row);
    const sub = only ? primarySubscription(only, row) : null;
    const [auth, authNote] = authInfo(row);
    const [plan, billing] = subscriptionInfo(agent, row);
    const service = statusByTool.get(agent.tool);
    return {
      key: agent.key, name: agent.name, label: agent.label, subLabel: only ? field(sub?.name) : '', tool: agent.tool, account: agent.account, source: agent.source,
      hasShared: agent.tool === 'agy', sharedLabel: agent.tool === 'agy' ? `${AGY_SHARED} 共享额度` : '',
      auth, authNote, signedIn: loginOf(row).auth === 'in' && Boolean(agent.tool), plan, billing,
      quota: quotaView(agent, row, null, now), quotaNote: quotaNote(agent, row, now),
      sharedQuota: agent.tool === 'agy' ? quotaView(agent, row, AGY_SHARED, now) : null,
      ...(service ? { providerStatus: service } : {}),
    };
  });
  if (order.length) {
    // 拖过的卡片留在原位，新账号按总登记顺序排在后面
    const rank = new Map(order.map((key, i) => [key, i]));
    cards.sort((a, b) => (rank.get(a.key) ?? rank.size) - (rank.get(b.key) ?? rank.size));
  }
  return cards;
}

// ---------- 要用户处理的账号 ----------
/** 账号什么时候恢复（0 是不知道）；还能用就是 null。 */
function usedUp(row) {
  const quota = isObject(row.quota) ? row.quota : {}, now = Date.now();
  if (quota.status !== 'ok') return null;
  const used = (Array.isArray(quota.windows) ? quota.windows : []).filter((w) => isObject(w) && w.state === 'known'
    && typeof w.remainingPercent === 'number' && w.remainingPercent < 1 && (w.resetsAt || now + 1) > now);
  return used.length ? Math.max(...used.map((w) => w.resetsAt || 0)) : null;
}

export function pendingAccounts(rows, registry) {
  const name = accountNamer(registry), out = [], signedIn = [];
  for (const a of registry.accounts) {
    if (!isObject(a) || !['auto', 'named'].includes(a.dispatch) || !a.id) continue;
    const row = rows[a.id] || {};
    const [state] = authInfo(row);
    if (state === '未登录' || state === '授权过期') {
      out.push({ id: 'login:' + a.id, kind: 'login', title: `${name(a)} ${state === '未登录' ? '未登录' : '授权过期'}`,
        command: field(a.command), text: '登录前无法查看额度或派发任务。' });
    } else if (Object.keys(row).length && !loginOnlyMeta({ tool: a.client }, row)) signedIn.push(row);
  }
  const resets = signedIn.map(usedUp);
  if (resets.length && resets.every((r) => r !== null)) {
    const timed = resets.filter(Boolean);
    out.push({ id: 'quota', kind: 'quota', title: '所有可用账号额度已用尽', text: '暂无法派发新任务，请等待重置或补充额度。',
      resetsAt: timed.length ? Math.min(...timed) : null });
  }
  return out;
}

// ---------- 采集 ----------
/** 向额度采集要一轮结果，查完一个账号就回调一个。 */
export function collect(settings, accounts, fresh, onRow, { env = process.env, signal } = {}) {
  if (signal?.aborted) return Promise.reject(new Error('采集中止'));
  if (!accounts.length) return Promise.resolve({});
  fs.mkdirSync(settings.stateDir, { recursive: true });
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !['NODE_OPTIONS', 'NODE_PATH', 'PATH', 'NODE_USE_ENV_PROXY'].includes(k.toUpperCase())));
  const searched = env[Object.keys(env).find((k) => k.toUpperCase() === 'PATH')];
  clean.PATH = [...settings.searchPath.map((p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p)), searched].filter(Boolean).join(path.delimiter);
  const wanted = new Set(accounts), rows = {};
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [settings.quotaCli, 'snapshot', ...(fresh ? ['--fresh'] : [])],
      { cwd: settings.stateDir, env: clean, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const stop = () => killTree(child);
    const timer = setTimeout(stop, 45_000);
    signal?.addEventListener('abort', stop, { once: true });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      let row;
      try { row = JSON.parse(line); } catch { return; }
      if (isObject(row) && wanted.has(row.id) && isObject(row.quota)) {
        rows[row.id] = row;
        onRow?.(row.id, row);
      }
    });
    const done = (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new Error('采集中止'));
      else if (code !== 0 || Object.keys(rows).length !== wanted.size) reject(new Error('部分状态暂不可用'));
      else resolve(rows);
    };
    child.on('error', () => done(1));
    child.on('close', done);
  });
}

/** 额度页背后的常驻部分：定时刷新、逐个到达、卡片顺序。 */
export class Quota {
  constructor(settings, { collector = collect, providerStatus = null, onChange = () => {}, idle = () => false } = {}) {
    this.settings = settings;
    this.idle = idle;
    this.collector = collector;
    this.onChange = onChange;
    this.providerStatus = providerStatus ?? (settings.createProviderStatus
      ? settings.createProviderStatus({ onChange: () => this.onChange() })
      : null);
    this.orderFile = path.join(settings.stateDir, 'card-order.json');
    this.adoptOrder();
    this.links = new Map();
    this.storedText = JSON.stringify(settings.readStoredQuota?.(this.registry()) ?? {});
    this.pending = false;
    this.queued = null;
    this.arrived = new Set();
    this.started = 0;
    this.lastText = '';
    this.timer = null;
    this.abort = new AbortController();
  }

  registry() {
    this.lastRegistry = loadRegistry(this.settings.registry, this.lastRegistry);
    return this.lastRegistry;
  }

  agents() { return cardsFor(readAccounts(this.registry())); }

  syncStored() {
    const rows = this.settings.readStoredQuota?.(this.registry()) ?? {};
    const storedText = JSON.stringify(rows);
    if (storedText !== this.storedText) {
      this.storedText = storedText;
      this.onChange();
    }
    return rows;
  }

  get rows() {
    const rows = this.syncStored();
    for (const [id, row] of this.links) {
      if (Object.hasOwn(rows, id) && rows[id].quota.observedAt === row.quota.observedAt &&
          rows[id].quota.reason === row.quota.reason) rows[id] = { ...rows[id], verificationUrl: row.verificationUrl };
      else this.links.delete(id);
    }
    return rows;
  }

  /** 以前在中控台里拖好的顺序搬过来一次，之后不再看中控台的文件。 */
  adoptOrder() {
    if (Array.isArray(readJson(this.orderFile))) return;
    const old = readJson(path.join(this.settings.consoleData, 'settings.json'), {})?.order;
    if (!Array.isArray(old)) return;
    try { writeJson(this.orderFile, old); } catch {} // 没写成就下次启动再搬
  }

  /** 拖过的顺序。 */
  order() {
    const stored = readJson(this.orderFile);
    return Array.isArray(stored) ? stored.filter((k) => typeof k === 'string').slice(0, 100) : [];
  }

  setOrder(keys) {
    if (!Array.isArray(keys) || keys.length > 100 || !keys.every((k) => typeof k === 'string' && k.length > 0 && k.length <= 120)) {
      throw new UserError('排序格式错误');
    }
    writeJson(this.orderFile, [...new Set(keys)]);
    this.onChange();
    return { ok: true };
  }

  /** 有一个号登着就是 true，都没登是 false，没有账号或还没查到是 null。 */
  signedIn() {
    const rows = this.rows;
    const auths = this.agents().map((a) => authInfo(rows[a.account] || {})[0]);
    if (auths.includes('已登录')) return true;
    return auths.some((auth) => auth === '未登录' || auth === '授权过期') ? false : null;
  }

  statusText() {
    const warnings = this.settings.quotaWarnings?.() ?? [];
    return [this.refreshText(), ...warnings].join(' · ');
  }

  refreshText() {
    if (this.queued === true) return '手动刷新已排上';
    if (!this.pending) return this.lastText || '尚未刷新';
    const waiting = this.agents().filter((a) => a.source && !this.arrived.has(a.account));
    if (this.arrived.size && waiting.length && Date.now() - this.started > SLOW_MS) {
      const names = [...new Set(waiting.map((a) => `${a.name} ${a.label}`.trim()))].join('、');
      return `已更新 ${this.arrived.size} 个，${names} 还在查`;
    }
    return '正在读取状态…';
  }

  snapshot() {
    const accounts = readAccounts(this.registry());
    const providerStatus = this.providerStatus ? this.providerStatus.snapshot(accounts.map((a) => a.tool)) : [];
    const agents = statusCards(cardsFor(accounts), this.rows, { order: this.order(), providerStatus });
    return {
      ok: true,
      agents: agents.map(agent => this.pending && agent.source && !this.arrived.has(agent.account)
        ? { ...agent, refreshing: true } : agent),
      registry: accounts.map((a) => ({ account: a.id, tool: a.tool, vendor: a.vendor, label: `${a.vendor} · ${a.label}`, command: a.command || a.label })),
      pending: this.pending,
      statusText: this.statusText(),
      ...(providerStatus.length ? { providerStatus } : {}),
    };
  }

  /** 异步刷新官方服务状态页，绝不阻塞或拖慢额度刷新。 */
  refreshProviderStatus() {
    if (!this.providerStatus || this.abort.signal.aborted) return;
    const tools = readAccounts(this.registry()).map((a) => a.tool);
    Promise.resolve().then(() => this.providerStatus.refresh(tools)).catch(() => {});
  }

  /** 定时查时手点一次就排上一轮强制刷新，多个点击共用这一轮。 */
  refresh(fresh = false) {
    if (this.abort.signal.aborted) return Promise.resolve();
    this.refreshProviderStatus();
    if (this.pending) {
      if (fresh && !this.fresh && this.queued !== true) {
        this.queued = true;
        this.onChange();
      } else if (!fresh && this.queued === null) this.queued = false;
      return this.running;
    }
    clearTimeout(this.timer);
    this.timer = null;
    const accounts = this.agents().filter((a) => a.source).map((a) => a.account);
    this.pending = true;
    this.fresh = fresh;
    this.arrived = new Set();
    this.started = Date.now();
    this.onChange();
    const slow = setTimeout(() => this.onChange(), SLOW_MS + 100);
    this.running = Promise.resolve().then(() => this.collector(this.settings, accounts, fresh, (id, row) => {
      if (this.abort.signal.aborted) return;
      if (isVerificationUrl(row.verificationUrl)) this.links.set(id, row);
      else this.links.delete(id);
      this.arrived.add(id);
      this.onChange();
    }, { signal: this.abort.signal })).then(() => {
      const now = new Date();
      this.lastText = `${pad(now.getHours())}:${pad(now.getMinutes())} 已检查`;
    }, () => {
      this.lastText = '部分状态暂不可用';
    }).then(() => {
      clearTimeout(slow);
      this.pending = false;
      if (this.abort.signal.aborted) return undefined;
      this.onChange();
      if (this.queued !== null) {
        const queued = this.queued;
        this.queued = null;
        return this.refresh(queued);
      }
      this.schedule();
      return undefined;
    });
    return this.running;
  }

  /** 每 5 分钟查一次；中控台没开着就不查。 */
  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => (this.idle() ? this.schedule() : this.refresh()), REFRESH_MS);
  }

  /** 中控台又来问了：停查过一阵的话补一次。 */
  wake() {
    if (!this.pending && Date.now() - this.started > REFRESH_MS) this.refresh();
  }

  verificationUrl(account) {
    const url = this.rows[typeof account === 'string' && Object.hasOwn(this.rows, account) ? account : '']?.verificationUrl;
    if (!isVerificationUrl(url)) throw new UserError('验证链接已失效');
    return url;
  }

  noteVerificationOpened() {
    this.lastText = '完成 Google 验证后点击刷新';
    this.onChange();
  }

  close() {
    this.queued = null;
    this.abort.abort();
    clearTimeout(this.timer);
  }
}

