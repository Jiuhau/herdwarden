import { statSync } from 'node:fs';
import { mergeQuotaAccounts } from './accounts.mjs';
import { expiredAgeMs, modifiedAt, outdatedLogin, readingKey } from './evidence.mjs';
import { attachForecasts } from './forecast.mjs';
import { sources } from './sources/index.mjs';
import { readLedger, readPool } from './state.mjs';
import { readAccountsFile } from './store.mjs';
import { exhaustionFromLedger } from './windows.mjs';

/** Last committed results for the display. Reading them never takes a lock. */
export function storedQuotaRows(paths, now = Date.now()) {
  const states = readAccountsFile(paths.quotaState);
  return rowsFrom(readAccountsFile(paths.quotaLatest), states, (id, quota) => attachForecasts(quota, states?.[id]?.samples, now));
}

function rowsFrom(latest = null, states = null, view = (_id, quota) => quota) {
  latest ??= {};
  states ??= {};
  return Object.fromEntries(Object.entries(latest).filter(([, quota]) => quota?.status).map(([id, quota]) => {
    let login = Object.hasOwn(states, id) ? states[id]?.login : null;
    if (['line', 'line_unknown'].includes(quota.failure?.kind)) login = { auth: 'unknown', note: quota.reason };
    if (quota.source?.endsWith('-statusline') && login?.auth !== 'in') {
      login = { auth: 'in', authSource: quota.source, checkedAt: quota.observedAt };
    }
    return [id, { id, quota: view(id, quota), login: login ?? { auth: 'unknown' } }];
  }));
}

function staleReading(quota, reason) {
  const { observedAt, source, windows, groups } = quota;
  return { status: 'unavailable', observedAt, source: null, reason, windows: [], groups: null,
    last: { observedAt, source, windows, groups }, failure: { kind: 'unknown', text: reason } };
}

function displayReading(quota, account, state, { config, ledger, refresh, now }) {
  if (quota.status === 'login_only') {
    const exhausted = exhaustionFromLedger(ledger, account?.id, now);
    const same = JSON.stringify(quota.exhausted ?? null) === JSON.stringify(exhausted);
    return same ? quota : { ...quota, exhausted };
  }
  const source = sources[account?.tool];
  const reading = quota.status === 'ok' ? quota : quota.last;
  const changedLogin = reading && source && outdatedLogin(reading.observedAt, state, source.loginFiles?.(account).map(modifiedAt) ?? []);
  if (changedLogin && source.hidePreviousLogin) {
    const { last, ...hidden } = quota.status === 'ok' ? staleReading(quota, '读数需更新') : quota;
    return hidden;
  }
  if (quota.status !== 'ok') return quota;
  if (!account) return staleReading(quota, '暂无法核对读数');
  const at = quota.observedAt;
  const statusline = quota.source?.endsWith('-statusline');
  const invalidated = statusline ? state?.officialAt > at || ledger.some(row => row.accountId === account.id &&
    row.result === 'quota_exhausted' && Date.parse(row.endedAt) >= at)
    : state?.key !== readingKey(config, account, ledger);
  if (changedLogin || invalidated) return staleReading(quota, '读数需更新');
  return now - at >= expiredAgeMs(source, refresh) ? staleReading(quota, '读数已过期') : quota;
}

const recoverRead = (file, previous) => {
  try { return readAccountsFile(file); } catch { return previous; }
};

/** Long-lived reader for the console. Preserve the last successful read across transient storage failures. */
export function createStoredQuotaReader() {
  let directory, latest, states, pool, ledgerCache;
  return (paths, { registry, refresh, now = Date.now() }) => {
    if (directory !== paths.directory) {
      directory = paths.directory;
      latest = states = pool = ledgerCache = null;
    }
    latest = recoverRead(paths.quotaLatest, latest);
    states = recoverRead(paths.quotaState, states);
    if (!latest) return {};
    try { pool = readPool(paths.pool).config; } catch { /* Keep the last usable tuning. */ }
    try {
      const info = statSync(paths.ledger, { throwIfNoEntry: false });
      const stamp = info ? `${info.mtimeMs}|${info.size}` : null;
      if (ledgerCache?.stamp !== stamp) ledgerCache = { stamp, ledger: readLedger(paths.ledger) };
    } catch { /* Retain the last usable history, and retry the new file on the next read. */ }
    const accounts = pool && ledgerCache
      ? new Map(mergeQuotaAccounts(pool.accounts, registry, paths.directory).map(account => [account.id, account])) : new Map();
    return rowsFrom(latest, states, (id, quota) => {
      const state = states?.[id];
      const shown = displayReading(quota, accounts.get(id), state, { config: pool, ledger: ledgerCache?.ledger, refresh, now });
      return attachForecasts(shown, state?.samples, now);
    });
  };
}
