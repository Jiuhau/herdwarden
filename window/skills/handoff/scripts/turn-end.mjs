// 旧窗那一轮停了没有、怎么停的。停了就能接手：正常答完、用户按停、额度用完、出错、安全拒绝都算。
// 只认会话记录里的正面证据；正在重试、到点自动续上、认不出的行，一律当还没结束，旧窗保留。
import fs from 'node:fs';
import path from 'node:path';
import {agentOf} from '../../../../src/agents/index.mjs';
import {RUNNING, stoppedAs} from '../../../../src/agents/common.mjs';
import {captureCursor} from '../../../bin/dispatch-native-evidence.mjs';
import {nativeSample} from '../../../bin/native-turn.mjs';
import {unwrapPasted} from '../../../lib/pasted.mjs';

export const TURN_END = {aborted: '用户按停', quota: '额度用完', error: '出错停下', refused: '安全拒绝'};
// 每家从尾部往回看，写在适配器里（window 的 ending、ended）。返回 null 表示这里说不准，交给原来的读法。

// ---- Claude 忙时排队的话 ----
// 只有把排队写进记录的（window.queueLogged）用得上；别家排着的话只画在屏幕上，见 queued-screen.mjs。
export const QUIET_MS = 20_000;
const retryable = message => Object.assign(Error(message), {retryable: true});

// 从头到尾逐行读。文件多大都读全；读到半行说明还在写。
function* linesOf(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, chunk = Buffer.alloc(4 * 1024 * 1024);
    let rest = Buffer.alloc(0);
    for (let position = 0; position < size;) {
      const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
      if (!read) throw retryable('会话记录仍有变化');
      position += read;
      const bytes = Buffer.concat([rest, chunk.subarray(0, read)]);
      let start = 0;
      for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) yield bytes.subarray(start, end);
      rest = bytes.subarray(start);
    }
    if (rest.length) throw retryable('会话记录仍有变化');
  } finally { fs.closeSync(fd); }
}

// ---- 排队项和取走它的行怎么对上 ----
// 任务通知、别的窗口的消息是客户端排的，剩下的是打进去的字（没写原文的也算）。
const sourceOf = text => /^\s*<task-notification/.test(text) ? 'task'
  : /^\s*<cross-session-message/.test(text) ? 'cross' : 'typed';
