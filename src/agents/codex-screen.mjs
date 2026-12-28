// Codex 的屏幕：输入框、按停提示、排队的话、启动时停在什么上。版面按 0.180.0 核过。
import { styledLines, width, statusOnly } from './screen.mjs';

const blank = /^›(?:\s+(?:Ask Codex to do anything|Implement \{feature\}|Find and fix a bug in @filename|Use \/skills to list available skills))?$/;
const lastLines = (screen) => String(screen || '').trimEnd().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-12);

// ---- 忙时排队的话 ----
// 三段：交给当前这轮还没用上的插话、这轮结束再交的、排队的。每条最多画 3 行，再长就只剩一个 …
const HEAD = /^• (Messages to be submitted after next tool call|Messages to be submitted at end of turn|Queued follow-up inputs)(?: \(press .+)?$/;
const HINT = /^ {4}\S.{0,24} edit last queued message$/;
// 占位符后面还有内容没画出来
const HIDDEN = /\[Pasted Content \d+ chars\]|\[Image #\d+\]/;

// 折行是客户端按宽度折的，拼回去；接不准的（长串在行尾断开或被裁掉）返回 null
function unwrap(rows, edge) {
  let text = rows[0];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], next = rows[i + 1], room = edge - 4 - width(row);
    const tail = row.match(/[\x21-\x7e]+$/)?.[0] || '';
    if (room <= 0 && tail && (tail.includes('://') || next && /^[\x21-\x7e]/.test(next) && tail.length > 20)) return null;
    if (next === undefined) return text;
    const head = next.match(/^[\x21-\x7e]+/)?.[0] ?? [...next][0] ?? '';
    const fits = !row || !next || width(head) + (tail && /^[\x21-\x7e]/.test(next) ? 1 : 0) <= room;
    text += (fits ? '\n' : tail && /^[\x21-\x7e]/.test(next) ? ' ' : '') + next;
  }
}

// 输入框往上固定是：带底色的空白行、一行提示位（额度提醒、复制结果、小贴士都画在这，多半靠右，也可能空着）、
// 有待答提问时的两行、排队块。块里的标题圆点暗、标题不暗，条目全暗；回复和思考里引用同样的字做不到这样。
const isHead = line => HEAD.test(line.text) && line.at(0).dim && !line.at(1).dim;
const isItem = line => /^ {2}↳ /.test(line.text) && line.at(0).dim && line.at(1).dim;
const isHint = line => HINT.test(line.text) && Boolean(line.at(-1).dim);
const isMore = line => /^ {4}/.test(line.text) && line.at(0).dim || isHint(line);

function queued(screen, logged, steering = false) {
  const lines = styledLines(screen);
  const composer = lines.findLastIndex(line => /^›/.test(line.text));
  if (composer < 1) return null;
  const above = lines.slice(0, composer), last = above.findLastIndex(isItem);
  // 条目都滚出去了，只剩提示行
  if (last < 0) return above.some(isHint) ? {unread: true} : null;
  let start = last;
  while (start >= 0 && (!above[start].text || isItem(above[start]) || isMore(above[start]) || isHead(above[start]) ||
      /^ {2}\(press .+\)$/.test(above[start].text))) start--;
  const first = above.findIndex((line, i) => i > start && isHead(line));
  if (first < 0) return start < 0 || above.some(isHint) ? {unread: true} : null;
  // 提示位靠右的暗色字不能当成条目的下一行
  const slot = composer - 2;
  let end = last;
  for (let i = last + 1; i < slot; i++) {
    if (isMore(above[i])) end = i;
    else if (above[i].text) break;
  }
  const hinted = isHint(above[end]);
  const sections = [];
  for (const line of above.slice(first, end + (hinted ? 0 : 1))) {
    if (isHead(line)) sections.push({name: line.text.match(HEAD)[1], items: []});
    else if (isItem(line)) sections.at(-1).items.push([line.text.slice(4)]);
    else if (!/^ {2}\(press /.test(line.text)) sections.at(-1).items.at(-1)?.push(line.text.slice(4));
  }
  const waiting = sections.some(section => section.name.startsWith('Queued') && section.items.length);
  // 能证明没被裁才算读全：版面不够高时先裁提示位，再从下往上裁排队块。排队段以提示行收尾。
  // 开头滚出屏幕、和提示位之间夹着别的行，都当没读全。
  // 已经交给这一轮的插话会自己进记录或退回输入框，不在这里交
  const full = !above[composer - 1].text && end < slot && !above.slice(end + 1, slot).some(line => line.text) &&
    ![isHead, isItem, isHint].some(is => is(above[slot])) && !(/^ {4}\S/.test(above[slot].text) && above[slot].at(0).dim) &&
    (!waiting || hinted) && !(start < 0 && above.slice(0, first).some(line => line.text && line.at(0).dim)) &&
    (steering || !sections.some(section => section.name.includes('next tool call')));
  if (!full) return {unread: true};
  const edge = Math.max(...lines.map(line => line.width));
  const texts = sections.flatMap(section => section.items).map(rows => {
    while (rows.length > 1 && !rows.at(-1)) rows.pop();
    return rows.length > 3 || rows.at(-1) === '…' || rows.some(row => HIDDEN.test(row)) ? null : unwrap(rows, edge);
  });
  return texts.every(Boolean) ? {texts} : {unread: true};
}

export default {
  waitingFor(screen, expected) {
    return queued(screen, null, true)?.texts?.includes(expected);
  },
  composer: { marker: /^›/, blank, ansi: true, whileBusy(screen) {
    const lines = styledLines(screen || '');
    const i = lines.findLastIndex(l => /^›/.test(l.text));
    if (i < 0) return 'unknown';
    const line = lines[i];
    if (!blank.test(line.text)) return 'draft';
    if (lines[i + 1]?.text || !statusOnly(lines.slice(i + 2).map(l => l.text))) return 'unknown';
    if (i === 0 || line.text !== '›' && !line.at(1).dim) return 'working';
    return 'empty';
  } },
  interruptHint: /^[•◦]\s+[^\s<>›•◦■✗✓─][^<>]{0,200} \((?:\d+[hm]\s+)*\d+s • esc to interrupt\)(?: · [^<>]+)?$/i,
  // The progress indicator sits above the active composer; quoted history,
  // a previous pane print, an approval prompt or an altered keybinding
  // cannot authorize an interruption.
  interruptBelow: (after) => after.some((l) => /^›(?:\s|$)/.test(l)) &&
    after.every((l) => !/^([•◦■✗✓]|[❯>]\s|(?:yes|no),?\s|do you|would you)/i.test(l)),
  /** 底栏写着还有后台终端在跑。 */
  terminalStop(screen) {
    const lines = lastLines(screen);
    return lines.some((l) => /^(?:[•◦]\s+[^<>]{1,200} \((?:\d+[hm]\s+)*\d+s • esc to interrupt\)\s*·\s*)?[1-9]\d* background terminals? running · \/ps to view · \/stop to close$/i.test(l)) &&
      lines.some((l) => blank.test(l));
  },
  queued,
  startup: {
    trust: [/Trust this folder\?|Do you trust the contents of this directory/i, /Trust and continue|\bQuit\b/i],
    login: [/Sign in with ChatGPT/i],
    hooks: [/Hooks need review/i],
    update: [/Update available/i, /Update now|Skip/i],
    choice: [/Codex just got an upgrade/i],
  },
};
