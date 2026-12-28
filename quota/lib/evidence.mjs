import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';

const snapshotAgeMs = (source, refresh) =>
  (source.heavy ? refresh.heavyMinutes ?? 10 : refresh.lightMinutes ?? 5) * 60_000;

// Batches come about five minutes apart and a reading lands some seconds into
// one, so at the batch that should replace it, it is just short of its period.
// Both ends of that leeway come from the same number: due a minute early, shown
// as expired a minute late.
const LEEWAY_MS = 60_000;
export const recheckAgeMs = (source, refresh) => snapshotAgeMs(source, refresh) - LEEWAY_MS;
export const expiredAgeMs = (source, refresh) => snapshotAgeMs(source, refresh) + LEEWAY_MS;

export const modifiedAt = file => {
  try { return statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0; } catch { return 0; }
};

// A removed credential file has no mtime. Also check the last login probe.
export function outdatedLogin(at, state, files) {
  return files.some((mtime, i) => mtime > at || (!mtime && state?.loginCheck?.files?.[i] > 0)) ||
    state?.login?.auth === 'out' && state.login.checkedAt >= at;
}

// A reading belongs to one configuration, one credential file version and one
// run of quota-exhausted records. Keep the key compatible with stored results.
export function readingKey(config, account, ledger) {
  const exhausted = ledger.filter(row => row.accountId === account.id && row.result === 'quota_exhausted');
  let signedIn = null;
  try { signedIn = statSync(account.quota?.credentials, { throwIfNoEntry: false })?.mtimeMs ?? null; } catch {}
  return createHash('sha256').update(JSON.stringify([account.quota, account.route, account.launcher, account.args,
    account.env, config.gitBash, signedIn, exhausted.length, exhausted.at(-1)?.endedAt])).digest('hex');
}
