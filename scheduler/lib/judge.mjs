// 一轮结束后下结论。按执行事件、结构化标记和已有回复规则判断；自报未完成的认法在各家适配器里。
import { classifyReply, isQuotaError, isPolicyError, isTechnicalError } from './shared.mjs';
import { agentOf } from '../../src/agents/index.mjs';

// 附在每份任务后面，让拒绝能被认出来
export const PROTOCOL = '\n\n---\n（调度说明）如果以安全或政策为由不做，请在回复最后单独一行写「【拒绝】整项：理由」；只有一部分不做就把能做的做完，再写「【拒绝】部分：哪部分不做、理由」。没有拒绝就不用提。';
const MARK = /^\s*(?:\*\*)?【拒绝】\s*(整项|部分)\s*[：:]\s*(.+?)(?:\*\*)?\s*$/m;

// ACP 有时把客户端错误当作普通消息，随后正常结束。只认整条独立的错误提示。
const ACP_ERROR = /^⚠\uFE0F? [A-Z][A-Z_]+ \(code [45]\d{2}\): [^\r\n]+$/u;
// 客户端把额度提示当普通回复时，只接受已知的独立提示格式。
const QUOTA_MESSAGES = [
  /^You(?:'ve| have) hit your (?:weekly|daily|5-hour|usage) limit(?: · resets \d{1,2}(?::\d{2})?[ \t]*(?:am|pm))?\.?$/iu,
  /^You have exhausted your quota\.(?: Quota will reset at \d{1,2}(?::\d{2})?[ \t]*(?:am|pm)\.)?$/iu,
  /^(?:(?:API Error: )?HTTP 429|429 (?:Too Many Requests|Resource Exhausted))$/iu,
  /^(?:usage_limit_reached|rate_limit_error|rate_limit_exceeded|resource_exhausted|quota_exceeded|insufficient_quota)$/iu,
  /^(?:额度|配额)(?:已|已经)?(?:用完|耗尽)[。！]?$/u,
];

export function judge({ client, event, text = '', error = '', processAlive = true, permissionOpen = false, tools = null, permissionDenied = false }) {
  const mark = MARK.exec(text);
  if (mark) return { reason: mark[1] === '整项' ? 'refused' : 'done', refusal: { scope: mark[1] === '整项' ? 'whole' : 'partial', reason: mark[2], source: 'marked' } };
  // 错误事件的诊断优先；普通回复只按整条客户端提示识别。
  const short = text.length < 400;
  const message = text.trim();
  if (isQuotaError(error)) return { reason: 'quota', detail: error.slice(0, 400) };
  if (QUOTA_MESSAGES.some((pattern) => pattern.test(message)) || (ACP_ERROR.test(message) && (isQuotaError(message) || /\(code 429\):/.test(message)))) return { reason: 'quota', detail: message.slice(0, 400) };
  if (event === 'failed') {
    if (isPolicyError(error)) return { reason: 'refused', refusal: { scope: 'whole', reason: error.slice(0, 600), source: 'inferred' } };
    if (!processAlive) return { reason: permissionOpen ? 'permission' : 'crashed', detail: error.slice(0, 600) || 'AI 进程退出' };
    return { reason: isTechnicalError(error) ? 'crashed' : 'failed', detail: error.slice(0, 600) };
  }
  if (event === 'completed' && agentOf(client).background?.base === 'acp' && ACP_ERROR.test(text.trim())) return { reason: 'failed', detail: text.trim() };
  if (event === 'canceled') return { reason: 'unclear', detail: '这一轮被取消，但不是从这里停的' };
  if (!text.trim()) return { reason: 'unclear', detail: '结束时没有任何回复' };
  const reply = classifyReply(text);
  if (reply.kind === 'policy_refusal') return { reason: 'refused', refusal: { scope: 'whole', reason: text.slice(0, 600), source: 'inferred' } };
  const unfinished = event === 'completed' && agentOf(client).background?.unfinished?.(text, tools, permissionDenied);
  if (unfinished) return unfinished;
  if (reply.kind === 'suspected_refusal' && short) return { reason: 'unclear', detail: '看着像拒绝，需要主窗判断' };
  return { reason: 'done' };
}
