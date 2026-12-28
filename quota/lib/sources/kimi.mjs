import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { observeQuery } from '../events.mjs';
import { accountEnv } from '../process.mjs';
import { parseJson } from '../state.mjs';
import { hasReading, quotaWindow, toTime } from '../windows.mjs';
import { getJson } from './https.mjs';
import { jsonChild, planName } from './rpc.mjs';

export const launcher = 'kimi';
export const heavy = false;
export const longPeriod = 'month';
export const quotaDefaults = ({ home }) => ({ type: 'kimi-usages', credentials: join(home, 'credentials', 'kimi-code.json') });
export const loginFiles = account => [account.quota.credentials];

// access_token 只有 900 秒寿命（凭证里的 expires_in、expires_at），由 kimi 客户端自己续期。
// 这里从不拿刷新令牌去换（会轮换，会顶掉客户端的登录）：快到期时让官方客户端续，再重读凭证。
export function parseUsage(data) {
  const percent = value => typeof value === 'number' && value >= 0 && value <= 1 ? 100 - value * 100 : null;
  const { limit_5h: short, limit_month_total: long } = data?.usages ?? {};
  return [quotaWindow('five_hour', percent(short?.used_ratio), toTime(short?.reset_time)),
    quotaWindow('month', percent(long?.used_ratio), toTime(long?.reset_time))];
}

const EXPIRY_MARGIN_MS = 60_000;

function credentials(file) {
  try {
    return parseJson(readFileSync(file, 'utf8')) ?? {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

const expiresWithin = (value, margin) => Number.isFinite(value?.expires_at) && value.expires_at * 1000 - Date.now() <= margin;

export async function readQuota(context, account, { fetch = getJson } = {}) {
  let saved = credentials(account.quota.credentials);
  if (saved.access_token && expiresWithin(saved, EXPIRY_MARGIN_MS)) {
    await context.localAccount();
    saved = credentials(account.quota.credentials);
    if (saved.access_token && expiresWithin(saved, 0)) return { reason: '额度获取失败', failure: { kind: 'expired' } };
  }
  const token = saved.access_token;
  if (typeof token !== 'string' || !token) return { reason: '没有可用的登录凭据', failure: { kind: 'signed_out' } };
  return observeQuery(context, 'kimi-usages', async () => {
    let failure = { kind: 'content' };
    const windows = parseUsage(await fetch('https://api.kimi.com/coding/v1/usages',
      { Authorization: 'Bearer ' + token, 'User-Agent': 'kimi-code/2.9.0' }, context.left(20_000), undefined,
      value => { failure = value; }));
    return hasReading(windows) ? { source: 'kimi-usages', observedAt: Date.now(), windows }
      : { reason: '额度获取失败', failure };
  }, result => result.failure ?? null, 200);
}

export function parseAuth(payload) {
  const provider = payload?.code === 0 ? payload.data?.managed_provider : null;
  if (provider?.name !== 'managed:kimi-code') return { auth: 'unknown' };
  const auth = new Map([['authenticated', 'in'], ['expired', 'expired'], ['revoked', 'expired'],
    ['unauthenticated', 'out']]).get(provider.status);
  return auth ? { auth, authSource: 'kimi-local-auth' } : { auth: 'unknown' };
}

export const parseSubscription = payload =>
  payload?.code === 0 && payload.data?.kind === 'ok' ? planName(payload.data.userInfo?.userLevelName) : null;

// Only talks to the loopback server the client itself just announced.
function readLocal(ready, path, timeoutMs) {
  return new Promise(resolve => {
    let url;
    try { url = new URL(ready?.origin); } catch { return resolve(null); }
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password ||
        typeof ready.token !== 'string' || !ready.token || /[\r\n]/.test(ready.token)) return resolve(null);
    const query = request(new URL(path, url), {
      agent: false, method: 'GET', headers: { Authorization: 'Bearer ' + ready.token }
    }, response => {
      if (response.statusCode !== 200) { response.resume(); return resolve(null); }
      let body = '';
      response.setEncoding('utf8').on('data', chunk => {
        body += chunk;
        if (body.length > 32_768) query.destroy();
      });
      response.on('end', () => resolve(parseJson(body)));
      response.on('error', () => resolve(null));
      response.on('aborted', () => resolve(null));
    });
    query.setTimeout(timeoutMs, () => query.destroy());
    query.on('error', () => resolve(null));
    query.end();
  });
}

export function readLocalAccount(command, timeoutMs, context = {}) {
  let login = { auth: 'unknown' };
  let asked = false;
  return jsonChild(command, {
    timeoutMs, fallback: () => login,
    onMessage(ready, { finish }) {
      if (asked || !ready?.origin || !ready.token) return;
      asked = true;
      (async () => {
        login = parseAuth(await readLocal(ready, '/api/v1/auth', 4500));
        if (login.auth === 'in') {
          // Asking for the profile is also what makes the client renew its token,
          // so give it time to finish and save before the client is closed.
          const name = await observeQuery(context, 'kimi-local-profile',
            async () => parseSubscription(await readLocal(ready, '/api/v1/oauth/userinfo', 12_000)),
            name => name ? null : { kind: 'unknown' });
          if (name) login = { ...login, subscriptionName: name };
        }
      })().then(() => finish(login), () => finish(login));
    }
  });
}

// One run of the client answers the login check and renews the token.
export const localAccount = (context, account) => readLocalAccount({
  command: account.launcher, args: ['web', '--json', '--no-open', '--port', '0'],
  env: accountEnv(account), cwd: context.directory
}, context.left(20_000), context);

export const readLogin = context => context.localAccount();
