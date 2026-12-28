export const LABELS = { five_hour: '5 小时', week: '本周', month: '本月' };

export function toTime(value) {
  const time = typeof value === 'number' ? value * 1000 : Date.parse(value);
  return Number.isFinite(time) && time > 0 && time <= 8.64e15 ? time : null;
}

// One row of the public quota file. A value outside 0–100 is not a reading.
export function quotaWindow(key, remainingPercent, resetsAt = null) {
  const known = typeof remainingPercent === 'number' && remainingPercent >= 0 && remainingPercent <= 100;
  return { key, label: LABELS[key], state: known ? 'known' : 'unknown',
    remainingPercent: known ? Math.round(remainingPercent * 100) / 100 : null, resetsAt: known ? resetsAt : null };
}

export const hasReading = windows => windows.some(window => window.state !== 'unknown');

// A passed reset proves the reading is over, not that the next period is full.
export const withoutPassed = (windows, now) => windows.map(window =>
  window.state === 'known' && window.resetsAt !== null && window.resetsAt <= now ? quotaWindow(window.key) : window);

/**
 * 沿用现有 ledger.jsonl 的 completed / quota_exhausted 记录判断账号当前是否处于用完状态。
 * 带了重置时间且已经过了，就回到正常；没带重置时间则重置时间为空，直到后续有 completed 记录。
 */
export function exhaustionFromLedger(ledger, accountId, now = Date.now()) {
  if (!Array.isArray(ledger) || !accountId) return null;
  const last = ledger.findLast(row => row?.accountId === accountId &&
    ['completed', 'quota_exhausted'].includes(row.result));
  if (last?.result !== 'quota_exhausted') return null;
  const endedAt = Date.parse(last.endedAt ?? last.startedAt);
  const rawReset = last.resetsAt;
  const resetsAt = typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0
    ? rawReset
    : typeof rawReset === 'string' && Number.isFinite(Date.parse(rawReset))
      ? Date.parse(rawReset)
      : null;
  if (resetsAt !== null && resetsAt <= now) return null;
  return { endedAt: Number.isFinite(endedAt) ? endedAt : null, resetsAt };
}
