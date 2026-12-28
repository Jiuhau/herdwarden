import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SHARED_CACHE, appendSample, estimateUsage, learnRates, localClaudeTokens,
  readSamples, readSharedCache, sampleFrom, writeSharedCache
} from '../claude.mjs';
import { clientLine, linkFailure } from '../lines.mjs';
import { observeQuery } from '../events.mjs';
import { accountEnv, capture } from '../process.mjs';
import { dataPaths, parseJson } from '../state.mjs';
import { hasReading, quotaWindow, toTime } from '../windows.mjs';
import { getClaudeUsage, vmState } from './claude-vm.mjs';

// Legacy runner default. The read-only collector always uses the guarded CLI entry.
export const launcher = 'claude';
export const heavy = false;
export const quotaDefaults = ({ id, home }, directory = dataPaths().directory) => ({
  type: 'claude-oauth-usage', credentials: join(home, '.credentials.json'), projects: join(home, 'projects'),
  samples: join(directory, `${id}-samples.jsonl`),
  sharedCache: join(directory, `${id}-usage-cache.json`),
  freshSeconds: 120, maxStaleHours: 48
});

export const loginFiles = account => [account.quota.credentials];

async function fetchUsage(context, credentials, timeoutMs, tunnel, onFailure) {
  let token;
  try { token = parseJson(readFileSync(credentials, 'utf8'))?.claudeAiOauth?.accessToken; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (typeof token !== 'string' || !token) {
    onFailure({ kind: 'signed_out' });
    return null;
  }
  let failure;
  return observeQuery(context, 'claude-oauth-usage', () => getClaudeUsage({
    Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-cli'
  }, timeoutMs, tunnel, value => { failure = value; onFailure(value); }), data =>
    failure ?? (hasReading(usageWindows(data ?? {})) ? null : { kind: 'content', status: 200 }), 200);
}

// The usage endpoint rate-limits hard. Fresh shared cache → use it; otherwise
// query; on failure estimate from the last reading plus local token growth.
// When to leave the endpoint alone is decided in quota.mjs.
export async function claudeQuota(quota, timeoutMs, now, fetch) {
  const shared = quota.sharedCache ?? DEFAULT_SHARED_CACHE;
  const freshMs = (quota.freshSeconds ?? 120) * 1000;
  const maxStaleMs = (quota.maxStaleHours ?? 48) * 3600_000;
  const cache = readSharedCache(shared);
  if (cache && now - cache.ts <= freshMs) return { data: cache.data, observedAt: cache.ts, estimated: false, cached: true };
  const data = await fetch(quota.credentials, timeoutMs);
  const samples = readSamples(quota.samples);
  const last = samples.at(-1);
  if (data) {
    const tokens = last ? localClaudeTokens(quota.projects, last.at, now) : 0;
    appendSample(quota.samples, sampleFrom(data, now, tokens));
    writeSharedCache(shared, { ts: now, data });
    return { data, observedAt: now, estimated: false };
  }
  if (!cache || now - cache.ts > maxStaleMs) return null;
  const tokensSince = localClaudeTokens(quota.projects, cache.ts, now);
  const estimate = estimateUsage(cache, { now, tokensSince, rates: learnRates(samples) });
  return { data: estimate, observedAt: cache.ts, estimated: true };
}

const usageWindows = data => [['five_hour', data.five_hour], ['week', data.seven_day]].map(([key, value]) =>
  quotaWindow(key, Number.isFinite(value?.utilization) ? 100 - value.utilization : null, toTime(value?.resets_at)));

function parseReset(text, now) {
  const match = /^resets (?:([A-Za-z]{3}) (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?\s*(am|pm) \((Asia\/Shanghai|UTC)\)$/i.exec(text ?? '');
  if (!match) return null;
  const [, monthText, dayText, hourText, minuteText = '0', half, zone] = match;
  const offset = zone.toLowerCase() === 'utc' ? 0 : 8 * 3600_000;
  const local = new Date(now + offset);
  const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
  const month = monthText ? months.indexOf(monthText.toLowerCase()) : local.getUTCMonth();
  const day = dayText ? Number(dayText) : local.getUTCDate();
  if (month < 0 || day < 1 || day > 31 || +hourText < 1 || +hourText > 12 || +minuteText > 59) return null;
  const hour = +hourText % 12 + (half.toLowerCase() === 'pm' ? 12 : 0);
  const at = year => Date.UTC(year, month, day, hour, +minuteText) - offset;
  let target = at(local.getUTCFullYear());
  if (target <= now && !monthText) target += 86_400_000;
  if (target <= now && month === 0 && local.getUTCMonth() === 11) target = at(local.getUTCFullYear() + 1);
  return target > now && target - now <= 8 * 86_400_000 ? target : null;
}

// Text of the official /usage command, account-wide windows only.
export function parseCliUsage(lines, now) {
  return (Array.isArray(lines) ? lines : []).flatMap(line => {
    const match = /^(Current session|Current week \(all models\)):\s+(\d{1,3}(?:\.\d+)?)% used(?:\s+·\s+(.+))?$/.exec(line);
    return match && +match[2] <= 100
      ? [quotaWindow(match[1] === 'Current session' ? 'five_hour' : 'week', 100 - +match[2], parseReset(match[3], now))] : [];
  });
}

export function parseAuth(probe) {
  const value = probe.code === 0 && !probe.timedOut ? parseJson(probe.stdout) : null;
  if (value?.loggedIn === true && value.officialLogin === true) {
    return { auth: 'in', authSource: 'claude-auth-status', ...(value.subscriptionType ? { planType: value.subscriptionType } : {}) };
  }
  return value?.loggedIn === false ? { auth: 'out', authSource: 'claude-auth-status' } : { auth: 'unknown' };
}

function cli(account, timeoutMs, ...extra) {
  const installed = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'PowerShell', '7', 'pwsh.exe');
  return capture({
    command: existsSync(installed) ? installed : 'pwsh.exe',
    args: ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./claude-cli.ps1', import.meta.url)), ...extra],
    env: { ...accountEnv(account), CLAUDE_ACCOUNT: account.id, CLAUDE_CONFIG_DIR: account.home,
      CLAUDE_ENTRY: clientLine('claude', account.route)?.entry ?? '' }, timeoutMs
  });
}

// A line with a tunnel says itself whether it is up, by the same rule the
// launcher uses; starting the client just to ask took seconds and timed out on
// a busy machine. Without a tunnel the registered entry is run, which does its
// own checks before it starts. Once per batch, even when a cache is still fresh.
export async function checkEntry(account, timeoutMs) {
  const tunnel = clientLine('claude', account.route)?.tunnel;
  if (tunnel) return vmState({ port: tunnel.port, timeoutMs });
  const probe = await cli(account, timeoutMs, '-CheckRoute');
  if (probe.timedOut || probe.launchError) return null;
  return probe.code === 0 && probe.stdout.trim() === 'ENTRY_READY';
}

export async function readQuota(context, account, { fetch, runCli = cli } = {}) {
  if (context.connected !== true) return { reason: linkFailure(account, context.connected) };
  const line = clientLine('claude', account.route);
  let failure = null;
  fetch ??= (credentials, timeoutMs) => fetchUsage(context, credentials, timeoutMs, line?.tunnel, value => { failure = value; });
  // Inside a rate-limit wait the endpoint is not asked; a fresh cache still counts.
  const ask = context.limited ? async () => null : fetch;
  let usage = null;
  try { usage = await claudeQuota(account.quota, context.left(12_000), Date.now(), ask); } catch {}
  if (context.limited) failure = { kind: 'rate_limit', status: 429 };
  const windows = usage ? usageWindows(usage.data) : [];
  if (usage && !usage.estimated && hasReading(windows)) {
    return { source: 'claude-oauth-usage', observedAt: usage.observedAt, windows, ...(usage.cached ? { cached: true } : {}) };
  }
  // Starting the client itself is only done through a registered entry.
  let fallback;
  if (line?.entry && context.left(25_000) >= 8000) {
    const probe = await observeQuery(context, 'claude-cli-usage',
      () => runCli(account, context.left(25_000), '-IncludeUsage'),
      result => hasReading(parseCliUsage(parseJson(result.stdout)?.usage, Date.now())) ? null
        : { kind: result.timedOut ? 'timeout' : result.code === 0 ? 'content' : 'unknown' });
    const now = Date.now();
    const live = parseCliUsage(parseJson(probe.stdout)?.usage, now);
    if (hasReading(live)) {
      return { source: 'claude-cli-usage', observedAt: now, windows: live, login: parseAuth(probe),
        ...(failure?.kind === 'rate_limit' ? { limit: failure } : {}) };
    }
    fallback = probe.timedOut ? 'timeout' : probe.code === 0 ? 'empty' : 'failed';
  } else if (line?.entry) fallback = 'skipped';
  // A 200 answer that carries no usable window.
  failure ??= { kind: 'content' };
  return { reason: '额度获取失败', failure: { ...failure, ...(fallback ? { commandLine: fallback } : {}) },
    // Dispatch still sizes work from this, labelled as an estimate. It is never published as a reading.
    ...(hasReading(windows) ? { estimate: { source: 'claude-estimate', observedAt: usage.observedAt, windows } } : {}) };
}

export const readLogin = async (context, account) =>
  context.connected === true ? parseAuth(await cli(account, context.left(16_000))) : { auth: 'unknown' };
