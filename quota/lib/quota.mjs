import { mkdirSync } from 'node:fs';
import { agentOf } from '../../src/agents/index.mjs';
import { readStatusline } from '../../src/statusline-quota.mjs';
import { quotaObserver } from './events.mjs';
import { RATE_LIMIT_MS, failureOf } from './failure.mjs';
import { recordSamples } from './forecast.mjs';
import { capture } from './process.mjs';
import { sources } from './sources/index.mjs';
import { readAppServer } from './sources/codex.mjs';
import { clientLine, lineOf, linkFailure, registeredRoute } from './lines.mjs';
import { parseJson } from './state.mjs';
import { readAccountsFile, withLock, writeJson } from './store.mjs';
import { modifiedAt, outdatedLogin, readingKey, recheckAgeMs } from './evidence.mjs';
import { hasReading, quotaWindow, withoutPassed } from './windows.mjs';

const RETRY_MS = [60_000, 120_000, 300_000, 600_000];
// How soon a click on "refresh" may ask a rate-limiting provider again.
const MANUAL_LIMIT_MS = 60_000;
const fromStatusline = entry => Boolean(entry?.source?.endsWith('-statusline'));
const LOGIN_FAILURES = new Set(['auth', 'expired', 'signed_out', 'unknown']);
export function parseStatus(text, { field = 'status', up, down = [] }) {
  const status = parseJson(text.replace(/^\uFEFF/, ''))?.[field];
  if (up.includes(status)) return true;
  if (down.includes(status)) return false;
  return null;
}

async function commandStatus(spec) {
  const check = await capture({ command: spec.command, args: spec.args ?? [], timeoutMs: 5000 });
  return check.code === 0 ? parseStatus(check.stdout, spec) : null;
}

const readSource = (context, account) => sources[account.tool].readQuota(context, account);
const entryStatus = (account, timeoutMs) => sources[account.tool].checkEntry(account, timeoutMs);
const readLogin = (context, account) => sources[account.tool].readLogin(context, account);
const localAccount = (context, account) => sources[account.tool].localAccount(context, account);

// Inside a rate-limit wait. Only a click on "refresh" may end it early.
const limited = (state, { now, manual }) =>
  state?.limitedUntil > now && !(manual && now - state.attemptedAt >= MANUAL_LIMIT_MS);

function reusable(entry, state, options) {
  const { key, now, started, fresh, manual, maxAgeMs, repeatMs, dispatching, heavy } = options;
  if (!entry || !state || state.attemptedAt > Math.max(now, started)) return false;
  // Neither a forced automatic refresh nor a renewed token ends the wait.
  if (entry.status !== 'ok' && limited(state, options)) return true;
  // A status line reading is judged by its own rules before we get here.
  if (fromStatusline(entry) || state.key !== key) return false;
  if (state.attemptedAt >= started) return true;
  if (state.transient) return false;
  const age = now - state.attemptedAt;
  if (entry.status === 'login_only') return manual ? false : !fresh && age < maxAgeMs;
  if (entry.status !== 'ok') return manual ? false : fresh ? age < repeatMs : now < state.retryAt;
  if (!dispatching && heavy && !fresh && !manual) return age < maxAgeMs;
  const passed = [...entry.windows, ...(entry.groups ?? []).flatMap(group => group.windows)]
    .some(window => window.resetsAt !== null && window.resetsAt <= now);
  return fresh || passed ? age < Math.min(repeatMs, maxAgeMs)
    : now - (dispatching ? state.attemptedAt : entry.observedAt) < maxAgeMs;
}

const unavailable = (reason, at) => ({ status: 'unavailable', observedAt: at, source: null, reason, windows: [], groups: null });

// The last real reading, kept beside an unavailable entry. Dispatch still counts
// it for ten minutes (src/selection.mjs); older ones are only shown to people.
function lastOf(entry) {
  if (entry?.status !== 'ok') return entry?.last ?? null;
  const { observedAt, source, windows, groups } = entry;
  return { observedAt, source, windows, groups };
}

function withLast(entry, previous, failure) {
  const last = failure.kind === 'signed_out' ? null : lastOf(previous);
  return { ...entry, ...(last ? { last } : {}), failure };
}

