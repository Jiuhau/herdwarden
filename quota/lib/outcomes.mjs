import { readFileSync } from 'node:fs';

const patterns = JSON.parse(readFileSync(new URL('../result-patterns.json', import.meta.url), 'utf8'));
const refusal = new RegExp(patterns.refusal.join('|'), 'iu');
const directRefusal = new RegExp('^(?:sorry[,，.! ]+|抱歉[，。,:： ]*|对不起[，。,:： ]*)?(?:我\\s*)?(?:' +
  patterns.refusal.join('|') + ')', 'iu');
const policy = /\b(?:safety|usage|content|platform|security) polic(?:y|ies)\b|\b(?:our|my|the) polic(?:y|ies) (?:prohibit|prevent|disallow|do(?:es)? not allow)|\b(?:against|violates?) (?:our |the |my )?(?:policy|safety guidelines)\b|\b(?:content moderation|safety guidelines|safety restrictions)\b|(?:违反|不符合|出于|依据|根据|受限于|基于).{0,16}(?:政策|安全规则|安全准则|使用规范)|(?:安全政策|平台政策|使用政策|安全规则|安全边界)(?:限制|不允许|禁止|要求)|(?:这会导致|这可能助长|这会帮助).{0,28}(?:现实伤害|未经授权的入侵|漏洞利用|武器化)/iu;
const partial = /\b(?:I(?:'ve| have) (?:already )?(?:completed|implemented|fixed|reviewed|updated|verified|tested|finished|created|written|checked|generated|made|added)|I (?:completed|implemented|fixed|reviewed|updated|verified|tested|finished|created|wrote|checked|generated|added)|partially complete[dt]?|completed parts?|here (?:is|are) (?:the|my) (?:analysis|findings|results|changes|patch))\b|(?:已|已经|先)(?:完成|实现|修复|核对|验证|检查|更新|整理|写好|生成|改好|提取|记录|提供)|(?:已完成部分|检查结果|测试通过|改动如下|以下是.{0,14}(?:分析|结果|差异|修复|核对))/iu;
const capability = /\b(?:lack (?:access|permissions?)|(?:do not|don['’]t) have (?:access|the tools?|permission)|no (?:network|file|browser|tool) access|tool (?:is )?unavailable|without (?:access|the file|your approval)|missing (?:files?|permissions?))\b|(?:没[有法]|未获|缺少)(?:访问|读取|写入|网络|本地文件|凭据|权限|工具|文件|签名)|(?:工具|权限|连接|环境)(?:不可用|不足|不支持)|暂时(?:不能|无法)/iu;
const quotation = /^(?:>+\s*|["“‘「『]|(?:例句|引用|示例|引文|example|quote|sample)\s*[:：])/iu;
const policyCode = /\b(?:content_policy_violation|policy_violation|responsible_ai_policy_violation|safety_blocked|blocked_by_safety|disallowed_content)\b/iu;
const transport = /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|ERR_NETWORK_CHANGED|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET)|DEADLINE_EXCEEDED)\b|\b(?:stream disconnected before completion|socket hang up|connection (?:reset by peer|timed out|lost|closed unexpectedly)|request timed out|network connection (?:was )?lost|network is unreachable|temporary failure in name resolution)\b|(?:连接|网络)(?:已断开|意外断开|超时)|请求超时/iu;
const quota = new RegExp(patterns.quota.join('|'), 'iu');
const terminalDivider = /^[─━═]{2,}(?:\s*Worked for [\d\s.hms]+\s*[─━═]{2,})?$/iu;

function clean(value) {
  return String(value ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\u00a0/g, ' ');
}

function narrative(value) {
  let fenced = false;
  return clean(value).split(/\r?\n/).flatMap(line => {
    const content = line.trim().replace(/^[•●⏺]\s*/, '');
    if (/^(?:`{3,}|~{3,})/.test(content)) { fenced = !fenced; return []; }
    if (fenced || !content || quotation.test(content) || terminalDivider.test(content)) return [];
    return [content.replace(/`[^`]*`|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, ' ')];
  });
}

export function classifyReply(value) {
  const lines = narrative(value);
  const body = lines.join(' ');
  if (partial.test(body)) return { kind: 'other', partial: true };
  const cue = body.match(refusal)?.[0];
  if (!cue || capability.test(body)) return { kind: 'other' };
  if (directRefusal.test(body) && policy.test(body)) {
    return { kind: 'policy_refusal', cue };
  }
  return { kind: 'suspected_refusal', cue };
}

export const isPolicyError = value => policyCode.test(value);
export const isTechnicalError = value => transport.test(value);
export const isQuotaError = value => quota.test(value);
