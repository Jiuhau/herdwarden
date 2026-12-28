import { createHash } from 'node:crypto';
import { lstat, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { observeQuery } from '../events.mjs';
import { failureOf } from '../failure.mjs';
import { lineOf, registeredRoute } from '../lines.mjs';
import { capture, launcherCommand } from '../process.mjs';
import { parseJson } from '../state.mjs';
import { hasReading, quotaWindow, toTime } from '../windows.mjs';
import { jsonChild, planName } from './rpc.mjs';

export const usesEntryArgs = true;
export const heavy = true;
export const VERIFY = '请在浏览器验证 Google 账号后刷新';
export const quotaDefaults = () => ({ type: 'agy-usage', group: 'Gemini Models' });
// 重新登录会改这些文件
export const loginFiles = ({ home }) => ['antigravity-oauth-token', 'antigravity-oauth-token-unified']
  .map(name => join(home, 'antigravity-cli', name));

const groupLabels = new Map([
  ['gemini models', 'Gemini'], ['claude models', 'Claude'], ['gpt models', 'GPT'], ['claude and gpt models', 'Claude / GPT']
]);
const groupLabel = name => typeof name === 'string' ? groupLabels.get(name.trim().toLowerCase()) : undefined;

function groupRow(label, buckets) {
  const windows = ['five_hour', 'week'].flatMap(key => buckets[key] ? [buckets[key]] : []);
  // The client drops the 5-hour limit once the weekly one is used up.
  if (buckets.weeklyExhausted && buckets.week?.state !== 'known') {
    return { label, windows: [quotaWindow('week', 0)] };
  }
  return { label, windows };
}

// 派活按账号计费的那一组算
export const meteredWindows = (groups, account) =>
  groups.find(group => group.label === groupLabel(account.quota.group))?.windows ?? [];

function parseTable(text) {
  const groups = new Map();
  for (const line of text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/)) {
    const [name, period, percent, reset] = line.trim().split('\t').map(part => part.trim());
    const label = groupLabel(name);
    const key = { 'Five Hour Limit Remaining': 'five_hour', 'Weekly Limit Remaining': 'week' }[period];
    const match = percent?.match(/^(\d+(?:\.\d+)?)%$/);
    if (!label || !key || !match || Number(match[1]) > 100) continue;
    if (!groups.has(label)) groups.set(label, {});
    groups.get(label)[key] = quotaWindow(key, Number(match[1]), toTime(reset));
  }
  return [...groups].map(([label, buckets]) => groupRow(label, buckets));
}

export function parseUsage(text) {
  const payload = parseJson(text.replace(/^\uFEFF/, '').trim());
  if (!payload) return parseTable(text);
  if (payload.status !== 'SUCCESS' || payload.command?.name !== 'usage') return [];
  const groups = payload.command.data?.groups;
  if (!Array.isArray(groups)) return parseTable(typeof payload.response === 'string' ? payload.response : '');
  return groups.flatMap(group => {
    const label = groupLabel(group?.name);
    if (!label || !Array.isArray(group.buckets)) return [];
    const buckets = {};
    for (const bucket of group.buckets) {
      const key = { '5h': 'five_hour', weekly: 'week' }[bucket?.window];
      if (!key) continue;
      if (bucket.disabled === true) {
        buckets.weeklyExhausted ||= /hit your weekly limit|weekly limit (?:is )?(?:exhausted|reached)/i.test(bucket.description ?? '');
        continue;
      }
      const fraction = bucket.remaining_fraction;
      buckets[key] = quotaWindow(key, Number.isFinite(fraction) ? fraction * 100 : null, toTime(bucket.reset_time));
    }
    const row = groupRow(label, buckets);
    return row.windows.length ? [row] : [];
  });
}

