import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const local = new Map();
export function withLedgerWrite(file, change) {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const lock = new DatabaseSync(file + '.lock');
  try {
    lock.exec('pragma busy_timeout=3500; begin immediate');
    return change();
  } finally { lock.close(); }
}
export const controlFile = task => path.join(path.dirname(task), '窗口控制.sqlite');
export function readState(task, key, fallback = null) {
  if (!fs.existsSync(controlFile(task))) return fallback;
  const db = new DatabaseSync(controlFile(task), { readOnly: true });
  try {
    const row = db.prepare('select value from state where id=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  } catch (e) {
    // A process that died right after creating the file leaves it without tables.
    if (/no such table/.test(e.message)) return fallback;
    throw e;
  } finally { db.close(); }
}
function tables(db) {
  db.exec('create table if not exists state(id text primary key,value text not null)');
}
export async function withControl(task, work) {
  // One transaction owner across all MCP clients. Separate database for the
  // advisory lock lets us persist individual intent records before external I/O.
  const key = path.resolve(task).toLowerCase();
  const previous = local.get(key) || Promise.resolve();
  let release;
  const next = new Promise(resolve => { release = resolve; });
  local.set(key, next);
  await previous;
  let lock, db;
  try {
    lock = new DatabaseSync(controlFile(task) + '.lock');
    const deadline = Date.now() + 22000;
    for (;;) {
      try { lock.exec('begin immediate'); break; }
      catch (error) {
        if (error.errcode !== 5 || Date.now() >= deadline) throw error;
        await delay(100);
      }
    }
    db = new DatabaseSync(controlFile(task)); tables(db);
    const get = db.prepare('select value from state where id=?');
    const set = db.prepare('insert into state values (?,?) on conflict(id) do update set value=excluded.value');
    const rows = db.prepare('select id,value from state where substr(id,1,length(?))=? order by rowid');
    return await work({
      get: (id) => { const row = get.get(id); return row ? JSON.parse(row.value) : null; },
      set: (id, value) => set.run(id, JSON.stringify(value)),
      list: (prefix) => rows.all(prefix, prefix).map(r => [r.id, JSON.parse(r.value)]),
    });
  } finally {
    try { db?.close(); } finally {
      try { lock?.close(); } finally { release(); if (local.get(key) === next) local.delete(key); }
    }
  }
}

