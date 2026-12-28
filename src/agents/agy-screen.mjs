// Antigravity 命令行的屏幕：输入框、按停提示、排队的话、启动时停在什么上。版面按 1.6.2 核过。
import fs from 'node:fs';
import path from 'node:path';
import { styledLines, statusOnly } from './screen.mjs';

// ---- 忙时排队的话 ----
// 每条只画一行首行（▸ 开头）。思考、工具的折叠行也用 ▸，所以要和它自己日志里还没发出去的原文对上才算。
const HINT = /^\s*Press \S.{0,24} to edit queued messages\b/;
function queued(screen, logged, push = false) {
  const lines = styledLines(screen);
  const composer = lines.findLastIndex(line => /^>/.test(line.text));
  if (composer < 1) return null;
  const hinted = lines.slice(composer + 1).some(line => HINT.test(line.text));
  let i = composer - 1;
  while (i >= 0 && /^[\s─]*$/.test(lines[i].text)) i--;
  if (push && !/^\s*▸ .* \(ctrl\+enter to send immediately\)$/.test(lines[i]?.text || '')) return null;
  const rows = [];
  for (; i >= 0 && /^\s*▸ /.test(lines[i].text); i--)
    rows.push(lines[i].text.trim().slice(2).replace(/ \(\S.{0,24} to send immediately\)$/, ''));
  if (!rows.length) return hinted ? {unread: true} : null;
  const waiting = logged() || [];
  // 从挨着输入框的那条往上对。对不上的那行往上就是正文里的折叠行，再往上还能对上说明夹了一条没读全的
  const found = rows.map(row => {
    const cut = row.endsWith('...');
    const index = waiting.findLastIndex(text => cut ? text.trim().startsWith(row.slice(0, -3)) : text.trim() === row);
    return index < 0 ? null : waiting.splice(index)[0];
  });
  const count = found.includes(null) ? found.indexOf(null) : found.length;
  if (found.slice(count).some(text => text !== null) || !count && hinted) return {unread: true};
  return count ? {texts: found.slice(0, count).reverse()} : null;
}

const LOG_LIMIT = 32 * 1024 * 1024;
const SENT = /^[^"]*\] Forwarding (?:mid-turn )?user message (?:immediately )?to conversation ([\w-]+)/;
/** 运行日志逐条记下提交的原文和发出的动作。返回还没发出去的原文；找不到或拿不准返回 null。 */
function queuedInLog(transcript, sessionId) {
  const folder = path.join(path.resolve(transcript, '../../../../..'), 'log');
  const since = fs.statSync(transcript).mtimeMs - 10 * 60_000;
  const found = [];
  try {
    for (const name of fs.readdirSync(folder)) {
      if (!/^cli-.*\.log$/.test(name)) continue;
      const file = path.join(folder, name), stat = fs.statSync(file);
      if (stat.mtimeMs < since || stat.size > LOG_LIMIT) continue;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      // 一个进程可能换过会话，只认最后停在这个会话的
      if (lines.findLast(line => SENT.test(line))?.match(SENT)[1] === sessionId) found.push(lines);
    }
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (found.length !== 1) return null;
  let waiting = [], sent = [], flushing = false;
  for (const line of found[0]) {
    const typed = line.match(/\] HandleUserInput called with text: (".*")\s*$/);
    if (typed) { try { waiting.push(JSON.parse(typed[1])); } catch { return null; } }
    else if (/\] Auto-flush: sending \d+ queued input/.test(line)) { sent = waiting; waiting = []; flushing = true; }
    else if (/\] Auto-flush SendUserMessage failed, restoring/.test(line)) { waiting = [...sent, ...waiting]; sent = []; flushing = false; }
    else if (SENT.test(line)) { if (flushing) flushing = false; else waiting.pop(); }
  }
  return waiting;
}

// Recognize the active composer, not a historical empty line in the transcript.
// Fail closed on a draft, a different screen layout, a modal, or an unreadable screen.
export function agyEmptyComposer(screen) {
  const tail = typeof screen === 'string' ? screen.trimEnd().split(/\r?\n/).slice(-10) : [];
  const borders = tail.flatMap((line, i) => /^\s*─{8,}\s*$/.test(line) ? [i] : []);
  const [top, bottom] = borders.slice(-2);
  return bottom === top + 2 && /^\s*>\s*$/.test(tail[top + 1]) &&
    tail.slice(bottom + 1).some(line => /\bGemini\b|^\s*权限/.test(line));
}

export default {
  waitingFor(screen, expected, logged, push) {
    const texts = queued(screen, logged, push)?.texts;
    return texts?.length === 1 && texts[0] === expected;
  },
  composer: { ansi: true, whileBusy(screen) {
    const lines = styledLines(screen || '').map(l => l.text);
    const i = lines.findLastIndex(s => /^>/.test(s));
    const rule = /^─{8,}$/;
    if (i < 1 || !(rule.test(lines[i - 1]) || /^─{3,}\s*esc to cancel\s*─+$/i.test(lines[i - 1]))) return 'unknown';
    if (lines[i] !== '>') return 'draft';
    return rule.test(lines[i + 1]) && statusOnly(lines.slice(i + 2)) ? 'empty' : 'unknown';
  }, marker: /^>/, blank: /^>$/, idle: agyEmptyComposer },
  interruptHint: /^─{3,}\s*esc to cancel\b/i,
  queued, queuedInLog,
  startup: {
    trust: [/Do you trust the contents of this project/i, /Yes, I trust|No, exit/i],
    login: [/You are currently not signed in/i],
  },
};
