import { appendFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { withLock } from './store.mjs';

const MAX_BYTES = 1024 * 1024;
const KINDS = new Set(['rate_limit', 'auth', 'timeout', 'network', 'server', 'content', 'expired', 'signed_out', 'line', 'line_unknown', 'unknown']);

export function observeQuery(context, source, query, failureOf, successStatus = null) {
  return context.observe ? context.observe(source, query, failureOf, successStatus) : query();
}

/**
 * 一个账号的查询记录。observe(来源, 查询, 判失败, 成功时的状态码) 包住一次真查询；
 * observe.skipped(类别, 毫秒) 记一次因线路没查的：line 线路不通，line_unknown 线路检查没回音，耗时是线路检查用的时间。
 */
export function quotaObserver(directory, account, trigger, clock) {
  const write = async event => {
    const file = join(directory, 'quota-events.jsonl');
    const line = JSON.stringify({ at: clock(), account, ...event, trigger }) + '\n';
    try {
      const saved = await withLock(directory, 'events', () => {
        const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
        if (size && size + Buffer.byteLength(line) > MAX_BYTES) renameSync(file, file + '.old');
        appendFileSync(file, line, 'utf8');
        return true;
      });
      if (!saved) throw new Error();
    } catch {
      console.error('ai-pool | 未能写入额度查询记录');
    }
  };
  const observe = async (source, query, classify, successStatus) => {
    const started = performance.now();
    let failure = { kind: 'unknown' };
    try {
      const result = await query();
      failure = classify(result);
      return result;
    } finally {
      const status = failure ? failure.status ?? (failure.kind === 'content' ? successStatus : null) : successStatus;
      await write({ source, ok: !failure,
        kind: failure ? KINDS.has(failure.kind) ? failure.kind : 'unknown' : null,
        status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
        durationMs: Math.round(performance.now() - started) });
    }
  };
  observe.skipped = (kind, durationMs) => write({ source: 'line-check', ok: false, kind, status: null, durationMs: Math.round(durationMs) });
  return observe;
}
