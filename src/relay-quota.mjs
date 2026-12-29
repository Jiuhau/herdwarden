// 用已判过时效的额度。接力不能靠上次的成功值猜，多个周期都卡住时取最后恢复的那个。
export function reliable(q, now) {
  return Boolean(q && ['ok', 'empty'].includes(q.state) && !q.stale && !q.recent && !q.problem &&
    Number.isFinite(q.observedAt) && q.observedAt <= now && q.windows?.some(w =>
      w.state === 'unlimited' || known(w, now)));
}
const known = (w, now) => w.state === 'known' && Number.isFinite(w.remainingPercent) &&
  w.remainingPercent >= 0 && w.remainingPercent <= 100 && (!w.resetsAt || w.resetsAt > now);

export function threshold(q, now, below = 1) {
  if (!reliable(q, now)) return null;
  const low = q.windows.filter(w => known(w, now) && w.remainingPercent < below);
  if (!low.length) return null;
  const at = low.every(w => Number.isFinite(w.resetsAt) && w.resetsAt > now) ? Math.max(...low.map(w => w.resetsAt)) : null;
  return { at, left: Math.min(...low.map(w => w.remainingPercent)) };
}

export const soon = (at, now, settings) => at > now && at - now <= settings.waitMinutes * 60000;
export const localTime = at => new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
export function firstReset(options, now, allowed, readLow = o => threshold(o.quota, now)) {
  return options.flatMap(o => {
    const at = readLow(o)?.at;
    return at && allowed(o) ? [{ account: o.account, at }] : [];
  }).sort((a, b) => a.at - b.at)[0];
}
