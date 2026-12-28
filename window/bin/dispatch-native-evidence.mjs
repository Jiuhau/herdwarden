import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentOf } from '../../src/agents/index.mjs';
import { accountHome, accountsOf, client, currentHome, sessionFiles } from './agents-registry.mjs';
import { claudeSessionRoots } from './claude-accounts.mjs';

// Read only native user-input events for the bound session. A prompt echoed in
// a pane, a model response or a tool result cannot acknowledge a dispatch.
function logFor(child, env) {
  if (!/^[a-z0-9_-]{1,128}$/i.test(child.sessionId)) return null;
  const home = os.homedir(), id = child.sessionId, kind = child.client;
  if (!client(kind)?.capabilities.dispatch) return null;
  const own = agentOf(kind).window;
  // 父窗和子窗可能是不同账号：先看本进程的目录，再看该客户端的每个账号。
  const roots = own?.manyRoots ? claudeSessionRoots(null, { env, home })
    : [...new Set([currentHome(kind, { env, home }), ...(own?.currentOnly ? [] : accountsOf(kind).map(a => accountHome(a, { home })))])];
  const candidates = own?.logs?.(roots, id, env) ?? roots.flatMap(root => sessionFiles(kind, root, id));
  const matches = [...new Set(candidates.filter(f => fs.existsSync(f)).map(f => fs.realpathSync.native(f)))];
  return matches.length === 1 ? matches[0] : null;
}
// Exposed for takeover: the new window reads the stopped window's log.
export const sessionLogFor = logFor;
export function captureCursor(child, env = process.env) {
  try {
    const file = logFor(child, env);
    if (!file) return null;
    const st = fs.statSync(file, { bigint: true });
    return { file, offset: Number(st.size), identity: String(st.dev) + '/' + String(st.ino) };
  } catch { return null; }
}
// 哪些行是用户输入各家不同，写在适配器里（window.userText）。
// delivered：核对程序投出去的那句话时传，去掉粘贴外壳。默认读原样，用户授权判断只能用默认。
export function userTurnText(client, row, { delivered = false } = {}) {
  return agentOf(client).window?.userText?.(row, delivered) ?? '';
}
export function independentStartup(window,task) {
  const cursor=captureCursor(window);
  if (!cursor || cursor.offset>8*1024*1024) return 'unknown';
  let assigned=false;
  for (const line of fs.readFileSync(cursor.file,'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {row=JSON.parse(line);} catch {return 'unknown';}
    const text=userTurnText(window.client,row,{delivered:true}).trim();
    if (!text) continue;
    if (assigned) return 'already-started';
    if (text.startsWith('【独立窗口】') && text.includes(task)) assigned=true;
  }
  return assigned?'awaiting-start':'unknown';
}

// 两条路径都只认提交前光标之后的原生记录。读不完整不能据此补按。
function rowsAfter(cursor) {
  if (!cursor) return null;
  let fd;
  try {
    fd = fs.openSync(cursor.file, 'r');
    const stat = fs.fstatSync(fd, { bigint: true });
    const length = Number(stat.size) - cursor.offset;
    if (String(stat.dev) + '/' + String(stat.ino) !== cursor.identity || length < 0 || length > 4 * 1024 * 1024) return null;
    const bytes = Buffer.alloc(length);
    if (fs.readSync(fd, bytes, 0, length, cursor.offset) !== length) return null;
    const lines = bytes.toString('utf8').split('\n');
    const partial = lines.pop();
    return { partial, lines };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function matchesInput(client, row, marker, text) {
  const input = userTurnText(client, row, { delivered: true }) || agentOf(client).window?.steerText?.(row) || '';
  const expected = text === undefined ? marker : marker + '\n' + text;
  return input.replaceAll('\r\n', '\n').includes(expected.replaceAll('\r\n', '\n'));
}

export function hasReceipt(client, cursor, marker, text) {
  const tail = rowsAfter(cursor);
  if (!tail) return false;
  return [...tail.lines, tail.partial].some(line => {
    if (text !== undefined && !line.includes(marker)) return false;
    try { return matchesInput(client, JSON.parse(line), marker, text); } catch { return false; }
  });
}

// 没记原文时核对时间和屏幕上的排队提示。重复入队、出队都放弃补按。
export function queuedReceipt(client, cursor, marker, since, screen, target, text, push = false) {
  const own = agentOf(client).window;
  if (!own || !screen) return false;
  const tail = rowsAfter(cursor);
  if (!tail || tail.partial) return false;
  let pending = false;
  for (const line of tail.lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { return false; }
    if (matchesInput(client, row, marker, text)) return false;
    if (own.queueLogged && row.type === 'queue-operation') {
      if (pending || row.operation !== 'enqueue') return false;
      pending = row.content === undefined
        ? Date.parse(row.timestamp) >= since - 200 && own.composer.queueVisible?.(screen)
        : JSON.stringify(row.content).includes(JSON.stringify(marker).slice(1, -1));
    }
  }
  if (own.queueLogged) return Boolean(pending);
  const expected = text === undefined ? marker : marker + '\n' + text;
  return Boolean(own.waitingFor?.(screen, expected, () => own.queuedInLog?.(cursor.file, target.sessionId), push));
}
