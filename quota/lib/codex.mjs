import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson } from './state.mjs';

export const FIVE_HOUR = 300;
export const SEVEN_DAY = 10080;

function rolloutFiles(directory) {
  const entries = readdirSync(directory, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name))
    .flatMap(entry => {
      const file = join(entry.parentPath, entry.name);
      const status = statSync(file, { throwIfNoEntry: false });
      return status ? [{ file, modifiedAt: status.mtimeMs }] : [];
    });
}

function record(line) {
  if (!line.includes('"rate_limits"')) return null;
  const event = parseJson(line);
  const payload = event?.payload;
  const limits = payload?.rate_limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return null;

  const windows = new Map();
  for (const key of ['primary', 'secondary']) {
    const window = limits[key];
    if (window && [FIVE_HOUR, SEVEN_DAY].includes(window.window_minutes)) {
      windows.set(window.window_minutes, window);
    }
  }
  return {
    at: Date.parse(event.timestamp),
    plan: typeof limits.plan_type === 'string' ? limits.plan_type : null,
    limitId: limits.limit_id ?? 'codex',
    tokens: payload.info?.total_token_usage?.total_tokens,
    windows
  };
}

function* backwardsLines(file) {
  const fd = openSync(file, 'r');
  try {
    const chunkSize = 64 * 1024;
    const maxLineSize = 1024 * 1024;
    let position = fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    let skipEnd = false;
    while (position > 0) {
      const size = Math.min(position, chunkSize);
      position -= size;
      const chunk = Buffer.allocUnsafe(size);
      const count = readSync(fd, chunk, 0, size, position);
      const data = Buffer.concat([chunk.subarray(0, count), carry]);
      let end = data.length;
      while (end > 0) {
        const start = data.lastIndexOf(0x0a, end - 1);
        if (start < 0) break;
        if (!skipEnd && end - start <= maxLineSize) yield data.toString('utf8', start + 1, end);
        end = start;
        skipEnd = false;
      }
      skipEnd ||= end > maxLineSize;
      carry = skipEnd ? Buffer.alloc(0) : data.subarray(0, end);
    }
    if (!skipEnd && carry.length) yield carry.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function latestCodexQuota(directory) {
  let latest = null;
  for (const { file, modifiedAt } of rolloutFiles(directory)) {
    try {
      for (const line of backwardsLines(file)) {
        const entry = record(line);
        if (!entry || entry.limitId !== 'codex' || entry.windows.size === 0) continue;
        entry.at = Number.isFinite(entry.at) ? entry.at : modifiedAt;
        if (!latest || entry.at > latest.at) latest = entry;
        break;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return latest;
}