function withoutSignedOutLast(entry, login) {
  if (!entry?.last || login?.auth !== 'out' || !(login.checkedAt >= entry.last.observedAt)) return entry;
  const { last, ...rest } = entry;
  return rest;
}

const loginCheckOf = state => state && Object.hasOwn(state, 'loginCheck') ? state.loginCheck
  : state?.login?.checkedAt ? { at: state.login.checkedAt } : null;

function loginFilesChanged(check, files) {
  return !check || files.some((mtime, i) => check.files ? mtime !== check.files[i] : mtime > check.at);
}

function loginDue(state, files, now, maxAgeMs) {
  const check = loginCheckOf(state);
  return loginFilesChanged(check, files) || now - check.at >= maxAgeMs;
}

function proofOfLogin(previous, source, checkedAt) {
  const known = previous?.auth === 'in' ? previous : {};
  return { authSource: source, ...known, auth: 'in', checkedAt };
}

// What the client's own status line was last told by the provider, if nothing
// that happened since then makes it doubtful.
function statuslineReading(account, ledger, { entry, state }, directory, now, maxAgeMs) {
  const source = sources[account.tool];
  if (!agentOf(account.tool).statusline) return null;
  const found = readStatusline(account, { directory, now, maxAgeMs });
  if (!found) return null;
  const at = found.observedAt;
  // After a refund the official number is newer and higher; an older line
  // reading must not replace it.
  const official = Math.max(state?.officialAt ?? 0,
    entry?.status === 'ok' && !fromStatusline(entry) ? entry.observedAt : 0);
  if (at < Math.max(official, lastOf(entry)?.observedAt ?? 0)) return null;
  if (ledger.some(row => row.accountId === account.id && row.result === 'quota_exhausted' &&
    Date.parse(row.endedAt) >= at)) return null;
  if (outdatedLogin(at, state, source.loginFiles(account).map(modifiedAt))) return null;
  if (state?.failure?.kind === 'signed_out' && state.failure.at >= at) return null;
  const windows = list => list.map(item => quotaWindow(item.key, item.remainingPercent, item.resetsAt));
  const groups = found.groups?.map(group => ({ label: group.label, windows: windows(group.windows) })) ?? null;
  return { status: 'ok', observedAt: at, source: found.source, reason: null,
    windows: groups ? source.meteredWindows(groups, account) : windows(found.windows), groups };
}

// `reading` is what an adapter returned. The public entry never carries a
// period that has already reset; dispatch keeps its older reading of those.
function settle(reading, at) {
  if (reading?.status === 'login_only') {
    return {
      entry: {
        status: 'login_only', observedAt: at, source: reading.source, reason: reading.reason,
        windows: [], groups: null, subscriptions: reading.subscriptions, exhausted: reading.exhausted ?? null
      },
      dispatch: null
    };
  }
  if (!reading?.windows || !hasReading([...reading.windows, ...(reading.groups ?? []).flatMap(group => group.windows)])) {
    return { entry: unavailable(reading?.reason ?? '额度获取失败', at), dispatch: reading?.estimate ?? null };
  }
  const { source, observedAt, windows, groups } = reading;
  const current = withoutPassed(windows, at);
  const currentGroups = groups?.map(group => ({ ...group, windows: withoutPassed(group.windows, at) })) ?? null;
  const usable = hasReading([...current, ...(currentGroups ?? []).flatMap(group => group.windows)]);
  const changed = JSON.stringify(current) !== JSON.stringify(windows);
  return {
    entry: usable ? { status: 'ok', observedAt, source, reason: null, windows: current, groups: currentGroups }
      : unavailable('读数已过重置时间，还没有新读数', at),
    dispatch: changed ? { source, observedAt, windows } : null
  };
}

