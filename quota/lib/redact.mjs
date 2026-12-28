// 记进账本的说明先去掉密钥、口令这类内容。
export function redact(text) {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\b(?:sk-[\w-]{12,}|AIza[\w-]{20,}|gh[pousr]_[\w]{15,}|github_pat_[\w_]{15,}|ya29\.[\w.-]{12,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})\b/g, '[已隐藏]')
    .replace(/\bBearer\s+[\w.=+/-]+/gi, 'Bearer [已隐藏]')
    .replace(/((?:["']?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|cookie)["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;{}]+)/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[已隐藏]@');
}