// 两处记下的标签属性不一样，正文一样
const bodyOf = text => text.replace(/^\s*<cross-session-message[^>]*>/, '').replace(/<\/cross-session-message>[\s\S]*$/, '').trim();
function carries(item, {text, meta}) {
  if (item.content === undefined) return false;
  if (unwrapPasted(item.content).trim() === unwrapPasted(text).trim()) return true;
  const source = sourceOf(item.content);
  // 客户端写的说明行会把通知包起来，几条还可能并成一行
  if (source === 'typed' && !(meta && item.content.startsWith('[Cross-session '))) return false;
  const body = source === 'cross' ? bodyOf(item.content) : item.content.trim();
  return body !== '' && text.includes(body);
}
const kindOf = item => item.content === undefined ? 'typed' : sourceOf(item.content);
// 取走以后多半一秒内就记下；隔得比这还久的行记的不是它
const TAKEN_MS = 10_000;
// 记下一条输入的行：用户行，或途中插进去的 queued_command。
function inputRow(row) {
  let content;
  if (row.type === 'attachment' && row.attachment?.type === 'queued_command') content = row.attachment.prompt;
  else if (row.type === 'user' && !row.isSidechain && !row.isCompactSummary) content = row.message?.content;
  else return null;
  if (Array.isArray(content) && content.some(part => part.type === 'tool_result')) return null;
  const text = typeof content === 'string' ? content
    : (content || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
  if (text.startsWith('[Request interrupted')) return null;
  const origin = row.origin?.kind ?? row.attachment?.origin?.kind;
  const source = origin === 'task-notification' ? 'task' : origin === 'peer' ? 'cross' : sourceOf(text);
  return {text, source, meta: Boolean(row.isMeta)};
}

// remove 按原文摘；原文对不上只在同类里摘，没有同类就不动，免得把打的字删掉。
function removeEntry(queue, content) {
  let index = queue.findIndex(item => item.content === content);
  if (index < 0) {
    const source = sourceOf(content ?? '');
    index = queue.findIndex(source === 'task' ? item => kindOf(item) === 'task'
      : source === 'cross' ? item => kindOf(item) === 'cross' && bodyOf(content) !== '' && bodyOf(item.content) === bodyOf(content)
      // 进队时没写原文的，摘的时候才带上
      : item => item.content === undefined);
  }
  if (index >= 0) queue.splice(index, 1);
}
// 原文认不出时：打进去的对没写原文的，通知和窗口消息对同类，都没有才算最前面的。
function takeEntry(queue, taken) {
  if (!queue.length) return;
  const index = taken ? queue.findIndex(taken.source === 'typed'
    ? item => item.content === undefined : item => kindOf(item) === taken.source) : -1;
  // 取走的是通知或窗口消息而这里没排过它：不能拿打的字顶账
  if (index < 0 && taken && taken.source !== 'typed' && kindOf(queue[0]) === 'typed') return;
  queue.splice(Math.max(index, 0), 1);
}

// enqueue 进队，dequeue、remove 取走，popAll 清空。返回还没消掉的。
// 忙时敲的 /compact 只留下进队那一行，压缩边界就是它被取走了。
export function pendingQueue(child, file) {
  const queue = [];
  const taking = []; // 取走了、还没看到记下它的那一行：各次 dequeue 的时间
  const settle = taken => { takeEntry(queue, taken); taking.shift(); };
  for (const bytes of linesOf(file)) {
    if (!taking.length && !bytes.includes('"queue-operation"') && !bytes.includes('"compact_boundary"')) continue;
    const row = JSON.parse(bytes.toString('utf8'));
    if (row.sessionId !== child.sessionId) continue;
    if (row.type === 'system' && row.subtype === 'compact_boundary' && row.compactMetadata?.trigger === 'manual') {
      const last = queue.at(-1);
      if (last && (last.content === undefined || /^\/compact(?:\s|$)/.test(last.content))) queue.pop();
    }
    if (row.type !== 'queue-operation') {
      while (taking.length && Date.parse(row.timestamp) - taking[0] > TAKEN_MS) settle();
      // 上一轮的回复行可能写盘晚、排在取走之后，所以只认输入行
      const taken = taking.length && inputRow(row);
      if (!taken) continue;
      let found = false;
      for (let index; taking.length && (index = queue.findIndex(item => carries(item, taken))) >= 0; found = true) {
        queue.splice(index, 1);
        taking.shift();
      }
      // 客户端自己插的说明不是取走的那句
      if (!found && !(taken.meta && taken.source === 'typed')) settle(taken);
      continue;
    }
    if (row.operation === 'enqueue') queue.push({content: row.content, at: Date.parse(row.timestamp)});
    else if (row.operation === 'dequeue') taking.push(Date.parse(row.timestamp));
    else if (row.operation === 'remove') removeEntry(queue, row.content);
    else if (row.operation === 'popAll') { while (taking.length) settle(); queue.length = 0; }
    else throw Error('旧窗的排队记录有认不出的操作，保留旧窗');
  }
  while (taking.length) settle();
  return queue;
}

// 带图、贴了长文的排队行不写原文，从同一账号目录的输入历史里按时间找。
// 前后几秒里记下的话不止一种就认不准是哪条；认不准、拼不全都返回 null。
function fromHistory(child, file, at) {
  const root = path.resolve(file, '../../..');
  const near = new Map();
  try {
    for (const bytes of linesOf(path.join(root, 'history.jsonl'))) {
      if (!bytes.includes(child.sessionId)) continue;
      const entry = JSON.parse(bytes.toString('utf8'));
      if (entry.sessionId === child.sessionId && Math.abs(entry.timestamp - at) <= 3000)
        near.set(JSON.stringify([entry.display, entry.pastedContents]), entry);
    }
    if (near.size !== 1) return null;
    const [best] = near.values();
    let text = best.display;
    for (const part of Object.values(best.pastedContents || {})) {
      if (part.type !== 'text') return null;
      const content = part.content ?? (/^[a-f0-9]+$/.test(part.contentHash || '')
        ? fs.readFileSync(path.join(root, 'paste-cache', part.contentHash + '.txt'), 'utf8') : null);
      if (content === null) return null;
      text = text.replace(new RegExp('\\[Pasted text #' + Number(part.id) + '(?: \\+\\d+ lines)?\\]'), () => content);
    }
    // 图在取走之前不落盘
    return /\[Image #\d+\]/.test(text) ? null : text;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// 还排着队的话，带原文。刚排进来的多半马上被取走，读不到原文也先占个位，这时本来就算没结束。
export function queuedInputs(child, file) {
  return pendingQueue(child, file).map(({content, at}) => {
    const text = content ?? fromHistory(child, file, at);
    if (text !== null) return text;
    if (Date.now() - at < QUIET_MS) return '';
    throw Error('排队的话读不到原文（多半带图），保留旧窗');
  });
}

const TAIL_BYTES = 8 * 1024 * 1024;

export function turnEnd(child, env = process.env) {
  try {
    const cursor = captureCursor(child, env);
    if (!cursor?.offset) return null;
    const fd = fs.openSync(cursor.file, 'r');
    let lines, mtime, at;
    try {
      const stat = fs.fstatSync(fd, {bigint: true});
      const length = Math.min(TAIL_BYTES, cursor.offset), bytes = Buffer.alloc(length);
      if (stat.dev + '/' + stat.ino !== cursor.identity || Number(stat.size) !== cursor.offset ||
          fs.readSync(fd, bytes, 0, length, cursor.offset - length) !== length || bytes[length - 1] !== 10) return null;
      lines = bytes.toString('utf8').split('\n');
      if (length < cursor.offset) lines.shift();
      lines = lines.filter(line => line.trim());
      mtime = String(stat.mtimeNs);
      at = Number(stat.mtimeMs);
    } finally { fs.closeSync(fd); }
    const own = agentOf(child.client).window;
    let found = own?.ended ? own.ended(child, cursor.file, QUIET_MS)
      : own?.ending?.(child, i => JSON.parse(lines[i]), lines.length);
    let id = found && [child.sessionId, cursor.identity, cursor.offset, mtime, found.step].join(':');
    if (!found) {
      const sample = nativeSample(child, env);
      if (!sample) return null;
      found = sample.ended ? stoppedAs(sample.outcome) : RUNNING;
      id = sample.id;
    }
    // 刚排进来的话还没被取走：等客户端自己接着干。挂久了还在的交给续窗。
    if (own?.queueLogged && found.ended) {
      const last = pendingQueue(child, cursor.file).at(-1);
      if (last && !(Date.now() - last.at >= QUIET_MS)) found = RUNNING;
    }
    return {...found, at, id};
  } catch { return null; }
}