export function failure(probe) {
  if (probe.timedOut) return { reason: '额度查询超时' };
  const message = `${probe.stderr}\n${probe.stdout}`;
  if (/verify your account (?:in your browser )?to continue/i.test(message)) {
    const url = message.match(/^\s*(https:\/\/accounts\.google\.com\/v3\/signin\/continue\?[^\s<>"'\\\x1b]+)\s*$/m)?.[1];
    // The link belongs to one sign-in attempt. It is handed to the caller, never stored.
    return { reason: VERIFY, transient: true, ...(url ? { verificationUrl: url } : {}) };
  }
  return { reason: /please sign in/i.test(message) ? '未登录' : '额度获取失败' };
}

// On a line marked wrapper-only, only the script that checks the line may be
// started, never the raw program.
const wrapped = account => registeredRoute(account.route) &&
  !(lineOf(account.route)?.wrapperOnly?.includes('agy') && /\.exe$/i.test(account.launcher));

// 出数以后客户端还要收尾半秒左右，读数先用上。同一个号的下一个客户端等它真正退出再起，两个不同时碰登录文件
const leaving = new Map();
// 只认完整的 JSON：表格一行一行出，看不出出没出完
const complete = text => /\}\s*$/.test(text) && parseJson(text.replace(/^\uFEFF/, '').trim()) !== null &&
  parseUsage(text).some(group => hasReading(group.windows));
// 查额度、查登录用不到 Herdr，叫启动入口跳过管家那一步
const command = (context, account, args) => {
  const plan = launcherCommand(context.config, account, args);
  return { ...plan, env: { ...plan.env, HERDWARDEN_SKIP: '1' } };
};

export async function readQuota(context, account) {
  if (!wrapped(account)) return { reason: '启动入口没有线路检查，未查询' };
  return observeQuery(context, 'agy-usage', async () => {
    await leaving.get(account.id);
    const probe = await capture({
      ...command(context, account, ['usage', '--json']), timeoutMs: context.left(28_000), complete
    });
    if (probe.early) leaving.set(account.id, probe.exited);
    const groups = probe.early || (probe.code === 0 && !probe.timedOut) ? parseUsage(probe.stdout) : [];
    if (!groups.some(group => hasReading(group.windows))) return failure(probe);
    return { source: 'agy-usage', observedAt: Date.now(), windows: meteredWindows(groups, account), groups };
  }, result => result.source ? null : failureOf(result));
}

export function parseSession(response) {
  if (response?.error?.code === -32000) return { auth: 'out', authSource: 'agy-acp' };
  const tier = response?.result?._meta?.antigravity?.tier;
  if (!response?.result?.sessionId || typeof tier?.id !== 'string' || !tier.id.trim()) return { auth: 'unknown' };
  const name = planName(tier.name);
  return { auth: 'in', authSource: 'agy-acp', ...(name ? { subscriptionName: name } : {}) };
}

// Official ACP handshake plus one empty session. No prompt is ever sent.
export function readAcp(command, timeoutMs, onSession = () => {}) {
  let asked = false;
  return jsonChild(command, {
    timeoutMs, fallback: () => ({ auth: 'unknown' }),
    initialize: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'ai-pool', version: '1' } },
    onMessage(value, { send, finish }) {
      if (value?.id === 1 && value.result?.protocolVersion === 1 && !asked) {
        asked = true;
        send({ id: 2, method: 'session/new', params: { cwd: command.cwd, mcpServers: [] } });
      } else if (value?.id === 2 || (value?.id === 1 && value.error)) {
        if (value.id === 2 && value.result?.sessionId) onSession(value.result.sessionId);
        finish(parseSession(value));
      }
    }
  });
}

async function readLoginStatus(context, account) {
  const probe = await capture({
    ...command(context, account, ['login', '--status']), timeoutMs: context.left(5000)
  });
  if (probe.timedOut || probe.launchError || probe.code == null) return null;
  const output = probe.stdout.trim() || probe.stderr.trim();
  if (probe.code !== 0) {
    if (probe.code === 1 || /not signed in|please sign in|signed out/i.test(probe.stdout + '\n' + probe.stderr)) {
      return { auth: 'out', authSource: 'agy-login-status' };
    }
    return null;
  }
  if (!output) return null;
  const accountHash = createHash('sha256').update(output).digest('hex');
  return { auth: 'in', authSource: 'agy-login-status', accountHash };
}

// 先核对整棵目录，再从叶子往上只删空目录。遇到链接、文件或并发写入就停。
async function removeEmptyBrain(home, sessionId) {
  if (!home) return;
  const root = join(home, 'antigravity-cli', 'brain');
  if ((await lstat(root)).isSymbolicLink()) return;
  const empty = [];
  async function inspect(dir) {
    if (!(await lstat(dir)).isDirectory()) return false;
    for (const name of await readdir(dir)) {
      if (!await inspect(join(dir, name))) return false;
    }
    empty.push(dir);
    return true;
  }
  if (await inspect(join(root, sessionId))) {
    for (const dir of empty) await rmdir(dir);
  }
}

async function cleanSession(context, account, sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(sessionId)) return;
  const probe = await capture({
    ...command(context, account, ['conversations', 'clean', '--yes', sessionId]), timeoutMs: 15_000
  });
  if (probe.code === 0 && !probe.timedOut) await removeEmptyBrain(account.home, sessionId);
}

export async function readLogin(context, account) {
  if (!wrapped(account)) return { auth: 'unknown' };
  await leaving.get(account.id);
  const status = await readLoginStatus(context, account).catch(() => null);
  if (status?.auth === 'out') return status;
  const previous = context.previousLogin;
  if (!context.forceLogin && status && previous?.auth === 'in' && previous.subscriptionName &&
      previous.accountHash === status.accountHash) {
    return { ...status, subscriptionName: previous.subscriptionName };
  }
  return observeQuery(context, 'agy-acp', async () => {
    let sessionId;
    const login = await readAcp({
      ...command(context, account, ['acp', '--disable-telemetry']), cwd: context.directory
    }, context.left(22_000), id => { sessionId = id; });
    if (sessionId) leaving.set(account.id, cleanSession(context, account, sessionId).catch(() => {}));
    return login.auth === 'in' && status ? { ...login, accountHash: status.accountHash } : login;
  }, result => result.auth === 'in' ? null : { kind: result.auth === 'out' ? 'signed_out' : 'unknown' });
}
