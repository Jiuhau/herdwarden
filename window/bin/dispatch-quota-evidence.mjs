import fs from 'node:fs';
import os from 'node:os';
import { agentOf } from '../../src/agents/index.mjs';
import { sessionHome } from './agents-registry.mjs';
import { captureCursor } from './dispatch-native-evidence.mjs';

export { proto } from '../../src/agents/common.mjs';

const TAIL_BYTES = 4 * 1024 * 1024;
const HEADER_BYTES = 256 * 1024;
const SESSION_ID = /^[a-z0-9_-]{1,128}$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function readAt(fd, length, offset) {
  const bytes = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, bytes, read, length - read, offset + read);
    if (!n) throw new Error('native log changed during read');
    read += n;
  }
  return bytes.toString('utf8');
}

function evidence(child, eventId, timestamp) {
  const value = typeof timestamp === 'number'
    ? (Number.isSafeInteger(timestamp) ? timestamp : NaN)
    : (typeof timestamp === 'string' && TIMESTAMP.test(timestamp) ? Date.parse(timestamp) : NaN);
  if (!Number.isFinite(value) || value <= 0 || value > 8.64e15) return null;
  const at = new Date(value).toISOString();
  return { id: [child.client, child.sessionId, eventId, at].join(':'), at };
}

// 各家哪一行算额度用完停下，写在适配器里（window 的 quotaBoundary，看库的写 quotaFailure）。
// The caller verifies client, session and pane against its dispatch record.
// Never read pane output or accept an arbitrary log path from the caller.
export function quotaFailure(child, env = process.env) {
  if (!child || typeof child.paneId !== 'string' || !child.paneId ||
      typeof child.sessionId !== 'string' || !SESSION_ID.test(child.sessionId)) return null;
  const own = agentOf(child.client).window;
  if (own?.quotaFailure) return own.quotaFailure(child, { evidence,
    homeOf: () => sessionHome(child.client, child.sessionId, { home: (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir() }) });
  const boundary = own?.quotaBoundary;
  if (!boundary) return null;
  let fd;
  try {
    const cursor = captureCursor(child, env);
    if (!cursor || !Number.isSafeInteger(cursor.offset) || cursor.offset <= 0) return null;
    fd = fs.openSync(cursor.file, 'r');
    const unchanged = () => {
      const st = fs.fstatSync(fd, { bigint: true });
      return st.isFile() && st.size === BigInt(cursor.offset) && st.dev + '/' + st.ino === cursor.identity;
    };
    if (!unchanged()) return null;
    if (own.header) {
      const header = readAt(fd, Math.min(cursor.offset, HEADER_BYTES), 0);
      const end = header.indexOf('\n');
      if (end < 0 || !own.header(JSON.parse(header.slice(0, end)), child)) return null;
    }
    const start = Math.max(0, cursor.offset - TAIL_BYTES);
    const tail = readAt(fd, cursor.offset - start, start);
    // An unterminated tail may be a new turn in the middle of being appended.
    if (!tail.endsWith('\n')) return null;
    const rows = tail.split('\n');
    for (let i = rows.length - 2; i >= (start ? 1 : 0); --i) {
      if (!rows[i].trim()) continue;
      const result = boundary(JSON.parse(rows[i]), child, evidence);
      if (result !== undefined) return result && unchanged() ? result : null;
    }
  } catch {
    // Absent, ambiguous, unreadable, changed or malformed evidence is unknown.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}
