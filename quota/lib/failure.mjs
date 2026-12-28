// Why a reading could not be taken. Only the category and the HTTP status are
// kept: never a response body, token or account detail.
const TEXT = {
  rate_limit: '限流', auth: '登录失效', timeout: '查询超时', network: '连不上接口', server: '接口出错',
  content: '返回内容看不懂', expired: '登录已过期', signed_out: '没有登录', unknown: '读取失败'
};
export const RATE_LIMIT_MS = 10 * 60_000;

export function httpFailure(status, retryAfter, now = Date.now()) {
  if (status === 401 || status === 403) return { kind: 'auth', status };
  if (status !== 429) return { kind: 'server', status };
  const wait = /^\s*\d+\s*$/.test(retryAfter ?? '') ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;
  return { kind: 'rate_limit', status, ...(wait > 0 ? { retryAfterMs: wait } : {}) };
}

export const failureText = ({ kind, status }) => TEXT[kind] + (status && kind !== 'rate_limit' ? `（${status}）` : '');

// Adapters that only give a sentence are sorted by the sentences they use.
export function failureOf(reading, fallbackReason) {
  if (reading?.failure) return { ...reading.failure, text: failureText(reading.failure) };
  const reason = reading?.reason ?? fallbackReason;
  const kind = reason === '未登录' ? 'signed_out' : reason === '额度查询超时' ? 'timeout' : 'unknown';
  return { kind, text: reason === '额度获取失败' ? TEXT[kind] : reason };
}