// Takes one reading per account, at most one at a time across all processes,
// and stores it in the single result file.
export async function refreshQuotas(config, ledger, {
  accounts, paths, fresh = false, manual = false, withLogin = false, forceLogin = false, budgetMs = 28_000, onAccount = () => {},
  // Dispatch needs to know the line is up even when the numbers are at hand.
  dispatching = false,
  maxAgeMs, refresh = {}, clock = Date.now,
  checkStatus = commandStatus, checkEntry = entryStatus,
  readQuota = readSource, login = readLogin, appServer = readAppServer, localClient = localAccount
}) {
  mkdirSync(paths.directory, { recursive: true });
  const started = clock();
  // A forced refresh right after another one shares its result.
  const repeatMs = (config.quotaRepeatSeconds ?? 15) * 1000;
  const deadline = Date.now() + budgetMs;
  const trigger = dispatching ? 'dispatch' : manual ? 'manual' : 'auto';
  // Each registered check runs once per batch, however many accounts share it.
  const checks = new Map();
  const once = (key, check) => {
    if (!checks.has(key)) checks.set(key, Promise.resolve().then(check).catch(() => null));
    return checks.get(key);
  };
  const reachable = account => {
    if (!registeredRoute(account.route)) return null;
    const own = clientLine(account.tool, account.route);
    if (own?.entry || own?.tunnel) {
      return once(`entry:${account.tool}:${account.route}`, () => checkEntry(account, Math.min(16_000, budgetMs)));
    }
    const status = lineOf(account.route)?.status;
    return status ? once(`status:${account.route}`, () => checkStatus(status)) : true;
  };
  const storedFiles = () => {
    try { return [readAccountsFile(paths.quotaLatest), readAccountsFile(paths.quotaState)]; }
    catch (error) { throw new Error(error.message + '，未能写入额度结果'); }
  };
  const load = id => {
    const [latest, states] = storedFiles();
    return { entry: latest?.[id] ?? null, state: states?.[id] ?? null };
  };
  const save = async (id, update) => {
    const stored = await withLock(paths.directory, 'store', async () => {
      const [latest, previous] = storedFiles();
      const { entry, state } = typeof update === 'function'
        ? update({ entry: latest?.[id], state: previous?.[id] }) : update;
      if (entry) {
        await writeJson(paths.quotaLatest, { schema: 1, generatedAt: clock(), accounts: { ...latest, [id]: entry } });
      }
      if (state) {
        // `failure: undefined` drops the record of an earlier failure.
        await writeJson(paths.quotaState, { schema: 1, accounts: { ...previous, [id]: { ...previous?.[id], ...state } } });
      }
      return true;
    }, { waitMs: 10_000 });
    if (!stored) throw new Error('额度结果文件正忙，未能写入');
  };

  const one = async account => {
    const source = sources[account.tool];
    const dispatchCacheMs = (config.quotaCacheMinutes ?? 5) * 60_000;
    const snapshotCacheMs = recheckAgeMs(source, refresh);
    const cachedFor = maxAgeMs ?? (dispatching ? dispatchCacheMs : snapshotCacheMs);
    const loginMaxAge = (refresh.loginMinutes ?? 60) * 60_000;
    const loginFiles = () => source.loginFiles?.(account).map(modifiedAt) ?? [];
    const observe = quotaObserver(paths.directory, account.id, trigger, clock);
    // Asked for something new (a click, or `--fresh`): ask the provider.
    const local = fresh || manual ? null
      : statuslineReading(account, ledger, load(account.id), paths.directory, clock(),
        dispatching ? dispatchCacheMs : snapshotCacheMs);
    // Showing a number already on disk needs no line and starts no client.
    const askedAt = performance.now();
    const connected = local && !dispatching && !forceLogin ? null : await reachable(account);
    const checkedFor = performance.now() - askedAt;
    // One App Server run answers both quota and login for the same request.
    let serverRun = null, localRun = null;
    const context = { config, connected, directory: paths.directory, observe, clock, ledger,
      left: limit => Math.max(1, Math.min(limit, deadline - Date.now())),
      appServer: (command, limit) => serverRun ??= observe('codex-app-server', () => appServer(command, limit),
        result => result.windows.length ? null : { kind: result.login?.auth === 'out' ? 'signed_out' : 'unknown' }),
      // Kimi has no refresh lock on Windows: never run two of its clients for one account.
      localAccount: () => localRun ??= withLock(paths.directory, 'client:' + account.id,
        () => localClient(context, account), { waitMs: Math.max(1, deadline - Date.now()) })
        .then(result => result || { auth: 'unknown' }) };
    const blocked = linkFailure(account, connected);
    const key = readingKey(config, account, ledger);
    const usable = () => {
      const { entry, state } = load(account.id);
      const last = lastOf(entry);
      if (source.hidePreviousLogin && last && outdatedLogin(last.observedAt, state, loginFiles())) return false;
      return reusable(entry, state, { key, now: clock(), started, fresh, manual, maxAgeMs: cachedFor, repeatMs, dispatching, heavy: source.heavy });
    };
    let link = null, previousLogin, checkedWithQuota = false, readFailure = null, proofAt = null, needsLoginDetails = false;
    await (async () => {
      if (local) return save(account.id, ({ state }) => {
        const samples = recordSamples(state?.samples, local, clock());
        return { entry: local, ...(samples !== state?.samples ? { state: { samples } } : {}) };
      });
      if (blocked && !source.worksOffline) return;
      if (usable()) return;
      await withLock(paths.directory, 'quota:' + account.id, async () => {
        if (usable()) return;
        const before = load(account.id);
        context.limited = limited(before.state, { now: clock(), manual });
        let reading;
        try { reading = await readQuota(context, account); } catch { reading = { reason: '额度获取失败' }; }
        const files = loginFiles();
        const last = lastOf(before.entry);
        const previous = source.hidePreviousLogin && last && outdatedLogin(last.observedAt, before.state, files)
          ? null : before.entry;
        const older = last && (reading?.observedAt < last.observedAt ||
          reading?.source === 'codex-rollout' && reading.observedAt === last.observedAt);
        if (reading?.cached && (older || outdatedLogin(reading.observedAt, before.state, files))) {
          reading = { reason: '额度获取失败', login: reading.login };
        }
        link = reading?.verificationUrl ?? null;
        const at = clock();
        const result = settle(reading, at);
        const failed = result.entry.status !== 'ok' && result.entry.status !== 'login_only';
        const failures = failed ? (before.state?.failures ?? 0) + 1 : 0;
        const failure = failed ? failureOf(reading, result.entry.reason) : null;
        readFailure = failure?.kind;
        previousLogin = before.state?.login ?? { auth: 'unknown' };
        const bundledLogin = reading?.login ?? (localRun ? await localRun : null);
        checkedWithQuota = bundledLogin && bundledLogin.auth !== 'unknown';
        const proof = !failed && result.entry.status === 'ok' && !reading.cached && !fromStatusline(result.entry) &&
          result.entry.source !== 'codex-rollout' && result.entry.observedAt >= started;
        if (proof) {
          proofAt = at;
          needsLoginDetails = loginFilesChanged(loginCheckOf(before.state), files);
        }
        // A wait already running is left as it is when the provider was not asked.
        const limit = reading?.limit ?? (failure?.kind === 'rate_limit' ? failure : null);
        const limitedUntil = context.limited ? before.state.limitedUntil
          : limit ? at + (limit.retryAfterMs ?? RATE_LIMIT_MS) : 0;
        const bundled = checkedWithQuota ? { ...bundledLogin, checkedAt: at } : null;
        const entry = failed ? withLast(result.entry, previous, failure) : result.entry;
        await save(account.id, ({ state }) => {
          const clearedOut = failure?.kind === 'signed_out' || (bundled?.auth === 'out' && bundled.checkedAt >= (entry?.observedAt ?? 0));
          const samples = clearedOut ? undefined : !failed && result.entry.status === 'ok' ? recordSamples(state?.samples, result.entry, at) : state?.samples;
          return { entry: withoutSignedOutLast(entry, bundled ?? state?.login), state: {
            ...(failed ? {} : { officialAt: result.entry.observedAt }),
            ...(clearedOut ? { samples: undefined } : samples !== undefined && samples !== state?.samples ? { samples } : {}),
            key: localRun && !dispatching ? readingKey(config, account, ledger) : key,
            attemptedAt: at, failures, dispatch: result.dispatch, transient: Boolean(reading?.transient), limitedUntil,
            failure: failure ? { kind: failure.kind, ...(failure.status ? { status: failure.status } : {}),
              ...(failure.commandLine ? { commandLine: failure.commandLine } : {}), at } : undefined,
            retryAt: !failures ? 0 : limitedUntil > at ? limitedUntil
              : at + RETRY_MS[Math.min(failures, RETRY_MS.length) - 1],
            ...(bundled ? { login: bundled, loginCheck: { at, files } }
              : proof ? { login: proofOfLogin(state?.login, result.entry.source, at), loginCheck: { at, files } } : {})
          } };
        });
      }, { waitMs: Math.max(1, deadline - Date.now()), satisfied: usable });
    })();
    const now = clock();
    const { entry: stored, state } = load(account.id);
    if (local && (!forceLogin || blocked)) {
      // The line just reported from a signed-in session.
      const login = state?.login?.auth === 'in' ? state.login
        : { auth: 'in', authSource: local.source, checkedAt: local.observedAt };
      const row = { id: account.id, connected, entry: local, dispatch: null, login };
      onAccount(row);
      return row;
    }
    const waiting = stored?.status !== 'ok' && stored?.status !== 'login_only' && state?.limitedUntil > now;
    let entry = stored && (!dispatching || (stored.status === 'login_only' || waiting || state?.key === key) &&
      (stored.status !== 'ok' || now - state.attemptedAt <= Math.max(cachedFor, repeatMs)))
      ? stored : withLast(unavailable('正在另一处查询，请稍后再看', now), stored,
        { kind: 'unknown', text: '正在另一处查询' });
    if (blocked && !source.worksOffline) {
      // Publish the outage, but leave the last attempt alone so that a
      // reconnect reads again at once.
      // A check that got no answer is an ordinary failure, not a dropped line:
      // the next batch asks again, and a running rate-limit wait still stands.
      const unsure = connected !== false && registeredRoute(account.route);
      const kind = unsure ? 'line_unknown' : 'line';
      entry = withLast(unavailable(blocked, now), stored, { kind, text: blocked });
      await observe.skipped(kind, checkedFor);
      if (stored?.reason !== blocked && !(unsure && state?.limitedUntil > now)) {
        await save(account.id, { entry, state: { key: null, failure: { kind, at: now }, ...(unsure ? {} : { limitedUntil: 0 }) } });
      }
    }
    // A confirmed sign-out, seen after the old reading was taken, removes it for good.
    const cleared = withoutSignedOutLast(entry, state?.login);
    if (entry !== cleared) {
      entry = cleared;
      await save(account.id, ({ entry: latest, state: saved }) => {
        const remaining = withoutSignedOutLast(latest, saved?.login);
        return latest === remaining ? {} : { entry: remaining };
      });
    }
    const loginBlocked = blocked && !source.loginOnly;
    const row = { id: account.id, connected, entry, dispatch: entry === stored ? state?.dispatch ?? null : null,
      login: loginBlocked ? { auth: 'unknown', note: blocked }
        : (!checkedWithQuota && previousLogin) || state?.login || { auth: 'unknown' },
      ...(link ? { verificationUrl: link } : {}) };
    onAccount(row);
    // The login command can itself reopen App Server. After fallback, let the
    // next quota attempt reuse that launch instead of starting it for login.
    const waitingForCodex = stored?.source === 'codex-rollout' && !serverRun && !forceLogin &&
      now - state?.attemptedAt < cachedFor;
    if (withLogin && !loginBlocked && !checkedWithQuota && !waitingForCodex) {
      const recheck = forceLogin || needsLoginDetails || LOGIN_FAILURES.has(readFailure);
      const due = current => {
        const checkedAt = loginCheckOf(current)?.at ?? -Infinity;
        return (recheck && (checkedAt < started || proofAt !== null && checkedAt === proofAt)) ||
          loginDue(current, loginFiles(), clock(), loginMaxAge);
      };
      if (due(state)) {
        await withLock(paths.directory, 'login:' + account.id, async () => {
          const current = load(account.id).state;
          if (!due(current)) return;
          const checkingAt = clock();
          let auth;
          const files = loginFiles();
          try { auth = await login({ ...context, previousLogin: current?.login ?? null, forceLogin }, account); } catch { return; }
          if (!auth || auth.auth === 'unknown') return;
          const at = clock();
          await save(account.id, ({ entry, state }) => {
            if (state?.login?.checkedAt > checkingAt) return {};
            const checked = { ...auth, checkedAt: at };
            const remaining = withoutSignedOutLast(entry, checked);
            return { ...(remaining !== entry ? { entry: remaining } : {}), state: { login: checked, loginCheck: { at, files } } };
          });
        }, { waitMs: context.left(budgetMs), satisfied: () => !due(load(account.id).state) });
      }
    }
    const updated = load(account.id);
    const final = { ...row, entry: !dispatching && !loginBlocked ? updated.entry ?? row.entry : row.entry,
      login: loginBlocked ? row.login : updated.state?.login ?? row.login };
    if (JSON.stringify(final) !== JSON.stringify(row)) onAccount(final);
    return final;
  };
  return Promise.all(accounts.map(one));
}

