// 几家适配器共用的小工具。只依赖 node 自带模块。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { realFile } from '../files.mjs';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const SAFE_MODEL = /^[a-zA-Z0-9][a-zA-Z0-9./_-]{0,119}$/;

// ---- 会话目录 ----
const missing = (e) => ['ENOENT', 'ENOTDIR'].includes(e.code);
export const subdirs = (root) => {
  try { return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(root, e.name)); }
  catch (e) { if (missing(e)) return []; throw e; }
};
export const existing = (files) => files.filter((file) => fs.existsSync(file));
export const endsWithId = (dirs, id) => dirs.flatMap((dir) => {
  try { return fs.readdirSync(dir).filter((name) => name.endsWith('-' + id + '.jsonl')).map((name) => path.join(dir, name)); }
  catch (e) { if (missing(e)) return []; throw e; }
});

// ---- 目录信任 ----
export const slash = (dir) => dir.replaceAll('\\', '/').replace(/(?<=.)\/+$/, '');
export const fold = (dir) => slash(path.resolve(dir)).toLowerCase();
export const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};
export const readText = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
// 读到写之间客户端自己也可能改这份文件，改过就重读，免得把它的改动盖掉。
export function rewrite(file, build) {
  const real = realFile(file); // 设置文件是链接时写它指的那份，链接照旧是链接
  for (let attempt = 0; attempt < 3; attempt++) {
    const stamp = () => { try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return ''; } };
    const before = stamp(), text = build();
    const staging = `${real}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(staging, text, { flag: 'wx' });
      if (stamp() !== before) continue;
      fs.renameSync(staging, real);
      return;
    } finally { fs.rmSync(staging, { force: true }); }
  }
  throw Error('设置文件一直在变，没有写');
}

// ---- 从会话记录尾部往前找 ----
export const parseLine = (line) => { try { return JSON.parse(line); } catch { return null; } };
/** pick 返回 undefined 接着找，返回 null 是「现在没有可信的数」。 */
export function fromTail(file, pick) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    for (const len of [128 * 1024, 1024 * 1024, 4 * 1024 * 1024]) {
      const n = Math.min(size, len), buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n);
      const lines = buf.toString('utf8').split('\n');
      if (n < size) lines.shift(); // 第一行可能只有半截
      for (const line of lines.reverse()) { const v = pick(line); if (v !== undefined) return v; }
      if (n === size) return null;
    }
    return null;
  } finally { fs.closeSync(fd); }
}

// ---- 状态栏额度 ----
const TAIL_BYTES = 256 * 1024;
export const percent = (value) => (typeof value === 'number' && value >= 0 && value <= 100 ? Math.round(value * 100) / 100 : null);
export const millis = (value) => {
  const time = typeof value === 'number' ? value * 1000 : Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : null;
};
export const quotaRow = (key, remaining, resetsAt, group = null) => ({ group, key, remainingPercent: remaining, resetsAt });
/** 尾部带某段字的行，新的在前。 */
export function tailRecords(file, marker) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8', 0, read).split('\n');
    return lines.reverse().filter((line) => line.includes(marker)).values().map((line) => parseLine(line.replace(/^\uFEFF/, ''))).filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}
/** 同一个周期的重置时间，各次读数之间会差几秒到十几秒。 */
const SAME_PERIOD_MS = 120_000;
export const samePeriod = (a, b) => (a === null || b === null ? a === b : Math.abs(a - b) <= SAME_PERIOD_MS);

// ---- 会话记录里的一行 ----
/** 文字块拼起来。 */
export const textOf = (blocks) => typeof blocks === 'string' ? blocks
  : Array.isArray(blocks) ? blocks.filter((b) => ['text', 'input_text'].includes(b.type)).map((b) => b.text).join('\n') : '';
export const joined = (list, types) => list.filter((b) => types.includes(b.type)).map((b) => b.text).join('\n');
export const contentOf = (row) => row.attachment?.prompt ?? row.message?.content ?? row.payload?.content ?? row.input;
export const blocksOf = (row) => Array.isArray(contentOf(row)) ? contentOf(row) : [];
export const stamp = (v) => (typeof v === 'number' ? v : Date.parse(v));
export const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/**
 * 一行说没说明这一轮怎么收的。result 是各家 outcome 给的：字符串、{ transport: 编号 } 或 null。
 * Adding a new terminal outcome must never implicitly enable retries.
 */
export function settle(result, at, now = Date.now()) {
  if (!result) return { ended: false, outcome: 'unknown', failure: null };
  if (!result.transport) return { ended: true, outcome: result, failure: null };
  if (!Number.isSafeInteger(at) || at <= 0 || at > now + 60000) return { ended: false, outcome: 'unknown', failure: null };
  return { ended: true, outcome: 'transport', failure: { at: new Date(at).toISOString(), reason: 'transport', code: result.transport } };
}

// 巡查：这一行说明会话最后停在什么上。UNKNOWN 读不懂，PROGRESS 还在干或又开了新一轮
export const UNKNOWN = { kind: 'unknown' }, PROGRESS = { kind: 'progress' };
export function lastOutcome(state, at, id, extra = {}) {
  if (!state.ended) return null;
  if (state.outcome === 'complete') return { kind: 'done', at };
  if (state.outcome === 'transport') return { kind: 'transport', id, at, code: state.failure.code };
  if (state.outcome === 'quota') return Number.isFinite(at) ? { kind: 'quota', id, at, ...extra } : UNKNOWN;
  return { kind: 'stopped', at };
}
// 交接：旧窗那一轮怎么停的
export const RUNNING = { ended: false, outcome: 'unknown' };
export const stoppedAs = (outcome) => ({ ended: true, outcome: ['transport', 'provider_error'].includes(outcome) ? 'error' : outcome });

// 只认会话库里见过的几种 protobuf 编码，不解对话正文
export function proto(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('missing native protobuf');
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), fields = new Map();
  let i = 0;
  const varint = () => {
    let n = 0n;
    for (let shift = 0n; shift < 70n && i < data.length; shift += 7n) { const b = data[i++]; n |= BigInt(b & 127) << shift; if (!(b & 128)) return n; }
    throw new Error('invalid varint');
  };
  while (i < data.length) {
    const tag = Number(varint()), field = Math.floor(tag / 8), wire = tag % 8;
    if (!field || field > 0x1fffffff) throw new Error('invalid protobuf field');
    let value;
    if (wire === 0) value = Number(varint());
    else {
      const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (!Number.isSafeInteger(length) || length < 0 || length > data.length - i) throw new Error('invalid protobuf length');
      value = data.subarray(i, i += length);
    }
    if (fields.has(field)) fields.get(field).push(value); else fields.set(field, [value]);
  }
  return fields;
}

/** 从尾部往前逐行读，没有长度上限：parse 收一行的字节，返回 undefined 接着往前。到头返回 null。 */
export function fromEnd(file, parse) {
  const fd = fs.openSync(file, 'r');
  try {
    let pos = fs.fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    while (pos > 0) {
      const len = Math.min(pos, 64 * 1024);
      pos -= len;
      const chunk = Buffer.alloc(len);
      fs.readSync(fd, chunk, 0, len, pos);
      const block = Buffer.concat([chunk, carry]);
      let end = block.length;
      for (let i = block.length - 1; i >= 0; i--) {
        if (block[i] !== 10) continue;
        const found = parse(block.subarray(i + 1, end));
        if (found !== undefined) return found;
        end = i;
      }
      carry = block.subarray(0, end);
    }
    return parse(carry) ?? null;
  } finally { fs.closeSync(fd); }
}
