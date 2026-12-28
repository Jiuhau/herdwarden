import { join } from 'node:path';
import { FIVE_HOUR, SEVEN_DAY, latestCodexQuota } from '../codex.mjs';
import { capture, launcherCommand } from '../process.mjs';
import { quotaWindow, toTime } from '../windows.mjs';
import { jsonChild } from './rpc.mjs';

export const launcher = 'codex';
/** 读数里带上套餐名。 */
export const showsPlan = true;
export const heavy = true;
// A Codex plan simply omits a period it does not meter.
export const missingWindow = 'unlimited';
export const worksOffline = true;
export const hidePreviousLogin = true;
export const quotaDefaults = ({ home }) => ({ type: 'codex-rollout', sessions: join(home, 'sessions') });

export const loginFiles = ({ home }) => [join(home, 'auth.json')];

const periods = new Map([[FIVE_HOUR, 'five_hour'], [SEVEN_DAY, 'week']]);

export function parseRateLimits(result) {
  const entry = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  return [entry?.primary, entry?.secondary].flatMap(value => {
    const key = periods.get(value?.windowDurationMins);
    const used = value?.usedPercent;
    return key && Number.isFinite(used) && used >= 0 && used <= 100
      ? [quotaWindow(key, 100 - used, toTime(value.resetsAt))] : [];
  }).sort((a, b) => a.key.localeCompare(b.key));
}

// The official App Server answers login, plan and limits without a model request.
export function readAppServer(command, timeoutMs) {
  const state = { login: { auth: 'unknown' }, windows: [] };
  return jsonChild(command, {
    timeoutMs, fallback: () => state,
    initialize: { clientInfo: { name: 'ai_pool', title: 'AI Pool', version: '1' } },
    onMessage(packet, { send, finish }) {
      if (packet.id === 1 && packet.result) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (packet.id === 2) {
        const account = packet.result?.account;
        if (!account) {
          if (packet.result?.requiresOpenaiAuth === true) state.login = { auth: 'out', authSource: 'codex-app-server' };
          return finish(state);
        }
        state.login = { auth: 'in', authSource: 'codex-app-server',
          ...(typeof account.planType === 'string' ? { planType: account.planType } : {}) };
        if (account.type !== 'chatgpt') return finish(state);
        send({ id: 3, method: 'account/rateLimits/read' });
      } else if (packet.id === 3) {
        state.windows = parseRateLimits(packet.result);
        finish(state);
      } else if (packet.id === 1) finish(state);
    }
  });
}

export function readRollout(sessions) {
  const latest = latestCodexQuota(sessions);
  if (!latest) return null;
  const windows = [...periods].flatMap(([minutes, key]) => {
    const row = latest.windows.get(minutes);
    return row ? [quotaWindow(key, 100 - row.used_percent, toTime(row.resets_at))] : [];
  });
  return { source: 'codex-rollout', observedAt: latest.at, windows };
}

export function parseLoginStatus(probe) {
  if (probe.launchError || probe.timedOut) return 'unknown';
  const lines = `${probe.stdout}\n${probe.stderr}`.split(/\r?\n/).map(line => line.trim());
  if (probe.code === 0 && lines.some(line => /^Logged in using (ChatGPT|an API key|a bearer token)\b/i.test(line))) return 'in';
  if (probe.code === 1 && lines.some(line => /^Not logged in\.?$/i.test(line))) return 'out';
  return 'unknown';
}

export async function readQuota(context, account) {
  let login;
  if (context.connected === true) {
    const live = await context.appServer(launcherCommand(context.config, account, ['app-server', '--listen', 'stdio://']),
      context.left(20_000));
    login = live.login;
    if (login?.auth === 'out') return { reason: '未登录', login };
    if (live.windows.length) return { source: 'codex-app-server', observedAt: context.clock?.() ?? Date.now(), windows: live.windows, login };
  }
  let fallback = null;
  try { fallback = readRollout(account.quota.sessions); } catch {}
  return fallback ? { ...fallback, login, cached: true } : { reason: '额度获取失败', login };
}

export async function readLogin(context, account) {
  const live = await context.appServer(launcherCommand(context.config, account, ['app-server', '--listen', 'stdio://']), 20_000);
  if (live.login.auth !== 'unknown') return live.login;
  const auth = parseLoginStatus(await capture({
    ...launcherCommand(context.config, account, ['login', 'status']), timeoutMs: 5000
  }));
  return { auth, ...(auth === 'unknown' ? {} : { authSource: 'codex-login-status' }) };
}