function describeWindow(window, now, missing) {
  const status = window?.state ?? missing;
  const reset = window?.resetsAt ?? null;
  const resetPassed = status === 'known' && reset !== null && reset <= now;
  const remainingPercent = status !== 'known' ? null : resetPassed ? 100 : window.remainingPercent;
  return { status, usedPercent: remainingPercent === null ? null : Math.round((100 - remainingPercent) * 100) / 100,
    remainingPercent, resetsAt: reset === null ? null : new Date(reset).toISOString(), resetPassed };
}

function recentLimit(ledger, accountId, config, now) {
  const last = ledger.findLast(row => row.accountId === accountId &&
    ['completed', 'quota_exhausted'].includes(row.result));
  if (last?.result !== 'quota_exhausted') return false;
  const expiresAt = Date.parse(last.endedAt) + (config.quotaErrorCooldownMinutes ?? 15) * 60000;
  return expiresAt > now;
}

/** 没有读数、只有近期用完的记录。交接换号不换到这种号。 */
export const RECENT_LIMIT = '额度未知，近期有额度耗尽记录';
// The row shape `quota --json` has always returned. Dispatch depends on it.
export function dispatchRow(config, ledger, account, { connected, entry, dispatch, login }, now) {
  const source = sources[account.tool];
  if (source.loginOnly) {
    const line = linkFailure(account, connected);
    const reason = line ?? (recentLimit(ledger, account.id, config, now) ? RECENT_LIMIT : null);
    return {
      id: account.id, tool: account.tool, route: account.route,
      source: source.source,
      fiveHour: describeWindow(null, now, 'unknown'),
      weekly: describeWindow(null, now, 'unknown'),
      longPeriod: source.longPeriod ?? 'month',
      available: reason === null,
      reason: reason ?? source.noQuotaText,
      line,
      loginOnly: true
    };
  }
  const reading = dispatch ?? (entry.status === 'ok' ? entry : null);
  const longPeriod = source.longPeriod ?? 'week';
  const window = key => describeWindow(reading?.windows.find(item => item.key === key), now,
    reading ? source.missingWindow ?? 'unknown' : 'unknown');
  const fiveHour = window('five_hour');
  const weekly = window(longPeriod);
  const exhausted = [fiveHour, weekly].find(item => item.remainingPercent === 0);
  const line = linkFailure(account, connected);
  let reason = line;
  if (!reason && exhausted) reason = exhausted === fiveHour ? '5 小时额度耗尽' : longPeriod === 'month' ? '月度额度耗尽' : '周额度耗尽';
  else if (!reason && !reading && recentLimit(ledger, account.id, config, now)) reason = RECENT_LIMIT;
  return {
    id: account.id, tool: account.tool, route: account.route,
    source: reading?.source ?? 'ledger',
    ...(reading ? { observedAt: new Date(reading.observedAt).toISOString() } : {}),
    ...(reading && source.showsPlan && login?.planType ? { planType: login.planType } : {}),
    ...(reading && account.quota?.group ? { quotaGroup: account.quota.group } : {}),
    fiveHour, weekly, longPeriod,
    // line：线路没通的原因。没通的号也可能有读数，看可不可用时要分得开
    available: reason === null, reason: reason ?? (reading ? null : '额度未知'), line
  };
}

export async function collectQuotas(config, ledger, options) {
  const clock = options.clock ?? Date.now;
  const rows = await refreshQuotas(config, ledger, { budgetMs: 20_000, ...options, dispatching: true });
  const byId = new Map(options.accounts.map(account => [account.id, account]));
  return rows.map(row => dispatchRow(config, ledger, byId.get(row.id), row, clock()));
}
