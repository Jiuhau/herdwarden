// 额度消耗速率与撞限预测。只存时间戳和剩余比例，不含任何凭据。
export const MAX_SAMPLES = 30;
export const MIN_SAMPLES = 2;
export const MIN_INTERVAL_MS = 2 * 60_000;
export const MAX_AGE_MS = 24 * 60 * 60_000;
export const RESET_TOLERANCE_MS = 60_000;
export const REFUND_JUMP = 5;
export const MIN_DROP = 0.05;
export const MAX_UNBOUND_MS = 7 * 24 * 60 * 60_000;
const SOON_MS = 60 * 60_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
// 每种额度怎么估速度：最近一段的平均和本周期的平均各占一半。拿 2026-11 到 12 月的真实用量回测过，
// 比只看最近一两个小时准：够不够用判断对的从 64% 到 72%，周额度用完时间的误差从 1.24 天到 0.92 天。
// recent 是「最近一段」多长；floor 是周期刚开始时至少按多长摊，免得头几个小时猛用就报用完；every 是采样至少隔多久留一个。
const PERIODS = {
  five_hour: { start: (reset) => reset - 5 * HOUR, recent: HOUR, floor: 0, every: 0 },
  week: { start: (reset) => reset - 7 * DAY, recent: DAY, floor: DAY, every: HOUR },
  month: { start: monthBefore, recent: DAY, floor: DAY, every: HOUR },
};
const MIN_ELAPSED_MS = 10 * 60_000;
const MIN_USED = 1;

const isPercent = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** 上个月同一天；那个月没有这一天就取月底。 */
function monthBefore(reset) {
  const at = new Date(reset), day = at.getDate();
  at.setDate(0);
  if (at.getDate() > day) at.setDate(day);
  return at.getTime();
}

/** 隔得太近的只留头一个，最新的总是留着。 */
function thin(points, every) {
  if (!every) return points;
  const kept = [];
  points.forEach((point, i) => {
    if (!kept.length || point[0] - kept.at(-1)[0] >= every || i === points.length - 1) kept.push(point);
  });
  return kept;
}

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

function appendPoint(bucket, at, percent, resetsAt, every) {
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
  return { resetsAt: reset, points: thin(points, every).slice(-MAX_SAMPLES) };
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
    const after = appendPoint(before, at, window.remainingPercent, window.resetsAt ?? null, PERIODS[window.key]?.every ?? 0);
    if (!after) return;
    if (JSON.stringify(before ?? null) !== JSON.stringify(after)) {
      next[key] = after;
      changed = true;
    }
  });
  return changed ? next : previous;
}

/** 最近一段的平均速度（每毫秒百分点）和这一段有多长。采样不足返回 null。 */
function recentPace(points, now, span) {
  const near = points.filter(([t]) => t <= now && (!span || t >= now - span));
  if (near.length < MIN_SAMPLES) return null;
  const first = near[0], last = near.at(-1), ms = last[0] - first[0];
  return ms < MIN_INTERVAL_MS ? null : { rate: Math.max(0, first[1] - last[1]) / ms, drop: first[1] - last[1], ms };
}

/** 对单个窗口计算撞限预测；算不出速度、已耗尽或已过重置时间时返回 null。 */
export function forecastWindow(window, bucket, now = Date.now()) {
  if (!isObject(window) || window.state !== 'known' || !isPercent(window.remainingPercent)) return null;
  if (window.remainingPercent < 1) return null;
  const reset = isTime(window.resetsAt) ? window.resetsAt : null;
  if (reset !== null && reset <= now) return null;
  const same = isObject(bucket) && sameCycle(isTime(bucket.resetsAt) ? bucket.resetsAt : null, reset);
  const points = same ? normalizePoints(bucket.points, now - MAX_AGE_MS).filter(([t]) => t <= now) : [];
  const at = points.at(-1)?.[0] ?? now;
  const period = reset !== null ? PERIODS[window.key] : null;
  const elapsed = period ? at - period.start(reset) : 0;
  const recent = recentPace(points, now, period?.recent);
  let ratePerMs;
  if (period && elapsed >= MIN_ELAPSED_MS) {
    const used = 100 - window.remainingPercent;
    if (used < MIN_USED) return null;
    const whole = used / Math.max(elapsed, period.floor);
    // 采样还没攒够一整段时按比例少算一点，免得刚装上就被最近几分钟带偏
    const weight = recent ? 0.5 * Math.min(1, recent.ms / period.recent) : 0;
    ratePerMs = whole * (1 - weight) + (recent?.rate ?? 0) * weight;
  } else {
    // 不知道周期从哪天开始，只能看采样
    if (!recent || recent.drop <= MIN_DROP) return null;
    ratePerMs = recent.rate;
  }
  const ratePerHour = Math.round(ratePerMs * HOUR * 100) / 100;
  const exhaustAt = Math.round(at + window.remainingPercent / ratePerMs);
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
  if (!isObject(entry) || entry.status !== 'ok') return entry;
  let any = false;
  const mapWindow = (window, groupLabel) => {
    if (!isObject(window) || typeof window.key !== 'string') return window;
    const forecast = forecastWindow(window, samples?.[sampleKey(window.key, groupLabel)], now);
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
