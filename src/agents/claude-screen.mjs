// Claude Code 的屏幕：输入框空不空、停在什么提示上、启动时停在什么上。
import { stripVTControlCharacters as plain } from 'node:util';
import { COVER, styledLines } from './screen.mjs';

// 只看这一行，提示符后每一个非空字符都得有暗色样式。
function dimSuggestion(raw) {
  const [line] = styledLines(raw);
  if (!line || line.text !== plain(raw).trimEnd() || !line.text.startsWith('❯')) return false;
  const chars = [...line.text].filter(c => c.trim());
  return chars.length > 1 && chars.slice(1).every((_, i) => line.at(i + 1).dim);
}

const RULE = /^─{3,}/;
// 「输入框」下面有带光标的选项：键盘在那个菜单上，上面的空框收不到字
const choice = /^\s*❯/;

/**
 * 干活时输入框能不能收话：打进去的字会排队，到下一步就送达。只认屏幕最底下那一个输入框——
 * 上下两条顶格的横线夹着、只有一行，下面紧跟状态栏，再没有别的横线。empty 空着；draft 有字；
 * busy 停在要按键的提示上；unknown 没找到，或底下是别的画面。
 */
function whileBusy(screen) {
  const raw = String(screen ?? '').trimEnd().split(/\r?\n/).slice(-40), lines = raw.map(s => plain(s).trimEnd());
  const i = lines.findLastIndex((s, n) => /^❯/.test(s) && RULE.test(lines[n - 1] ?? ''));
  if (i < 0) return 'unknown';
  if (lines.slice(i + 1).some(line => /\besc to cancel\b|\benter to (?:confirm|select)\b/i.test(line))) return 'busy';
  const end = lines.findIndex((s, n) => n > i && RULE.test(s));
  const below = end < 0 ? [] : lines.slice(end + 1);
  if (end < 0 || below.length && !below[0].trim() || below.some(line => RULE.test(line) || choice.test(line) || COVER.test(line))) return 'unknown';
  if (end > i + 1) return 'draft'; // 打了好几行
  if (lines[i] === '❯') return 'empty';
  return dimSuggestion(raw[i]) ? 'empty' : 'draft';
}

/** 输入框带边框，空闲时再看这几样。lines 是去掉样式和两头空白的，raw 是原样；at 是输入框那一行。没有要说的返回 undefined。 */
function boxed({ raw, lines, at, flush }) {
  const after = lines.findIndex((s, n) => n > at && s), next = after < 0 ? undefined : lines[after];
  if (next && (!RULE.test(next) || !flush(after))) {
    const end = lines.findIndex((s, n) => n > at && RULE.test(s) && flush(n));
    return end > at + 1 && RULE.test(lines[at - 1] ?? '') && flush(at - 1) ? 'draft' : 'unknown';
  }
  if (lines.slice(at + 1).some(line => /\besc to interrupt\b|\besc to cancel\b|\benter to (?:confirm|select)\b/i.test(line))) return 'busy';
  if (lines.slice(at + 1).some(line => choice.test(line))) return 'unknown';
  if (/^❯\s+Send a message to try again$/.test(lines[at]) && next &&
      /\x1b\[2mSend a message to try again\x1b\[0m\s*$/.test(raw[at])) return 'retry';
  if (next && after === at + 1 && dimSuggestion(raw[at])) return 'empty';
  return undefined;
}

export default {
  composer: { marker: /^❯/, blank: /^❯$/, flush: true, ansi: true, state: boxed, whileBusy,
    // 还排着没处理的话时输入框里的提示
    queuedHint: /Press up to edit queued messages/,
    queueVisible: screen => /^❯\s+Press up to edit queued messages\s*$/m.test(plain(screen)) },
  interruptHint: /^[⏸⏵].*\besc to interrupt(?:\s|·|$)/i,
  startup: {
    trust: [/Quick safety check|Trust this (?:folder|repository)\?|Do you trust the files in this folder|This folder's git settings can make git run other programs/i, /Yes, I trust|No, exit|\bExit\b|Trusting the folder/i],
    login: [/Select login method:|OAuth login expired/i],
    terms: [/Updates to Consumer Terms/i],
    permission: [/Bypass Permissions mode/i, /Yes, I accept/i],
    apikey: [/Detected a custom API key/i],
    mcp: [/New MCP servers? found/i],
    imports: [/Allow external CLAUDE\.md file imports\?|CLAUDE\.md or \.claude\/rules imports files outside/i],
    setup: [/Choose the text style/i],
    choice: [/Resume from summary|(?:Turn on|Keep) remote control\b/i],
  },
};
