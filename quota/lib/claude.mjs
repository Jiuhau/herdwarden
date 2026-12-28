import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJson } from './state.mjs';

// Shared with a status line script, if the user has one: { ts, data }.
export const DEFAULT_SHARED_CACHE = join(tmpdir(), 'claude-usage-cache.json');

export function readSharedCache(file) {
  try {
    const cache = parseJson(readFileSync(file, 'utf8'));
    return cache && Number.isFinite(cache.ts) && cache.data ? cache : null;
  } catch {
    return null;
  }
}

export function writeSharedCache(file, entry) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(entry));
    renameSync(temporary, file);
  } catch {}
}

// Cost-like weights so the token mix roughly tracks how Anthropic meters usage.
const TOKEN_WEIGHTS = { input_tokens: 1, cache_creation_input_tokens: 1.25, cache_read_input_tokens: 0.1, output_tokens: 5 };

function weighted(usage) {
  let total = 0;
  for (const [key, weight] of Object.entries(TOKEN_WEIGHTS)) {
    const value = usage?.[key];
    if (Number.isFinite(value) && value > 0) total += value * weight;
  }
  return total;
}

function* jsonlFiles(directory, since) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* jsonlFiles(path, since);
    else if (entry.name.endsWith('.jsonl')) {
      try {
        if (statSync(path).mtimeMs >= since) yield path;
      } catch {}
    }
  }
}

function readText(path) {
  const descriptor = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    const buffer = Buffer.alloc(size);
    readSync(descriptor, buffer, 0, size, 0);
    return buffer.toString('utf8');
  } finally {
    closeSync(descriptor);
  }
}

// Weighted tokens of Claude responses on this machine in [from, to).
// Same message id may repeat across streamed lines; count it once.
export function localClaudeTokens(projects, from, to) {
  if (!projects || !existsSync(projects)) return 0;
  const seen = new Set();
  let total = 0;
  for (const file of jsonlFiles(projects, from)) {
    let text;
    try {
      text = readText(file);
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"usage"')) continue;
      const row = parseJson(line);
      const at = Date.parse(row?.timestamp);
      if (!(at >= from && at < to)) continue;
      const message = row.message;
      const id = message?.id ?? row.requestId ?? row.uuid;
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      total += weighted(message?.usage ?? row.usage);
    }
  }
  return total;
}

function resetTime(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

// Learn percent-per-token for each window from consecutive successful readings.
export function learnRates(samples) {
  const rates = { five_hour: [], seven_day: [] };
  for (let index = 1; index < samples.length; index++) {
    const before = samples[index - 1];
    const after = samples[index];
    if (!(after.tokens > 0)) continue;
    for (const key of Object.keys(rates)) {
      const a = before[key];
      const b = after[key];
      if (!a || !b || a.resets_at !== b.resets_at) continue;
      const delta = b.utilization - a.utilization;
      if (delta >= 1) rates[key].push(delta / after.tokens);
    }
  }
  const median = values => {
    if (!values.length) return null;
    const sorted = values.toSorted((x, y) => x - y);
    return sorted[Math.floor(sorted.length / 2)];
  };
  return { five_hour: median(rates.five_hour), seven_day: median(rates.seven_day) };
}

export function readSamples(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').map(parseJson).filter(Boolean);
}

export function appendSample(file, sample, keep = 200) {
  if (!file) return;
  const samples = [...readSamples(file), sample].slice(-keep);
  try {
    writeFileSync(file, samples.map(item => JSON.stringify(item)).join('\n') + '\n');
  } catch {}
}

function pick(window) {
  return window && Number.isFinite(window.utilization)
    ? { utilization: window.utilization, resets_at: window.resets_at ?? null } : null;
}

export function sampleFrom(data, at, tokens) {
  return { at, tokens, five_hour: pick(data.five_hour), seven_day: pick(data.seven_day) };
}

// Turn a stale reading into a current estimate: windows past reset start at 0,
// otherwise add local tokens since the reading times the learned rate.
export function estimateUsage(cache, { now, tokensSince, rates }) {
  const result = {};
  for (const key of ['five_hour', 'seven_day']) {
    const window = cache.data?.[key];
    if (!window || !Number.isFinite(window.utilization)) continue;
    const reset = resetTime(window.resets_at);
    if (reset !== null && reset <= now) {
      const next = key === 'five_hour' ? null : reset + 7 * 24 * 3600_000;
      result[key] = { utilization: 0, resets_at: next && new Date(next).toISOString() };
      continue;
    }
    const rate = rates?.[key];
    const added = rate && tokensSince > 0 ? rate * tokensSince : 0;
    result[key] = { utilization: Math.min(100, window.utilization + added), resets_at: window.resets_at };
  }
  return result;
}
