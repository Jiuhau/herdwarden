// 窗口互发流水：记录最近 80 条互发摘要，并提供只读的互发历史与待投递摘要。
// 放在交接根目录的 .window-tells/history.jsonl；只留单行前 140 字摘要，不存长正文；写入失败静默忽略。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HANDOFFS, readSettings } from './settings.mjs';

export const TELL_HISTORY_MAX = 80;
export const TELL_SUMMARY_MAX = 140;

const QUEUE_FILE = /^(\d{6})-([a-f0-9]{12})\.json$/;
const PREFIX_RE = /^\s*【窗口消息·来自[^】\r\n]*】\s*/;

export const tellDirUnder = (handoffs) => path.join(handoffs, '.window-tells');
export const tellRootFor = (env = process.env) => tellDirUnder(readSettings(env).handoffs);
export const historyFile = (root = tellDirUnder(HANDOFFS)) => path.join(root, 'history.jsonl');

const seat = (w) => ({
  paneId: w?.paneId ? String(w.paneId) : null,
  sessionId: w?.sessionId ? String(w.sessionId) : null,
  client: w?.client ? String(w.client) : null,
});

const labelText = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 160) : null;
};

/** 剥离「【窗口消息·来自 …】」前缀，压成单行，最多取 140 字。 */
export function summarizeTell(text) {
  const stripped = String(text ?? '').replace(PREFIX_RE, '');
  const oneLine = stripped.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(oneLine).slice(0, TELL_SUMMARY_MAX).join('');
}

function readHistoryLines(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      if (item && typeof item === 'object' && !Array.isArray(item) && Number.isFinite(item.at) && typeof item.summary === 'string') {
        rows.push(item);
      }
    } catch { /* 坏行跳过 */ }
  }
  return rows;
}

/** 追加一条已送达的互发摘要，保留最近 max 条并原子写回。失败静默忽略，绝不阻塞主流程。 */
export function recordTellSent(entry, { root = tellDirUnder(HANDOFFS), now = Date.now, max = TELL_HISTORY_MAX } = {}) {
  try {
    if (!entry || typeof entry !== 'object') return null;
    const record = {
      at: Number.isFinite(entry.at) ? entry.at : now(),
      id: entry.id ? String(entry.id) : randomUUID().replaceAll('-', '').slice(0, 12),
      from: seat(entry.from),
      fromName: labelText(entry.fromName),
      fromWorkspace: labelText(entry.fromWorkspace),
      to: seat(entry.to),
      toName: labelText(entry.toName),
      toWorkspace: labelText(entry.toWorkspace),
      summary: summarizeTell(entry.summary ?? entry.text ?? ''),
      urgent: Boolean(entry.urgent),
      state: 'sent',
    };
    fs.mkdirSync(root, { recursive: true });
    const file = historyFile(root);
    const existing = readHistoryLines(file);
    const keep = existing.concat(record).slice(-Math.max(1, max));
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, keep.map((r) => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx' });
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return record;
  } catch {
    return null;
  }
}

function readPendingTells(root) {
  let names;
  try { names = fs.readdirSync(root); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const rows = [];
  for (const name of names) {
    if (!QUEUE_FILE.test(name)) continue;
    try {
      const value = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
      if (value?.version !== 1 || value.reply || !value.to?.sessionId || typeof value.text !== 'string') continue;
      rows.push({
        at: Number.isFinite(value.at) ? value.at : 0,
        seq: Number.isFinite(value.seq) ? value.seq : 0,
        id: value.id ? String(value.id) : name.slice(7, 19),
        from: seat(value.from),
        fromName: labelText(value.fromName),
        fromWorkspace: labelText(value.fromWorkspace),
        to: seat(value.to),
        toName: labelText(value.toName),
        toWorkspace: labelText(value.toWorkspace),
        summary: summarizeTell(value.text),
        why: labelText(value.why),
        urgent: Boolean(value.urgent),
        state: 'queued',
      });
    } catch { /* 跳过已删或半截文件 */ }
  }
  return rows
    .sort((a, b) => b.at - a.at || b.seq - a.seq)
    .map(({ seq, ...rest }) => rest);
}

/** 只读读取最近互发记录（倒序）与仍在排队的待投递摘要。 */
export function readTellActivity({ root = tellDirUnder(HANDOFFS), limit = TELL_HISTORY_MAX } = {}) {
  let tells = [];
  let pending = [];
  try {
    const cap = Number.isInteger(limit) && limit > 0 ? limit : TELL_HISTORY_MAX;
    tells = readHistoryLines(historyFile(root))
      .reverse()
      .sort((a, b) => b.at - a.at)
      .slice(0, cap);
  } catch { tells = []; }
  try {
    pending = readPendingTells(root);
  } catch { pending = []; }
  return { tells, pending };
}
