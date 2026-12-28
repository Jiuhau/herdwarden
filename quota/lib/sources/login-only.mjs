import { join } from 'node:path';
import { observeQuery } from '../events.mjs';
import { capture, launcherCommand } from '../process.mjs';
import { parseJson } from '../state.mjs';
import { exhaustionFromLedger } from '../windows.mjs';

const publicSubscription = ({ id, name, billing, period, quotaText, exhaustedText, exhaustedUnknownResetText }) => ({
  id,
  name,
  ...(billing ? { billing } : {}),
  ...(period ? { period } : {}),
  ...(quotaText ? { quotaText } : {}),
  ...(exhaustedText ? { exhaustedText } : {}),
  ...(exhaustedUnknownResetText ? { exhaustedUnknownResetText } : {}),
});

/** 解析只检查登录状态的命令输出。未登录可能以退出码 1 返回，所以 0 和 1 都解析。 */
export function parseAuthCheck(probe, subscription) {
  if (!probe || probe.timedOut || probe.launchError) return { auth: 'unknown' };
  const payload = parseJson(String(probe.stdout ?? '').replace(/^\uFEFF/, '').trim());
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { auth: 'unknown' };
  if (subscription?.id && payload.provider && payload.provider !== subscription.id) return { auth: 'unknown' };
  const authSource = subscription?.authSource ?? 'login-only';
  if (probe.code === 0 && payload.status === 'ready') {
    return {
      auth: 'in',
      authSource,
      ...(subscription?.name ? { subscriptionName: subscription.name } : {}),
    };
  }
  if ((probe.code === 0 || probe.code === 1) && payload.status === 'not_ready' &&
      payload.reason === 'credentials_not_configured') {
    return { auth: 'out', authSource };
  }
  return { auth: 'unknown' };
}

/**
 * 只有登录状态、官方不提供剩余额度的来源。
 * 一个账号下按 subscriptions 数组组织，留好多订阅数据结构；
 * 登录只随 loginMinutes / loginFile 变化检查，不随额度刷新重复起客户端。
 * loginFile 只给上层 stat 看 mtime，绝不读取内容。
 */
export function loginOnlySource(meta, { run = capture } = {}) {
  const source = meta.source ?? meta.type;
  const subscriptions = Array.isArray(meta.subscriptions) ? meta.subscriptions : [];
  const noQuotaText = meta.noQuotaText ?? '官方不提供剩余额度';
  const longPeriod = meta.longPeriod ?? 'month';

  return {
    loginOnly: true,
    worksOffline: true,
    heavy: false,
    longPeriod,
    source,
    noQuotaText,
    subscriptions: subscriptions.map(publicSubscription),
    quotaDefaults: () => ({ type: meta.type ?? source }),
    loginFiles: (account) => meta.loginFile && account?.home ? [join(account.home, meta.loginFile)] : [],
    readQuota: (context, account) => ({
      status: 'login_only',
      source,
      observedAt: (context.clock ?? Date.now)(),
      reason: noQuotaText,
      windows: [],
      groups: null,
      subscriptions: subscriptions.map(publicSubscription),
      exhausted: exhaustionFromLedger(context.ledger, account.id, (context.clock ?? Date.now)()),
    }),
    readLogin: async (context, account) => {
      const checks = [];
      for (const sub of subscriptions) {
        if (!Array.isArray(sub.authArgs) || !sub.authArgs.length) {
          checks.push({ id: sub.id, name: sub.name, auth: 'unknown' });
          continue;
        }
        const result = await observeQuery(context, source, async () => {
          const probe = await run({
            ...launcherCommand(context.config, account, sub.authArgs),
            timeoutMs: context.left(15_000),
          });
          return parseAuthCheck(probe, { ...sub, authSource: source });
        }, (value) => value.auth === 'in' ? null : { kind: value.auth === 'out' ? 'signed_out' : 'unknown' });
        checks.push({ id: sub.id, name: sub.name, ...result });
      }
      const signedIn = checks.find((item) => item.auth === 'in');
      const signedOut = checks.find((item) => item.auth === 'out');
      const primary = signedIn ?? signedOut ?? checks[0] ?? { auth: 'unknown' };
      return {
        auth: signedIn ? 'in' : signedOut ? 'out' : 'unknown',
        ...(primary.authSource ? { authSource: primary.authSource } : {}),
        ...(signedIn?.subscriptionName ? { subscriptionName: signedIn.subscriptionName } : {}),
        subscriptions: checks.map(({ id, name, auth, authSource }) => ({
          id,
          name,
          auth,
          ...(authSource ? { authSource } : {}),
        })),
      };
    },
  };
}
