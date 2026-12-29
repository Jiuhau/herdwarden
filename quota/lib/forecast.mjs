// 额度消耗速率与撞限预测。只存时间戳和剩余比例，不含任何凭据。
export const MAX_SAMPLES = 24;
export const MIN_SAMPLES = 2;
export const MIN_INTERVAL_MS = 2 * 60_000;
export const MAX_AGE_MS = 24 * 60 * 60_000;
export const RESET_TOLERANCE_MS = 60_000;
export const REFUND_JUMP = 5;
export const MIN_DROP = 0.05;
export const MAX_UNBOUND_MS = 7 * 24 * 60 * 60_000;
const SOON_MS = 60 * 60_000;

const isPercent = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const sampleKey = (windowKey, groupLabel = null) => (groupLabel ? `${groupLabel}:${windowKey}` : windowKey);

function sameCycle(a, b) {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= RESET_TOLERANCE_MS;
}

function normalizePoints(points, cutoff) {
  if (!Array.isArray(points)) return [];
  return points
    .filter((p) => Array.isArray(p) && p.length === 2 && isTime(p[0]) && isPercent(p[1]) && p[0] >= cutoff)
    .sort((a, b) => a[0] - b[0]);
}

function appendPoint(bucket, at, percent, resetsAt) {
  const cutoff = at - MAX_AGE_MS;
  const reset = isTime(resetsAt) ? resetsAt : null;
  if (reset !== null && reset <= at) return bucket ?? null;
  const same = isObject(bucket) && sameCycle(isTime(bucket.resetsAt) ? bucket.resetsAt : null, reset) &&
    !(isTime(bucket.resetsAt) && at >= bucket.resetsAt);
  let points = same ? normalizePoints(bucket.points, cutoff) : [];
  const last = points.at(-1);
  if (last) {
    if (at < last[0]) return bucket;
    // 同周期内额度大幅回升（退额、手动重置或换周期未改 resetsAt），清零重算。
    if (percent - last[1] > REFUND_JUMP) points = [];
    else if (at === last[0]) {
      if (last[1] === percent) return { resetsAt: reset, points };
      points[points.length - 1] = [at, Math.round(percent * 100) / 100];
      return { resetsAt: reset, points: points.slice(-MAX_SAMPLES) };
    }
  }
  points.push([at, Math.round(percent * 100) / 100]);
  return { resetsAt: reset, points: points.slice(-MAX_SAMPLES) };
}

function eachWindow(entry, visit) {
  if (Array.isArray(entry.groups)) {
    for (const group of entry.groups) {
      if (!isObject(group) || !Array.isArray(group.windows)) continue;
      const label = typeof group.label === 'string' && group.label ? group.label : null;
      for (const window of group.windows) if (isObject(window) && typeof window.key === 'string') visit(window, label);
    }
  } else if (Array.isArray(entry.windows)) {
    for (const window of entry.windows) if (isObject(window) && typeof window.key === 'string') visit(window, null);
  }
}

/** 把一次有效的额度读数记进 samples；非 ok 读数原样返回 previous。 */
export function recordSamples(previous, entry, fallbackAt = Date.now()) {
  if (!isObject(entry) || entry.status !== 'ok') return previous;
  const at = isTime(entry.observedAt) ? entry.observedAt : fallbackAt;
  if (!isTime(at)) return previous;
  const next = isObject(previous) ? { ...previous } : {};
  let changed = false;
  eachWindow(entry, (window, groupLabel) => {
    if (window.state !== 'known' || !isPercent(window.remainingPercent)) return;
    const key = sampleKey(window.key, groupLabel);
    const before = next[key];
    const after = appendPoint(before, at, window.remainingPercent, window.resetsAt ?? null);
    if (!after) return;
    if (JSON.stringify(before ?? null) !== JSON.stringify(after)) {
      next[key] = after;
      changed = true;
    }
  });
  return changed ? next : previous;
}

/** 对单个窗口计算撞限预测；采样不足、无消耗、已耗尽或已过重置时间时返回 null。 */
export function forecastWindow(window, bucket, now = Date.now()) {
  if (!isObject(window) || window.state !== 'known' || !isPercent(window.remainingPercent)) return null;
  if (window.remainingPercent < 1) return null;
  const reset = isTime(window.resetsAt) ? window.resetsAt : null;
  if (reset !== null && reset <= now) return null;
  if (!isObject(bucket) || !sameCycle(isTime(bucket.resetsAt) ? bucket.resetsAt : null, reset)) return null;
  const points = normalizePoints(bucket.points, now - MAX_AGE_MS).filter(([t]) => t <= now);
  if (points.length < MIN_SAMPLES) return null;
  const first = points[0], last = points.at(-1);
  const dtMs = last[0] - first[0];
  const drop = first[1] - last[1];
  if (dtMs < MIN_INTERVAL_MS || drop <= MIN_DROP) return null;
  const ratePerMs = drop / dtMs;
  const ratePerHour = Math.round(ratePerMs * 3_600_000 * 10) / 10;
  const exhaustAt = Math.round(last[0] + window.remainingPercent / ratePerMs);
  if (reset !== null) {
    if (exhaustAt >= reset) {
      return { state: 'lasts_until_reset', tone: 'ok', ratePerHour, exhaustAt: null, msUntilExhaust: null, samples: points.length };
    }
    const msUntilExhaust = Math.max(0, exhaustAt - now);
    return {
      state: 'will_exhaust',
      tone: msUntilExhaust <= SOON_MS ? 'danger' : 'warn',
      ratePerHour,
      exhaustAt,
      msUntilExhaust,
      samples: points.length,
    };
  }
  const msUntilExhaust = Math.max(0, exhaustAt - now);
  if (msUntilExhaust > MAX_UNBOUND_MS) return null;
  return {
    state: 'will_exhaust',
    tone: msUntilExhaust <= SOON_MS ? 'danger' : 'warn',
    ratePerHour,
    exhaustAt,
    msUntilExhaust,
    samples: points.length,
  };
}

/** 返回附带预测结果的只读副本；没有任何预测时原样返回 entry。 */
export function attachForecasts(entry, samples, now = Date.now()) {
  if (!isObject(entry) || entry.status !== 'ok' || !isObject(samples)) return entry;
  let any = false;
  const mapWindow = (window, groupLabel) => {
    if (!isObject(window) || typeof window.key !== 'string') return window;
    const forecast = forecastWindow(window, samples[sampleKey(window.key, groupLabel)], now);
    if (!forecast) return window;
    any = true;
    return { ...window, forecast };
  };
  const windows = Array.isArray(entry.windows) ? entry.windows.map((w) => mapWindow(w, null)) : entry.windows;
  const groups = Array.isArray(entry.groups)
    ? entry.groups.map((g) => (isObject(g) && Array.isArray(g.windows)
      ? { ...g, windows: g.windows.map((w) => mapWindow(w, typeof g.label === 'string' && g.label ? g.label : null)) }
      : g))
    : entry.groups;
  return any ? { ...entry, windows, groups } : entry;
}
